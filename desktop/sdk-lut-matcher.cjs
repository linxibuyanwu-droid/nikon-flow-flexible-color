'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MAX_CUBE_BYTES = 24 * 1024 * 1024;
const HEADER_PROBE_BYTES = 64 * 1024;

function sanitizeOutBaseName(fileName) {
  const stem = String(fileName || '').replace(/\.np3$/i, '');
  return stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').replace(/^\.+|[. ]+$/g, '');
}

function sanitizeCubeBaseName(fileName) {
  const stem = String(fileName || '').replace(/\.np3$/i, '');
  return stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+|[. ]+$/g, '').trim();
}

function stripCubeSizeSuffix(rawName) {
  let s = String(rawName || '').normalize('NFKC').trim();
  s = s.replace(/\.cube$/i, '').trim();
  s = s.replace(/\.np3$/i, '').trim();
  // 去掉工具生成的 _SDK_65 / _SDK_33 / " SDK 65" / _65 / _33 / -65 / -33 等规格后缀
  s = s.replace(/(?:[_\-\s]+sdk)?[_\-\s]+(?:65|33)$/i, '').trim();
  return s;
}

function normalizeLookupKey(rawName) {
  return stripCubeSizeSuffix(rawName)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function readCubeMetadata(cubePath) {
  if (!cubePath || typeof cubePath !== 'string') throw Error('无效的 .cube 路径');
  const st = fs.lstatSync(cubePath);
  if (st.isSymbolicLink() || !st.isFile()) throw Error('拒绝符号链接或非普通文件');
  if (st.size <= 0 || st.size > MAX_CUBE_BYTES) throw Error(`LUT 文件体积超限（最大 24 MiB）`);

  const fd = fs.openSync(cubePath, 'r');
  let head = '';
  try {
    const buf = Buffer.alloc(Math.min(st.size, HEADER_PROBE_BYTES));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    head = buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }

  let size = 0;
  let title = '';
  let np3Sha256 = '';
  let np3File = '';
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  const lines = head.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const mSha = line.match(/^#\s*NP3[_\-\s]?SHA256\s*[:=]\s*([a-f0-9]{64})\b/i);
      if (mSha) np3Sha256 = mSha[1].toLowerCase();
      const mFile = line.match(/^#\s*NP3[_\-\s]?FILE\s*[:=]\s*(.+)$/i);
      if (mFile) np3File = mFile[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }
    const mTitle = line.match(/^TITLE\s+(?:"([^"]*)"|(.+))$/i);
    if (mTitle) {
      title = (mTitle[1] ?? mTitle[2] ?? '').trim();
      continue;
    }
    const mSize = line.match(/^LUT_3D_SIZE\s+(\d+)$/i);
    if (mSize) {
      size = Number(mSize[1]);
      continue;
    }
    const mMin = line.match(/^DOMAIN_MIN\s+(\S+)\s+(\S+)\s+(\S+)$/i);
    if (mMin) {
      domainMin = [Number(mMin[1]), Number(mMin[2]), Number(mMin[3])];
      continue;
    }
    const mMax = line.match(/^DOMAIN_MAX\s+(\S+)\s+(\S+)\s+(\S+)$/i);
    if (mMax) {
      domainMax = [Number(mMax[1]), Number(mMax[2]), Number(mMax[3])];
      continue;
    }
    if (/^[+-]?\d/.test(line)) break;
  }

  if (![33, 65].includes(size)) {
    throw Error(`仅支持 33³ 或 65³ 同源 3D LUT（当前 ${size || '未知'}）`);
  }
  const isUnitDomain = domainMin.every(v => Number.isFinite(v) && Math.abs(v) <= 1e-6)
    && domainMax.every(v => Number.isFinite(v) && Math.abs(v - 1) <= 1e-6);
  if (!isUnitDomain) {
    throw Error(`仅支持标准 [0..1] 输入域的 3D LUT（当前 DOMAIN_MIN=${domainMin.join(',')} / DOMAIN_MAX=${domainMax.join(',')}）`);
  }
  return {
    cubePath,
    fileName: path.basename(cubePath),
    bytes: st.size,
    size,
    title,
    np3Sha256,
    np3File,
    domainMin,
    domainMax,
  };
}

function buildNp3Index(np3Items) {
  const valid = (Array.isArray(np3Items) ? np3Items : []).filter(
    item => item && item.kind === 'filter' && item.presetType !== 'cube' && /^[a-f0-9]{64}$/i.test(String(item.sha256 || ''))
  );
  const bySha = new Map();
  const byExact = new Map();
  const byNorm = new Map();

  const addMap = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    const arr = map.get(key);
    if (!arr.some(x => x.sha256.toLowerCase() === item.sha256.toLowerCase())) arr.push(item);
  };

  for (const item of valid) {
    const sha = String(item.sha256).toLowerCase();
    bySha.set(sha, item);
    const rawName = String(item.name || '').normalize('NFKC');
    const stem = rawName.replace(/\.np3$/i, '').trim();
    const candidates = [
      stem,
      sanitizeCubeBaseName(rawName),
      sanitizeOutBaseName(rawName),
      String(item.displayName || '').normalize('NFKC').trim(),
      String(item.label || '').normalize('NFKC').trim(),
    ].filter(Boolean);
    for (const c of candidates) {
      addMap(byExact, c.toLowerCase(), item);
      addMap(byNorm, normalizeLookupKey(c), item);
    }
  }
  return { valid, bySha, byExact, byNorm };
}

function matchCubeToNp3(meta, np3IndexOrItems) {
  const index = np3IndexOrItems && np3IndexOrItems.bySha ? np3IndexOrItems : buildNp3Index(np3IndexOrItems);
  // 1. 最强：.cube 头部注释自带 # NP3_SHA256
  if (meta.np3Sha256 && index.bySha.has(meta.np3Sha256)) {
    return { item: index.bySha.get(meta.np3Sha256), matchedBy: 'sha256' };
  }

  // 2. 精确文件名（兼容 xxx.cube / xxx_65.cube / xxx_33.cube / xxx_SDK_65.cube）
  const nameCandidates = [];
  if (meta.np3File) nameCandidates.push(stripCubeSizeSuffix(meta.np3File));
  if (meta.fileName) nameCandidates.push(stripCubeSizeSuffix(meta.fileName));
  for (const cand of nameCandidates) {
    const hits = index.byExact.get(cand.toLowerCase());
    if (hits && hits.length === 1) return { item: hits[0], matchedBy: 'filename' };
  }

  // 3. TITLE 精确匹配
  if (meta.title) {
    const titleStem = stripCubeSizeSuffix(meta.title);
    const hits = index.byExact.get(titleStem.toLowerCase());
    if (hits && hits.length === 1) return { item: hits[0], matchedBy: 'title' };
  }

  // 4. 规范化名称（去标点、空格、后缀），仅唯一命中时采用，防误绑定
  const normCandidates = [
    meta.np3File ? normalizeLookupKey(meta.np3File) : '',
    meta.fileName ? normalizeLookupKey(meta.fileName) : '',
    meta.title ? normalizeLookupKey(meta.title) : '',
  ].filter(Boolean);
  for (const nk of normCandidates) {
    const hits = index.byNorm.get(nk);
    if (hits && hits.length === 1) return { item: hits[0], matchedBy: 'normalized' };
  }

  return null;
}

function collectCubeFiles(inputPaths, { maxFiles = 2000, maxDepth = 4 } = {}) {
  const found = [];
  const seen = new Set();

  function walk(target, depth) {
    if (found.length >= maxFiles || depth > maxDepth) return;
    let st;
    try {
      st = fs.lstatSync(target);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      if (/\.cube$/i.test(target)) {
        const key = path.resolve(target).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push(path.resolve(target));
        }
      }
      return;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.')) continue;
        walk(path.join(target, entry.name), depth + 1);
      }
    }
  }

  for (const p of Array.isArray(inputPaths) ? inputPaths : [inputPaths]) {
    if (typeof p === 'string' && p.trim()) walk(p.trim(), 0);
  }
  return found;
}

function importMatchedCubeFiles({ paths, np3Items, sdkLut, forceDowngrade = false } = {}) {
  if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
  const cubeFiles = collectCubeFiles(paths);
  const index = buildNp3Index(np3Items);

  const chosenBySha = new Map(); // np3Sha256 -> { meta, item, matchedBy }
  const unmatchedFiles = [];
  const errors = [];
  let invalid = 0;

  for (const fp of cubeFiles) {
    let meta;
    try {
      meta = readCubeMetadata(fp);
    } catch (err) {
      invalid++;
      errors.push(`${path.basename(fp)}: ${err.message || err}`);
      continue;
    }
    const matched = matchCubeToNp3(meta, index);
    if (!matched) {
      unmatchedFiles.push(meta.fileName);
      continue;
    }
    const sha = String(matched.item.sha256).toLowerCase();
    const prev = chosenBySha.get(sha);
    // 同一 NP3 在本批里同时存在 65³ 和 33³ 时，强制优选 65³
    if (!prev || meta.size > prev.meta.size) {
      chosenBySha.set(sha, { meta, item: matched.item, matchedBy: matched.matchedBy });
    }
  }

  let imported = 0;
  let upgraded = 0;
  let replaced = 0;
  let skippedExistingHigher = 0;
  let size65Count = 0;
  let size33Count = 0;
  const shas = [];
  const matchedItems = [];

  let dirty = false;
  for (const [sha, rec] of chosenBySha.entries()) {
    const existing = sdkLut.lookupBySha256(sha, { preferHighestSize: true });
    if (existing && existing.size > rec.meta.size && !forceDowngrade) {
      skippedExistingHigher++;
      continue;
    }
    try {
      const entry = sdkLut.registerCubeFile({
        np3Sha256: sha,
        np3Name: rec.item.name,
        cubePath: rec.meta.cubePath,
        size: rec.meta.size,
        deferSave: true,
      });
      dirty = true;
      shas.push(sha);
      if (entry.size === 65) size65Count++;
      else if (entry.size === 33) size33Count++;
      if (!existing || existing.origin !== 'user') imported++;
      else if (entry.size > existing.size) upgraded++;
      else replaced++;
      matchedItems.push({
        np3Id: rec.item.id,
        np3Name: rec.item.name,
        np3Sha256: sha,
        cubeFile: rec.meta.fileName,
        size: entry.size,
        matchedBy: rec.matchedBy,
      });
    } catch (err) {
      invalid++;
      errors.push(`${rec.meta.fileName}: ${err.message || err}`);
    }
  }
  if (dirty && typeof sdkLut.saveUserIndex === 'function') sdkLut.saveUserIndex();

  return {
    scanned: cubeFiles.length,
    imported,
    upgraded,
    replaced,
    totalBound: imported + upgraded + replaced,
    skippedExistingHigher,
    unmatched: unmatchedFiles.length,
    invalid,
    size65Count,
    size33Count,
    shas,
    matchedItems,
    unmatchedFiles: unmatchedFiles.slice(0, 20),
    errors: errors.slice(0, 20),
  };
}

async function importMatchedCubeFilesAsync({ paths, np3Items, sdkLut, forceDowngrade = false, onProgress = null } = {}) {
  if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
  const cubeFiles = collectCubeFiles(paths);
  const index = buildNp3Index(np3Items);

  const chosenBySha = new Map();
  const unmatchedFiles = [];
  const errors = [];
  let invalid = 0;

  for (let i = 0; i < cubeFiles.length; i++) {
    const fp = cubeFiles[i];
    if (i > 0 && i % 16 === 0) await new Promise(r => setImmediate(r));
    let meta;
    try {
      meta = readCubeMetadata(fp);
    } catch (err) {
      invalid++;
      errors.push(`${path.basename(fp)}: ${err.message || err}`);
      continue;
    }
    const matched = matchCubeToNp3(meta, index);
    if (!matched) {
      unmatchedFiles.push(meta.fileName);
      continue;
    }
    const sha = String(matched.item.sha256).toLowerCase();
    const prev = chosenBySha.get(sha);
    if (!prev || meta.size > prev.meta.size) {
      chosenBySha.set(sha, { meta, item: matched.item, matchedBy: matched.matchedBy });
    }
  }

  let imported = 0;
  let upgraded = 0;
  let replaced = 0;
  let skippedExistingHigher = 0;
  let size65Count = 0;
  let size33Count = 0;
  const shas = [];
  const matchedItems = [];
  const total = chosenBySha.size;
  let done = 0;
  let dirty = false;

  try {
    for (const [sha, rec] of chosenBySha.entries()) {
      done++;
      if (done > 1) await new Promise(r => setImmediate(r));
      const existing = sdkLut.lookupBySha256(sha, { preferHighestSize: true });
      if (existing && existing.size > rec.meta.size && !forceDowngrade) {
        skippedExistingHigher++;
        onProgress?.({ done, total, fileName: rec.meta.fileName });
        continue;
      }
      try {
        const entry = sdkLut.registerCubeFile({
          np3Sha256: sha,
          np3Name: rec.item.name,
          cubePath: rec.meta.cubePath,
          size: rec.meta.size,
          deferSave: true,
        });
        dirty = true;
        shas.push(sha);
        if (entry.size === 65) size65Count++;
        else if (entry.size === 33) size33Count++;
        if (!existing || existing.origin !== 'user') imported++;
        else if (entry.size > existing.size) upgraded++;
        else replaced++;
        matchedItems.push({
          np3Id: rec.item.id,
          np3Name: rec.item.name,
          np3Sha256: sha,
          cubeFile: rec.meta.fileName,
          size: entry.size,
          matchedBy: rec.matchedBy,
        });
      } catch (err) {
        invalid++;
        errors.push(`${rec.meta.fileName}: ${err.message || err}`);
      }
      onProgress?.({ done, total, fileName: rec.meta.fileName });
    }
  } finally {
    if (dirty && typeof sdkLut.saveUserIndex === 'function') sdkLut.saveUserIndex();
  }

  return {
    scanned: cubeFiles.length,
    imported,
    upgraded,
    replaced,
    totalBound: imported + upgraded + replaced,
    skippedExistingHigher,
    unmatched: unmatchedFiles.length,
    invalid,
    size65Count,
    size33Count,
    shas,
    matchedItems,
    unmatchedFiles: unmatchedFiles.slice(0, 20),
    errors: errors.slice(0, 20),
  };
}

module.exports = {
  readCubeMetadata,
  stripCubeSizeSuffix,
  normalizeLookupKey,
  buildNp3Index,
  matchCubeToNp3,
  collectCubeFiles,
  importMatchedCubeFiles,
  importMatchedCubeFilesAsync,
};
