'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readCubeLut } = require('./np3.cjs');

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function lruSet(map, key, val, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function createSdkLutRuntime({ runtimeDir, cacheDir, maxMemoryEntries = 16 } = {}) {
  const builtInEntries = new Map(); // np3Sha256 -> entry
  const userEntries = new Map();    // np3Sha256 -> entry
  const lutMemCache = new Map();    // key -> Uint16Array
  let revision = 0;

  const resolvedRuntime = runtimeDir && fs.existsSync(path.join(runtimeDir, 'manifest.json')) ? runtimeDir : null;
  let version = 'unavailable';

  if (resolvedRuntime) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(resolvedRuntime, 'manifest.json'), 'utf8'));
      version = manifest.version || '1.0.0-sdklut65';
      for (const e of manifest.entries || []) {
        if (!e?.np3Sha256 || !e?.file || ![33, 65].includes(e.size)) continue;
        const filePath = path.join(resolvedRuntime, 'luts', e.file);
        if (!fs.existsSync(filePath)) continue;
        builtInEntries.set(String(e.np3Sha256).toLowerCase(), {
          ...e,
          np3Sha256: String(e.np3Sha256).toLowerCase(),
          fullPath: filePath,
          origin: 'builtin',
        });
      }
    } catch {
      version = 'corrupt';
    }
  }

  const userDir = cacheDir || '';
  const userIndexPath = userDir ? path.join(userDir, 'index.json') : '';
  const userLutsDir = userDir ? path.join(userDir, 'luts') : '';

  function loadUserIndex() {
    userEntries.clear();
    if (!userIndexPath || !fs.existsSync(userIndexPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(userIndexPath, 'utf8'));
      for (const e of data?.entries || []) {
        if (!e?.np3Sha256 || !e?.file || ![33, 65].includes(e.size)) continue;
        const filePath = path.join(userLutsDir, e.file);
        if (!fs.existsSync(filePath)) continue;
        userEntries.set(String(e.np3Sha256).toLowerCase(), {
          ...e,
          np3Sha256: String(e.np3Sha256).toLowerCase(),
          fullPath: filePath,
          origin: 'user',
        });
      }
    } catch {
      // 忽略损坏用户索引
    }
  }

  function saveUserIndex() {
    if (!userIndexPath) return;
    fs.mkdirSync(userLutsDir, { recursive: true });
    const entries = [...userEntries.values()].map(({ fullPath: _, origin: __, ...rest }) => rest);
    const tmp = userIndexPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), 'utf8');
    fs.renameSync(tmp, userIndexPath);
  }

  loadUserIndex();

  function lookupBySha256(np3Sha256, opts = {}) {
    if (!np3Sha256) return null;
    const key = String(np3Sha256).toLowerCase();
    const candidates = [userEntries.get(key), builtInEntries.get(key)].filter(Boolean);
    if (!candidates.length) return null;
    if (opts?.preferHighestSize) {
      // 严格按最高规格优先：65³ > 33³；同规格下用户自建优先于内置
      candidates.sort((a, b) => (b.size - a.size) || ((a.origin === 'user' ? 0 : 1) - (b.origin === 'user' ? 0 : 1)));
      return candidates[0];
    }
    // 默认保持 T084 契约：用户显式注册/覆盖的同源 LUT 优先于内置旧表
    return candidates[0];
  }

  function loadTable(entry) {
    const cacheKey = `${entry.origin}:${entry.np3Sha256}:${entry.size}:${entry.sha256 || ''}`;
    if (lutMemCache.has(cacheKey)) {
      const hit = lutMemCache.get(cacheKey);
      lutMemCache.delete(cacheKey);
      lutMemCache.set(cacheKey, hit);
      return hit;
    }
    const buf = fs.readFileSync(entry.fullPath);
    const expected = entry.size * entry.size * entry.size * 3 * 2;
    if (buf.length !== expected) throw Error(`同源 LUT 二进制尺寸异常：${buf.length} !== ${expected}`);
    if (entry.sha256 && sha256Buf(buf) !== entry.sha256) throw Error('同源 LUT 二进制 SHA-256 校验失败');
    const aligned = new Uint16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    lruSet(lutMemCache, cacheKey, aligned, maxMemoryEntries);
    return aligned;
  }

  function renderBgra8(bgra, width, height, entry) {
    const t0 = performance.now();
    const lut = loadTable(entry);
    const n = entry.size;
    const n1 = n - 1;
    const n2 = n - 2;
    const strideG = n * 3;
    const strideB = n * n * 3;
    const scaleIn = n1 / 255.0;
    const scaleOut = 255.0 / 65535.0;
    const out = Buffer.allocUnsafe(width * height * 4);
    const pxCount = width * height;

    for (let p = 0; p < pxCount; p++) {
      const off = p * 4;
      const bIn = bgra[off];
      const gIn = bgra[off + 1];
      const rIn = bgra[off + 2];

      const vr = rIn * scaleIn;
      const vg = gIn * scaleIn;
      const vb = bIn * scaleIn;
      const ir = vr >= n1 ? n2 : vr | 0;
      const ig = vg >= n1 ? n2 : vg | 0;
      const ib = vb >= n1 ? n2 : vb | 0;
      const fr = vr - ir;
      const fg = vg - ig;
      const fb = vb - ib;
      const ifr = 1.0 - fr;
      const ifg = 1.0 - fg;
      const ifb = 1.0 - fb;

      const idx000 = ib * strideB + ig * strideG + ir * 3;
      const idx001 = idx000 + 3;
      const idx010 = idx000 + strideG;
      const idx011 = idx010 + 3;
      const idx100 = idx000 + strideB;
      const idx101 = idx100 + 3;
      const idx110 = idx100 + strideG;
      const idx111 = idx110 + 3;

      const w000 = ifb * ifg * ifr;
      const w001 = ifb * ifg * fr;
      const w010 = ifb * fg * ifr;
      const w011 = ifb * fg * fr;
      const w100 = fb * ifg * ifr;
      const w101 = fb * ifg * fr;
      const w110 = fb * fg * ifr;
      const w111 = fb * fg * fr;

      const rOut = (lut[idx000] * w000 + lut[idx001] * w001 + lut[idx010] * w010 + lut[idx011] * w011 + lut[idx100] * w100 + lut[idx101] * w101 + lut[idx110] * w110 + lut[idx111] * w111) * scaleOut;
      const gOut = (lut[idx000 + 1] * w000 + lut[idx001 + 1] * w001 + lut[idx010 + 1] * w010 + lut[idx011 + 1] * w011 + lut[idx100 + 1] * w100 + lut[idx101 + 1] * w101 + lut[idx110 + 1] * w110 + lut[idx111 + 1] * w111) * scaleOut;
      const bOut = (lut[idx000 + 2] * w000 + lut[idx001 + 2] * w001 + lut[idx010 + 2] * w010 + lut[idx011 + 2] * w011 + lut[idx100 + 2] * w100 + lut[idx101 + 2] * w101 + lut[idx110 + 2] * w110 + lut[idx111 + 2] * w111) * scaleOut;

      out[off] = bOut <= 0 ? 0 : bOut >= 255 ? 255 : (bOut + 0.5) | 0;
      out[off + 1] = gOut <= 0 ? 0 : gOut >= 255 ? 255 : (gOut + 0.5) | 0;
      out[off + 2] = rOut <= 0 ? 0 : rOut >= 255 ? 255 : (rOut + 0.5) | 0;
      out[off + 3] = bgra[off + 3];
    }
    return {
      bgra: out,
      size: n,
      origin: entry.origin,
      source: entry.source || 'sdk-lut',
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  function renderRgb16(bgra, width, height, entry) {
    const t0 = performance.now();
    const lut = loadTable(entry);
    const n = entry.size;
    const n1 = n - 1;
    const n2 = n - 2;
    const strideG = n * 3;
    const strideB = n * n * 3;
    const scaleIn = n1 / 255.0;
    const out = Buffer.allocUnsafe(width * height * 6);
    const pxCount = width * height;

    for (let p = 0; p < pxCount; p++) {
      const off = p * 4;
      const dst = p * 6;
      const vr = bgra[off + 2] * scaleIn;
      const vg = bgra[off + 1] * scaleIn;
      const vb = bgra[off] * scaleIn;
      const ir = vr >= n1 ? n2 : vr | 0;
      const ig = vg >= n1 ? n2 : vg | 0;
      const ib = vb >= n1 ? n2 : vb | 0;
      const fr = vr - ir;
      const fg = vg - ig;
      const fb = vb - ib;
      const ifr = 1.0 - fr;
      const ifg = 1.0 - fg;
      const ifb = 1.0 - fb;

      const idx000 = ib * strideB + ig * strideG + ir * 3;
      const idx001 = idx000 + 3;
      const idx010 = idx000 + strideG;
      const idx011 = idx010 + 3;
      const idx100 = idx000 + strideB;
      const idx101 = idx100 + 3;
      const idx110 = idx100 + strideG;
      const idx111 = idx110 + 3;

      const w000 = ifb * ifg * ifr;
      const w001 = ifb * ifg * fr;
      const w010 = ifb * fg * ifr;
      const w011 = ifb * fg * fr;
      const w100 = fb * ifg * ifr;
      const w101 = fb * ifg * fr;
      const w110 = fb * fg * ifr;
      const w111 = fb * fg * fr;

      const r16 = lut[idx000] * w000 + lut[idx001] * w001 + lut[idx010] * w010 + lut[idx011] * w011 + lut[idx100] * w100 + lut[idx101] * w101 + lut[idx110] * w110 + lut[idx111] * w111;
      const g16 = lut[idx000 + 1] * w000 + lut[idx001 + 1] * w001 + lut[idx010 + 1] * w010 + lut[idx011 + 1] * w011 + lut[idx100 + 1] * w100 + lut[idx101 + 1] * w101 + lut[idx110 + 1] * w110 + lut[idx111 + 1] * w111;
      const b16 = lut[idx000 + 2] * w000 + lut[idx001 + 2] * w001 + lut[idx010 + 2] * w010 + lut[idx011 + 2] * w011 + lut[idx100 + 2] * w100 + lut[idx101 + 2] * w101 + lut[idx110 + 2] * w110 + lut[idx111 + 2] * w111;

      const ri = r16 <= 0 ? 0 : r16 >= 65535 ? 65535 : (r16 + 0.5) | 0;
      const gi = g16 <= 0 ? 0 : g16 >= 65535 ? 65535 : (g16 + 0.5) | 0;
      const bi = b16 <= 0 ? 0 : b16 >= 65535 ? 65535 : (b16 + 0.5) | 0;
      out[dst] = ri & 255;
      out[dst + 1] = ri >> 8;
      out[dst + 2] = gi & 255;
      out[dst + 3] = gi >> 8;
      out[dst + 4] = bi & 255;
      out[dst + 5] = bi >> 8;
    }
    return {
      rgb16: out,
      size: n,
      origin: entry.origin,
      source: entry.source || 'sdk-lut',
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  function registerCubeFile({ np3Sha256, np3Name, cubePath, size, deferSave = false }) {
    if (!userDir) throw Error('未配置用户同源 LUT 缓存目录');
    const shaKey = String(np3Sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(shaKey)) throw Error('NP3 SHA-256 指纹无效');
    const parsed = readCubeLut(cubePath);
    const n = parsed.size;
    if (![33, 65].includes(n)) throw Error(`仅支持登记 33³ 或 65³ 同源 LUT（当前 ${n}³）`);
    if (size && Number(size) !== n) throw Error('LUT 规格与文件头不一致');
    const dMin = parsed.domainMin || [0, 0, 0];
    const dMax = parsed.domainMax || [1, 1, 1];
    const isUnitDomain = dMin.every(v => Math.abs(v) <= 1e-6) && dMax.every(v => Math.abs(v - 1) <= 1e-6);
    if (!isUnitDomain) {
      throw Error(`仅支持标准 [0..1] 输入域的同源 LUT（当前 DOMAIN_MIN=${dMin.join(',')} / DOMAIN_MAX=${dMax.join(',')}）`);
    }
    // readCubeLut 返回 Float64Array data（[0..1]，R 最快轴），无损量化为 little-endian uint16
    if (!parsed?.data || parsed.data.length !== n * n * n * 3) throw Error('LUT 数据点数异常');
    const u16 = new Uint16Array(parsed.data.length);
    for (let i = 0; i < parsed.data.length; i++) {
      const v = parsed.data[i];
      u16[i] = v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
    }
    const buf = Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength);
    fs.mkdirSync(userLutsDir, { recursive: true });
    const fileName = `${shaKey.slice(0, 16)}_${n}.bin`;
    const dst = path.join(userLutsDir, fileName);
    const prev = userEntries.get(shaKey);
    const tmp = dst + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dst);
    const entry = {
      np3Sha256: shaKey,
      np3Name: String(np3Name || ''),
      label: String(np3Name || '').replace(/\.np3$/i, ''),
      size: n,
      file: fileName,
      bytes: buf.length,
      sha256: sha256Buf(buf),
      format: 'uint16le-rgb-r-fastest',
      source: 'user-converted-sdk-lut',
      updatedAt: Date.now(),
    };
    userEntries.set(shaKey, { ...entry, fullPath: dst, origin: 'user' });
    // 移除同 SHA 旧内存缓存，保证即刻刷新
    for (const k of [...lutMemCache.keys()]) {
      if (k.includes(`:${shaKey}:`)) lutMemCache.delete(k);
    }
    revision++;
    if (!deferSave) saveUserIndex();
    if (prev?.fullPath && prev.fullPath !== dst && fs.existsSync(prev.fullPath)) {
      try {
        const pst = fs.lstatSync(prev.fullPath);
        if (pst.isFile() && !pst.isSymbolicLink()) fs.unlinkSync(prev.fullPath);
      } catch {}
    }
    return entry;
  }

  function cleanOrphanFiles({ tempMaxAgeMs = 24 * 60 * 60 * 1000, orphanGraceMs = 60 * 60 * 1000, now = Date.now() } = {}) {
    let deletedFiles = 0;
    let freedBytes = 0;
    let skippedSymlinks = 0;
    const keptReferenced = userEntries.size;
    if (!userDir || !fs.existsSync(userDir)) {
      return { deletedFiles, freedBytes, skippedSymlinks, keptReferenced };
    }
    let rootStat;
    try { rootStat = fs.lstatSync(userDir); } catch { return { deletedFiles, freedBytes, skippedSymlinks, keptReferenced }; }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { deletedFiles, freedBytes, skippedSymlinks: 1, keptReferenced };
    }
    const cutoffTemp = now - Math.max(0, Number(tempMaxAgeMs) || 0);
    const cutoffOrphan = now - Math.max(0, Number(orphanGraceMs) || 0);
    const protectedExt = new Set(['.cube', '.np3', '.ncp']);
    const referencedFiles = new Set([...userEntries.values()].map(e => path.basename(String(e.file || '')).toLowerCase()));

    // Clean only stale .tmp/.part directly under userDir (never touch index.json or LUT formats)
    try {
      for (const name of fs.readdirSync(userDir)) {
        const lower = name.toLowerCase();
        if (lower === 'index.json' || lower === 'luts') continue;
        const full = path.join(userDir, name);
        let st;
        try { st = fs.lstatSync(full); } catch { continue; }
        if (st.isSymbolicLink()) { skippedSymlinks++; continue; }
        if (!st.isFile()) continue;
        const ext = path.extname(lower);
        if (protectedExt.has(ext)) continue;
        if ((ext === '.tmp' || ext === '.part') && Math.max(st.atimeMs || 0, st.mtimeMs || 0) < cutoffTemp) {
          try { fs.unlinkSync(full); deletedFiles++; freedBytes += Number(st.size) || 0; } catch {}
        }
      }
    } catch {}

    // Clean orphan .bin & stale .tmp/.part inside userLutsDir while strictly keeping all referenced .bin and any .cube/.np3
    if (userLutsDir && fs.existsSync(userLutsDir)) {
      let lutsStat;
      try { lutsStat = fs.lstatSync(userLutsDir); } catch { lutsStat = null; }
      if (lutsStat?.isSymbolicLink()) {
        skippedSymlinks++;
      } else if (lutsStat?.isDirectory()) {
        try {
          for (const name of fs.readdirSync(userLutsDir)) {
            const lower = name.toLowerCase();
            const full = path.join(userLutsDir, name);
            let st;
            try { st = fs.lstatSync(full); } catch { continue; }
            if (st.isSymbolicLink()) { skippedSymlinks++; continue; }
            if (!st.isFile()) continue;
            const ext = path.extname(lower);
            if (protectedExt.has(ext)) continue;
            if (referencedFiles.has(lower)) continue;
            const lastUsed = Math.max(Number(st.atimeMs) || 0, Number(st.mtimeMs) || 0);
            if ((ext === '.tmp' || ext === '.part') && lastUsed < cutoffTemp) {
              try { fs.unlinkSync(full); deletedFiles++; freedBytes += Number(st.size) || 0; } catch {}
            } else if (ext === '.bin' && lastUsed < cutoffOrphan) {
              try { fs.unlinkSync(full); deletedFiles++; freedBytes += Number(st.size) || 0; } catch {}
            }
          }
        } catch {}
      }
    }
    return { deletedFiles, freedBytes, skippedSymlinks, keptReferenced };
  }

  function listEntries() {
    const merged = new Map();
    for (const [k, e] of builtInEntries.entries()) {
      merged.set(k, {
        np3Sha256: e.np3Sha256,
        np3Name: e.np3Name || '',
        label: e.label || String(e.np3Name || '').replace(/\.np3$/i, ''),
        size: e.size,
        bytes: e.bytes || e.size * e.size * e.size * 6,
        sha256: e.sha256 || '',
        source: e.source || 'builtin',
        origin: 'builtin',
        avgDeltaE2000: typeof e.avgDeltaE2000 === 'number' ? e.avgDeltaE2000 : null,
      });
    }
    for (const [k, e] of userEntries.entries()) {
      merged.set(k, {
        np3Sha256: e.np3Sha256,
        np3Name: e.np3Name || '',
        label: e.label || String(e.np3Name || '').replace(/\.np3$/i, ''),
        size: e.size,
        bytes: e.bytes || e.size * e.size * e.size * 6,
        sha256: e.sha256 || '',
        source: e.source || 'user-converted-sdk-lut',
        origin: 'user',
        avgDeltaE2000: typeof e.avgDeltaE2000 === 'number' ? e.avgDeltaE2000 : null,
      });
    }
    return [...merged.values()];
  }

  function resolveEntryWithRaw(np3Sha256, preferredSize) {
    const key = String(np3Sha256 || '').toLowerCase();
    if (!key) return null;
    const candidates = [userEntries.get(key), builtInEntries.get(key)].filter(Boolean);
    if (!candidates.length) return null;
    candidates.sort((a, b) => (b.size - a.size) || ((a.origin === 'user' ? 0 : 1) - (b.origin === 'user' ? 0 : 1)));
    const chosen = (preferredSize && candidates.find(e => e.size === Number(preferredSize))) || candidates[0];
    const buf = fs.readFileSync(chosen.fullPath);
    const expected = chosen.size * chosen.size * chosen.size * 6;
    if (buf.length !== expected) throw Error(`同源 LUT 二进制尺寸异常：${buf.length} !== ${expected}`);
    if (chosen.sha256 && sha256Buf(buf) !== chosen.sha256) throw Error('同源 LUT 二进制 SHA-256 校验失败');
    return {
      np3Sha256: chosen.np3Sha256,
      np3Name: chosen.np3Name || '',
      label: chosen.label || String(chosen.np3Name || '').replace(/\.np3$/i, ''),
      size: chosen.size,
      source: chosen.source || chosen.origin,
      avgDeltaE2000: chosen.avgDeltaE2000,
      buffer: buf,
    };
  }

  function registerBinaryEntry({ np3Sha256, np3Name, label, size, buffer, source, avgDeltaE2000 }) {
    if (!userDir) throw Error('未配置用户同源 LUT 缓存目录');
    const shaKey = String(np3Sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(shaKey)) throw Error('NP3 SHA-256 指纹无效');
    const n = Number(size);
    if (n !== 33 && n !== 65) throw Error(`仅支持登记 33³ 或 65³ 同源 LUT（当前 ${n}³）`);
    const expected = n * n * n * 6;
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length !== expected) throw Error(`同源 LUT 二进制尺寸异常：${buf.length} !== ${expected}`);
    fs.mkdirSync(userLutsDir, { recursive: true });
    const fileName = `${shaKey.slice(0, 16)}_${n}.bin`;
    const dst = path.join(userLutsDir, fileName);
    const prev = userEntries.get(shaKey);
    const tmp = dst + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dst);
    const entry = {
      np3Sha256: shaKey,
      np3Name: String(np3Name || ''),
      label: String(label || String(np3Name || '').replace(/\.np3$/i, '')),
      size: n,
      file: fileName,
      bytes: buf.length,
      sha256: sha256Buf(buf),
      format: 'uint16le-rgb-r-fastest',
      source: String(source || 'imported-nflut-pack'),
      updatedAt: Date.now(),
    };
    if (typeof avgDeltaE2000 === 'number' && Number.isFinite(avgDeltaE2000)) {
      entry.avgDeltaE2000 = avgDeltaE2000;
    }
    userEntries.set(shaKey, { ...entry, fullPath: dst, origin: 'user' });
    for (const k of [...lutMemCache.keys()]) {
      if (k.includes(`:${shaKey}:`)) lutMemCache.delete(k);
    }
    revision++;
    saveUserIndex();
    if (prev?.fullPath && prev.fullPath !== dst && fs.existsSync(prev.fullPath)) {
      try { fs.unlinkSync(prev.fullPath); } catch {}
    }
    return { entry, replaced: Boolean(prev) };
  }

  function status() {
    const allShas = new Set([...builtInEntries.keys(), ...userEntries.keys()]);
    return {
      available: builtInEntries.size > 0 || userEntries.size > 0,
      version,
      revision,
      builtInCount: builtInEntries.size,
      userCount: userEntries.size,
      totalCount: allShas.size,
      runtimeDir: resolvedRuntime,
    };
  }

  return {
    version,
    lookupBySha256,
    renderBgra8,
    renderRgb16,
    registerCubeFile,
    registerBinaryEntry,
    saveUserIndex,
    cleanOrphanFiles,
    listEntries,
    resolveEntryWithRaw,
    status,
  };
}

module.exports = { createSdkLutRuntime };
