const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const fs = require('node:fs');
const path = require('node:path');
const { atomic, read, id, digest, safeName, within } = require('./core.cjs');

function readOrientation(file) {
 try {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(65536);
  let count = 0;
  try { count = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  const data = buf.subarray(0, count);
  const little = data.toString('ascii', 0, 2) === 'II';
  if (!little && data.toString('ascii', 0, 2) !== 'MM') return 1;
  const u16 = o => little ? data.readUInt16LE(o) : data.readUInt16BE(o);
  const u32 = o => little ? data.readUInt32LE(o) : data.readUInt32BE(o);
  const off = u32(4), n = u16(off);
  for (let i = 0; i < n; i++) {
   const o = off + 2 + i * 12;
   if (o + 12 <= count && u16(o) === 274 && u16(o + 2) === 3) {
    const val = u16(o + 8);
    return val >= 1 && val <= 8 ? val : 1;
   }
  }
 } catch (_) {}
 return 1;
}

function withOrientationExif(jpeg, orientation) {
 if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || orientation <= 1 || orientation > 8) return jpeg;
 if (jpeg.subarray(0, 256).includes(Buffer.from('Exif\0\0'))) return jpeg;
 // 仅当内嵌 JPEG 不带 EXIF 且主文件需要旋转时，注入最小 26B APP1 Orientation 头。
 const tiff = Buffer.alloc(26);
 tiff.write('II', 0);
 tiff.writeUInt16LE(42, 2);
 tiff.writeUInt32LE(8, 4);
 tiff.writeUInt16LE(1, 8);
 tiff.writeUInt16LE(274, 10);
 tiff.writeUInt16LE(3, 12);
 tiff.writeUInt32LE(1, 14);
 tiff.writeUInt16LE(orientation, 18);
 const payload = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
 const head = Buffer.alloc(4);
 head[0] = 255; head[1] = 225; head.writeUInt16BE(payload.length + 2, 2);
 return Buffer.concat([jpeg.subarray(0, 2), head, payload, jpeg.subarray(2)]);
}

function validateJpegStructure(buf) {
 if (!Buffer.isBuffer(buf) || buf.length < 128) return null;
 if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return null;
 let pos = 2, width = 0, height = 0, sawSos = false;
 while (pos < buf.length - 2) {
  if (buf[pos] !== 0xff) return null;
  while (pos < buf.length - 1 && buf[pos] === 0xff) pos++;
  if (pos >= buf.length) return null;
  const marker = buf[pos++];
  if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
  if (marker === 0xd9) break;
  if (pos + 2 > buf.length) return null;
  const segLen = buf.readUInt16BE(pos);
  if (segLen < 2 || pos + segLen > buf.length) return null;
  if (marker >= 0xc0 && marker <= 0xc3) {
   if (segLen < 8 || pos + 8 > buf.length) return null;
   const h = buf.readUInt16BE(pos + 3);
   const w = buf.readUInt16BE(pos + 5);
   const comps = buf[pos + 7];
   if (w < 1 || h < 1 || w * h > 180000000 || ![1, 3, 4].includes(comps)) return null;
   width = w;
   height = h;
  }
  if (marker === 0xda) {
   sawSos = width > 0 && height > 0;
   break;
  }
  pos += segLen;
 }
 if (!sawSos || width <= 0 || height <= 0) return null;
 return { width, height, pixels: width * height, length: buf.length };
}

function findJpegEndByStructure(buf, start) {
 if (start + 4 >= buf.length || buf[start] !== 0xff || buf[start + 1] !== 0xd8 || buf[start + 2] !== 0xff) return -1;
 let pos = start + 2, width = 0, height = 0;
 while (pos < buf.length - 2) {
  if (buf[pos] !== 0xff) return -1;
  while (pos < buf.length - 1 && buf[pos] === 0xff) pos++;
  if (pos >= buf.length) return -1;
  const marker = buf[pos++];
  if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
  if (marker === 0xd9) return pos;
  if (pos + 2 > buf.length) return -1;
  const segLen = buf.readUInt16BE(pos);
  if (segLen < 2 || pos + segLen > buf.length) return -1;
  if (marker >= 0xc0 && marker <= 0xc3) {
   if (segLen < 8 || pos + 8 > buf.length) return -1;
   height = buf.readUInt16BE(pos + 3);
   width = buf.readUInt16BE(pos + 5);
   if (width < 1 || height < 1 || width * height > 180000000) return -1;
  }
  if (marker === 0xda) {
   if (width < 1 || height < 1) return -1;
   let scanPos = pos + segLen;
   while (scanPos < buf.length - 1) {
    const ff = buf.indexOf(0xff, scanPos);
    if (ff < 0 || ff + 1 >= buf.length) return -1;
    const next = buf[ff + 1];
    if (next === 0xd9) return ff + 2;
    scanPos = (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) ? ff + 2 : ff + 2;
   }
   return -1;
  }
  pos += segLen;
 }
 return -1;
}

async function parseTiffJpegCandidates(fileHandle, fileSize) {
 const header = Buffer.alloc(16);
 const hRead = await fileHandle.read(header, 0, 16, 0);
 if (hRead.bytesRead < 8) return [];
 const little = header.toString('ascii', 0, 2) === 'II';
 if (!little && header.toString('ascii', 0, 2) !== 'MM') return [];
 const u16 = (b, o) => little ? b.readUInt16LE(o) : b.readUInt16BE(o);
 const u32 = (b, o) => little ? b.readUInt32LE(o) : b.readUInt32BE(o);
 if (u16(header, 2) !== 42) return [];

 const readSlice = async (offset, length) => {
  if (offset < 0 || length <= 0 || offset + length > fileSize) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(length);
  const r = await fileHandle.read(out, 0, length, offset);
  return r.bytesRead === length ? out : out.subarray(0, r.bytesRead);
 };

 const firstIfd = u32(header, 4);
 const queue = [firstIfd];
 const visited = new Set();
 const candidates = [];

 while (queue.length && visited.size < 16 && candidates.length < 64) {
  const ifdOffset = queue.shift();
  if (!ifdOffset || ifdOffset >= fileSize - 6 || visited.has(ifdOffset)) continue;
  visited.add(ifdOffset);
  const countBuf = await readSlice(ifdOffset, 2);
  if (countBuf.length < 2) continue;
  const count = Math.min(256, u16(countBuf, 0));
  const body = await readSlice(ifdOffset + 2, count * 12 + 4);
  if (body.length < count * 12) continue;

  let compression = 0, stripOffset = 0, stripLength = 0, jpegOffset = 0, jpegLength = 0;
  for (let i = 0; i < count; i++) {
   const o = i * 12;
   const tag = u16(body, o);
   const type = u16(body, o + 2);
   const cnt = u32(body, o + 4);
   const val = u32(body, o + 8);
   const scalar = type === 3 && cnt === 1 ? u16(body, o + 8) : val;
   if (tag === 259 && cnt === 1) compression = scalar;
   else if (tag === 273 && cnt === 1) stripOffset = val;
   else if (tag === 279 && cnt === 1) stripLength = val;
   else if (tag === 513 && cnt === 1) jpegOffset = val;
   else if (tag === 514 && cnt === 1) jpegLength = val;
   else if ((tag === 330 || tag === 34665) && cnt >= 1) {
    if (cnt === 1) queue.push(val);
    else if (cnt <= 16) {
     const sub = await readSlice(val, cnt * 4);
     for (let k = 0; k + 4 <= sub.length; k += 4) queue.push(u32(sub, k));
    }
   }
  }
  if (body.length >= count * 12 + 4) {
   const nextIfd = u32(body, count * 12);
   if (nextIfd > 0 && nextIfd < fileSize) queue.push(nextIfd);
  }
  if (jpegOffset > 0 && jpegLength >= 1024 && jpegOffset + jpegLength <= fileSize && jpegLength <= 40 * 1024 ** 2) {
   candidates.push({ offset: jpegOffset, length: jpegLength, source: 'tiff-ifd' });
  }
  if ((compression === 6 || compression === 7) && stripOffset > 0 && stripLength >= 1024 && stripOffset + stripLength <= fileSize && stripLength <= 40 * 1024 ** 2) {
   candidates.push({ offset: stripOffset, length: stripLength, source: 'tiff-strip' });
  }
 }
 return candidates;
}

function scanJpegCandidates(buf, maxCandidates = 24) {
 const out = [];
 let start = 0;
 while (out.length < maxCandidates && (start = buf.indexOf(Buffer.from([255, 216, 255]), start)) !== -1) {
  const end = findJpegEndByStructure(buf, start);
  if (end > start + 128) {
   const slice = buf.subarray(start, end);
   const meta = validateJpegStructure(slice);
   if (meta) {
    out.push({ offset: start, length: slice.length, width: meta.width, height: meta.height, pixels: meta.pixels, buffer: Buffer.from(slice), source: 'scan' });
    start = end;
    continue;
   }
  }
  start += 3;
 }
 return out;
}

function pickOrderedCandidates(items, mode) {
 const seen = new Set();
 const unique = [];
 for (const item of items) {
  const key = `${item.offset}:${item.length}`;
  if (seen.has(key)) continue;
  seen.add(key);
  unique.push(item);
 }
 if (mode === 'thumbnail') {
  return unique.sort((a, b) => {
   const aIdeal = Math.min(a.width, a.height) >= 160 && a.length <= 600000 ? 1 : 0;
   const bIdeal = Math.min(b.width, b.height) >= 160 && b.length <= 600000 ? 1 : 0;
   if (aIdeal !== bIdeal) return bIdeal - aIdeal;
   const aMin = Math.min(a.width, a.height) >= 80 ? 1 : 0;
   const bMin = Math.min(b.width, b.height) >= 80 ? 1 : 0;
   if (aMin !== bMin) return bMin - aMin;
   return a.pixels !== b.pixels ? a.pixels - b.pixels : a.length - b.length;
  });
 }
 return unique.sort((a, b) => (b.pixels !== a.pixels ? b.pixels - a.pixels : b.length - a.length));
}

async function verifyAndPick(ordered, mode, decodeVerifier) {
 const minLength = mode === 'thumbnail' ? 2048 : 8192;
 for (const item of ordered) {
  if (!item?.buffer || item.buffer.length < minLength) continue;
  const meta = validateJpegStructure(item.buffer);
  if (!meta) continue;
  if (typeof decodeVerifier === 'function') {
   try {
    const ok = await decodeVerifier(item.buffer);
    if (!ok) continue;
   } catch (_) {
    continue;
   }
  }
  return { ...item, ...meta };
 }
 return null;
}

async function extractBestJpeg(filePath, fileSize, { mode = 'preview', decodeVerifier = null } = {}) {
 const h = await fs.promises.open(filePath, 'r');
 try {
  const ifdMetaList = await parseTiffJpegCandidates(h, fileSize);
  const hydratedIfd = [];
  for (const cand of ifdMetaList.slice(0, 12)) {
   const buf = Buffer.allocUnsafe(cand.length);
   const r = await h.read(buf, 0, cand.length, cand.offset);
   if (r.bytesRead !== cand.length) continue;
   const valid = validateJpegStructure(buf);
   if (!valid) continue;
   hydratedIfd.push({ ...cand, ...valid, buffer: buf });
  }
  const pickedIfd = await verifyAndPick(pickOrderedCandidates(hydratedIfd, mode), mode, decodeVerifier);
  if (pickedIfd) return pickedIfd;

  const cap = Math.min(fileSize, mode === 'thumbnail' ? 16 * 1024 ** 2 : 80 * 1024 ** 2);
  const buf = Buffer.allocUnsafe(cap);
  const r = await h.read(buf, 0, cap, 0);
  const sub = buf.subarray(0, r.bytesRead);
  const scanned = scanJpegCandidates(sub, 24);
  const picked = await verifyAndPick(pickOrderedCandidates(scanned, mode), mode, decodeVerifier);
  if (picked) return picked;
  if (typeof decodeVerifier !== 'function') {
   let bestRaw = null, start = 0;
   while ((start = sub.indexOf(Buffer.from([255, 216, 255]), start)) !== -1) {
    const end = sub.indexOf(Buffer.from([255, 217]), start + 3);
    if (end < 0) break;
    const image = sub.subarray(start, end + 2);
    if (image.length > (mode === 'thumbnail' ? 4000 : 10000) && (!bestRaw || image.length > bestRaw.length)) bestRaw = image;
    start += 3;
   }
   if (bestRaw) return { offset: 0, length: bestRaw.length, width: 0, height: 0, pixels: 0, buffer: Buffer.from(bestRaw), source: 'legacy-raw-scan' };
  }
  return null;
 } finally {
  await h.close();
 }
}

async function copyAndDigest(source, part, expected = null) {
 const handle=await fs.promises.open(source,'r');
 try {
  const before=await handle.stat();
  if(!before.isFile() || (expected && (before.dev!==expected.dev || before.ino!==expected.ino ||
    before.size!==expected.size || before.mtimeMs!==expected.mtimeMs)))throw Error('源文件已改变');
  const hash=crypto.createHash('sha256');
  let bytes=0;
  const tap=new Transform({transform(chunk,_encoding,next){
   bytes+=chunk.length;
   if(bytes>before.size)return next(Error('导入期间源文件增长'));
   hash.update(chunk);
   next(null,chunk);
  }});
  await pipeline(handle.createReadStream({autoClose:false}),tap,fs.createWriteStream(part,{flags:'wx'}));
  const after=await handle.stat();
  if(bytes!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)throw Error('导入期间源文件已改变');
  return {sha256:hash.digest('hex'),bytes};
 } finally { await handle.close(); }
}

function computeHistogramFromBgra(bitmap, width, height) {
 const samplePixels = width * height;
 if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
     !Number.isSafeInteger(samplePixels) || bitmap?.length !== samplePixels * 4) throw Error('直方图像素无效');
 const r = Array(256).fill(0), g = Array(256).fill(0), b = Array(256).fill(0), luma = Array(256).fill(0);
 for (let i = 0; i < bitmap.length; i += 4) {
  const blue = bitmap[i], green = bitmap[i+1], red = bitmap[i+2];
  r[red]++; g[green]++; b[blue]++;
  luma[Math.round(.2126*red + .7152*green + .0722*blue)]++;
 }
 return {r,g,b,luma,samplePixels,shadowClipPct:100*luma[0]/samplePixels,highlightClipPct:100*luma[255]/samplePixels};
}

function computeHistogramFromRgb16(rgbBuffer,width,height){
 const pixels=width*height;
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||
    !Number.isSafeInteger(pixels)||rgbBuffer?.length!==pixels*6)throw Error('直方图像素无效');
 const step=Math.max(1,Math.ceil(Math.max(width,height)/360));
 const sampled=Buffer.allocUnsafe(Math.ceil(width/step)*Math.ceil(height/step)*4);
 let out=0;
 for(let y=0;y<height;y+=step)for(let x=0;x<width;x+=step){
  const pos=(y*width+x)*6;
  sampled[out++]=rgbBuffer[pos+5];
  sampled[out++]=rgbBuffer[pos+3];
  sampled[out++]=rgbBuffer[pos+1];
  sampled[out++]=255;
 }
 return computeHistogramFromBgra(sampled,out/4,1);
}

class Library {
 constructor(root, log) {
  this.root = root;
  this.importActive = 0;
  this.importWaiters = [];
  this.previewReads = new Map();
  this.log = log;
  fs.mkdirSync(root, { recursive: true });
  this.index = path.join(root, 'library.json');
  this.items = read(this.index, []).map(item => this.hydrateItem(item));
 }

 hydrateItem(item) {
  if (!item || typeof item !== 'object' || item.linked || typeof item.file !== 'string' || !item.file) return item;
  const raw = item.file;
  if (!path.isAbsolute(raw)) {
   const resolved = path.resolve(this.root, raw);
   if (within(this.root, resolved)) return { ...item, file: resolved };
   return item;
  }
  if (!within(this.root, raw)) {
   const m = /[\\/]NikonFlowData[\\/]library[\\/](.+)$/i.exec(raw);
   if (m) {
    const candidate = path.resolve(this.root, m[1].replace(/[\\/]+/g, path.sep));
    if (within(this.root, candidate) && fs.existsSync(candidate)) return { ...item, file: candidate };
   }
  }
  return item;
 }

 serializeItem(item) {
  if (!item || typeof item !== 'object' || item.linked || typeof item.file !== 'string' || !item.file) return item;
  if (path.isAbsolute(item.file) && within(this.root, item.file)) {
   const rel = path.relative(this.root, item.file).split(path.sep).join('/');
   if (rel && !rel.startsWith('..')) return { ...item, file: rel };
  }
  return item;
 }

 save() {
  atomic(this.index, this.items.map(item => this.serializeItem(item)));
 }

 list() {
  return this.items.map(({ file, ...r }) => ({ ...r, location: file, ...(r.kind === 'raw' ? {
   recipeLocked: r.recipeLocked ?? r.origin === 'phone', lockedFilter: r.lockedFilter ?? null
  } : {}) }));
 }

 find(key) {
  const item = this.items.find(x => x.id === key);
  if (!item) throw Error('文件不存在');
  if(item.linked){
   if(item.kind!=='raw'||!path.isAbsolute(item.file)||!/\.(nef|nrw)$/i.test(item.file))throw Error('本地原片路径无效');
   const stat=fs.lstatSync(item.file,{throwIfNoEntry:false});
   if(!stat?.isFile()||stat.isSymbolicLink())throw Error('本地原文件已移动或不存在：'+item.name);
  }else if (!within(this.root, item.file)) throw Error('文件路径越界');
  return item;
 }

 async import(paths, category = { group: '我的滤镜', collection: '未分类' }, provenance = {}) {
  if (!Array.isArray(paths) || paths.length > 5000) throw Error('每次最多导入5000个文件');
  const results = new Array(paths.length);
  let next = 0, added = 0;
  const worker = async () => {
   if(this.importActive>=3)await new Promise(resolve=>this.importWaiters.push(resolve));
   else this.importActive++;
   try {
    for(let i=next++;i<paths.length;i=next++) {
     const row=await this.importOne(paths[i],category,provenance);
     results[i]=row;
     if(row.status==='imported'&&++added%10===0)this.save();
    }
   } finally {
    const waiter=this.importWaiters.shift();
    if(waiter)waiter();else this.importActive--;
   }
  };
  try { await Promise.all(Array.from({length:Math.min(3,paths.length)},worker)); }
  finally { if(added%10)this.save(); }
  return results;
 }

 async importOne(source, category, provenance) {
  let dir, file, part, registered=false;
  try {
   if(typeof source!=='string'||!path.isAbsolute(source))throw Error('需要本地绝对路径');
   const stat=await fs.promises.lstat(source);
   if(!stat.isFile()||stat.isSymbolicLink())throw Error('仅支持普通文件，不支持目录或链接');
   const name=safeName(path.basename(source)), ext=path.extname(name).toLowerCase();
   if(!['.nef','.nrw','.np3','.cube'].includes(ext))throw Error('支持 NEF、NRW、NP3 和 CUBE 文件');
   const cube=ext==='.cube';
   if(cube&&(stat.size>16*1024*1024||provenance.origin==='phone'))throw Error('仅支持本地 16 MiB 以内的 3D LUT');
   if(!stat.size||stat.size>2*1024**3)throw Error('文件为空或超过2GiB');
   const key=id();
   if(!cube&&ext!=='.np3'&&provenance.origin!=='phone'){
    const file=path.resolve(source),bytes=stat.size,mtimeMs=stat.mtimeMs;
    const previous=this.items.find(item=>item.linked&&item.file.toLowerCase()===file.toLowerCase());
    if(previous?.bytes===bytes&&previous.mtimeMs===mtimeMs)return {name,status:'duplicate',id:previous.id,kind:'raw'};
    const item={id:previous?.id||key,name,file,kind:'raw',linked:true,recipeLocked:previous?.recipeLocked??false,lockedFilter:previous?.lockedFilter??null,bytes,mtimeMs,orientation:readOrientation(file),sourceDir:path.dirname(file),created:new Date().toISOString()};
    if(previous)this.items[this.items.indexOf(previous)]=item;
    else this.items.push(item);
    return {name,status:'imported',id:item.id,kind:'raw'};
   }
   const candidate=path.join(this.root,key);
   await fs.promises.mkdir(candidate);
   dir=candidate;
   file=path.join(dir,name); part=file+'.part';
   const {sha256:hash,bytes}=await copyAndDigest(source,part,stat);
   const existing=this.items.find(x=>x.sha256===hash&&(provenance.origin==='phone'&&provenance.originUploadId&&/^\.(nef|nrw)$/i.test(ext)
    ? x.originUploadId===provenance.originUploadId&&x.deviceId===provenance.deviceId : true));
   if(existing)return {name,status:'duplicate',id:existing.id,kind:existing.kind};
   const kind=cube||ext==='.np3'?'filter':'raw';
   if(cube)require('./np3.cjs').readCubeLut(part);
   const assigned=cube?{group:'3D LUT 滤镜',collection:'导入 3D LUT'}:typeof category==='function'?category(source,name,ext,hash):category;
   // 归并检查与登记之间没有异步让步，同一摘要不会被并发登记两次。
   fs.renameSync(part,file);
   const item={id:key,name,file,kind,...(cube?{presetType:'cube'}:{}),bytes,sha256:hash,orientation:kind==='raw'?readOrientation(file):1,
    created:new Date().toISOString(),sourceDir:path.dirname(path.resolve(source)),
    ...(kind==='raw'?{recipeLocked:provenance.origin==='phone',lockedFilter:null}:{}),
    ...(provenance.origin==='phone'?{origin:'phone',deviceId:provenance.deviceId,sourceEntry:provenance.sourceEntry||null,batchId:provenance.batchId||null,originDeviceId:provenance.deviceId,originBatchId:provenance.batchId||null,originJobId:provenance.originJobId||null,originUploadId:provenance.originUploadId||null}:{}),
    group:String(assigned?.group||'我的滤镜').slice(0,80),collection:String(assigned?.collection||'未分类').slice(0,80)};
   this.items.push(item);registered=true;
   this.log?.write('general','file.imported',{fileId:key,name,kind,bytes});
   return {name,status:'imported',id:key,kind};
  } catch(e) {
   return {name:path.basename(String(source)),status:'failed',error:e.message};
  } finally {
   if(dir&&!registered){
    for(const f of [part,file])if(f)await fs.promises.unlink(f).catch(()=>{});
    await fs.promises.rmdir(dir).catch(()=>{});
   }
  }
 }

 async importDirectory(dirPath, category = { group: '我的滤镜', collection: '未分类' }, { recursive = true } = {}) {
  const resolved = path.resolve(dirPath);
  const stat = await fs.promises.lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('请选择普通本地文件夹');
  const found = [];
  const walk = async current => {
   const entries = await fs.promises.readdir(current, { withFileTypes: true });
   entries.sort((a, b) => a.name.localeCompare(b.name));
   for (const entry of entries) {
    if (found.length >= 5000) break;
    const full = path.join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
     if (recursive) await walk(full);
    } else if (entry.isFile() && /\.(nef|nrw|np3|cube)$/i.test(entry.name)) {
     found.push(full);
    }
   }
  };
  await walk(resolved);
  if (!found.length) return [];
  return this.import(found, category);
 }

 async removeFilter(key) {
  const item = this.find(key);
  if (item.kind !== 'filter') throw Error('此操作仅移除受管滤镜');
  await fs.promises.rm(path.dirname(item.file), { recursive: true, force: true });
  this.items = this.items.filter(x => x.id !== key);
  this.save();
 }

 async batchRemoveFilters(keys) {
  if (!Array.isArray(keys)) return 0;
  let count = 0;
  for (const key of keys) {
   const item = this.items.find(x => x.id === key && x.kind === 'filter');
   if (!item) continue;
   if(!item.linked&&within(this.root,item.file))await fs.promises.rm(path.dirname(item.file), { recursive: true, force: true });
   this.items = this.items.filter(x => x.id !== key);
   count++;
  }
  if (count) this.save();
  return count;
 }

 updateFilterCategory(keys, group, collection) {
  if (!Array.isArray(keys)) return 0;
  const g = String(group || '我的滤镜').trim().slice(0, 80) || '我的滤镜';
  const c = String(collection || '未分类').trim().slice(0, 80) || '未分类';
  let count = 0;
  for (const key of keys) {
   const item = this.items.find(x => x.id === key && x.kind === 'filter');
   if (item) {
    item.group = g;
    item.collection = c;
    count++;
   }
  }
  if (count) this.save();
  return count;
 }

 async removeRaw(key) {
  if(!await this.removeRaws([key]))throw Error('原片记录不存在');
 }

 async removeRaws(keys) {
  if (!Array.isArray(keys)) return 0;
  let count = 0;
  for (const key of keys) {
   const item = this.items.find(x => x.id === key && x.kind === 'raw');
   if (!item) continue;
   if(!item.linked&&within(this.root,item.file))await fs.promises.rm(path.dirname(item.file), { recursive: true, force: true });
   this.items = this.items.filter(x => x.id !== key);
   count++;
  }
  if (count) this.save();
  return count;
 }

 async clearRaws() {
  const rawKeys = this.items.filter(x => x.kind === 'raw').map(x => x.id);
  return this.removeRaws(rawKeys);
 }

 histogramSource(key) {
  const item = this.find(key);
  if (item.kind !== 'raw' || !/\.(nef|nrw)$/i.test(item.file)) throw Error('请选择 RAW 照片');
  const stat = fs.lstatSync(item.file);
  if (!stat.isFile() || stat.isSymbolicLink() ||
      (!item.linked && !within(fs.realpathSync(this.root), fs.realpathSync(item.file)))) throw Error('RAW 路径无效');
  return {item,stat};
 }

 embeddedPreview(item,stat,decodeVerifier) {
  const key=JSON.stringify([item.file,stat.size,stat.mtimeMs]);
  const previous=this.previewReads.get(key);
  if(previous&&previous.verifier===decodeVerifier&&previous.expires>Date.now())return previous.promise;
  const row={verifier:decodeVerifier,expires:Infinity};
  row.promise=extractBestJpeg(item.file,stat.size,{mode:'preview',decodeVerifier}).then(result=>{
   row.expires=Date.now()+1200;
   if(!result&&this.previewReads.get(key)===row)this.previewReads.delete(key);
   return result;
  },error=>{
   if(this.previewReads.get(key)===row)this.previewReads.delete(key);
   throw error;
  });
  this.previewReads.set(key,row);
  if(this.previewReads.size>4)this.previewReads.delete(this.previewReads.keys().next().value);
  return row.promise;
 }

 async rawHistogram(key, {decodeToBitmap, decodeVerifier, sdkFallback} = {}) {
  const {item,stat} = this.histogramSource(key);
  const picked=await this.embeddedPreview(item,stat,decodeVerifier||(async buffer=>Boolean(await decodeToBitmap(buffer))));
  const pixels=picked&&await decodeToBitmap(picked.buffer);
  if(pixels)return computeHistogramFromBgra(pixels.bitmap,pixels.width,pixels.height);
  const fallback=await sdkFallback?.(item);
  if(fallback?.luma)return fallback;
  throw Error('无可用 RAW 预览');
 }

 async preview(key, { decodeVerifier = null, sdkFallback = null } = {}) {
  const {item,stat}=this.histogramSource(key);
  const picked=await this.embeddedPreview(item,stat,decodeVerifier);
  const orientation = item.orientation || readOrientation(item.file);
  if (picked?.buffer) {
   const oriented = withOrientationExif(picked.buffer, orientation);
   const sizeLabel = picked.width > 0 && picked.height > 0 ? ` (${picked.width}×${picked.height})` : '';
   return {
    url: 'data:image/jpeg;base64,' + oriented.toString('base64'),
    orientation,
    width: picked.width,
    height: picked.height,
    source: `相机内嵌JPEG${sizeLabel} · 原始预览，尚未套用所选滤镜`
   };
  }
  if (typeof sdkFallback === 'function') {
   const fb = await sdkFallback(item);
   if (fb?.url) {
    return {
     ...fb,
     source: fb.source || 'SDK 原始预览（未套滤镜 · 无可用内嵌 JPEG）',
     isSdkRawFallback: true
    };
   }
  }
  throw Error('未发现可用内嵌JPEG，需SDK显影预览');
 }

 async thumbnail(key, { decodeVerifier = null } = {}) {
  const item = this.find(key);
  if (item.kind !== 'raw') throw Error('请选择RAW样片');
  const picked = await extractBestJpeg(item.file, item.bytes, { mode: 'thumbnail', decodeVerifier });
  const orientation = item.orientation || readOrientation(item.file);
  if (!picked?.buffer) return { url: null, orientation };
  return {
   url: 'data:image/jpeg;base64,' + withOrientationExif(picked.buffer, orientation).toString('base64'),
   orientation,
   width: picked.width,
   height: picked.height
  };
 }
}

module.exports = { Library, computeHistogramFromBgra, computeHistogramFromRgb16, readOrientation, withOrientationExif, validateJpegStructure, parseTiffJpegCandidates, scanJpegCandidates, extractBestJpeg };

// 云创档案只作为数据读取。所有文件名和外部地址均在主进程重新验证。
const {parseNp3}=require('./np3.cjs');
const archiveURL='https://aaronyfdesign.github.io/nikon-colorscheme-archive/data/nikon-recipes.js';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function archiveUrl(s,type){
 if(typeof s!=='string'||/[\x00-\x1f\x7f\\]/.test(s)||s.length>2048)throw Error('无效地址');
 const u=new URL(s),p=decodeURIComponent(u.pathname);
 if(/[\x00-\x1f\x7f]/.test(decodeURIComponent(s)))throw Error('地址含控制字符');
 if(u.protocol!=='https:'||u.username||u.password||u.port||/[\x00-\x1f\\%]|\/\.\.?\//.test(p)||
 !({index:u.href===archiveURL,photo:u.hostname==='s3plus.meituan.net',
 source:u.hostname==='imagingcloud.nikon.com.cn'&&/^\/recipe\/release\/detail\/?$/.test(p),
 file:u.hostname==='raw.githubusercontent.com'&&/^\/shouryan01\/Nikon-Recipes\/.+\.np3$/i.test(p)})[type])throw Error('非许可档案地址');
 return u.href;
}
function parseArchive(text,previous=0){
 const match=/^\s*window\.__NIKON_ARCHIVE__\s*=\s*(\{[\s\S]*\})\s*;?\s*$/.exec(text);
 if(!match||text.length>8*1024*1024)throw Error('档案格式错误');
 const {meta,recipes}=JSON.parse(match[1]);
 if(!Array.isArray(recipes)||!recipes.length||recipes.length>2000||recipes.length<previous*.8||meta?.total!==recipes.length)throw Error('档案数量异常');
 const ids=new Set();
 for(const r of recipes){
  for(const key of ['fullName','creator','creatorPosition','description','design','reason','categoryName','selectionHint','boundary','publicDate']){
   if(r[key]!=null&&typeof r[key]!=='string')throw Error('档案字段异常');
  }
  if(typeof r.id!=='string'||!/^[\w-]{1,80}$/.test(r.id)||ids.has(r.id)||typeof r.name!=='string'||!r.name.trim()||r.name.length>180||
   JSON.stringify(r).length>64000||[r.searchAliases,r.sceneTags,r.subTags].some(a=>a!=null&&(!Array.isArray(a)||a.some(x=>typeof x!=='string')))||
   (r.np3&&(!/^[a-f0-9]{64}$/.test(r.np3.sha256)||!['review','matched'].includes(r.np3.status))))throw Error('无效档案记录');
  ids.add(r.id);
 }
 return recipes;
}
function pictureType(b){
 let w,h,type;
 if(b.subarray(0,8).toString('hex')==='89504e470d0a1a0a'&&b.toString('ascii',12,16)==='IHDR'){
  type='png';w=b.readUInt32BE(16);h=b.readUInt32BE(20);
 }else if(b[0]===255&&b[1]===216&&b[2]===255){
  type='jpeg';
  for(let i=2;i+9<b.length&&b[i]===255;){
   const marker=b[i+1],len=b.readUInt16BE(i+2);
   if([192,193,194].includes(marker)){h=b.readUInt16BE(i+5);w=b.readUInt16BE(i+7);break;}
   if(len<2)break;i+=len+2;
  }
 }else if(b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'){
  type='webp';
  switch(b.toString('ascii',12,16)){
   case 'VP8X':w=b.readUIntLE(24,3)+1;h=b.readUIntLE(27,3)+1;break;
   case 'VP8 ':w=b.readUInt16LE(26)&16383;h=b.readUInt16LE(28)&16383;break;
   case 'VP8L':w=(b.readUInt16LE(21)&16383)+1;h=((b.readUInt32LE(21)>>14)&16383)+1;
  }
 }
 if(!w||!h||w*h>32000000||Math.max(w,h)>12000)throw Error('样片格式或尺寸不符');
 return type;
}
const normal=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/\.np3$/,'').replace(/[^\p{L}\p{N}]/gu,'');
function variants(s){
 const n=String(s||'').normalize('NFKC').replace(/\.np3$/i,'');
 return [normal(n),normal(n.replace(/^\d+[\s_.-]+/,'').replace(/[_-][a-f0-9]{6,64}$/i,''))].filter(Boolean);
}
function managedDir(root,name){
 if(typeof name!=='string'||!/^[\w-]+$/.test(name))throw Error('非法目录');
 const dir=path.join(root,name);
 if(!fs.existsSync(dir))fs.mkdirSync(dir);
 const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.isSymbolicLink()||!within(root,fs.realpathSync(dir)))throw Error('非受管目录');
 return dir;
}
function checkedBytes(file,hash){
 const st=fs.lstatSync(file);
 if(st.isSymbolicLink()||!st.isFile()||st.size>(/\.cube$/i.test(file)?16777216:4194304)||st.nlink!==1)throw Error('非独立滤镜文件');
 const b=fs.readFileSync(file);
 if(sha(b)!==hash)throw Error('实体摘要已变化');
 return b;
}
function verifyCloudBundle(dir){
 const readFile=(parent,name,limit)=>{
  const file=path.join(parent,safeName(name)),st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.size>limit)throw Error('无效快照文件 '+name);
  return fs.readFileSync(file);
 };
 const files=path.resolve(dir,'np3');
 for(const d of [dir,files])if(!fs.lstatSync(d).isDirectory())throw Error('快照目录异常');
 const manifest=JSON.parse(readFile(dir,'manifest.json',1048576));
 const data=readFile(dir,'catalog.json',8388608);
 if(manifest.source!==archiveURL||manifest.catalogSha256!==sha(data)||manifest.entries.length!==151)throw Error('快照清单校验失败');
 const rows=parseArchive('window.__NIKON_ARCHIVE__ = {"meta":{"total":151},"recipes":'+data+'}');
 const entries=new Map(manifest.entries.map(e=>[e.id,e])),names=new Set(),hashes=new Set();
 if(fs.readdirSync(dir).length!==3||entries.size!==rows.length)throw Error('快照目录或条目异常');
 for(const r of rows){
  const e=entries.get(r.id);
  if(!e)throw Error('缺少配方索引');
  if(!e.file){
   if(!e.reason||e.rejectedSha256!==r.np3?.sha256)throw Error('缺少排除原因');
   continue;
  }
  if(e.file!==r.np3?.fileName||!/\.np3$/i.test(e.file)||e.sha256!==r.np3.sha256)throw Error('站点清单不一致');
  const parsed=parseNp3(readFile(files,e.file,4194304));
  if(parsed.sha256!==e.sha256||parsed.renderMode!==e.mode)throw Error('快照实体校验失败 '+e.file);
  hashes.add(e.sha256);names.add(e.file.toLowerCase());
 }
 if(names.size!==141||hashes.size!==141||fs.readdirSync(files).length!==141)throw Error('快照含重复或额外实体');
 return {rows,entries,files};
}
function cloudFields(r){
 return {cloudId:r.id,cloudVersion:sha(JSON.stringify(r)),cloudStatus:r.np3.status,
  displayName:r.name,creator:r.creator,cloudScenes:[...new Set([...r.sceneTags||[],...r.subTags||[]])],cloudTags:[...r.searchAliases||[],...r.sceneTags||[],...r.subTags||[],r.categoryName,r.design,r.reason,r.selectionHint]};
}
function measureRecipe(file){
 const p=require('./np3.cjs').readNp3(file),v=p.fields;
 const triplet=key=>({hue:v[key+'.hue'],saturation:v[key+'.saturation'],lightness:v[key+'.lightness']});
 const group=(prefix,names)=>Object.fromEntries(names.map(n=>[n,triplet(prefix+'.'+n)]));
 let toneCurve=null;
 if(p.udc){
  const b=fs.readFileSync(file);
  let i=4;
  while(i+8<=b.length&&b.readUInt32BE(i)!==2)i+=8+b.readUInt32BE(i+4);
  const block=b.subarray(i+8,i+8+578);
  if(sha(block)!==p.udc.sha256)throw Error('曲线校验失败');
  toneCurve={points:Array.from({length:p.udc.pointCount},(_,k)=>({x:block[9+k*2],y:block[10+k*2]})),
   lut:p.udc.lut257.map(y=>255*y/32767)};
 }
 return {label:p.label,base:p.base,schema:p.schema,sha256:p.sha256,values:p.values,
  basic:{...Object.fromEntries(Object.entries(v).slice(0,9)),quickSharp:p.quickSharp},
  colorBlender:group('blender',['red','orange','yellow','green','cyan','blue','purple','magenta']),
  colorGrading:{zones:group('grading',['highlight','midtone','shadow']),blending:v.blending,balance:v.balance},toneCurve};
}
class CloudArchive{
 async seed(dir){
  if(this.seeding)return this.seeding;
  if(this.controller)throw Error('请等待云创同步完成');
  this.seeding=this.install(dir);
  try{return await this.seeding;}finally{this.seeding=null;}
 }
 async install(dir){
  const {rows,entries,files}=verifyCloudBundle(dir);
  if(!this.rows.length){
   atomic(path.join(this.dir,'catalog.json'),rows);
   this.rows=rows;
  }
  this.excluded=new Map([...entries].filter(([,e])=>e.rejectedSha256));
  const current=new Map(this.rows.map(r=>[r.id,r]));
  const bound=new Set(this.lib.items.flatMap(x=>[x.cloudId,x.pausedId]));
  const missing=rows.filter(r=>entries.get(r.id).file&&!bound.has(r.id)&&!this.state.removedIds?.includes(r.id)&&current.get(r.id)?.np3?.sha256===r.np3.sha256);
  const results=[],first=!this.lib.items.length;
  for(let i=0;i<missing.length;i+=12){
   const batch=missing.slice(i,i+12);
   const imported=await this.lib.import(batch.map(r=>path.join(files,r.np3.fileName)),{group:'云创档案'});
   for(const r of batch){
    const item=this.lib.items.find(x=>x.kind==='filter'&&x.presetType!=='cube'&&x.sha256===r.np3.sha256);
    if(!item||item.cloudId&&item.cloudId!==r.id)throw Error('无法登记云创配方 '+r.name);
    if(item.cloudId)continue;
    Object.assign(item,cloudFields(r));
    if(item.group==='云创档案'){item.collection=r.categoryName;delete item.sourceDir;}
   }
   results.push(...imported);this.lib.save();
  }
  if(first){
   const order=new Map(rows.map((r,i)=>[r.id,i]));
   this.lib.items.sort((a,b)=>(order.get(a.cloudId)??Infinity)-(order.get(b.cloudId)??Infinity));
   this.lib.save();
  }
  return results;
 }
 detail(recipe,filterId){
  const item=this.lib.items.find(x=>x.kind==='filter'&&(filterId?x.id===filterId:x.cloudId===recipe));
  const row=this.rows.find(x=>x.id===(item?.cloudId||recipe));
  if(!row&&!item)return null;
  const out={...row,name:row?.name||item?.name,localName:item?.name,creator:row?.creator||item?.creator,
   categoryName:row?.categoryName||item?.collection,filterId:item?.id};
  if(item){
   try{
    const file=this.lib.find(item.id).file;
    if(!within(this.lib.root,fs.realpathSync(file)))throw Error('配方路径越界');
    if(item.presetType==='cube'){
     const {size,title,domainMin,domainMax,sha256}=require('./np3.cjs').readPreset(file);
     if(sha256!==item.sha256)throw Error('LUT 文件已变化');
     return {...out,cube:{size,title,domainMin,domainMax,sha256}};
    }
    const measured=measureRecipe(file);
    if(measured.sha256!==item.sha256)throw Error('文件已变化');
    out.measured=measured;
   }catch(e){out.problem=e.message;}
  }else if(row?.np3?.sha256===this.excluded?.get(row?.id)?.rejectedSha256)out.problem=this.excluded?.get(row?.id)?.reason;
  return out;
 }

 constructor(lib,metadata=new Map(),request=fetch){
  this.lib=lib;this.metadata=metadata;this.request=request;
  this.dir=managedDir(lib.root,'cloud-archive');
  this.config=path.join(this.dir,'state.json');
  this.pending=path.join(this.dir,'pending.json');
  this.state=read(this.config,{});
  this.rows=read(path.join(this.dir,'catalog.json'),[]);
  this.progress={};this.active=0;this.wait=[];this.stop=new AbortController();
  this.recover();
  this.state.superseded||={};
  for(const x of lib.items)if(x.replaced)this.state.superseded[x.id]=x.replaced;
 }
 save(){atomic(this.config,this.state);}
 async get(url,type,signal=this.stop.signal,headers={}){
  url=archiveUrl(url,type);
  if(this.active>=3)await new Promise(done=>this.wait.push(done));else this.active++;
  try{
   for(let attempt=0;attempt<2;attempt++){
    signal.throwIfAborted();
    const timeout=AbortSignal.any([signal,this.stop.signal,AbortSignal.timeout(15000)]);
    try{
     const res=await this.request(url,{headers,redirect:'error',signal:timeout,credentials:'omit'});
     if(res.status===304&&type==='index')return null;
     if(!res.ok)throw Error('HTTP '+res.status);
     let size=0;
     const hash=crypto.createHash('sha256'),chunks=[];
     for await(const chunk of res.body){
      if((size+=chunk.length)>({file:4194304,photo:12582912,index:8388608})[type]){await res.body.cancel?.().catch(()=>{});throw Error('超出下载限制');}
      chunks.push(chunk);hash.update(chunk);
     }
     return {data:Buffer.concat(chunks),hash:hash.digest('hex'),etag:res.headers.get('etag'),modified:res.headers.get('last-modified')};
    }catch(e){if(attempt||signal.aborted||this.stop.signal.aborted||e.message.includes('限制'))throw e;}
   }
  }finally{const next=this.wait.shift();if(next)next();else this.active--;}
 }
 async image(r){
  const url=archiveUrl(r.image,'photo'),dir=managedDir(this.dir,'samples'),file=path.join(dir,sha(url));
  let b;
  if(fs.existsSync(file)){
   const st=fs.lstatSync(file);if(st.isSymbolicLink()||st.size>12582912)throw Error('无效样片缓存');
   b=fs.readFileSync(file);
  }else{
   b=(await this.get(url,'photo')).data;pictureType(b);
   if(!fs.existsSync(file))fs.writeFileSync(file,b,{flag:'wx'});
   const files=fs.readdirSync(dir).filter(x=>/^[a-f0-9]{64}$/.test(x)).map(x=>path.join(dir,x)).map(f=>({f,s:fs.lstatSync(f)})).sort((a,b)=>b.s.mtimeMs-a.s.mtimeMs);
   let used=0;for(const {f,s} of files)if(s.isFile()&&(used+=s.size)>128*1024*1024)fs.unlinkSync(f);
  }
  return 'data:image/'+pictureType(b)+';base64,'+b.toString('base64');
 }
 archived(hash){
  if(typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))return null;
  const root=managedDir(this.dir,'versions');
  if(!fs.existsSync(path.join(root,hash)))return null;
  const dir=managedDir(root,hash),name=fs.readdirSync(dir).find(x=>/\.(np3|cube)$/i.test(x));
  if(!name)return null;
  const file=path.join(dir,safeName(name));
  checkedBytes(file,hash);return file;
 }
 pin(item){
  if(!/\.(np3|cube)$/i.test(item.name))throw Error('无法归档此格式');
  const cached=this.archived(item.sha256);
  if(!/^[a-f0-9]{64}$/.test(item.sha256))throw Error('无效摘要');
  const dir=managedDir(managedDir(this.dir,'versions'),item.sha256);
  const file=path.join(dir,safeName(item.name));
  if(cached&&fs.existsSync(file)){checkedBytes(file,item.sha256);return file;}
  const b=checkedBytes(item.file,item.sha256);
  fs.writeFileSync(file,b,{flag:'wx'});fs.chmodSync(file,0o444);
  checkedBytes(file,item.sha256);return file;
 }
 skip(name,hash){
  return Object.values(this.state.superseded).some(rows=>rows.some(v=>v.name===name.toLowerCase()||v.hash===hash));
 }
 recover(){
  const tx=read(this.pending,null);
  if(!tx)return;
  const {before,after,token}=tx,dir=managedDir(this.lib.root,after.id);
  const target=path.join(dir,safeName(after.name)),tmp=path.join(dir,safeName(token));
  if(!/^[a-f0-9-]{36}\.old$/.test(token)||!after.name.toLowerCase().endsWith('.np3')||before&&(!before.name.toLowerCase().endsWith('.np3')||before.id!==after.id))throw Error('无效的恢复记录');
  const committed=this.lib.items.some(x=>x.id===after.id&&x.cloudToken===after.cloudToken);
  if(!committed){
   if(fs.existsSync(target)&&(!before||before.name.toLowerCase()!==after.name.toLowerCase()||fs.existsSync(tmp))){
    checkedBytes(target,after.sha256);fs.unlinkSync(target);
   }
   if(before&&fs.existsSync(tmp)){
    checkedBytes(tmp,before.sha256);fs.renameSync(tmp,path.join(dir,safeName(before.name)));
   }
  }else if(fs.existsSync(tmp)){checkedBytes(tmp,before.sha256);fs.unlinkSync(tmp);}
  if(fs.existsSync(tmp+'.new'))fs.unlinkSync(tmp+'.new');
  fs.unlinkSync(this.pending);
 }
 commit(before,after,data){
  this.recover();
  const dir=managedDir(this.lib.root,after.id),target=path.join(dir,safeName(after.name));
  if(!/\.np3$/i.test(after.name)||sha(data)!==after.sha256)throw Error('无效 NP3');
  const index=this.lib.items.indexOf(before);
  if(before&&(index<0||before.kind!=='filter'||before.presetType==='cube'||before.linked||path.resolve(before.file)!==path.join(dir,safeName(before.name))))throw Error('滤镜归属已变化');
  if(fs.existsSync(target)&&target.toLowerCase()!==before?.file.toLowerCase())throw Error('同名文件冲突');
  const space=fs.statfsSync(dir);
  if(space.bavail*space.bsize<data.length+(before?.bytes||0)+8388608)throw Error('备份空间不足');
  if(before)this.pin(before);
  const token=id()+'.old',tmp=path.join(dir,token);
  Object.assign(after,{file:target,cloudToken:after.cloudToken && after.cloudToken!==before?.cloudToken?after.cloudToken:id(),bytes:data.length});
  atomic(this.pending,{before,after,token,phase:'prepared'});
  try{
   fs.writeFileSync(tmp+'.new',data,{flag:'wx'});checkedBytes(tmp+'.new',after.sha256);
   if(before){checkedBytes(before.file,before.sha256);fs.renameSync(before.file,tmp);}
   fs.renameSync(tmp+'.new',target);
   if(before)this.lib.items[index]=after;else this.lib.items.push(after);
   try{this.lib.save();this.state.superseded[after.id]=after.replaced||[];}catch(e){if(before)this.lib.items[index]=before;else this.lib.items.pop();throw e;}
  }finally{this.recover();}
 }


 restore(){
  if(this.controller)throw Error('请先停止同步');
  let count=0;
  for(const old of this.state.undo||[]){
   const current=this.lib.items.find(x=>x.id===old.id);
   if(!current||current.cloudToken!==old.expected)continue;
   this.commit(current,{...old.item,group:current.group,collection:current.collection,favorite:current.favorite,pausedVersion:current.cloudVersion,pausedId:current.cloudId},checkedBytes(this.archived(old.item.sha256),old.item.sha256));
   count++;
  }
  this.save();return count;
 }
 async catalog(local){
  if(local)return this.rows;
  const headers={};
  if(this.rows.length&&this.state.etag)headers['If-None-Match']=this.state.etag;
  if(this.rows.length&&this.state.modified)headers['If-Modified-Since']=this.state.modified;
  const reply=await this.get(archiveURL,'index',this.controller.signal,headers);
  if(!reply||reply.hash===this.state.digest&&this.rows.length){this.state.errors=0;return this.rows;}
  let rows;
  try{rows=parseArchive(reply.data.toString(),this.rows.length);}
  catch(e){this.state.errors=(this.state.errors||0)+1;throw Error(this.state.errors>=2?'上游结构变更，已暂停自动同步':e.message);}
  atomic(path.join(this.dir,'catalog.json'),rows);
  Object.assign(this.state,{etag:reply.etag,modified:reply.modified,digest:reply.hash,errors:0});
  return rows;
 }
 candidates(r,profile){
  const filters=this.lib.items.filter(x=>x.kind==='filter'&&x.presetType!=='cube');
  const bound=filters.filter(x=>x.cloudId===r.id||x.pausedId===r.id);
  const exact=filters.filter(x=>x.sha256===r.np3.sha256);
  if(bound.length||exact.length){
   const all=[...new Set([...bound,...exact])];
   if(all.length!==1||all[0].cloudId&&all[0].cloudId!==r.id)return {conflict:all};
   return {item:all[0],method:bound.length?'bound':'exact'};
  }
  const names=new Set([r.name,r.np3.fileName,r.np3.internalName,...r.searchAliases||[]].flatMap(variants));
  const nearby=filters.filter(x=>!x.cloudId&&!x.pausedId&&variants(x.name).some(n=>names.has(n)));
  if(!nearby.length)return {method:'added'};
  if(nearby.length===1){
   const x=nearby[0],author=x.creator||this.metadata.get(x.sha256)?.creator;
   try{
    const old=parseNp3(checkedBytes(x.file,x.sha256));
    if(normal(old.label)&&normal(old.label)===normal(profile.label)&&
      (author?normal(author)===normal(r.creator):JSON.stringify(old.values)===JSON.stringify(profile.values)))return {item:x,method:'confirmed'};
   }catch{}
  }
  return {conflict:nearby};
 }
 async sync(local=false,binding=null){
  if(this.controller||this.seeding)throw Error('同步正在进行');
  this.controller=new AbortController();
  const signal=this.controller.signal,start=Date.now();
  const p=this.progress={total:0,done:0,exact:0,bound:0,confirmed:0,added:0,renamed:0,replaced:0,updated:0,missing:0,conflicts:[],failed:[],changes:[],removed:[]};
  let undo=[];
  try{
   const rows=await this.catalog(local);
   p.removed=this.rows.filter(x=>!rows.some(y=>y.id===x.id)).map(x=>x.name);
   this.rows=rows;
   const byId=new Map(rows.map(x=>[x.id,x]));
   let dirty=false;
   for(const x of this.lib.items)if(x.presetType!=='cube'&&x.cloudId){
    const status=byId.has(x.cloudId)?byId.get(x.cloudId).np3?.status||'缺文件':'已撤下';
    if(status!==x.cloudStatus){x.cloudStatus=status;dirty=true;}
   }
   if(dirty)this.lib.save();
   const pending=rows.filter(r=>!binding||r.id===binding.recipe);
   p.total=pending.length;
   const worker=async()=>{
    while(pending.length&&!signal.aborted){
     const r=pending.shift(),n=r.np3;
     try{
      if(!n){p.missing++;continue;}
      if(this.state.removedIds?.includes(r.id)||this.excluded?.get(r.id)?.rejectedSha256===n.sha256)continue;
      const name=safeName(n.fileName),version=sha(JSON.stringify(r));
      if(!/\.np3$/i.test(name))throw Error('后缀无效');
      const url=archiveUrl(n.downloadUrl,'file');
      const existing=this.lib.items.find(x=>x.kind==='filter'&&x.presetType!=='cube'&&x.sha256===n.sha256);
      if(this.lib.items.some(x=>x.pausedId===r.id&&x.pausedVersion===version))continue;
      if(existing?.cloudId===r.id&&existing.cloudVersion===version&&existing.name===name){checkedBytes(existing.file,n.sha256);p.bound++;continue;}
      let data;
      if(existing)data=checkedBytes(existing.file,n.sha256);
      else{
       const cache=path.join(managedDir(this.dir,'downloads'),n.sha256+'.bin');
       if(fs.existsSync(cache))data=checkedBytes(cache,n.sha256);
       else{
        const reply=await this.get(url,'file',signal);
        if(reply.hash!==n.sha256)throw Error('下载摘要不符');
        data=reply.data;
        const tmp=cache+'.'+id();
        fs.writeFileSync(tmp,data,{flag:'wx'});fs.renameSync(tmp,cache);
       }
      }
      signal.throwIfAborted();
      const profile=parseNp3(data);
      const match=this.candidates(r,profile);
      if(match.conflict){
       const options=match.conflict.filter(x=>!x.cloudId&&!existing&&!x.pausedId);
       const selected=options.find(x=>x.id===binding?.filter);
       if(!selected){p.conflicts.push({recipe:r.id,name:r.name,options:options.map(x=>({id:x.id,name:x.name}))});continue;}
       match.item=selected;match.method='confirmed';
      }
      const item=match.item;
      if(binding&&item?.id!==binding.filter)throw Error('候选项已变化，请重新核对');
      if(item?.pausedVersion===version)continue;
      
      const oldMeta=this.metadata.get(item?.sha256);
      const after={kind:'filter',id:item?.id||id(),created:new Date().toISOString(),orientation:1,group:'云创档案',collection:r.categoryName||'未分类',
       favorite:oldMeta?.favorite,...item,name,sha256:n.sha256,cloudId:r.id,cloudVersion:version,pausedVersion:null,pausedId:null,
       ...cloudFields(r),
       replaced:[...item?.replaced||[]]};
      const changed=item&&(item.sha256!==n.sha256||item.name!==name);
      const priorUndo=this.state.undo;
      if(changed){
       after.replaced.push({name:item.name.toLowerCase(),hash:item.sha256});
       after.cloudToken=id();
       undo.push({id:item.id,item,expected:after.cloudToken});
       this.state.undo=[...undo];this.save();
      }
      try{this.commit(item,after,data);}
      catch(e){
       if(changed){undo.pop();this.state.undo=priorUndo;this.save();}
       throw e;
      }
      if(item&&!changed){
       const last=this.state.undo?.find(x=>x.expected===item.cloudToken);
       if(last)last.expected=after.cloudToken;
      }
      p[match.method]++;
      if(item&&item.name!==name)p.renamed++;
      if(item&&item.sha256!==n.sha256)p.replaced++;
      if(item)p.updated++;
      p.changes.push((item?item.name+' → ':'新增 ')+name);
     }catch(e){if(!signal.aborted)p.failed.push(r.name+' · '+e.message);}
     finally{p.done++;}
     await new Promise(resolve=>setImmediate(resolve));
    }
   };
   await Promise.all([worker(),worker(),worker()]);
   if(signal.aborted)p.error='同步已取消';
   else if(!local)this.state.success=Date.now();
  }catch(e){p.error=signal.aborted?'同步已取消':e.message;}
  finally{p.ms=Date.now()-start;this.controller=null;if(binding&&this.state.report){
   const old=this.state.report;
   old.conflicts=old.conflicts.filter(x=>x.recipe!==binding.recipe||!p.updated);
   old.changes.push(...p.changes);old.failed.push(...p.failed);
   old.renamed+=p.renamed;old.replaced+=p.replaced;
  }else this.state.report=p;
  this.save();}
  return p;
 }
}
Object.assign(module.exports,{CloudArchive,verifyCloudBundle,measureRecipe,parseArchive,archiveUrl,pictureType,variants});


