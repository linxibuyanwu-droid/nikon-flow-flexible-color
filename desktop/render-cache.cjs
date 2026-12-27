'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomic, read, digest, within } = require('./core.cjs');

const RENDER_CACHE_SCHEMA = 1;
const RENDER_CACHE_VERSION = 't056-v1';

function clampWater(val, fallback, min, max) {
 const n = Number(val);
 if (!Number.isFinite(n)) return fallback;
 return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeCacheDir(folder, requireEDrive = false) {
 if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw Error('缓存目录须为绝对路径');
 const resolved = path.resolve(folder);
 if (requireEDrive && !/^E:[\\/]/i.test(resolved)) throw Error('磁盘缓存目录须位于 E 盘');
 if (fs.existsSync(resolved)) {
  const st = fs.lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('缓存目录须为普通文件夹');
  const real = fs.realpathSync(resolved);
  if (real.toLowerCase() !== resolved.toLowerCase()) throw Error('缓存目录不允许符号链接');
 } else {
  const parent = path.dirname(resolved);
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw Error('缓存父目录不允许符号链接');
  fs.mkdirSync(resolved, { recursive: true });
 }
 return fs.realpathSync(resolved);
}

class RenderCache {
 constructor(dir, options = {}) {
  this.dir = normalizeCacheDir(dir, !!options.requireEDrive);
  this.indexPath = path.join(this.dir, 'index.json');
  this.highWaterMiB = clampWater(options.highWaterMiB, 2048, 1, 65536);
  this.lowWaterMiB = Math.min(Math.max(1, this.highWaterMiB - 1), clampWater(options.lowWaterMiB, 1536, 1, 65535));
  if (this.lowWaterMiB >= this.highWaterMiB) this.lowWaterMiB = Math.max(1, Math.floor(this.highWaterMiB * 0.75));
  this.highWaterBytesOverride = Number.isFinite(options.highWaterBytes) && options.highWaterBytes > 0 ? Math.floor(options.highWaterBytes) : null;
  this.lowWaterBytesOverride = Number.isFinite(options.lowWaterBytes) && options.lowWaterBytes >= 0 ? Math.floor(options.lowWaterBytes) : null;
  this.leases = new Map();
  this.index = this.loadIndex();
 }

 loadIndex() {
  const doc = read(this.indexPath, null);
  if (!doc || typeof doc !== 'object' || doc.schema !== RENDER_CACHE_SCHEMA || doc.renderVersion !== RENDER_CACHE_VERSION || !doc.entries || typeof doc.entries !== 'object') {
   return { schema: RENDER_CACHE_SCHEMA, renderVersion: RENDER_CACHE_VERSION, entries: {} };
  }
  const clean = { schema: RENDER_CACHE_SCHEMA, renderVersion: RENDER_CACHE_VERSION, entries: {} };
  for (const [k, entry] of Object.entries(doc.entries)) {
   if (!entry || typeof entry !== 'object' || entry.renderVersion !== RENDER_CACHE_VERSION) continue;
   const cloned = {
    key: k,
    rawSha256: String(entry.rawSha256 || ''),
    np3Sha256: String(entry.np3Sha256 || ''),
    sdkVersion: String(entry.sdkVersion || ''),
    renderVersion: RENDER_CACHE_VERSION,
    meta: entry.meta && typeof entry.meta === 'object' ? { ...entry.meta } : null,
    rgb16File: typeof entry.rgb16File === 'string' ? entry.rgb16File : null,
    rgb16Bytes: Number(entry.rgb16Bytes) || 0,
    rgb16Sha256: typeof entry.rgb16Sha256 === 'string' ? entry.rgb16Sha256 : null,
    encoded: {},
    lastUsedAt: Number(entry.lastUsedAt) || Number(entry.createdAt) || Date.now(),
    createdAt: Number(entry.createdAt) || Date.now()
   };
   if (cloned.rgb16File) {
    const abs = path.resolve(this.dir, cloned.rgb16File);
    if (!within(this.dir, abs) || !fs.existsSync(abs) || fs.statSync(abs).size !== cloned.rgb16Bytes) {
     cloned.rgb16File = null;
     cloned.rgb16Bytes = 0;
     cloned.rgb16Sha256 = null;
    }
   }
   if (entry.encoded && typeof entry.encoded === 'object') {
    for (const [ek, ev] of Object.entries(entry.encoded)) {
     if (!ev || typeof ev.file !== 'string') continue;
     const abs = path.resolve(this.dir, ev.file);
     if (!within(this.dir, abs) || !fs.existsSync(abs) || fs.statSync(abs).size !== Number(ev.bytes || 0)) continue;
     cloned.encoded[ek] = { ...ev };
    }
   }
   if (cloned.rgb16File || Object.keys(cloned.encoded).length > 0) {
    clean.entries[k] = cloned;
   }
  }
  return clean;
 }

 saveIndex() {
  atomic(this.indexPath, this.index);
 }

 makeKey(rawSha256, np3Sha256, sdkVersion = '1.47.0.3000') {
  return `${rawSha256}:${np3Sha256}:${sdkVersion}:${RENDER_CACHE_VERSION}`;
 }

 makeEncodeKey({ useFastLut = false, preset = 'max_444', quality = 100, orientation = 1, udcSha256 = null, iccTag = 'NKsRGB' } = {}) {
  return `${useFastLut ? 'fast' : 'full'}:${preset}:${quality}:${orientation}:${udcSha256 || 'none'}:${iccTag}`;
 }

 acquireLease(key) {
  this.leases.set(key, (this.leases.get(key) || 0) + 1);
  let released = false;
  return () => {
   if (released) return;
   released = true;
   const next = (this.leases.get(key) || 1) - 1;
   if (next <= 0) this.leases.delete(key);
   else this.leases.set(key, next);
  };
 }

 entryFolderRel(key) {
  const hex = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 24);
  return path.join('entries', hex.slice(0, 2), hex);
 }

 writeAtomicFile(relPath, dataOrPath) {
  const target = path.resolve(this.dir, relPath);
  if (!within(this.dir, target)) throw Error('缓存路径越界');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const part = target + '.' + crypto.randomUUID().slice(0, 8) + '.part';
  try {
   if (Buffer.isBuffer(dataOrPath)) fs.writeFileSync(part, dataOrPath);
   else fs.copyFileSync(dataOrPath, part);
   fs.renameSync(part, target);
  } catch (e) {
   try { fs.rmSync(part, { force: true }); } catch (_) {}
   throw e;
  }
  return target;
 }

 ensureEntry(key, info = {}) {
  let entry = this.index.entries[key];
  if (!entry) {
   entry = {
    key,
    rawSha256: info.rawSha256 || '',
    np3Sha256: info.np3Sha256 || '',
    sdkVersion: info.sdkVersion || '1.47.0.3000',
    renderVersion: RENDER_CACHE_VERSION,
    meta: null,
    rgb16File: null,
    rgb16Bytes: 0,
    rgb16Sha256: null,
    encoded: {},
    lastUsedAt: Date.now(),
    createdAt: Date.now()
   };
   this.index.entries[key] = entry;
  }
  entry.lastUsedAt = Date.now();
  return entry;
 }

 async putRgb16(key, rendered, sourcePixelsPath = null) {
  const src = sourcePixelsPath || rendered?.pixels;
  if (!rendered || !src || !fs.existsSync(src)) return null;
  const rel = path.join(this.entryFolderRel(key), 'image.rgb').replace(/\\/g, '/');
  const abs = this.writeAtomicFile(rel, src);
  const actualSha = await digest(abs);
  const bytes = fs.statSync(abs).size;
  if (rendered.pixelSha256 && actualSha !== rendered.pixelSha256) {
   try { fs.rmSync(abs, { force: true }); } catch (_) {}
   return null;
  }
  const entry = this.ensureEntry(key, {
   rawSha256: rendered.inputSha256,
   np3Sha256: rendered.np3Sha256,
   sdkVersion: rendered.sdkVersion
  });
  entry.rgb16File = rel;
  entry.rgb16Bytes = bytes;
  entry.rgb16Sha256 = actualSha;
  entry.meta = {
   width: rendered.width,
   height: rendered.height,
   bytes_per_component: rendered.bytes_per_component || 2,
   bytes_returned: rendered.bytes_returned || bytes,
   orientation: rendered.orientation,
   sdkOrientation: rendered.sdkOrientation || rendered.orientation,
   orientationNormalized: !!rendered.orientationNormalized,
   inputSha256: rendered.inputSha256,
   pixelSha256: actualSha,
   elapsedMs: rendered.elapsedMs || 0,
   sdkVersion: rendered.sdkVersion,
   encoding: rendered.encoding || 'RGB16-native-internal',
   developColorMode: rendered.developColorMode || 'AppliedInCamera',
   colorMode: rendered.colorMode || 'Latest/FlexibleColor',
   icc: rendered.icc || 'NKsRGB.icm',
   parameter_count: rendered.parameter_count,
   picture_control: rendered.picture_control,
   raw_quality: rendered.raw_quality,
   np3Applied: !!rendered.np3Applied,
   np3Sha256: rendered.np3Sha256 || null,
   parameterSha256: rendered.parameterSha256 || null,
   contract: rendered.contract || null,
   profileLabel: rendered.profileLabel || null,
   hasUdc: !!rendered.hasUdc,
   renderMode: rendered.renderMode || null,
   control1400: rendered.control1400,
   udcSha256: rendered.udcSha256 || null
  };
  this.saveIndex();
  await this.prune();
  return { ...entry.meta, pixels: abs, folder: path.dirname(abs) };
 }

 async getRgb16(key, expectedRawSha = null, expectedNp3Sha = null) {
  const entry = this.index.entries[key];
  if (!entry || entry.renderVersion !== RENDER_CACHE_VERSION || !entry.rgb16File || !entry.meta) return null;
  if (expectedRawSha && entry.rawSha256 !== expectedRawSha) return null;
  if (expectedNp3Sha && entry.np3Sha256 !== expectedNp3Sha) return null;
  const abs = path.resolve(this.dir, entry.rgb16File);
  if (!within(this.dir, abs) || !fs.existsSync(abs)) {
   entry.rgb16File = null;
   entry.rgb16Bytes = 0;
   entry.rgb16Sha256 = null;
   this.saveIndex();
   return null;
  }
  const st = fs.lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== entry.rgb16Bytes || await digest(abs) !== entry.rgb16Sha256) {
   try { fs.rmSync(abs, { force: true }); } catch (_) {}
   entry.rgb16File = null;
   entry.rgb16Bytes = 0;
   entry.rgb16Sha256 = null;
   this.saveIndex();
   return null;
  }
  entry.lastUsedAt = Date.now();
  this.saveIndex();
  const meta = { ...entry.meta };
  if (meta.parameter_count == null && meta.np3Applied === true && meta.np3Sha256 && meta.parameterSha256) {
   meta.parameter_count = 44;
  }
  return { ...meta, pixels: abs, folder: path.dirname(abs) };
 }

 async putEncoded(key, encodeKey, jpegBuf, meta = {}) {
  if (!Buffer.isBuffer(jpegBuf) || jpegBuf.length < 100) return null;
  const tag = crypto.createHash('sha1').update(encodeKey).digest('hex').slice(0, 16);
  const rel = path.join(this.entryFolderRel(key), `enc_${tag}.jpg`).replace(/\\/g, '/');
  const abs = this.writeAtomicFile(rel, jpegBuf);
  const sha = await digest(abs);
  const entry = this.ensureEntry(key, meta);
  entry.encoded[encodeKey] = {
   file: rel,
   bytes: jpegBuf.length,
   sha256: sha,
   width: meta.width || 0,
   height: meta.height || 0,
   source: meta.source || '',
   renderMode: meta.renderMode || null,
   hasUdc: !!meta.hasUdc,
   elapsedMs: meta.elapsedMs || 0,
   createdAt: Date.now()
  };
  this.saveIndex();
  await this.prune();
  return { ...entry.encoded[encodeKey], path: abs };
 }

 async getEncoded(key, encodeKey) {
  const entry = this.index.entries[key];
  const row = entry?.encoded?.[encodeKey];
  if (!entry || entry.renderVersion !== RENDER_CACHE_VERSION || !row || !row.file) return null;
  const abs = path.resolve(this.dir, row.file);
  if (!within(this.dir, abs) || !fs.existsSync(abs)) {
   delete entry.encoded[encodeKey];
   this.saveIndex();
   return null;
  }
  const st = fs.lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== row.bytes || await digest(abs) !== row.sha256) {
   try { fs.rmSync(abs, { force: true }); } catch (_) {}
   delete entry.encoded[encodeKey];
   this.saveIndex();
   return null;
  }
  entry.lastUsedAt = Date.now();
  this.saveIndex();
  return { ...row, buffer: fs.readFileSync(abs), path: abs };
 }

 entryBytes(entry) {
  let bytes = Number(entry.rgb16Bytes) || 0;
  for (const row of Object.values(entry.encoded || {})) bytes += Number(row.bytes) || 0;
  return bytes;
 }

 totalBytes() {
  let sum = 0;
  for (const entry of Object.values(this.index.entries)) sum += this.entryBytes(entry);
  return sum;
 }

 deleteManagedEntryFiles(entry) {
  if (!entry) return;
  const candidates = [];
  if (entry.rgb16File) candidates.push(path.resolve(this.dir, entry.rgb16File));
  for (const row of Object.values(entry.encoded || {})) {
   if (row?.file) candidates.push(path.resolve(this.dir, row.file));
  }
  for (const abs of candidates) {
   if (!within(this.dir, abs)) continue;
   try { fs.rmSync(abs, { force: true }); } catch (_) {}
  }
  const relDir = path.resolve(this.dir, this.entryFolderRel(entry.key));
  if (within(this.dir, relDir)) {
   try { fs.rmSync(relDir, { recursive: true, force: true }); } catch (_) {}
  }
 }

 async prune() {
  const highBytes = this.highWaterBytesOverride ?? (this.highWaterMiB * 1024 * 1024);
  const lowBytes = this.lowWaterBytesOverride ?? (this.lowWaterMiB * 1024 * 1024);
  let total = this.totalBytes();
  if (total <= highBytes) return { evicted: 0, totalBytes: total };
  const victims = Object.values(this.index.entries)
   .filter(e => (this.leases.get(e.key) || 0) === 0)
   .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
  let evicted = 0;
  for (const entry of victims) {
   if (total <= lowBytes) break;
   const size = this.entryBytes(entry);
   this.deleteManagedEntryFiles(entry);
   delete this.index.entries[entry.key];
   total = Math.max(0, total - size);
   evicted++;
  }
  if (evicted) this.saveIndex();
  return { evicted, totalBytes: this.totalBytes() };
 }

 clearUnleased() {
  let cleared = 0;
  let freedBytes = 0;
  for (const [k, entry] of Object.entries(this.index.entries)) {
   if ((this.leases.get(k) || 0) > 0) continue;
   freedBytes += this.entryBytes(entry);
   this.deleteManagedEntryFiles(entry);
   delete this.index.entries[k];
   cleared++;
  }
  this.saveIndex();
  return { cleared, freedBytes, totalBytes: this.totalBytes() };
 }

 cleanStaleTemps({ maxAgeMs = 24 * 60 * 60 * 1000, orphanGraceMs = 60 * 60 * 1000, now = Date.now() } = {}) {
  const cutoffTemp = now - Math.max(0, Number(maxAgeMs) || 0);
  const cutoffOrphan = now - Math.max(0, Number(orphanGraceMs) || 0);
  const protectedExt = new Set(['.cube', '.np3', '.ncp']);
  let deletedFiles = 0;
  let freedBytes = 0;
  let skippedSymlinks = 0;
  if (!fs.existsSync(this.dir)) return { deletedFiles, freedBytes, skippedSymlinks };
  const rootSt = fs.lstatSync(this.dir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return { deletedFiles, freedBytes, skippedSymlinks };
  const realRoot = fs.realpathSync(this.dir);
  const referenced = new Set();
  for (const entry of Object.values(this.index.entries)) {
   if (entry?.rgb16File) referenced.add(path.resolve(realRoot, entry.rgb16File).toLowerCase());
   for (const ev of Object.values(entry?.encoded || {})) {
    if (ev?.file) referenced.add(path.resolve(realRoot, ev.file).toLowerCase());
   }
  }
  const activeFolderSet = new Set(Object.values(this.index.entries).map(e => path.resolve(realRoot, this.entryFolderRel(e.key)).toLowerCase()));
  const walk = (dir, insideEntries) => {
   let names;
   try { names = fs.readdirSync(dir); } catch { return; }
   for (const name of names) {
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) { skippedSymlinks++; continue; }
    if (st.isDirectory()) {
     if (insideEntries || name.toLowerCase() === 'entries') {
      walk(full, true);
      if (insideEntries && !activeFolderSet.has(path.resolve(full).toLowerCase())) {
       try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch {}
      }
     }
     continue;
    }
    if (!st.isFile()) continue;
    const ext = path.extname(name).toLowerCase();
    if (protectedExt.has(ext) || name.toLowerCase() === 'index.json') continue;
    const lastUsed = Math.max(Number(st.atimeMs) || 0, Number(st.mtimeMs) || 0);
    const isTemp = ext === '.part' || ext === '.tmp' || /\.tmp$/i.test(name);
    const normFull = path.resolve(full).toLowerCase();
    const isOrphan = insideEntries && !referenced.has(normFull) && !this.leases.size;
    if ((isTemp && lastUsed < cutoffTemp) || (isOrphan && lastUsed < cutoffOrphan)) {
     try {
      fs.unlinkSync(full);
      deletedFiles++;
      freedBytes += Number(st.size) || 0;
     } catch {}
    }
   }
  };
  walk(realRoot, false);
  return { deletedFiles, freedBytes, skippedSymlinks };
 }

 managedEntries(rawHashes, protectedHashes, now = Date.now()) {
  return Object.values(this.index.entries).map(entry => ({
   id: entry.key,
   bytes: this.entryBytes(entry),
   time: entry.lastUsedAt,
   rawSha256: entry.rawSha256,
   expired: !this.leases.has(entry.key) && !protectedHashes.has(entry.rawSha256) &&
    (!rawHashes.has(entry.rawSha256) || now - entry.lastUsedAt >= 24 * 60 * 60 * 1000)
  }));
 }

 removeExpired(key, rawHashes, protectedHashes) {
  const row = this.managedEntries(rawHashes, protectedHashes).find(item => item.id === key);
  if (!row?.expired) return false;
  const entry = this.index.entries[key];
  const folder = path.resolve(this.dir,this.entryFolderRel(entry.key));
  const candidates = [entry.rgb16File,...Object.values(entry.encoded).map(item=>item.file)].filter(Boolean);
  for(const candidate of candidates){
   const file=path.resolve(this.dir,candidate);
   if(path.dirname(file)!==folder && !file.startsWith(folder+path.sep)||file===folder)throw Error('显影缓存路径越界');
   if(fs.existsSync(file)&&(!fs.lstatSync(file).isFile()||fs.realpathSync(file)!==file))throw Error('显影缓存包含链接或未知文件');
  }
  for(const candidate of candidates){
   const file=path.resolve(this.dir,candidate);
   if(fs.existsSync(file))fs.unlinkSync(file);
  }
  if(fs.existsSync(folder)&&fs.realpathSync(folder)===folder&&!fs.readdirSync(folder).length)fs.rmdirSync(folder);
  delete this.index.entries[key];
  this.saveIndex();
  return true;
 }

 stats() {
  let rgb16Bytes = 0, encodedBytes = 0, rgb16Count = 0, encodedCount = 0;
  const entries = Object.values(this.index.entries);
  for (const e of entries) {
   if (e.rgb16File) { rgb16Count++; rgb16Bytes += Number(e.rgb16Bytes) || 0; }
   for (const enc of Object.values(e.encoded || {})) {
    encodedCount++;
    encodedBytes += Number(enc.bytes) || 0;
   }
  }
  return {
   dir: this.dir,
   highWaterMiB: this.highWaterMiB,
   lowWaterMiB: this.lowWaterMiB,
   entryCount: entries.length,
   rgb16Count,
   rgb16Bytes,
   encodedCount,
   encodedBytes,
   totalBytes: rgb16Bytes + encodedBytes,
   leasedCount: this.leases.size
  };
 }

 configure({ dir, highWaterMiB, lowWaterMiB, requireEDrive = true } = {}) {
  if (dir && path.resolve(dir) !== this.dir) {
   const nextDir = normalizeCacheDir(dir, requireEDrive);
   const oldStats = this.stats();
   this.dir = nextDir;
   this.indexPath = path.join(this.dir, 'index.json');
   this.highWaterMiB = clampWater(highWaterMiB, this.highWaterMiB, 128, 65536);
   this.lowWaterMiB = Math.min(this.highWaterMiB - 64, clampWater(lowWaterMiB, this.lowWaterMiB, 64, 65472));
   this.index = this.loadIndex();
   this.saveIndex();
   return { ...this.stats(), previousDir: oldStats.dir };
  }
  if (highWaterMiB !== undefined) this.highWaterMiB = clampWater(highWaterMiB, this.highWaterMiB, 128, 65536);
  if (lowWaterMiB !== undefined) this.lowWaterMiB = Math.min(this.highWaterMiB - 64, clampWater(lowWaterMiB, this.lowWaterMiB, 64, 65472));
  if (this.lowWaterMiB >= this.highWaterMiB) this.lowWaterMiB = Math.max(32, Math.floor(this.highWaterMiB * 0.75));
  this.saveIndex();
  return this.stats();
 }
}

module.exports = { RenderCache, RENDER_CACHE_VERSION, normalizeCacheDir };
