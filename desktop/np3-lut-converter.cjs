'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { spawn, execFileSync } = require('node:child_process');
const { readNp3, encodeParameters, readCubeLut } = require('./np3.cjs');

const SAMPLE_EXTS = new Set(['.nef', '.nrw']);
const POOL_FACTOR = 4;
const DEFAULT_RAM_PER_WORKER_GIB = 1.25;
const RESERVE_RAM_GIB = 4.0;
const HARD_MAX_WORKERS = 12;
const HARD_MAX_PARALLEL_PRESETS = 10;
const SDK_MAX_PATH_UTF8_BYTES = 255;

function utf8Env(extra = {}) {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    ...extra,
  };
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function sanitizeOutBaseName(fileName) {
  const stem = String(fileName || 'preset').replace(/\.np3$/i, '');
  const clean = stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').replace(/^\.+|[. ]+$/g, '');
  return clean.slice(0, 64) || 'preset';
}

function sanitizeCubeBaseName(fileName) {
  const stem = String(fileName || 'preset').replace(/\.np3$/i, '');
  const clean = stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+|[. ]+$/g, '').trim();
  return clean.slice(0, 96) || 'preset';
}

function makeBatchDirName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}_LUT批次`;
}

function roundHalfToEven(val) {
  const f = Math.floor(val);
  const diff = val - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1;
  return (f & 1) === 0 ? f : f + 1;
}

function computeHardwareProfile({
  logicalCores,
  totalMemBytes,
  freeMemBytes,
  ramPerWorkerGiB = DEFAULT_RAM_PER_WORKER_GIB,
} = {}) {
  const cores = Math.max(1, Math.round(Number(logicalCores) || (os.cpus() || []).length || 4));
  const totalBytes = Math.max(0, Number(totalMemBytes ?? os.totalmem()) || 0);
  const freeBytes = Math.max(0, Number(freeMemBytes ?? os.freemem()) || 0);
  const totalMemGiB = Number((totalBytes / 1024 ** 3).toFixed(1));
  const freeMemGiB = Number((freeBytes / 1024 ** 3).toFixed(1));
  const workerMem = Math.max(0.5, Number(ramPerWorkerGiB) || DEFAULT_RAM_PER_WORKER_GIB);
  const cpuCap = Math.max(1, Math.min(16, cores - 2));
  const ramCap = Math.max(1, Math.floor(Math.max(0, freeMemGiB - RESERVE_RAM_GIB) / workerMem));
  const recommendedTotalWorkers = Math.max(1, Math.min(cpuCap, ramCap, HARD_MAX_WORKERS));
  const recommendedParallelPresets = Math.max(1, Math.min(5, Math.floor(recommendedTotalWorkers / 2)));
  return {
    logicalCores: cores,
    totalMemGiB,
    freeMemGiB,
    cpuCap,
    ramCap,
    ramPerWorkerGiB: workerMem,
    recommendedTotalWorkers,
    recommendedParallelPresets,
  };
}

function normalizePositiveInt(value, min, max, fallback) {
  if (value === 'auto' || value === null || value === undefined || value === '') return fallback;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function estimateSecPerImage(totalWorkers) {
  const w = Math.max(1, Number(totalWorkers) || 4);
  if (w <= 6) return Math.min(20, 30 / w);
  return Math.max(3.5, 5.0 * (6 / (6 + (w - 6) * 0.35)));
}

function writeNpyU16(dstPath, arrU16, height, width) {
  const dict = `{'descr': '<u2', 'fortran_order': False, 'shape': (${height}, ${width}, 3), }`;
  const magicLen = 10;
  const totalHeader = Math.ceil((magicLen + dict.length + 1) / 64) * 64;
  const headerLen = totalHeader - magicLen;
  const header = Buffer.alloc(totalHeader, 0x20);
  header.write('\x93NUMPY', 0, 'latin1');
  header[6] = 1;
  header[7] = 0;
  header.writeUInt16LE(headerLen, 8);
  header.write(dict, 10, 'ascii');
  header[totalHeader - 1] = 0x0a;

  const expected = height * width * 3;
  if (arrU16.length !== expected) throw Error(`NPY 像素数量不匹配：${arrU16.length} != ${expected}`);
  const payload = Buffer.from(arrU16.buffer, arrU16.byteOffset, arrU16.byteLength);
  const tmp = `${dstPath}.${process.pid}.${Math.floor(Math.random() * 1e6)}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, header);
    fs.writeSync(fd, payload);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, dstPath);
}

function formatError(err, fallback = '未知错误') {
  if (err === null || err === undefined) return fallback;
  if (typeof err === 'string') return err.trim() || fallback;
  try {
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  } catch {}
  try {
    const s = String(err);
    if (s && s.trim()) return s.trim();
  } catch {}
  try {
    return Object.prototype.toString.call(err) || fallback;
  } catch {
    return fallback;
  }
}

function makeSampleKey(nefPath) {
  const resolved = path.resolve(nefPath);
  const ext = path.extname(resolved).toLowerCase().replace(/^\./, '') || 'raw';
  const digest = crypto.createHash('sha1').update(resolved.toLowerCase()).digest('hex').slice(0, 8);
  return `s_${ext}_${digest}`;
}

function verifyNpyU16File(npyPath, expectedShape) {
  let fd;
  try {
    const st = fs.statSync(npyPath);
    if (!st.isFile() || st.size < 64) return false;
    fd = fs.openSync(npyPath, 'r');
    const prefix = Buffer.alloc(12);
    if (fs.readSync(fd, prefix, 0, 12, 0) < 10) return false;
    if (prefix.subarray(0, 6).toString('latin1') !== '\x93NUMPY') return false;
    const major = prefix[6];
    const minor = prefix[7];
    if (!((major === 1 && minor === 0) || (major === 2 && minor === 0))) return false;
    const headerLen = major === 1 ? prefix.readUInt16LE(8) : prefix.readUInt32LE(8);
    const offset = major === 1 ? 10 : 12;
    if (!headerLen || headerLen > 65536) return false;
    const totalHeader = offset + headerLen;
    if (totalHeader > st.size) return false;
    const hdrBuf = Buffer.alloc(headerLen);
    if (fs.readSync(fd, hdrBuf, 0, headerLen, offset) !== headerLen) return false;
    if (hdrBuf[headerLen - 1] !== 0x0a) return false;
    const hdr = hdrBuf.toString('latin1').trim();
    if (!hdr.startsWith('{') || !hdr.endsWith('}')) return false;
    const strictDict = /^\{\s*'descr'\s*:\s*'<u2'\s*,\s*'fortran_order'\s*:\s*False\s*,\s*'shape'\s*:\s*\(\s*([1-9]\d*)\s*,\s*([1-9]\d*)\s*,\s*([1-9]\d*)\s*,?\s*\)\s*,?\s*\}$/;
    const match = hdr.match(strictDict);
    if (!match) return false;
    const h = Number(match[1]), w = Number(match[2]), c = Number(match[3]);
    if (!Number.isInteger(h) || !Number.isInteger(w) || h <= 0 || w <= 0 || c !== 3) return false;
    if (Array.isArray(expectedShape)) {
      if (expectedShape.length !== 3) return false;
      if (h !== Number(expectedShape[0]) || w !== Number(expectedShape[1]) || c !== Number(expectedShape[2])) return false;
    }
    const expectedBytes = totalHeader + h * w * c * 2;
    if (st.size !== expectedBytes) return false;
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function downsampleArea4x4U16(rawBuf, srcW, srcH, bytesPerComponent) {
  const nh = Math.floor(srcH / POOL_FACTOR);
  const nw = Math.floor(srcW / POOL_FACTOR);
  if (nh < 1 || nw < 1) throw Error(`源图尺寸过小无法 4x4 降采样：${srcW}x${srcH}`);
  const out = new Uint16Array(nh * nw * 3);
  const rowStride = srcW * 3;
  const area = POOL_FACTOR * POOL_FACTOR;

  if (bytesPerComponent === 2) {
    const view = new Uint16Array(rawBuf.buffer, rawBuf.byteOffset, Math.floor(rawBuf.byteLength / 2));
    for (let oy = 0; oy < nh; oy++) {
      const sy0 = oy * POOL_FACTOR;
      for (let ox = 0; ox < nw; ox++) {
        const sx0 = ox * POOL_FACTOR;
        let sr = 0, sg = 0, sb = 0;
        for (let dy = 0; dy < POOL_FACTOR; dy++) {
          let idx = (sy0 + dy) * rowStride + sx0 * 3;
          for (let dx = 0; dx < POOL_FACTOR; dx++) {
            sr += view[idx];
            sg += view[idx + 1];
            sb += view[idx + 2];
            idx += 3;
          }
        }
        const dstIdx = (oy * nw + ox) * 3;
        out[dstIdx] = Math.min(65535, Math.max(0, roundHalfToEven(sr / area)));
        out[dstIdx + 1] = Math.min(65535, Math.max(0, roundHalfToEven(sg / area)));
        out[dstIdx + 2] = Math.min(65535, Math.max(0, roundHalfToEven(sb / area)));
      }
    }
  } else {
    for (let oy = 0; oy < nh; oy++) {
      const sy0 = oy * POOL_FACTOR;
      for (let ox = 0; ox < nw; ox++) {
        const sx0 = ox * POOL_FACTOR;
        let sr = 0, sg = 0, sb = 0;
        for (let dy = 0; dy < POOL_FACTOR; dy++) {
          let idx = (sy0 + dy) * rowStride + sx0 * 3;
          for (let dx = 0; dx < POOL_FACTOR; dx++) {
            sr += rawBuf[idx];
            sg += rawBuf[idx + 1];
            sb += rawBuf[idx + 2];
            idx += 3;
          }
        }
        const dstIdx = (oy * nw + ox) * 3;
        out[dstIdx] = Math.min(65535, Math.max(0, roundHalfToEven((sr * 257) / area)));
        out[dstIdx + 1] = Math.min(65535, Math.max(0, roundHalfToEven((sg * 257) / area)));
        out[dstIdx + 2] = Math.min(65535, Math.max(0, roundHalfToEven((sb * 257) / area)));
      }
    }
  }
  return { arr: out, height: nh, width: nw };
}

function collectNp3Candidates(inputPaths) {
  const out = [];
  const seen = new Set();
  const visit = (rawPath, depth = 0) => {
    if (!rawPath || typeof rawPath !== 'string' || depth > 4) return;
    let resolved;
    try { resolved = path.resolve(rawPath); } catch { return; }
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    let stat;
    try { stat = fs.lstatSync(resolved); } catch {
      out.push({ path: resolved, exists: false, isSymlink: false });
      return;
    }
    if (stat.isSymbolicLink()) {
      out.push({ path: resolved, exists: true, isSymlink: true, bytes: stat.size });
      return;
    }
    if (stat.isDirectory()) {
      let entries = [];
      try { entries = fs.readdirSync(resolved, { withFileTypes: true }); } catch { return; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(resolved, entry.name);
        if (entry.isDirectory()) visit(full, depth + 1);
        else if (entry.isFile() && /\.np3$/i.test(entry.name)) visit(full, depth + 1);
      }
      return;
    }
    if (stat.isFile()) out.push({ path: resolved, exists: true, isSymlink: false, bytes: stat.size });
  };
  for (const p of Array.isArray(inputPaths) ? inputPaths : []) visit(p, 0);
  return out;
}

function collectSampleFiles(sampleDir, maxCount) {
  if (!sampleDir || !fs.existsSync(sampleDir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(sampleDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SAMPLE_EXTS.has(ext)) continue;
    const full = path.join(sampleDir, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.size > 0) found.push(full);
    } catch {}
  }
  found.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return maxCount > 0 ? found.slice(0, maxCount) : found;
}

function removeDirQuiet(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function resolveVerifiedOutputPath(out, expectedOutDir, outName, sizes) {
  const outPath = typeof out === 'string' ? out : out?.path;
  if (outPath && fs.existsSync(outPath)) return outPath;
  if (expectedOutDir && outPath) {
    const byBase = path.join(expectedOutDir, path.basename(outPath));
    if (fs.existsSync(byBase)) return byBase;
  }
  if (expectedOutDir && outName && out?.size) {
    const fileName = Array.isArray(sizes) && sizes.length === 1
      ? `${outName}.cube`
      : `${outName}_${out.size}.cube`;
    const rebuilt = path.join(expectedOutDir, fileName);
    if (fs.existsSync(rebuilt)) return rebuilt;
  }
  return outPath;
}

function checkSdkArgLengths(args) {
  for (const [label, value] of args) {
    const bytes = Buffer.byteLength(String(value || ''), 'utf8');
    if (bytes >= SDK_MAX_PATH_UTF8_BYTES) {
      return `${label} UTF-8 长度超过官方 SDK 限制（${bytes} >= ${SDK_MAX_PATH_UTF8_BYTES} 字节），请切换较短的目录或文件名`;
    }
  }
  return '';
}

function makeShortAsciiSubdir(tmpRoot, seed) {
  const hash = crypto.createHash('sha1').update(`${seed}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12);
  return path.join(tmpRoot, `r_${hash}`);
}

const DEFAULT_CACHE_TTL_MS = 72 * 60 * 60 * 1000;
const CACHE_CLEAN_SUBDIRS = ['base_u16', 'filters_u16', '_tmp', '_params', '_udc'];

function touchFileQuiet(filePath, nowDate = new Date()) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.utimesSync(filePath, nowDate, nowDate);
  } catch {}
}

function pathsOverlap(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a).toLowerCase();
  const nb = path.resolve(b).toLowerCase();
  return na === nb || na.startsWith(nb + path.sep) || nb.startsWith(na + path.sep);
}

function hasPathSegment(dirPath, targetLower) {
  if (!dirPath) return false;
  const parts = path.resolve(dirPath).split(/[\\/]+/).filter(Boolean).map(s => s.toLowerCase());
  return parts.includes(targetLower);
}

function isValidCachedRender(dstNpy, nefPath, srcStat) {
  const dstMeta = dstNpy.replace(/\.npy$/i, '.json');
  if (!fs.existsSync(dstNpy) || !fs.existsSync(dstMeta)) return false;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(dstMeta, 'utf8'));
  } catch {
    return false;
  }
  if (!meta || typeof meta !== 'object') return false;
  const nefName = path.basename(nefPath);
  if (typeof meta.nef !== 'string' || meta.nef !== nefName) return false;
  if (!srcStat) {
    try { srcStat = fs.statSync(nefPath); } catch { return false; }
  }
  if (typeof meta.src_bytes !== 'number' || !Number.isFinite(meta.src_bytes) || meta.src_bytes !== srcStat.size) return false;
  // 1000ms tolerance covers FAT/cross-filesystem mtime granularity while rejecting modified files.
  if (typeof meta.src_mtime_ms !== 'number' || !Number.isFinite(meta.src_mtime_ms) || Math.abs(meta.src_mtime_ms - Math.round(srcStat.mtimeMs)) > 1000) return false;
  if (!Array.isArray(meta.out_shape) || meta.out_shape.length !== 3) return false;
  if (!meta.out_shape.every(n => typeof n === 'number' && Number.isInteger(n) && n > 0) || meta.out_shape[2] !== 3) return false;
  return verifyNpyU16File(dstNpy, meta.out_shape);
}

function killBatchProcs(procs) {
  if (!procs || !procs.size) return;
  const snapshot = [...procs];
  for (const proc of snapshot) {
    try {
      if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    } catch {}
  }
  const timer = setTimeout(() => {
    for (const proc of snapshot) {
      try {
        if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      } catch {}
    }
  }, 1500);
  timer.unref?.();
}

function createNp3LutConverter({
  dataRoot,
  cliScriptPath,
  getConfig,
  onUpdate,
  onBusyChange,
  onLutReady,
  onBatchComplete,
  hardwareOverride,
  renderOneImpl,
  runFitImpl,
} = {}) {
  let pendingLowRes = [];
  const storeDir = path.join(dataRoot, 'np3-lut');
  const stateFile = path.join(storeDir, 'state.json');
  const defaultOutDir = path.join(dataRoot, 'lut_exports');
  const defaultCacheDir = path.join(dataRoot, 'np3-lut-cache');

  let history = [];
  let activeJob = null;
  let currentJobCtx = null;
  let cachedPython = null;
  let lastEmitTs = 0;

  function remapDataPath(val, mode) {
    if (typeof val !== 'string' || !val) return val;
    if (mode === 'toRel') {
      if (path.isAbsolute(val)) {
        const rel = path.relative(dataRoot, val);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
      }
      return val;
    }
    if (!path.isAbsolute(val)) {
      if (/^(lut_exports|np3-lut)[\\/]/i.test(val)) {
        return path.resolve(dataRoot, val.replace(/[\\/]+/g, path.sep));
      }
      return val;
    }
    const m = /[\\/]NikonFlowData[\\/]((?:lut_exports|np3-lut)[\\/].+)$/i.exec(val);
    if (m) {
      const candidate = path.resolve(dataRoot, m[1].replace(/[\\/]+/g, path.sep));
      const relCheck = path.relative(dataRoot, candidate);
      if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck) && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return val;
  }

  function transformHistoryEntry(entry, mode) {
    if (!entry || typeof entry !== 'object') return entry;
    const out = { ...entry };
    for (const key of ['batchDir', 'outPath', 'outputPath', 'cubePath', 'manifestPath']) {
      if (typeof out[key] === 'string') out[key] = remapDataPath(out[key], mode);
    }
    if (Array.isArray(out.outputPaths)) {
      out.outputPaths = out.outputPaths.map(p => remapDataPath(p, mode));
    }
    if (Array.isArray(out.outputs)) {
      out.outputs = out.outputs.map(o => (o && typeof o === 'object'
        ? { ...o, ...(typeof o.path === 'string' ? { path: remapDataPath(o.path, mode) } : {}) }
        : o));
    }
    return out;
  }

  function loadHistory() {
    try {
      if (fs.existsSync(stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (Array.isArray(parsed?.history)) {
          history = parsed.history.slice(0, 200).map(e => transformHistoryEntry(e, 'toAbs'));
        }
      }
    } catch {
      history = [];
    }
  }

  function saveHistory() {
    try {
      fs.mkdirSync(storeDir, { recursive: true });
      const tmp = stateFile + '.tmp';
      const serialized = history.slice(0, 200).map(e => transformHistoryEntry(e, 'toRel'));
      fs.writeFileSync(tmp, JSON.stringify({ history: serialized }, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch {
      // 保留内存态，不阻断转换流程
    }
  }

  loadHistory();

  function hardwareProfile() {
    if (typeof hardwareOverride === 'function') return computeHardwareProfile(hardwareOverride());
    if (hardwareOverride && typeof hardwareOverride === 'object') return computeHardwareProfile(hardwareOverride);
    return computeHardwareProfile();
  }

  function resolveCliPath() {
    if (cliScriptPath && fs.existsSync(cliScriptPath)) return cliScriptPath;
    const candidates = [
      path.resolve(path.dirname(process.execPath), '../Np3LutTools/np3_to_cube_cli.py'),
      path.resolve(__dirname, '../scripts/np3_to_cube_cli.py'),
      path.resolve(__dirname, '../../scripts/np3_to_cube_cli.py'),
    ];
    return candidates.find(p => fs.existsSync(p)) || '';
  }

  function probePython(force = false) {
    if (cachedPython && !force) return cachedPython;
    const cli = resolveCliPath();
    if (!cli) {
      cachedPython = { ok: false, error: '未找到 np3_to_cube_cli.py' };
      return cachedPython;
    }
    const candidates = [
      { cmd: 'python', args: [cli, 'probe'] },
      { cmd: 'py', args: ['-3', cli, 'probe'] },
    ];
    for (const c of candidates) {
      try {
        const out = execFileSync(c.cmd, c.args, {
          encoding: 'utf8',
          env: utf8Env(),
          timeout: 8000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
        const json = line ? JSON.parse(line) : null;
        if (json?.ok) {
          cachedPython = { ok: true, cmd: c.cmd, prefixArgs: c.cmd === 'py' ? ['-3'] : [], python: json.python, numpy: json.numpy, pillow: json.pillow };
          return cachedPython;
        }
        cachedPython = { ok: false, cmd: c.cmd, error: json?.error || '缺少 numpy 或 Pillow' };
      } catch (err) {
        if (!cachedPython) cachedPython = { ok: false, error: err.message };
      }
    }
    return cachedPython;
  }

  function resolvedPaths(override = {}) {
    const cfg = getConfig ? (getConfig() || {}) : {};
    const hw = hardwareProfile();
    const rawTotal = override.totalWorkers ?? override.workers ?? cfg.totalWorkers ?? cfg.workers ?? 'auto';
    const rawParallel = override.parallelPresets ?? cfg.parallelPresets ?? 'auto';
    const totalWorkers = normalizePositiveInt(rawTotal, 1, HARD_MAX_WORKERS, hw.recommendedTotalWorkers);
    const parallelPresets = normalizePositiveInt(rawParallel, 1, HARD_MAX_PARALLEL_PRESETS, hw.recommendedParallelPresets);
    return {
      sdkRoot: override.sdkRoot || cfg.sdkRoot || '',
      sampleDir: override.sampleDir !== undefined ? override.sampleDir : (cfg.sampleDir || ''),
      cacheDir: override.cacheDir || cfg.cacheDir || defaultCacheDir,
      outDir: override.outDir || cfg.outDir || defaultOutDir,
      sizes: Array.isArray(override.sizes) && override.sizes.length ? override.sizes : (Array.isArray(cfg.sizes) && cfg.sizes.length ? cfg.sizes : [65]),
      sampleCount: Math.max(5, Math.min(200, Math.round(Number(override.sampleCount ?? cfg.sampleCount) || 100))),
      totalWorkers,
      parallelPresets,
      totalWorkersMode: rawTotal === 'auto' || rawTotal === undefined || rawTotal === null || rawTotal === '' ? 'auto' : 'manual',
      parallelPresetsMode: rawParallel === 'auto' || rawParallel === undefined || rawParallel === null || rawParallel === '' ? 'auto' : 'manual',
      allowCurve: override.allowCurve !== undefined ? Boolean(override.allowCurve) : Boolean(cfg.allowCurve),
      autoCleanCache72h: override.autoCleanCache72h !== undefined ? Boolean(override.autoCleanCache72h) : (cfg.autoCleanCache72h !== false),
      workers: totalWorkers,
      hardware: hw,
    };
  }

  function environment(override = {}) {
    const p = resolvedPaths(override);
    const cli = resolveCliPath();
    const sdkWorker = p.sdkRoot ? path.join(p.sdkRoot, 'Bin', 'x64', 'Release', 'sdk-worker.exe') : '';
    const sdkReady = Boolean(sdkWorker && fs.existsSync(sdkWorker));
    let sampleTotal = 0;
    if (p.sampleDir && fs.existsSync(p.sampleDir)) {
      try {
        for (const entry of fs.readdirSync(p.sampleDir, { withFileTypes: true })) {
          if (entry.isFile() && !entry.isSymbolicLink() && SAMPLE_EXTS.has(path.extname(entry.name).toLowerCase())) sampleTotal++;
        }
      } catch {}
    }
    const baseCacheDir = path.join(p.cacheDir, 'base_u16');
    let baseCached = 0;
    if (fs.existsSync(baseCacheDir)) {
      try {
        baseCached = fs.readdirSync(baseCacheDir).filter(n => n.endsWith('__default.npy')).length;
      } catch {}
    }
    let freeBytes = null;
    try {
      const checkDir = fs.existsSync(p.outDir) ? p.outDir : (fs.existsSync(dataRoot) ? dataRoot : path.dirname(dataRoot));
      if (typeof fs.statfsSync === 'function' && fs.existsSync(checkDir)) {
        const s = fs.statfsSync(checkDir);
        freeBytes = Number(s.bavail) * Number(s.bsize);
      }
    } catch {}
    const py = probePython(Boolean(override.reprobe));
    const effectiveSamples = Math.min(sampleTotal, p.sampleCount);
    const needBase = Math.max(0, effectiveSamples - baseCached);
    const ready = Boolean(cli && sdkReady && py.ok && sampleTotal >= 5);
    const secPerImg = estimateSecPerImage(p.totalWorkers);
    const fitOverheadMin = 0.4;
    const perPresetMin = Number((((effectiveSamples || 100) * secPerImg) / 60 + fitOverheadMin).toFixed(1));
    const baseMin = Number(((needBase * secPerImg) / 60).toFixed(1));
    return {
      ready,
      cliPresent: Boolean(cli),
      sdkReady,
      sdkRoot: p.sdkRoot,
      python: py,
      sampleDir: p.sampleDir,
      sampleTotal,
      sampleCount: p.sampleCount,
      baseCached,
      cacheDir: p.cacheDir,
      outDir: p.outDir,
      sizes: p.sizes,
      workers: p.totalWorkers,
      totalWorkers: p.totalWorkers,
      parallelPresets: p.parallelPresets,
      totalWorkersMode: p.totalWorkersMode,
      parallelPresetsMode: p.parallelPresetsMode,
      allowCurve: p.allowCurve,
      autoCleanCache72h: p.autoCleanCache72h,
      hardware: p.hardware,
      freeBytes,
      estimatedBaseMinutes: baseMin,
      estimatedPerPresetMinutes: perPresetMin,
    };
  }

  function findExistingOutputs(sha256, outDir, sizes = [65]) {
    const matched = [];
    for (const rec of history) {
      if (rec.sha256 === sha256 && Array.isArray(rec.outputs)) {
        for (const out of rec.outputs) {
          if (out?.path && fs.existsSync(out.path) && (!sizes.length || sizes.includes(out.size))) {
            matched.push(out);
          }
        }
      }
    }
    if (outDir && fs.existsSync(outDir)) {
      const baseShort = sha256.slice(0, 8);
      try {
        for (const name of fs.readdirSync(outDir)) {
          if (!/\.cube$/i.test(name)) continue;
          if (name.includes(baseShort)) {
            const full = path.join(outDir, name);
            if (!matched.some(x => x.path.toLowerCase() === full.toLowerCase())) {
              const sz = /_33\.cube$/i.test(name) ? 33 : 65;
              const st = fs.statSync(full);
              matched.push({ size: sz, path: full, bytes: st.size });
            }
          }
        }
      } catch {}
    }
    return matched;
  }

  function inspectPaths(inputPaths, options = {}) {
    const p = resolvedPaths(options);
    const sizes = options.sizes || p.sizes;
    const candidates = collectNp3Candidates(inputPaths);
    const seenSha = new Set();
    const items = [];
    for (const cand of candidates) {
      const fileName = path.basename(cand.path);
      if (!cand.exists) {
        items.push({ path: cand.path, fileName, status: 'unsupported', badge: '红 · 不支持', reason: '文件不存在', defaultSelected: false });
        continue;
      }
      if (cand.isSymlink) {
        items.push({ path: cand.path, fileName, status: 'unsupported', badge: '红 · 不支持', reason: '出于安全限制拒绝符号链接文件', defaultSelected: false });
        continue;
      }
      if (!/\.np3$/i.test(fileName)) {
        items.push({ path: cand.path, fileName, bytes: cand.bytes, status: 'unsupported', badge: '红 · 不支持', reason: '仅支持尼康 .NP3 文件', defaultSelected: false });
        continue;
      }
      let parsed;
      try {
        parsed = readNp3(cand.path);
      } catch (err) {
        items.push({ path: cand.path, fileName, bytes: cand.bytes, status: 'unsupported', badge: '红 · 不支持', reason: err.message, defaultSelected: false });
        continue;
      }
      if (seenSha.has(parsed.sha256)) continue;
      seenSha.add(parsed.sha256);
      const shortSha = parsed.sha256.slice(0, 8);
      const existingFiles = findExistingOutputs(parsed.sha256, p.outDir, sizes);
      const allSizesPresent = sizes.every(sz => existingFiles.some(f => f.size === sz));
      const fields = parsed.fields || {};
      const clarity = Number(fields.clarity ?? 0);
      const contrast = Number(fields.contrast ?? 0);
      const sharpness = Number(fields.sharpness ?? 0);
      const isExtreme = clarity <= -1.5 || contrast >= 95;
      const riskParts = [];
      if (clarity <= -1.5) riskParts.push(`清晰度 ${clarity}（≤ -1.5）`);
      if (contrast >= 95) riskParts.push(`反差 ${contrast}（≥ 95）`);

      const baseInfo = {
        path: cand.path,
        fileName,
        label: parsed.label || fileName.replace(/\.np3$/i, ''),
        bytes: cand.bytes,
        sha256: parsed.sha256,
        shortSha,
        schema: parsed.schema,
        hasUdc: parsed.hasUdc,
        sharpness,
        clarity,
        contrast,
        quickSharp: parsed.quickSharp,
        existingFiles,
        outBaseName: `${sanitizeOutBaseName(fileName)}_${shortSha}`,
      };

      if (parsed.hasUdc) {
        items.push({
          ...baseInfo,
          status: 'curve_pending',
          badge: '黄 · 曲线待验证',
          reason: `含 257 点 UDC 曲线（${cand.bytes} B）；已通过 NX 04 样组 Rec.601 Y 标定（ΔE=0.51），可在步骤 3 开启实验开关转换`,
          defaultSelected: false,
        });
      } else if (allSizesPresent) {
        items.push({
          ...baseInfo,
          status: 'exists',
          badge: '蓝 · 已生成',
          reason: `已存在对应规格 .cube（${existingFiles.map(f => f.size + '³').join(' / ')}），默认跳过；开启“强制重算”可覆盖`,
          defaultSelected: false,
        });
      } else if (isExtreme) {
        items.push({
          ...baseInfo,
          status: 'risk',
          badge: '黄 · 风险提示',
          reason: `可正常导出 .cube；但 ${riskParts.join('、')}，后续打包 wonder-lantern-z30 .YF4 可能触发 256 行差分字典上限`,
          defaultSelected: true,
        });
      } else {
        items.push({
          ...baseInfo,
          status: 'ready',
          badge: '绿 · 可转换',
          reason: '纯静态灵活色彩（SDK 同源拟合支持）',
          defaultSelected: true,
        });
      }
    }
    return items;
  }

  function snapshot() {
    return {
      env: environment(),
      running: Boolean(activeJob && activeJob.status === 'running'),
      job: activeJob ? JSON.parse(JSON.stringify(activeJob)) : null,
      history: history.slice(0, 100),
      pendingLowRes: pendingLowRes.slice(),
    };
  }

  function emitUpdate(force = false) {
    const now = Date.now();
    if (!force && now - lastEmitTs < 120) return;
    lastEmitTs = now;
    onUpdate?.(snapshot());
  }

  function defaultRenderOne({ sdkRoot, sdkWorker, tmpRoot, nefPath, slug, paramArg, dstNpy, resume, jobCtx }) {
    return new Promise(resolve => {
      if (jobCtx.cancelled) return resolve({ ok: false, elapsed: 0, note: 'cancelled' });
      let srcStat = null;
      try { srcStat = fs.statSync(nefPath); } catch (err) {
        return resolve({ ok: false, elapsed: 0, note: `FAIL: RAW 无法读取：${err.message}` });
      }
      if (resume && isValidCachedRender(dstNpy, nefPath, srcStat)) {
        const nowDate = new Date();
        touchFileQuiet(dstNpy, nowDate);
        touchFileQuiet(dstNpy.replace(/\.npy$/i, '.json'), nowDate);
        return resolve({ ok: true, elapsed: 0, note: 'cached' });
      }
      try {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
      } catch (err) {
        return resolve({ ok: false, elapsed: 0, note: `FAIL: 缓存目录创建失败：${err.message}` });
      }

      const attemptRun = attempt => {
        if (jobCtx.cancelled) return resolve({ ok: false, elapsed: 0, note: 'cancelled' });
        const sub = makeShortAsciiSubdir(tmpRoot, `${slug}:${attempt}`);
        const prefix = path.join(sub, 'out');
        const pathErr = checkSdkArgLengths([
          ['SDK 目录', sdkRoot],
          ['SDK Profiles 目录', path.join(sdkRoot, 'Profiles')],
          ['SDK ICC 文件', path.join(sdkRoot, 'Profiles', 'NKsRGB.icm')],
          ['RAW 原片', nefPath],
          ['临时交换文件', prefix + '.swap'],
          ['参数文件', paramArg],
        ]);
        if (pathErr) return resolve({ ok: false, elapsed: 0, note: `FAIL: ${pathErr}` });

        try {
          fs.mkdirSync(sub, { recursive: true });
        } catch (err) {
          if (attempt < 2 && !jobCtx.cancelled) {
            setTimeout(() => attemptRun(attempt + 1), 1200 * attempt).unref?.();
            return;
          }
          return resolve({ ok: false, elapsed: 0, note: `FAIL: 临时目录创建失败：${err.message}` });
        }

        const t0 = Date.now();
        let child = null;
        let settled = false;
        let timedOut = false;
        const stderrDecoder = new StringDecoder('utf8');
        let stderrBuf = '';

        const settleOnce = fn => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child) jobCtx.procs.delete(child);
          fn();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
          } catch {}
        }, 240000);
        timer.unref?.();

        const retryOrFail = (elapsed, reason) => {
          removeDirQuiet(sub);
          if (jobCtx.cancelled) return resolve({ ok: false, elapsed, note: 'cancelled' });
          if (attempt < 2) {
            setTimeout(() => attemptRun(attempt + 1), 1200 * attempt).unref?.();
            return;
          }
          return resolve({ ok: false, elapsed, note: `FAIL: ${reason}` });
        };

        try {
          child = spawn(sdkWorker, [sdkRoot, nefPath, prefix, paramArg], {
            windowsHide: true,
            env: { ...process.env, TEMP: sub, TMP: sub },
            stdio: ['ignore', 'ignore', 'pipe'],
          });
        } catch (err) {
          settleOnce(() => retryOrFail(0, err.message));
          return;
        }

        jobCtx.procs.add(child);
        child.stderr?.on('data', chunk => {
          stderrBuf = (stderrBuf + stderrDecoder.write(chunk)).slice(-480);
        });
        child.on('error', err => {
          const dt = (Date.now() - t0) / 1000;
          settleOnce(() => retryOrFail(dt, err.message));
        });
        child.on('close', code => {
          const dt = (Date.now() - t0) / 1000;
          stderrBuf = (stderrBuf + stderrDecoder.end()).slice(-480);
          settleOnce(() => {
            if (jobCtx.cancelled) {
              removeDirQuiet(sub);
              return resolve({ ok: false, elapsed: dt, note: 'cancelled' });
            }
            try {
              if (timedOut) throw Error('sdk-worker timeout (240s)');
              if (code !== 0) throw Error(`sdk-worker rc=${code} ${stderrBuf.trim()}`);
              const metaPath = prefix + '.json';
              const rgbPath = prefix + '.rgb';
              const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
              const bpc = Number(meta.bytes_per_component);
              if (!meta.width || !meta.height || (bpc !== 1 && bpc !== 2)) throw Error('sdk-worker 元数据无效');
              const rawBuf = fs.readFileSync(rgbPath);
              const expectedBytes = meta.width * meta.height * 3 * bpc;
              if (rawBuf.length < expectedBytes) throw Error(`RGB 数据截断：${rawBuf.length} < ${expectedBytes}`);
              const ds = downsampleArea4x4U16(rawBuf, meta.width, meta.height, bpc);
              writeNpyU16(dstNpy, ds.arr, ds.height, ds.width);
              const dstMeta = dstNpy.replace(/\.npy$/i, '.json');
              const tmpMeta = `${dstMeta}.${process.pid}.${Math.floor(Math.random() * 1e6)}.tmp`;
              fs.writeFileSync(tmpMeta, JSON.stringify({
                nef: path.basename(nefPath),
                src_path: path.resolve(nefPath),
                src_bytes: srcStat.size,
                src_mtime_ms: Math.round(srcStat.mtimeMs),
                slug,
                src_w: meta.width,
                src_h: meta.height,
                orientation: meta.orientation || 1,
                out_shape: [ds.height, ds.width, 3],
                elapsed_s: Number(dt.toFixed(2)),
              }), 'utf8');
              fs.renameSync(tmpMeta, dstMeta);
              removeDirQuiet(sub);
              return resolve({ ok: true, elapsed: dt, note: `ok@${attempt}` });
            } catch (err) {
              return retryOrFail(dt, err.message);
            }
          });
        });
      };

      attemptRun(1);
    });
  }

  function defaultRunFitOnly({ item, parsed, pairs, baseCacheDir, filterCacheDir, slug, outName, opts, onProgress, jobCtx }) {
    return new Promise((resolve, reject) => {
      const cli = resolveCliPath();
      const py = probePython();
      if (!cli) return reject(Error('未找到 np3_to_cube_cli.py'));
      if (!py.ok) return reject(Error('Python 环境不可用：' + (py.error || '需安装 numpy 与 Pillow')));
      if (parsed.hasUdc && !opts.allowCurve) return reject(Error('含 UDC 曲线的配方尚未开启实验开关'));

      const paramsDir = path.join(opts.cacheDir, '_params');
      fs.mkdirSync(paramsDir, { recursive: true });
      const manifestPath = path.join(paramsDir, `pairs_${jobCtx.id.slice(0, 8)}_${parsed.sha256.slice(0, 8)}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify({ pairs }, null, 2), 'utf8');

      const args = [
        ...py.prefixArgs,
        cli,
        'convert',
        '--fit-only',
        '--exact-name',
        '--pairs-manifest', manifestPath,
        '--base-cache-dir', baseCacheDir,
        '--filter-cache-dir', filterCacheDir,
        '--out-dir', opts.outDir,
        '--sizes', opts.sizes.join(','),
        '--lambda-val', String(opts.lambdaVal || 1.0),
        '--slug', slug,
        '--out-name', outName,
        '--title', item.label || item.fileName,
      ];
      if (parsed.hasUdc && parsed.udc?.lut257?.length === 257) {
        const udcDir = path.join(opts.cacheDir, '_udc');
        fs.mkdirSync(udcDir, { recursive: true });
        const udcFile = path.join(udcDir, `${parsed.sha256.slice(0, 12)}.json`);
        fs.writeFileSync(udcFile, JSON.stringify({ lut257: Array.from(parsed.udc.lut257) }), 'utf8');
        args.push('--udc-json', udcFile);
      }

      const cleanupManifest = () => {
        try { fs.unlinkSync(manifestPath); } catch {}
      };

      let child;
      let settled = false;
      try {
        child = spawn(py.cmd, args, {
          windowsHide: true,
          env: utf8Env(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        cleanupManifest();
        return reject(err);
      }

      jobCtx.procs.add(child);
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let buf = '';
      let stderrBuf = '';
      let donePayload = null;
      let errMessage = '';

      const settleOnce = fn => {
        if (settled) return;
        settled = true;
        jobCtx.procs.delete(child);
        cleanupManifest();
        fn();
      };

      const handleLine = line => {
        if (!line.trim()) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.event === 'progress') onProgress?.(ev);
        else if (ev.event === 'done') donePayload = ev;
        else if (ev.event === 'error') errMessage = ev.message || '拟合失败';
      };

      child.stdout.on('data', chunk => {
        buf += stdoutDecoder.write(chunk);
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) handleLine(line);
      });
      child.stderr.on('data', chunk => {
        stderrBuf = (stderrBuf + stderrDecoder.write(chunk)).slice(-1200);
      });
      child.on('error', err => {
        settleOnce(() => reject(err));
      });
      child.on('close', code => {
        buf += stdoutDecoder.end();
        if (buf.trim()) handleLine(buf);
        stderrBuf = (stderrBuf + stderrDecoder.end()).slice(-1200);
        settleOnce(() => {
          if (jobCtx.cancelled || code === 130) {
            return reject(Object.assign(Error('已取消（已完成中间缓存已保留，可断点续跑）'), { cancelled: true }));
          }
          if (code !== 0 || !donePayload) {
            return reject(Error(errMessage || stderrBuf.trim() || `CLI 退出码 ${code}`));
          }
          const verified = [];
          for (const out of donePayload.outputs || []) {
            const resolvedPath = resolveVerifiedOutputPath(out, opts.outDir, outName, opts.sizes);
            try {
              readCubeLut(resolvedPath);
              if (out.sha256) {
                const actualHash = sha256File(resolvedPath);
                if (actualHash !== out.sha256) throw Error('输出 .cube SHA-256 校验不一致');
              }
              verified.push({ ...out, path: resolvedPath });
            } catch (err) {
              return reject(Error(`生成的 .cube 校验失败（${path.basename(resolvedPath || '')}）：${err.message}`));
            }
          }
          resolve({
            outputs: verified,
            elapsedSeconds: donePayload.elapsed_s || 0,
            pairs: donePayload.pairs || pairs.length,
            udcMode: donePayload.udcMode || (parsed.hasUdc ? 'y601-add' : null),
          });
        });
      });
    });
  }

  function updateOverallProgress(presetStates, baseDone, baseTotal, startedAt) {
    if (!activeJob) return;
    const elapsed = (Date.now() - startedAt) / 1000;
    const baseWeight = baseTotal > 0 ? 0.2 : 0;
    const baseFrac = baseTotal > 0 ? baseDone / baseTotal : 1;
    const presetFracSum = presetStates.reduce((acc, ps) => acc + ps.percent / 100, 0);
    const overallFrac = baseWeight * baseFrac + (1 - baseWeight) * (presetFracSum / Math.max(1, presetStates.length));
    activeJob.overallPercent = Math.max(0, Math.min(99, Math.round(overallFrac * 100)));
    activeJob.elapsedSeconds = Number(elapsed.toFixed(1));
    if (overallFrac > 0.02 && overallFrac < 0.995) {
      activeJob.etaSeconds = Number(((elapsed / overallFrac) * (1 - overallFrac)).toFixed(1));
    } else {
      activeJob.etaSeconds = 0;
    }
    const activePreset = presetStates.find(ps => ps.status === 'rendering') || presetStates.find(ps => ps.status === 'fitting') || presetStates[0];
    if (activePreset) {
      activeJob.currentIndex = activePreset.index;
      activeJob.currentName = activePreset.fileName;
      activeJob.itemPercent = activePreset.percent;
    }
    activeJob.presetJobs = presetStates.map(ps => ({
      sha256: ps.item.sha256,
      fileName: ps.item.fileName,
      stage: ps.stage,
      done: ps.done,
      total: ps.total,
      cached: ps.cached,
      percent: ps.percent,
      status: ps.status,
      hasUdc: Boolean(ps.item.hasUdc),
      elapsedSeconds: Number(ps.elapsedSeconds.toFixed(1)),
      etaSeconds: Number(ps.etaSeconds.toFixed(1)),
      detail: ps.detail,
    }));
  }

  async function startJob(input = {}) {
    if (activeJob && activeJob.status === 'running') throw Error('当前已有 NP3 → LUT 转换任务运行中');
    const paths = resolvedPaths(input);
    const env = environment(paths);
    if (!renderOneImpl && !env.cliPresent) throw Error('未找到 np3_to_cube_cli.py');
    if (!renderOneImpl && !env.sdkReady) throw Error('官方 Nikon SDK（sdk-worker.exe）尚未就绪');
    if (!runFitImpl && !env.python.ok) throw Error('未检测到可用 Python 3 + numpy + Pillow 环境：' + (env.python.error || ''));
    const samples = collectSampleFiles(paths.sampleDir, paths.sampleCount);
    if (samples.length < 5) throw Error('请先选择至少包含 5 张 Z30 RAW（.NEF/.NRW）底图的样本目录');

    const requested = Array.isArray(input.items) ? input.items : [];
    const inspected = inspectPaths(requested.map(x => typeof x === 'string' ? x : x.path), { outDir: paths.outDir, sizes: paths.sizes });
    const allowForce = Boolean(input.force);
    const allowCurve = Boolean(input.allowCurve);
    const runnable = inspected.filter(item =>
      item.status === 'ready' ||
      item.status === 'risk' ||
      (allowForce && item.status === 'exists') ||
      (allowCurve && item.status === 'curve_pending')
    );
    if (!runnable.length) {
      throw Error(allowCurve ? '所选列表中没有可转换的 .NP3 文件' : '所选列表中没有可转换的纯静态 392 B .NP3 文件（含曲线文件需先在步骤 3 开启实验开关）');
    }

    const totalWorkers = normalizePositiveInt(input.totalWorkers ?? input.workers ?? paths.totalWorkers, 1, HARD_MAX_WORKERS, paths.hardware.recommendedTotalWorkers);
    const parallelPresets = normalizePositiveInt(input.parallelPresets ?? paths.parallelPresets, 1, HARD_MAX_PARALLEL_PRESETS, paths.hardware.recommendedParallelPresets);
    const maxConcurrentFits = Math.max(1, Math.min(2, Math.floor(paths.hardware.logicalCores / 4)));
    const resume = input.resume !== false && !allowForce;
    const autoImportInstant = input.autoImportInstant !== false;
    const autoExportPhonePack = Boolean(input.autoExportPhonePack);
    const phonePackSize = Number(input.phonePackSize) === 65 ? 65 : 33;
    pendingLowRes = [];

    const batchId = crypto.randomUUID();
    const jobCtx = { id: batchId, cancelled: false, procs: new Set() };
    const batchDirName = makeBatchDirName();
    let batchDir = path.join(paths.outDir, batchDirName);
    let suffix = 2;
    while (fs.existsSync(batchDir)) {
      batchDir = path.join(paths.outDir, `${batchDirName}_${suffix++}`);
    }
    fs.mkdirSync(batchDir, { recursive: true });
    const usedNames = new Set();
    const resolveUniqueBase = fileName => {
      const raw = sanitizeCubeBaseName(fileName);
      let candidate = raw;
      let idx = 2;
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${raw}_${idx++}`;
      }
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };

    const baseCacheDir = path.join(paths.cacheDir, 'base_u16');
    const tmpRoot = path.join(paths.cacheDir, '_tmp');
    const paramsDir = path.join(paths.cacheDir, '_params');
    fs.mkdirSync(baseCacheDir, { recursive: true });
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.mkdirSync(paramsDir, { recursive: true });

    const sdkWorker = path.join(paths.sdkRoot, 'Bin', 'x64', 'Release', 'sdk-worker.exe');
    const renderOne = renderOneImpl || defaultRenderOne;
    const runFitOnly = runFitImpl || defaultRunFitOnly;
    const startedAt = Date.now();

    const presetStates = runnable.map((item, index) => {
      const parsed = readNp3(item.path);
      const slug = `${sanitizeOutBaseName(item.fileName).slice(0, 32)}_${parsed.sha256.slice(0, 8)}`;
      const filterCacheDir = path.join(paths.cacheDir, 'filters_u16', slug);
      fs.mkdirSync(filterCacheDir, { recursive: true });
      const paramsFile = path.join(paramsDir, `${parsed.sha256.slice(0, 12)}.txt`);
      fs.writeFileSync(paramsFile, encodeParameters(parsed), 'utf8');
      return {
        index,
        item,
        parsed,
        slug,
        outName: resolveUniqueBase(item.fileName),
        filterCacheDir,
        paramsFile,
        tasks: samples.map(nefPath => {
          const sampleKey = makeSampleKey(nefPath);
          return {
            nefPath,
            sampleKey,
            baseNpy: path.join(baseCacheDir, `${sampleKey}__default.npy`),
            dstNpy: path.join(filterCacheDir, `${sampleKey}.npy`),
          };
        }),
        okKeys: new Set(),
        firstError: '',
        nextTaskIdx: 0,
        done: 0,
        cached: 0,
        fresh: 0,
        failed: 0,
        total: samples.length,
        stage: 'queued',
        status: 'queued',
        percent: 0,
        startedAt: 0,
        elapsedSeconds: 0,
        etaSeconds: 0,
        detail: '等待全局槽位…',
      };
    });

    currentJobCtx = jobCtx;
    activeJob = {
      id: batchId,
      batchDir,
      status: 'running',
      startedAt,
      total: runnable.length,
      currentIndex: 0,
      currentName: runnable[0].fileName,
      stage: 'base',
      itemPercent: 0,
      overallPercent: 0,
      elapsedSeconds: 0,
      etaSeconds: 0,
      totalWorkers,
      parallelPresets,
      allowCurve,
      autoImportInstant,
      autoExportPhonePack,
      phonePackSize,
      pendingLowRes: [],
      phonePackResult: null,
      activeWorkerCount: 0,
      activeFitCount: 0,
      detail: `全局槽位 ${totalWorkers} 路 · 并行配方 ${parallelPresets} 款 · 输出：${batchDir}`,
      presetJobs: presetStates.map(ps => ({
        sha256: ps.item.sha256,
        fileName: ps.item.fileName,
        stage: ps.stage,
        done: 0,
        total: ps.total,
        cached: 0,
        percent: 0,
        status: ps.status,
        hasUdc: Boolean(ps.item.hasUdc),
        elapsedSeconds: 0,
        etaSeconds: 0,
        detail: ps.detail,
      })),
      completed: [],
      errors: [],
    };
    onBusyChange?.(true);
    emitUpdate(true);

    (async () => {
      try {
        // Phase A: Render shared base_u16 ONCE globally using up to totalWorkers slots
        let baseDone = 0;
        let baseCached = 0;
        let baseFailed = 0;
        let firstBaseError = '';
        let baseIdx = 0;
        const baseOkKeys = new Set();
        const baseTotal = samples.length;
        activeJob.stage = 'base';
        activeJob.detail = `阶段 A：渲染共享基底底图 0/${baseTotal}（${totalWorkers} 路全局池）`;
        emitUpdate(true);

        const basePromises = [];
        const baseWorkers = Math.min(totalWorkers, baseTotal);
        for (let w = 0; w < baseWorkers; w++) {
          basePromises.push((async () => {
            while (!jobCtx.cancelled) {
              const idx = baseIdx++;
              if (idx >= baseTotal) break;
              const nefPath = samples[idx];
              const sampleKey = makeSampleKey(nefPath);
              const dstNpy = path.join(baseCacheDir, `${sampleKey}__default.npy`);
              activeJob.activeWorkerCount++;
              let res;
              try {
                res = await renderOne({
                  sdkRoot: paths.sdkRoot,
                  sdkWorker,
                  tmpRoot,
                  nefPath,
                  slug: 'base',
                  paramArg: 'default',
                  dstNpy,
                  resume,
                  jobCtx,
                });
              } catch (err) {
                res = { ok: false, elapsed: 0, note: `FAIL: ${formatError(err)}` };
              } finally {
                activeJob.activeWorkerCount = Math.max(0, activeJob.activeWorkerCount - 1);
              }
              baseDone++;
              if (res?.ok) {
                baseOkKeys.add(sampleKey);
                if (res.note === 'cached') {
                  baseCached++;
                  const nowDate = new Date();
                  touchFileQuiet(dstNpy, nowDate);
                  touchFileQuiet(dstNpy.replace(/\.npy$/i, '.json'), nowDate);
                }
              } else if (res?.note !== 'cancelled') {
                baseFailed++;
                if (!firstBaseError && res?.note) firstBaseError = res.note;
              }
              activeJob.detail = `阶段 A 基底底图 ${baseDone}/${baseTotal}（缓存 ${baseCached}${baseFailed ? ` · 失败 ${baseFailed}` : ''}）· ${path.basename(nefPath)}`;
              updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
              emitUpdate(false);
            }
          })());
        }
        await Promise.all(basePromises);

        const minPairs = Math.max(3, Math.floor(samples.length * 0.5));
        if (jobCtx.cancelled) {
          for (const ps of presetStates) {
            ps.status = 'cancelled';
            ps.stage = 'cancelled';
            ps.detail = '已取消（已完成基底缓存已保留）';
          }
        } else if (baseOkKeys.size < minPairs) {
          const msg = `基底底图有效样本过少（${baseOkKeys.size}/${samples.length}，至少需要 ${minPairs} 张）` + (firstBaseError ? `：${firstBaseError}` : '');
          for (const ps of presetStates) {
            ps.status = 'failed';
            ps.stage = 'failed';
            ps.detail = msg;
            activeJob.errors.push({ fileName: ps.item.fileName, error: msg });
          }
        } else {
          // Phase B + Fit Pipeline: Single global sdk-worker slot pool (<= totalWorkers)
          activeJob.stage = 'pipeline';
          let nextQueueIdx = 0;
          const activeRenderPresets = [];
          const fitQueue = [];
          let activeFits = 0;
          let activeWorkers = 0;
          let rrCursor = 0;
          let allDoneResolve;
          const allDonePromise = new Promise(r => { allDoneResolve = r; });

          const fillRenderPresets = () => {
            while (!jobCtx.cancelled && activeRenderPresets.length < parallelPresets && nextQueueIdx < presetStates.length) {
              const ps = presetStates[nextQueueIdx++];
              ps.status = 'rendering';
              ps.stage = 'render';
              ps.startedAt = Date.now();
              ps.detail = `渲染目标配方 0/${ps.total}`;
              activeRenderPresets.push(ps);
            }
          };

          const checkAllFinished = () => {
            if (jobCtx.cancelled && activeWorkers === 0 && activeFits === 0) {
              for (const ps of presetStates) {
                if (!['done', 'failed', 'cancelled'].includes(ps.status)) {
                  ps.status = 'cancelled';
                  ps.stage = 'cancelled';
                  ps.detail = '已取消（已完成中间 .npy 缓存保留）';
                }
              }
            }
            const unfinished = presetStates.some(ps => !['done', 'failed', 'cancelled'].includes(ps.status));
            if (!unfinished) allDoneResolve();
          };

          const markPresetDoneOrFail = (ps, status, detail, errMsg) => {
            ps.status = status;
            ps.stage = status;
            ps.detail = detail;
            if (status === 'done') ps.percent = 100;
            if (ps.startedAt) ps.elapsedSeconds = (Date.now() - ps.startedAt) / 1000;
            ps.etaSeconds = 0;
            if (status === 'failed') activeJob.errors.push({ fileName: ps.item.fileName, error: errMsg || detail || '未知失败' });
            else if (errMsg) activeJob.errors.push({ fileName: ps.item.fileName, error: errMsg });
            updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
            emitUpdate(true);
            checkAllFinished();
          };

          const pumpFits = () => {
            while (!jobCtx.cancelled && activeFits < maxConcurrentFits && fitQueue.length > 0) {
              const ps = fitQueue.shift();
              activeFits++;
              activeJob.activeFitCount = activeFits;
              ps.status = 'fitting';
              ps.stage = 'fit';
              ps.percent = Math.max(ps.percent, 70);
              ps.detail = ps.item.hasUdc ? '正在拟合 3D LUT（含 Rec.601 Y 曲线）…' : '正在拟合 3D LUT…';
              updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
              emitUpdate(true);

              (async () => {
                try {
                  const res = await runFitOnly({
                    item: ps.item,
                    parsed: ps.parsed,
                    pairs: ps.validPairs,
                    baseCacheDir,
                    filterCacheDir: ps.filterCacheDir,
                    slug: ps.slug,
                    outName: ps.outName,
                    opts: {
                      outDir: batchDir,
                      cacheDir: paths.cacheDir,
                      sizes: paths.sizes,
                      lambdaVal: 1.0,
                      allowCurve,
                    },
                    jobCtx,
                    onProgress: ev => {
                      const rawPct = Number(ev.percent) || 65;
                      const mapped = Math.min(99, 70 + Math.round(((rawPct - 65) / 35) * 29));
                      ps.percent = Math.max(ps.percent, mapped);
                      ps.detail = ev.detail || ps.detail;
                      if (ps.startedAt) ps.elapsedSeconds = (Date.now() - ps.startedAt) / 1000;
                      updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
                      emitUpdate(false);
                    },
                  });
                  if (jobCtx.cancelled) {
                    markPresetDoneOrFail(ps, 'cancelled', '已取消（缓存已保留）');
                    return;
                  }
                  const high65 = res.outputs.find(o => o.size === 65);
                  const low33 = res.outputs.find(o => o.size === 33);
                  let registeredToInstant = false;
                  let registerError = '';
                  if (autoImportInstant && onLutReady) {
                    if (high65) {
                      try {
                        const reg = await onLutReady({ np3Sha256: ps.item.sha256, np3Name: ps.item.fileName, cubePath: high65.path, size: 65 });
                        if (reg === true || reg?.registered === true) {
                          registeredToInstant = true;
                        } else {
                          registerError = reg?.reason || '未启用同源 LUT 自动登记';
                        }
                      } catch (err) {
                        registerError = formatError(err, '同源 LUT 自动登记失败');
                      }
                    } else if (low33) {
                      // 仅含 33³ 轻量版：默认拒绝自动导入，批后统一提醒由用户决定。
                      pendingLowRes.push({
                        np3Sha256: ps.item.sha256,
                        np3Name: ps.item.fileName,
                        cubePath: low33.path,
                        size: 33,
                      });
                      activeJob.pendingLowRes = pendingLowRes.slice();
                      registerError = '仅 33³（默认未导入即刻 · 待批后确认）';
                    }
                  } else if (!autoImportInstant) {
                    registerError = '已关闭同步导入即刻';
                  }
                  const record = {
                    id: crypto.randomUUID(),
                    batchId,
                    batchDir,
                    fileName: ps.item.fileName,
                    label: ps.item.label,
                    sha256: ps.item.sha256,
                    shortSha: ps.item.shortSha,
                    sourcePath: ps.item.path,
                    status: ps.item.hasUdc ? 'curve_done' : (ps.item.status === 'risk' ? 'risk_done' : 'done'),
                    hasUdc: Boolean(ps.item.hasUdc),
                    udcMode: ps.item.hasUdc ? (res.udcMode || 'y601-add') : null,
                    curveCalibrated: ps.item.hasUdc ? 'nx04-de0.51' : null,
                    riskNote: ps.item.status === 'risk' ? ps.item.reason : (ps.item.hasUdc ? '实验性 Rec.601 Y 曲线烘焙（NX 04 样组 ΔE=0.51）' : ''),
                    outputs: res.outputs,
                    registeredToInstant,
                    registerError,
                    pairs: res.pairs,
                    failedCount: ps.failed,
                    elapsedSeconds: ps.startedAt ? Number(((Date.now() - ps.startedAt) / 1000).toFixed(1)) : (res.elapsedSeconds || 0),
                    createdAt: Date.now(),
                  };
                  history.unshift(record);
                  saveHistory();
                  activeJob.completed.push(record);
                  markPresetDoneOrFail(ps, 'done', `已完成 · ${res.outputs.map(o => o.size + '³').join('/')}`);
                } catch (err) {
                  if (err?.cancelled || jobCtx.cancelled) {
                    markPresetDoneOrFail(ps, 'cancelled', '已取消（缓存已保留）');
                  } else {
                    const errMsg = formatError(err, '拟合失败');
                    markPresetDoneOrFail(ps, 'failed', `拟合失败：${errMsg}`, errMsg);
                  }
                } finally {
                  activeFits--;
                  activeJob.activeFitCount = activeFits;
                  pumpFits();
                  checkAllFinished();
                }
              })().catch(() => {});
            }
          };

          const pickNextTask = () => {
            if (!activeRenderPresets.length) return null;
            for (let attempts = 0; attempts < activeRenderPresets.length; attempts++) {
              const idx = rrCursor % activeRenderPresets.length;
              const ps = activeRenderPresets[idx];
              if (ps.nextTaskIdx < ps.tasks.length) {
                rrCursor = (idx + 1) % activeRenderPresets.length;
                const task = ps.tasks[ps.nextTaskIdx++];
                return { ps, task };
              }
              rrCursor = (idx + 1) % activeRenderPresets.length;
            }
            return null;
          };

          const maybeCompletePresetRender = ps => {
            if (ps.done < ps.total) return;
            const pos = activeRenderPresets.indexOf(ps);
            if (pos >= 0) activeRenderPresets.splice(pos, 1);
            if (jobCtx.cancelled) {
              markPresetDoneOrFail(ps, 'cancelled', '已取消（缓存已保留）');
              return;
            }
            // P0-A: Build exact per-batch manifest using FULL sample identity keys (incl. extension + path hash)
            ps.validPairs = ps.tasks
              .filter(t => baseOkKeys.has(t.sampleKey) && ps.okKeys.has(t.sampleKey))
              .map(t => ({ base: t.baseNpy, filter: t.dstNpy, nef: path.basename(t.nefPath) }));
            if (ps.validPairs.length < minPairs) {
              const reason = ps.firstError || firstBaseError;
              const msg = `有效显影样本对过少（${ps.validPairs.length}/${samples.length}）` + (reason ? `：${reason}` : '');
              markPresetDoneOrFail(ps, 'failed', msg, msg);
            } else {
              ps.status = 'fit_queued';
              ps.stage = 'fit';
              ps.percent = 70;
              ps.detail = `渲染完成（${ps.validPairs.length} 对），等待拟合导出…`;
              fitQueue.push(ps);
              pumpFits();
            }
            fillRenderPresets();
            pumpWorkers();
          };

          const pumpWorkers = () => {
            fillRenderPresets();
            while (!jobCtx.cancelled && activeWorkers < totalWorkers) {
              const picked = pickNextTask();
              if (!picked) break;
              const { ps, task } = picked;
              activeWorkers++;
              activeJob.activeWorkerCount = activeWorkers;
              (async () => {
                let res;
                try {
                  res = await renderOne({
                    sdkRoot: paths.sdkRoot,
                    sdkWorker,
                    tmpRoot,
                    nefPath: task.nefPath,
                    slug: ps.slug,
                    paramArg: ps.paramsFile,
                    dstNpy: task.dstNpy,
                    resume,
                    jobCtx,
                  });
                } catch (err) {
                  res = { ok: false, elapsed: 0, note: `FAIL: ${formatError(err)}` };
                } finally {
                  activeWorkers--;
                  activeJob.activeWorkerCount = activeWorkers;
                  ps.done++;
                  if (res?.ok) {
                    ps.okKeys.add(task.sampleKey);
                    if (res.note === 'cached') {
                      ps.cached++;
                      const nowDate = new Date();
                      touchFileQuiet(task.dstNpy, nowDate);
                      touchFileQuiet(task.dstNpy.replace(/\.npy$/i, '.json'), nowDate);
                    }
                    else ps.fresh++;
                  } else if (res?.note !== 'cancelled') {
                    ps.failed++;
                    if (!ps.firstError && res?.note) ps.firstError = res.note;
                  }
                  if (ps.startedAt) ps.elapsedSeconds = (Date.now() - ps.startedAt) / 1000;
                  ps.percent = Math.round((ps.done / Math.max(1, ps.total)) * 70);
                  if (ps.fresh > 0 && ps.done < ps.total) {
                    ps.etaSeconds = (ps.elapsedSeconds / ps.fresh) * (ps.total - ps.done);
                  } else {
                    ps.etaSeconds = 0;
                  }
                  ps.detail = `渲染目标配方 ${ps.done}/${ps.total}（缓存 ${ps.cached}${ps.failed ? ` · 失败 ${ps.failed}` : ''}）· ${path.basename(task.nefPath)}`;
                  activeJob.detail = `全局活跃 ${activeWorkers}/${totalWorkers} 路 · 拟合 ${activeFits} 路 · ${ps.item.fileName} ${ps.done}/${ps.total}`;
                  updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
                  emitUpdate(false);
                  if (!jobCtx.cancelled) {
                    maybeCompletePresetRender(ps);
                    pumpWorkers();
                  }
                  checkAllFinished();
                }
              })().catch(() => {});
            }
          };

          fillRenderPresets();
          pumpWorkers();
          checkAllFinished();
          await allDonePromise;
        }

        updateOverallProgress(presetStates, baseDone, baseTotal, startedAt);
        activeJob.activeWorkerCount = 0;
        activeJob.activeFitCount = 0;
        activeJob.status = jobCtx.cancelled ? 'cancelled' : (activeJob.errors.length && !activeJob.completed.length ? 'failed' : 'done');
        activeJob.overallPercent = jobCtx.cancelled ? activeJob.overallPercent : 100;
        activeJob.elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
        activeJob.etaSeconds = 0;
        activeJob.detail = jobCtx.cancelled
          ? '已取消（已完成中间 .npy 缓存保留，下次可断点续跑）'
          : `完成 ${activeJob.completed.length}/${runnable.length} 款` + (activeJob.errors.length ? `，失败 ${activeJob.errors.length} 款` : '');
        if (!jobCtx.cancelled && activeJob.completed.length > 0 && autoExportPhonePack && onBatchComplete) {
          try {
            activeJob.phonePackResult = await onBatchComplete({
              batchId,
              batchDir,
              phonePackSize,
              completed: activeJob.completed.slice(),
            });
            if (activeJob.phonePackResult?.outputPath) {
              activeJob.detail += ` · 已生成手机批量包 ${path.basename(activeJob.phonePackResult.outputPath)}`;
            }
          } catch (packErr) {
            activeJob.errors.push({ fileName: '手机批量包导出', error: formatError(packErr, '导出 .zip 失败') });
          }
        }
        if (!jobCtx.cancelled && pendingLowRes.length > 0) {
          activeJob.pendingLowRes = pendingLowRes.slice();
          activeJob.detail += ` · 发现 ${pendingLowRes.length} 款仅 33³（默认拒绝导入即刻）`;
        }
        activeJob.finishedAt = Date.now();
      } catch (err) {
        if (activeJob) {
          activeJob.activeWorkerCount = 0;
          activeJob.activeFitCount = 0;
          activeJob.status = jobCtx.cancelled ? 'cancelled' : 'failed';
          const errMsg = formatError(err, '流水线调度异常');
          activeJob.errors.push({ fileName: '流水线调度', error: errMsg });
          activeJob.detail = `任务异常终止：${errMsg}`;
          activeJob.finishedAt = Date.now();
        }
      } finally {
        if (currentJobCtx === jobCtx) currentJobCtx = null;
        onBusyChange?.(false);
        try { emitUpdate(true); } catch {}
      }
    })();

    return snapshot();
  }

  function cancelJob() {
    if (!activeJob || activeJob.status !== 'running' || !currentJobCtx) return { cancelled: false };
    const ctx = currentJobCtx;
    ctx.cancelled = true;
    activeJob.detail = '正在取消当前批次活跃进程，保留已完成缓存…';
    killBatchProcs(ctx.procs);
    emitUpdate(true);
    return { cancelled: true };
  }

  function isKnownOutputFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return false;
    try {
      const target = path.resolve(filePath);
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) return false;
      const realTarget = fs.existsSync(target) ? fs.realpathSync(target) : target;
      const outRootRaw = path.resolve(resolvedPaths().outDir);
      if (fs.existsSync(outRootRaw) && !fs.lstatSync(outRootRaw).isSymbolicLink()) {
        const realOutRoot = fs.realpathSync(outRootRaw);
        const rel = path.relative(realOutRoot, realTarget);
        if (rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) return true;
      }
      for (const rec of history) {
        if (rec.batchDir) {
          const bReal = fs.existsSync(rec.batchDir) && !fs.lstatSync(rec.batchDir).isSymbolicLink() ? fs.realpathSync(rec.batchDir) : null;
          if (bReal && bReal.toLowerCase() === realTarget.toLowerCase()) return true;
        }
        if (Array.isArray(rec.outputs) && rec.outputs.some(o => {
          if (!o?.path || !fs.existsSync(o.path) || fs.lstatSync(o.path).isSymbolicLink()) return false;
          return fs.realpathSync(o.path).toLowerCase() === realTarget.toLowerCase();
        })) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function removeHistory(id) {
    const before = history.length;
    history = history.filter(r => r.id !== id);
    if (history.length !== before) saveHistory();
    return snapshot();
  }

  async function confirmLowRes(shas) {
    if (!pendingLowRes.length) return { imported: 0, snapshot: snapshot() };
    const allowAll = !Array.isArray(shas) || !shas.length;
    const wanted = new Set((shas || []).map(x => String(x || '').toLowerCase()));
    let imported = 0;
    const errors = [];
    for (const item of pendingLowRes) {
      if (!allowAll && !wanted.has(String(item.np3Sha256).toLowerCase())) continue;
      if (!onLutReady) continue;
      try {
        const reg = await onLutReady(item);
        if (reg === true || reg?.registered === true) {
          imported++;
          for (const rec of history) {
            if (rec.sha256 === item.np3Sha256) {
              rec.registeredToInstant = true;
              rec.registerError = '';
            }
          }
        }
      } catch (err) {
        errors.push(`${item.np3Name}: ${formatError(err, '导入失败')}`);
      }
    }
    if (imported > 0) saveHistory();
    pendingLowRes = [];
    if (activeJob) activeJob.pendingLowRes = [];
    emitUpdate(true);
    return { imported, errors, snapshot: snapshot() };
  }

  function dismissLowRes() {
    pendingLowRes = [];
    if (activeJob) activeJob.pendingLowRes = [];
    emitUpdate(true);
    return snapshot();
  }

  function cleanExpiredCache({ maxAgeMs = DEFAULT_CACHE_TTL_MS, partMaxAgeMs = 24 * 60 * 60 * 1000, now = Date.now(), cacheDir } = {}) {
    const p = resolvedPaths(cacheDir ? { cacheDir } : {});
    const targetCacheDir = path.resolve(p.cacheDir);
    if (activeJob && activeJob.status === 'running') {
      return { skippedBusy: true, deletedFiles: 0, freedBytes: 0, remainingFiles: 0, skippedSymlinks: 0, cacheDir: targetCacheDir };
    }
    const rawAge = Number(maxAgeMs);
    const ttlMs = Number.isFinite(rawAge) && rawAge >= 0 ? rawAge : DEFAULT_CACHE_TTL_MS;
    const cutoffMs = Number(now) - ttlMs;
    const partCutoffMs = Number(now) - Math.max(0, Number.isFinite(Number(partMaxAgeMs)) ? Number(partMaxAgeMs) : 24 * 60 * 60 * 1000);
    const protectedExts = new Set(['.cube', '.np3', '.ncp']);
    if (!targetCacheDir || path.parse(targetCacheDir).root === targetCacheDir) {
      throw Error('缓存目录路径无效，拒绝清理');
    }
    if (hasPathSegment(targetCacheDir, 'lut_exports')) {
      throw Error('拒绝清理包含 lut_exports 的目录');
    }
    const guardDirs = [p.outDir, defaultOutDir, p.sampleDir].filter(Boolean);
    for (const guard of guardDirs) {
      if (pathsOverlap(targetCacheDir, guard)) {
        throw Error('缓存目录与输出目录或样本目录重叠，拒绝清理');
      }
    }
    if (!fs.existsSync(targetCacheDir)) {
      return { skippedBusy: false, deletedFiles: 0, freedBytes: 0, remainingFiles: 0, skippedSymlinks: 0, cacheDir: targetCacheDir };
    }
    const rootStat = fs.lstatSync(targetCacheDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw Error('拒绝清理符号链接或非目录缓存路径');
    }
    const realCacheDir = fs.realpathSync(targetCacheDir);
    if (hasPathSegment(realCacheDir, 'lut_exports')) {
      throw Error('拒绝清理包含 lut_exports 的真实目录');
    }
    for (const guard of guardDirs) {
      let realGuard = path.resolve(guard);
      try { if (fs.existsSync(realGuard)) realGuard = fs.realpathSync(realGuard); } catch {}
      if (pathsOverlap(realCacheDir, realGuard)) {
        throw Error('缓存目录真实路径与输出目录或样本目录重叠，拒绝清理');
      }
    }

    let deletedFiles = 0;
    let freedBytes = 0;
    let remainingFiles = 0;
    let skippedSymlinks = 0;

    const walkClean = (dirPath, isWhitelistRoot) => {
      let entries = [];
      try { entries = fs.readdirSync(dirPath); } catch { return; }
      for (const name of entries) {
        const fullPath = path.join(dirPath, name);
        let st;
        try { st = fs.lstatSync(fullPath); } catch { continue; }
        if (st.isSymbolicLink()) {
          skippedSymlinks++;
          continue;
        }
        if (st.isDirectory()) {
          walkClean(fullPath, false);
          continue;
        }
        if (!st.isFile()) continue;
        const ext = path.extname(name).toLowerCase();
        if (protectedExts.has(ext)) {
          remainingFiles++;
          continue;
        }
        const isTempPart = ext === '.part' || ext === '.tmp';
        const lastUsedMs = Math.max(Number(st.atimeMs) || 0, Number(st.mtimeMs) || 0);
        if (lastUsedMs < (isTempPart ? Math.max(cutoffMs, partCutoffMs) : cutoffMs)) {
          try {
            fs.unlinkSync(fullPath);
            deletedFiles++;
            freedBytes += Number(st.size) || 0;
          } catch {
            remainingFiles++;
          }
        } else {
          remainingFiles++;
        }
      }
      if (!isWhitelistRoot) {
        try {
          if (fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
        } catch {}
      }
    };

    for (const sub of CACHE_CLEAN_SUBDIRS) {
      const subPath = path.join(realCacheDir, sub);
      if (!fs.existsSync(subPath)) continue;
      let subStat;
      try { subStat = fs.lstatSync(subPath); } catch { continue; }
      if (subStat.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (!subStat.isDirectory()) continue;
      walkClean(subPath, true);
    }

    return { skippedBusy: false, deletedFiles, freedBytes, remainingFiles, skippedSymlinks, cacheDir: targetCacheDir };
  }

  return {
    defaultOutDir,
    defaultCacheDir,
    hardwareProfile,
    environment,
    inspectPaths,
    snapshot,
    startJob,
    cancelJob,
    isKnownOutputFile,
    removeHistory,
    confirmLowRes,
    dismissLowRes,
    cleanExpiredCache,
    probePython,
  };
}

module.exports = {
  createNp3LutConverter,
  DEFAULT_CACHE_TTL_MS,
  sanitizeOutBaseName,
  sanitizeCubeBaseName,
  makeBatchDirName,
  collectNp3Candidates,
  computeHardwareProfile,
  writeNpyU16,
  verifyNpyU16File,
  downsampleArea4x4U16,
  roundHalfToEven,
  isValidCachedRender,
  checkSdkArgLengths,
  makeSampleKey,
  resolveVerifiedOutputPath,
};
