const { clipboard, app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell, nativeTheme, screen, powerMonitor } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CloudArchive,archiveUrl,Library,computeHistogramFromRgb16,computeHistogramFromBgra,withOrientationExif,readOrientation } = require('./imports.cjs');
const { Journal } = require('./logs.cjs');
const { Pairing } = require('./pairing.cjs');
const { Queue } = require('./queue.cjs');
const { Storage } = require('./storage.cjs');
const { SdkManager, CONCURRENCY_MODES } = require('./sdk-manager.cjs');
const { BridgeServer } = require('./server.cjs');
const { rankLanInterfaces } = require('./network.cjs');
const { makeBatchFolderName, recipeFolderSuffix, jpegOptions, isSafeLocalOutputPath, withExportRun, itemReceiptPath, atomicJournal, errorText } = require('./exporter.cjs');
const { readNp3,readPreset,cubeFormats } = require('./np3.cjs');
const { createNp3LutConverter } = require('./np3-lut-converter.cjs');
const { createSdkLutRuntime } = require('./sdk-lut-runtime.cjs');
const { exportSdkLutPack, importSdkLutPack } = require('./sdk-lut-pack.cjs');
const { runInstantExportJob } = require('./instant-exporter.cjs');
const { registerLutIpc } = require('./ipc-lut.cjs');
const { createUpdateChecker, validateUpdateUrl } = require('./update-check.cjs');
const { atomic, read, within, digest } = require('./core.cjs');

if (process.platform === 'win32') app.setAppUserModelId('com.nikonflow.flexiblecolor');
nativeTheme.themeSource = 'system';

const exeDir=path.dirname(app.getPath('exe')), portableDir=path.dirname(exeDir);
const portableRuntime=path.basename(exeDir).toLowerCase()==='runtime' &&
 (fs.existsSync(path.join(portableDir,'SdkRuntime'))||fs.existsSync(path.join(portableDir,'NikonFlow-FlexibleColor.exe')));
const root=path.resolve(process.env.NIKONFLOW_DATA||path.join(portableRuntime?portableDir:exeDir,'NikonFlowData'));
fs.mkdirSync(root, { recursive: true });
app.setName('Nikon Flow-灵活色彩');
app.setPath('userData', path.join(root, 'app'));
app.setPath('sessionData', path.join(root, 'session'));
app.setPath('crashDumps', path.join(root, 'crashes'));
app.commandLine.appendSwitch('disk-cache-dir', path.join(root, 'chromium-cache'));

let cloud;
function refreshCloudReferences(){
 const items=new Map(library.items.filter(x=>x.kind==='filter').map(x=>[x.id,x]));
 for(const row of server?.pushedFilters||[]){
  const item=items.get(row.filterId);
  if(item&&!row.acknowledged)Object.assign(row,{name:item.name,sha256:item.sha256,bytes:item.bytes});
 }
 return broadcast();
}
function startCloud(local=false,binding=null){
 if(cloud.controller){
  if(local&&!binding)cloud.recheck=true;
  return;
 }
 const before=new Map(library.items.filter(x=>x.kind==='filter').map(x=>[x.id,x.sha256]));
 cloud.sync(local,binding).then(()=>{
  for(const item of library.items)if(before.has(item.id)&&item.sha256!==before.get(item.id))compatibilityCache.delete(before.get(item.id));
  if(cloud.recheck&&!quitting&&cloud.state.auto&&!cloud.progress.error){
   cloud.recheck=false;setImmediate(()=>startCloud(true));
  }
  return refreshCloudReferences();
 }).catch(e=>journal.write('general','cloud.failed',{error:e.message}));
}
let main, floating, tray, server, journal, library, pairing, queue, storage, sdk, quitting = false;
let z30Sdk = null, z30SdkError = null, z30RuntimeDir = null, z30PreviewRequest = 0;
let sdkLut = null, sdkLutError = null;
const z30BaseCache = new Map(), z30PreviewCache = new Map(), z30ThumbCache = new Map();
let sdkBenchmark = null;
let sdkBenchmarkResult = null;
const benchmarkSignature = () => JSON.stringify([sdk.hardware.totalMemGb,sdk.hardware.cpuCount,sdk.config.folder,sdk.config.version||'1.47.0.3000',!!settings.useFastLut]);
function applySdkMode(){
 const measured=settings.sdkBenchmark;
 const valid=measured?.signature===benchmarkSignature()&&CONCURRENCY_MODES.includes(measured.mode)&&measured.mode!=='auto';
 if(settings.sdkConcurrencyMode==='auto'&&valid)sdk.setConcurrency(measured.mode);
 else sdk.setConcurrency(settings.sdkConcurrencyMode);
}
const smoke = process.argv.includes('--smoke') || process.argv.includes('--ui-check');
const capture = process.argv.includes('--smoke');
const iconFile = path.join(__dirname, process.platform === 'win32' ? '../assets/icon.ico' : '../assets/icon.png');

const verifyDecodedJpeg = buf => {
 try {
  const img = nativeImage.createFromBuffer(buf);
  const size = img.getSize();
  return !img.isEmpty() && size.width > 0 && size.height > 0;
 } catch (_) { return false; }
};

const exportFolders = new Set();
let exportResults = [];
let desktopBatches = [];
let batchProgress = null;
let batchDraining = false, logCount = 0;
let desktopDrain = null;
const phoneWorkers = new Map();
const phoneBatchCleanup = new Map();
let settings = {
 autoApprovePairing: true,
 allowPasswordlessPairing: false,
 useFastLut: false,
 renderEngine: 'official',
 z30Cam2nx: true,
 sdkBenchmarkPromptSeen: false,
 sdkConcurrencyMode: 'auto',
 workspaceDir: '',
 defaultPcOutputDir: '',
 phonePcOutputDir: '',
 liveShootGapMinutes: 30,
 autoStartNewBackupFolder: true,
 filterSyncMode: 'latest',
 renderCacheDir: '',
 renderCacheHighMiB: 2048,
 renderCacheLowMiB: 1536,
 np3LutSampleDir: '',
 np3LutCacheDir: '',
 np3LutOutDir: '',
 np3LutSizes: [65],
 np3LutSampleCount: 100,
 np3LutTotalWorkers: 'auto',
 np3LutParallelPresets: 'auto',
 np3LutAllowCurve: false,
 np3LutAutoCleanCache72h: true,
 customGroups: [],
 customCollections: [],
 hiddenGroups: [],
 hiddenCollections: [],
 groupOrder: [],
 collectionOrder: []
};
const catalog = app.isPackaged ? {filters:[]} : require('../assets/bundled-filter-catalog.json');
const catalogBySha = new Map(catalog.filters.map(x => [x.sha256, x]));
const compatibilityCache = new Map();

function initZ30Sdk() {
 const candidates = [
  path.resolve(path.dirname(app.getPath('exe')), '../Z30SdkRuntime'),
  path.resolve(__dirname, '../Z30SdkRuntime'),
  path.resolve(__dirname, '../../Z30SdkRuntime')
 ];
 z30RuntimeDir = candidates.find(dir => fs.existsSync(path.join(dir, 'z30-sdk.cjs'))) || null;
 if (!z30RuntimeDir) {
  z30Sdk = null;
  z30SdkError = '未检测到独立 Z30SdkRuntime 运行包';
  return null;
 }
 try {
  const { createZ30Sdk } = require(path.join(z30RuntimeDir, 'z30-sdk.cjs'));
  z30Sdk = createZ30Sdk(z30RuntimeDir, { cacheDir: path.join(root, 'z30-lut-cache'), maxLutEntries: 24 });
  z30SdkError = null;
  return z30Sdk;
 } catch (error) {
  z30Sdk = null;
  z30SdkError = error.message || String(error);
  journal?.write('render', 'z30.sdk.init.failed', { error: z30SdkError });
  return null;
 }
}

function initSdkLut() {
 const candidates = [
  path.resolve(path.dirname(app.getPath('exe')), '../SdkLutRuntime'),
  path.resolve(__dirname, '../SdkLutRuntime'),
  path.resolve(__dirname, '../../SdkLutRuntime')
 ];
 const runtimeDir = candidates.find(dir => fs.existsSync(path.join(dir, 'manifest.json'))) || null;
 try {
  sdkLut = createSdkLutRuntime({ runtimeDir, cacheDir: path.join(root, 'sdk-lut-cache'), maxMemoryEntries: 16 });
  sdkLutError = null;
  return sdkLut;
 } catch (error) {
  sdkLut = null;
  sdkLutError = error.message || String(error);
  journal?.write('render', 'sdklut.init.failed', { error: sdkLutError });
  return null;
 }
}

function invalidateZ30CachesForSha(sha256) {
 if (!sha256) {
  z30PreviewCache.clear();
  z30ThumbCache.clear();
  return;
 }
 const needle = ':' + String(sha256).toLowerCase() + ':';
 for (const k of [...z30PreviewCache.keys()]) {
  if (k.toLowerCase().includes(needle)) z30PreviewCache.delete(k);
 }
 for (const k of [...z30ThumbCache.keys()]) {
  if (k.toLowerCase().includes(needle)) z30ThumbCache.delete(k);
 }
}

function z30SdkStatus() {
 const lutInfo = sdkLut ? sdkLut.status() : { available: false, version: null, builtInCount: 0, userCount: 0, totalCount: 0 };
 const lutText = `同源 LUT ${lutInfo.totalCount} 款（内置 ${lutInfo.builtInCount} + 自建 ${lutInfo.userCount}）`;
 if (!z30Sdk) {
  return {
   available: Boolean(lutInfo.available),
   whiteboxAvailable: false,
   version: lutInfo.available ? lutInfo.version : null,
   gridSize: 65,
   license: lutInfo.available ? 'Nikon-SDK-Local-Fit' : 'MIT-NC',
   licenseNotice: '白盒兜底含非商业用途许可（MIT-NC）',
   sdkLutCount: lutInfo.totalCount,
   sdkLutBuiltIn: lutInfo.builtInCount,
   sdkLutUser: lutInfo.userCount,
   sdkLutRevision: lutInfo.revision || 0,
   cam2nxDefault: settings.z30Cam2nx !== false,
   renderEngine: settings.renderEngine === 'z30' ? 'z30' : 'official',
   message: lutInfo.available ? `已就绪 · ${lutText}｜ 白盒兜底不可用` : (z30SdkError || 'Z30 渲染 SDK 不可用'),
   error: z30SdkError || sdkLutError || null
  };
 }
 const info = z30Sdk.status();
 return {
  ...info,
  whiteboxAvailable: true,
  sdkLutCount: lutInfo.totalCount,
  sdkLutBuiltIn: lutInfo.builtInCount,
  sdkLutUser: lutInfo.userCount,
  sdkLutRevision: lutInfo.revision || 0,
  cam2nxDefault: settings.z30Cam2nx !== false,
  renderEngine: settings.renderEngine === 'z30' ? 'z30' : 'official',
  message: `已就绪 · ${lutText}｜ 白盒兜底 ${info.version}（MIT-NC 非商用 · 缓存 ${info.cachedCluts} 表）`,
  error: null
 };
}

function lruSet(map, key, val, limit) {
 if (map.has(key)) map.delete(key);
 while (map.size >= limit) map.delete(map.keys().next().value);
 map.set(key, val);
}

function pruneZ30RawCaches() {
 const validRawIds = new Set(library ? library.items.filter(x => x.kind === 'raw').map(x => x.id) : []);
 for (const key of z30BaseCache.keys()) {
  if (!validRawIds.has(key.split(':')[0])) z30BaseCache.delete(key);
 }
 for (const key of z30PreviewCache.keys()) {
  if (!validRawIds.has(key.split(':')[0])) z30PreviewCache.delete(key);
 }
 for (const key of z30ThumbCache.keys()) {
  if (!validRawIds.has(key.split(':')[0])) z30ThumbCache.delete(key);
 }
}

function resolveZ30Np3(input = {}) {
 let item = null;
 if (input.np3Id) {
  item = library.find(input.np3Id);
 } else if (input.np3Sha256) {
  item = library.items.find(x => x.kind === 'filter' && x.sha256 === input.np3Sha256) || null;
 }
 if (!item || item.kind !== 'filter') throw Error('未找到对应的灵活色彩 NP3 配方');
 if (item.presetType === 'cube' || /\.cube$/i.test(item.name || item.file || '')) {
  throw Error('3D LUT (.cube) 暂不由 Z30 白盒 SDK 预览，请使用官方 SDK 实显预览');
 }
 if (input.np3Sha256 && item.sha256 !== input.np3Sha256) throw Error('NP3 配方摘要不符');
 const file = cloud.pin(item);
 const libReal = fs.realpathSync(library.root);
 const real = fs.realpathSync(file);
 const st = fs.lstatSync(file);
 if (!st.isFile() || st.isSymbolicLink() || (!within(libReal, real) && !(cloud.dir && within(fs.realpathSync(cloud.dir), real)))) {
  throw Error('NP3 配方路径越界或无效');
 }
 return { item, file: real };
}

function z30RecipeCatalog() {
 if (!z30Sdk && !sdkLut) return [];
 const rows = [];
 const libReal = fs.realpathSync(library.root);
 for (const rawItem of library.items) {
  if (rawItem.kind !== 'filter') continue;
  if (rawItem.presetType === 'cube' || /\.cube$/i.test(rawItem.name || '')) continue;
  try {
   const lutEntry = sdkLut?.lookupBySha256(rawItem.sha256) || null;
   const file = rawItem.file;
   const st = fs.lstatSync(file);
   if (!st.isFile() || st.isSymbolicLink()) continue;
   if (!within(libReal, fs.realpathSync(file))) continue;
   let hasCurve = false;
   if (lutEntry) {
    hasCurve = Boolean(rawItem.hasUdc);
   } else if (z30Sdk) {
    const support = z30Sdk.checkSupport(file);
    if (!support.supported) continue;
    hasCurve = Boolean(support.hasCurve);
   } else {
    continue;
   }
   const source = catalogBySha.get(rawItem.sha256);
   rows.push({
    np3Id: rawItem.id,
    np3Sha256: rawItem.sha256,
    np3Name: rawItem.name,
    label: rawItem.displayName || source?.displayName || rawItem.name.replace(/\.np3$/i, ''),
    hasCurve,
    previewTier: lutEntry ? 'sdk-lut' : 'whitebox',
    lutSize: lutEntry ? lutEntry.size : 65,
    group: rawItem.group || '我的滤镜',
    collection: rawItem.collection || '未分类',
    creator: rawItem.creator || source?.creator || null
   });
  } catch (_) {}
 }
 rows.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
 return rows;
}

function letterboxThumbBgra(image, targetW = 288, targetH = 192) {
 const srcSize = image.getSize();
 const scale = Math.min(targetW / Math.max(1, srcSize.width), targetH / Math.max(1, srcSize.height));
 const w = Math.max(1, Math.min(targetW, Math.round(srcSize.width * scale)));
 const h = Math.max(1, Math.min(targetH, Math.round(srcSize.height * scale)));
 const resized = image.resize({ width: w, height: h, quality: 'good' });
 const rs = resized.getSize();
 const src = resized.toBitmap();
 const dst = Buffer.alloc(targetW * targetH * 4);
 for (let i = 0; i < dst.length; i += 4) { dst[i] = 0x25; dst[i + 1] = 0x25; dst[i + 2] = 0x25; dst[i + 3] = 0xff; }
 const ox = Math.floor((targetW - rs.width) / 2);
 const oy = Math.floor((targetH - rs.height) / 2);
 const copyW = Math.min(rs.width, targetW - ox);
 const copyH = Math.min(rs.height, targetH - oy);
 for (let y = 0; y < copyH; y++) {
  const sOff = y * rs.width * 4;
  const dOff = ((oy + y) * targetW + ox) * 4;
  src.copy(dst, dOff, sOff, sOff + copyW * 4);
 }
 return { width: targetW, height: targetH, bgra: dst };
}

function orientBgra8(bgra, width, height, orientation = 1) {
 const ori = Number(orientation) || 1;
 if (!Buffer.isBuffer(bgra) || width < 1 || height < 1 || bgra.length !== width * height * 4) {
  return { bgra, width, height, orientation: 1 };
 }
 if (ori <= 1 || ori > 8) return { bgra, width, height, orientation: 1 };
 const swap = ori >= 5;
 const outW = swap ? height : width;
 const outH = swap ? width : height;
 const out = Buffer.allocUnsafe(bgra.length);
 for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
   let dx = x, dy = y;
   switch (ori) {
    case 2: dx = width - 1 - x; dy = y; break;
    case 3: dx = width - 1 - x; dy = height - 1 - y; break;
    case 4: dx = x; dy = height - 1 - y; break;
    case 5: dx = y; dy = x; break;
    case 6: dx = height - 1 - y; dy = x; break;
    case 7: dx = height - 1 - y; dy = width - 1 - x; break;
    case 8: dx = y; dy = width - 1 - x; break;
   }
   const si = (y * width + x) * 4;
   const di = (dy * outW + dx) * 4;
   out[di] = bgra[si];
   out[di + 1] = bgra[si + 1];
   out[di + 2] = bgra[si + 2];
   out[di + 3] = bgra[si + 3];
  }
 }
 return { bgra: out, width: outW, height: outH, orientation: 1 };
}

function readJpegExifOrientation(buf) {
 try {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  let off = 2;
  while (off + 4 < buf.length && buf[off] === 0xff) {
   const marker = buf[off + 1];
   if (marker === 0xda || marker === 0xd9) break;
   const len = buf.readUInt16BE(off + 2);
   if (len < 2 || off + 2 + len > buf.length) break;
   if (marker === 0xe1 && len >= 16 && buf.subarray(off + 4, off + 10).toString('ascii') === 'Exif\0\0') {
    const tiff = buf.subarray(off + 10, off + 2 + len);
    const little = tiff.toString('ascii', 0, 2) === 'II';
    if (!little && tiff.toString('ascii', 0, 2) !== 'MM') return 1;
    const u16 = p => little ? tiff.readUInt16LE(p) : tiff.readUInt16BE(p);
    const u32 = p => little ? tiff.readUInt32LE(p) : tiff.readUInt32BE(p);
    if (tiff.length < 8) return 1;
    const ifd0 = u32(4);
    if (ifd0 + 2 > tiff.length) return 1;
    const n = u16(ifd0);
    for (let i = 0; i < n; i++) {
     const o = ifd0 + 2 + i * 12;
     if (o + 12 <= tiff.length && u16(o) === 274 && u16(o + 2) === 3) {
      const val = u16(o + 8);
      return val >= 1 && val <= 8 ? val : 1;
     }
    }
    return 1;
   }
   off += 2 + len;
  }
 } catch (_) {}
 return 1;
}

async function resolveZ30BaseImage(rawId, mode, maxEdge, verifyDecodedJpeg) {
 const { item, stat } = library.histogramSource(rawId);
 if (item.linked && (!item.sha256 || item.bytes !== stat.size || item.mtimeMs !== stat.mtimeMs)) {
  const hash = await digest(item.file);
  const after = fs.lstatSync(item.file);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.isSymbolicLink()) throw Error('校验期间原片发生变化');
  Object.assign(item, { sha256: hash, bytes: stat.size, mtimeMs: stat.mtimeMs });
  library.save();
 }
 const ori = (item.orientation && item.orientation >= 1 && item.orientation <= 8) ? item.orientation : (readOrientation(item.file) || 1);
 const key = [item.id, stat.size, stat.mtimeMs, mode, mode === 'thumb' ? '288x192' : maxEdge, 'o' + ori].join(':');
 if (z30BaseCache.has(key)) {
  const hit = z30BaseCache.get(key);
  z30BaseCache.delete(key);
  z30BaseCache.set(key, hit);
  return { ...hit, rawItem: item };
 }
 const picked = await library.embeddedPreview(item, stat, verifyDecodedJpeg);
 if (!picked?.buffer) throw Error('未发现可用内嵌 JPEG，无法使用 Z30 即刻 SDK 预览');
 const jpegOri = readJpegExifOrientation(picked.buffer);
 const targetOri = ori > 1 ? ori : jpegOri;
 // Electron 主进程 nativeImage.createFromBuffer 会忽略 EXIF Orientation，必须对 BGRA 像素级物理旋转
 let img = nativeImage.createFromBuffer(picked.buffer);
 if (img.isEmpty()) throw Error('内嵌预览解码失败');
 const rawSz = img.getSize();
 const needsOrient = targetOri > 1 && !(targetOri >= 5 && rawSz.height > rawSz.width);
 let entry;
 if (mode === 'thumb') {
  const workImg = (() => {
   if (!needsOrient) return img;
   const longest = Math.max(rawSz.width, rawSz.height);
   const pre = longest > 640
    ? (rawSz.width >= rawSz.height ? img.resize({ width: 640, quality: 'good' }) : img.resize({ height: 640, quality: 'good' }))
    : img;
   const ps = pre.getSize();
   const rot = orientBgra8(pre.toBitmap(), ps.width, ps.height, targetOri);
   return nativeImage.createFromBitmap(rot.bgra, { width: rot.width, height: rot.height });
  })();
  const box = letterboxThumbBgra(workImg, 288, 192);
  entry = { ...box, rawSha256: item.sha256 || '' };
 } else {
  const longest = Math.max(rawSz.width, rawSz.height);
  const scaled = longest > maxEdge
   ? (rawSz.width >= rawSz.height ? img.resize({ width: maxEdge, quality: 'good' }) : img.resize({ height: maxEdge, quality: 'good' }))
   : img;
  const rs = scaled.getSize();
  const bgra = scaled.toBitmap();
  const rot = needsOrient ? orientBgra8(bgra, rs.width, rs.height, targetOri) : { bgra, width: rs.width, height: rs.height };
  entry = { width: rot.width, height: rot.height, bgra: rot.bgra, rawSha256: item.sha256 || '' };
 }
 lruSet(z30BaseCache, key, entry, mode === 'thumb' ? 12 : 6);
 return { ...entry, rawItem: item };
}

async function decodeInstantFullBase(rawItem, verifyDecodedJpeg) {
 const { item, stat } = library.histogramSource(rawItem.id);
 const ori = (item.orientation && item.orientation >= 1 && item.orientation <= 8) ? item.orientation : (readOrientation(item.file) || 1);
 const picked = await library.embeddedPreview(item, stat, verifyDecodedJpeg);
 if (!picked?.buffer) throw Error('未发现可用内嵌 JPEG，无法使用即刻引擎导出');
 const jpegOri = readJpegExifOrientation(picked.buffer);
 const targetOri = ori > 1 ? ori : jpegOri;
 const img = nativeImage.createFromBuffer(picked.buffer);
 if (img.isEmpty()) throw Error('内嵌 JPEG 预览解码失败');
 const rawSz = img.getSize();
 const needsOrient = targetOri > 1 && !(targetOri >= 5 && rawSz.height > rawSz.width);
 const bgra = img.toBitmap();
 const rot = needsOrient ? orientBgra8(bgra, rawSz.width, rawSz.height, targetOri) : { bgra, width: rawSz.width, height: rawSz.height };
 return { width: rot.width, height: rot.height, bgra: rot.bgra, rawItem: item };
}
let sdkValidationPromise = null;
let previewRequest = 0, recentImports = [];

const activeTransfers = new Map();
const pendingTransferChanges = new Map();
const pendingPhoneBatchSettings = new Map();
const packagingPhoneJobs = new WeakSet();
const phoneBatchSettingsKey = (deviceId, batchId, entry) => JSON.stringify([deviceId,batchId,entry||'']);
const phoneImports = new Map();
let transferBroadcastTimer = null;
let lastTransferBroadcast = -Infinity;

function rememberedDirectory(folder, restrictSafe = false) {
 try {
  if(typeof folder!=='string'||!path.isAbsolute(folder)||(restrictSafe&&!isSafeLocalOutputPath(folder)))return undefined;
  const stat=fs.lstatSync(folder), real=fs.realpathSync(folder);
  if(!stat.isDirectory()||stat.isSymbolicLink()||path.resolve(folder).toLowerCase()!==real.toLowerCase())return undefined;
  if(restrictSafe&&(within(root,real)||within(real,root)))return undefined;
  return real;
 }catch(_){return undefined;}
}

function defaultLocalDialogRoot(){
 return rememberedDirectory(settings.lastImportDir,true)||rememberedDirectory(app.getPath('pictures'),true)||
  rememberedDirectory(app.getPath('documents'),true)||path.parse(app.getPath('exe')).root;
}

function snapBoundsToWorkArea(bounds, workArea, threshold = 24) {
 const out = { ...bounds };
 const right = workArea.x + workArea.width - bounds.width, bottom = workArea.y + workArea.height - bounds.height;
 if (Math.abs(bounds.x - workArea.x) <= threshold) out.x = workArea.x;
 else if (Math.abs(bounds.x - right) <= threshold) out.x = right;
 if (Math.abs(bounds.y - workArea.y) <= threshold) out.y = workArea.y;
 else if (Math.abs(bounds.y - bottom) <= threshold) out.y = bottom;
 return out;
}

function registerPhoneRaw(event) {
 if(!['upload.verified','job.queued'].includes(event.event))return;
 const row=storage.rows.find(item=>item.id===event.fileId&&item.deviceId===event.deviceId&&item.state==='verified');
 if(!row||!/\.(nef|nrw)$/i.test(row.name))return;
 const metadata={origin:'phone',deviceId:row.deviceId,sourceEntry:event.sourceEntry||row.sourceEntry||null,batchId:event.batchId||row.batchId||null,originJobId:event.jobId||null,originUploadId:row.id};
 const key=row.id;
 const pending=phoneImports.get(key);
 if(pending){for(const name of ['sourceEntry','batchId','originJobId'])if(metadata[name]&&!pending[name])pending[name]=metadata[name];return;}
 const updateMetadata=item=>{
  if(item?.origin!=='phone'||item.deviceId!==row.deviceId)return;
  const next={sourceEntry:metadata.sourceEntry,batchId:metadata.batchId,originBatchId:metadata.batchId,originJobId:metadata.originJobId};
  const changed=Object.keys(next).filter(name=>next[name]&&!item[name]);
  for(const name of changed)item[name]=next[name];
  if(changed.length)library.save();
 };
 const existing=library.items.find(item=>item.kind==='raw'&&item.deviceId===row.deviceId&&item.originUploadId===row.id);
 if(existing){updateMetadata(existing);return;}
 const source=path.join(row.path,row.name);
 if(!within(storage.root,source))return;
 phoneImports.set(key,metadata);
 setImmediate(async()=>{
  try{
   if(!fs.lstatSync(source).isFile()||!within(storage.root,fs.realpathSync(source)))return;
   const [result]=await library.import([source],undefined,metadata);
   if(result?.id)updateMetadata(library.find(result.id));
   if(result?.status==='failed')journal.write('general','phone.raw.import.failed',{fileId:key,error:result.error});
  }catch(err){journal.write('general','phone.raw.import.failed',{fileId:key,error:err.message});}
  finally{phoneImports.delete(key);broadcast();}
 });
}

function imported(rows, local = false) {
 if(cloud?.state.auto&&cloud.rows.length&&rows.some(x=>x.kind==='filter'&&x.status==='imported'&&!/\.cube$/i.test(x.name)))startCloud(true);
 if(local){
  const items=rows.filter(x=>x.kind==='raw'&&x.id).map(x=>library.find(x.id)).filter(x=>x.origin!=='phone');
  if(items.length){
   const dirs=new Set(items.map(x=>x.sourceDir));
   const dir=(dirs.size===1&&rememberedDirectory(items[0].sourceDir,true))||rememberedDirectory(settings.workspaceDir,true);
   if(dir)exportFolders.add(dir);
   settings.lastOutputDir=dir||'';
   settings.defaultPcOutputDir=dir||'';
   saveSettings();
  }
 }
 recentImports = rows.filter(x => x.status === 'imported' || x.status === 'duplicate').slice(0, 30);
 floating?.webContents.send('recent-imports', recentImports);
 broadcast();
 return rows;
}

function saveSettings() {
 atomic(path.join(root, 'settings.json'), settings);
}

function saveBatches() {
 atomic(path.join(root, 'desktop-batches.json'), desktopBatches);
}

function syncNativeTheme() {
 const color = nativeTheme.shouldUseDarkColors ? '#181818' : '#EDEDED';
 for (const win of [main, floating]) if (win && !win.isDestroyed()) {
  if(win===main)win.setBackgroundColor(color);
  win.webContents.send('native-theme', { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors });
  if (win === main && win.setTitleBarOverlay && win.getTitleBarOverlay?.()) win.setTitleBarOverlay({ color, symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#181818' });
 }
 return { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors, backgroundColor: color };
}
nativeTheme.on('updated', syncNativeTheme);

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { main?.show(); main?.focus(); });

function windowFor(file, opts) {
 const win = new BrowserWindow({
  icon: iconFile,
  backgroundColor: nativeTheme.shouldUseDarkColors ? '#181818' : '#EDEDED',
  autoHideMenuBar: true,
  ...opts,
  webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
 });
 win.setIcon(nativeImage.createFromPath(iconFile));
 win.loadFile(path.join(__dirname, 'ui', file));
 win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
 win.webContents.on('will-navigate', e => e.preventDefault());
 return win;
}

function fileDropBuffer(file){
 const header=Buffer.alloc(20);header.writeUInt32LE(20);header.writeUInt32LE(1,16);
 return Buffer.concat([header,Buffer.from(file+'\0\0','utf16le')]);
}
async function photoRecipes(rawId){
 const raw=library.find(rawId);
 if(raw.kind!=='raw')throw Error('原片无效');
 const st=fs.statSync(raw.file);
 if(!raw.sha256||raw.linked&&(st.size!==raw.bytes||st.mtimeMs!==raw.mtimeMs)){
  raw.sha256=await digest(raw.file);raw.bytes=st.size;raw.mtimeMs=st.mtimeMs;library.save();
 }
 const list=new Map();
 const add=(hash,name,job,artifact)=>{
  if(!hash)return;
  const item=library.items.find(x=>x.kind==='filter'&&x.sha256===hash);
  const old=list.get(hash);
  list.set(hash,{np3Id:item?.id,np3Sha256:hash,np3Name:item?.name||name,label:item?.displayName||item?.name||name||hash.slice(0,10),
   sourceType:job?'android':'desktop',jobId:job?.id,hasJpgArtifact:!!artifact||!!old?.hasJpgArtifact});
 };
 for(const e of Object.values(sdk.renderCache.index.entries))if(e.rawSha256===raw.sha256&&(e.rgb16File||Object.keys(e.encoded||{}).length))add(e.np3Sha256,e.meta?.profileLabel);
 for(const r of exportResults)if(r.source?.sha256===raw.sha256&&r.artifacts?.some(a=>a.kind==='jpg'))add(r.np3?.sha256,r.np3?.name,null,true);
 for(const j of queue.jobs)if(j.sourceType==='android'&&j.rawSha256===raw.sha256&&isCompletedPreviewJob(j)&&(!raw.originJobId||raw.originJobId===j.id))add(j.np3Sha256,path.basename(j.np3Path||''),j,true);
 return [...list.values()];
}
async function photoRef(input){
 const raw=library.find(input.rawId);
 if(raw.kind!=='raw')throw Error('请选择 RAW');
 const choice=raw.recipeLocked&&raw.lockedFilter||input;
 const item=choice.np3Id&&library.items.find(x=>x.id===choice.np3Id&&x.kind==='filter');
 const hash=choice.np3Sha256||item?.sha256;
 if(!hash)return {raw};
 const rawHash=await digest(raw.file);
 const job=queue.jobs.find(j=>j.id===choice.jobId&&j.rawSha256===rawHash&&j.np3Sha256===hash&&(!raw.originJobId||raw.originJobId===j.id));
 const file=item?.sha256===hash?cloud.pin(library.find(item.id)):cloud.archived(hash)||job?.np3Path;
 const name=file?path.parse(file).name:hash.slice(0,12);
 return {raw,hash,rawHash,file,name};
}
async function verifiedPhoto(ref,format){
 for(const r of [...exportResults,...queue.jobs.map(j=>j.result)].reverse()){
  if(r?.source?.sha256!==ref.rawHash||r.np3?.sha256!==ref.hash||!r.width||!r.height)continue;
  if(format==='jpg'&&r.jpegSubsampling!==444||format==='tiff16'&&r.bitDepth!==16)continue;
  for(const a of r.artifacts||[])if(a.kind===format)for(const file of [a.path,a.pcPath]){
   if(!file)continue;
   try{
    const st=await fs.promises.lstat(file);
    if(!st.isFile()||st.size!==a.bytes)continue;
    const bytes=await fs.promises.readFile(file);
    if(crypto.createHash('sha256').update(bytes).digest('hex')===a.sha256)return {bytes,file,source:'成品复用'};
   }catch{}
  }
 }
}
async function resolveFullResGradedPhoto(input){
 const ref=await photoRef(input),format=input.format||'jpg';
 if(input.expected&&input.expected!==ref.hash)throw Error('配方已改变，请重新打开菜单');
 if(!ref.hash)throw Error('请先选择或套用滤镜');
 const existing=await verifiedPhoto(ref,format);
 if(existing)return existing;
 if(!ref.file||readPreset(ref.file).sha256!==ref.hash)throw Error('配方不可用');
 if(!sdk.localRawReady)await ensureSdkReadyFor(ref.raw.file);
 const rawPath=ref.raw.file,np3Path=ref.file;
 const profile=readPreset(np3Path);
 let rendered=(await sdk.reusableRendered(rawPath,profile))?.rendered;
 if(format==='jpg'){
  const p=await sdk.renderPreview({rawPath,np3Path,useFastLut:!!settings.useFastLut},{encodeBitmap});
  return {bytes:Buffer.from(p.url.split(',')[1],'base64'),source:p.fromCache||rendered?'显影缓存':'全尺寸显影'};
 }
 if(!rendered)rendered=await sdk.renderWithSharedFlight(rawPath,np3Path,profile,{priority:true});
 const options={rawPath,iccPath:path.join(sdk.config.folder,'Profiles/NKsRGB.icm')};
 return {bytes:(await require('./exporter.cjs').encodeRenderedTiff16(rendered,options)).buffer,source:'RGB16'};
}
async function savePhotoBytes(file,bytes){
 if(!/\.(jpg|tif)$/i.test(file)||!isSafeLocalOutputPath(path.dirname(file))||fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('保存路径无效');
 const tmp=file+'.'+crypto.randomUUID()+'.tmp';
 try{await fs.promises.writeFile(tmp,bytes,{flag:'wx'});await fs.promises.rename(tmp,file);}
 finally{await fs.promises.unlink(tmp).catch(()=>{});}
}
async function showPhotoMenu(input){
 const ref=await photoRef(input),enabled=!!ref.hash;
 const existing=enabled&&(await verifiedPhoto(ref,'jpg')||await verifiedPhoto(ref,'tiff16'));
 const name=path.parse(ref.raw.name).name+'_'+ref.name;
 const notify=msg=>main.webContents.send('photo-notice',msg);
 const action=(label,mode,format='jpg')=>({label,enabled,click:async()=>{
  try{
   let dest;
   const ext=format==='jpg'?'.jpg':'.tif';
   if(mode==='save'){
    const result=await dialog.showSaveDialog(main,{defaultPath:path.join(settings.lastOutputDir||app.getPath('pictures'),name+ext),filters:[{name:format,extensions:[ext.slice(1)]}]});
    if(result.canceled)return;
    dest=result.filePath;if(path.extname(dest).toLowerCase()!==ext)throw Error('文件后缀不匹配');
   }
   const photo=await resolveFullResGradedPhoto({...input,format,expected:ref.hash});
   if(mode==='image'){
    const img=nativeImage.createFromBuffer(photo.bytes);
    if(img.isEmpty())throw Error('图像解码失败');
    clipboard.writeImage(img);const size=img.getSize();
    notify('已复制 '+size.width+'×'+size.height+' · '+photo.source);
   }else if(mode==='file'){
    let file=photo.file;
    if(!file){
     const dir=path.join(root,'clipboard-exports');fs.mkdirSync(dir,{recursive:true});
     if(!within(root,fs.realpathSync(dir)))throw Error('剪贴板目录越界');
     file=path.join(dir,name+'_'+crypto.randomUUID()+ext);
     await savePhotoBytes(file,photo.bytes);
     const files=fs.readdirSync(dir).filter(x=>/_[a-f0-9-]{36}\.jpg$/i.test(x)).map(x=>path.join(dir,x)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);
     for(const f of files.slice(20))await fs.promises.unlink(f).catch(()=>{});
    }
    clipboard.writeBuffer('CF_HDROP',fileDropBuffer(file));notify('已复制成品文件');
   }else{await savePhotoBytes(dest,photo.bytes);notify('已导出 '+dest);}
  }catch(e){notify(e.message);}
 }});
 Menu.buildFromTemplate([
  action(enabled?'复制套色原图（全分辨率图像）':'请先选择或套用滤镜','image'),action('复制成品文件','file'),
  action('快捷导出全分辨率 JPG（4:4:4）','save'),action('快捷导出 16-bit TIFF','save','tiff16'),
  {label:'定位已导出成品',enabled:!!existing,click:()=>shell.showItemInFolder(existing.file)},
  {label:'定位原 RAW',click:()=>shell.showItemInFolder(ref.raw.file)}
 ]).popup({window:main});
}
let artifactMemo;
function managedArtifacts(files,context){
 if(context)return scanArtifacts(files,context);
 const key=[files.length,exportResults.length,storage.rows.length,queue.jobs.length].join(':');
 if(!artifactMemo||artifactMemo.key!==key||Date.now()-artifactMemo.time>2500){
  artifactMemo={key,time:Date.now(),rows:scanArtifacts(files)};
 }
 return artifactMemo.rows;
}
function loginOptions(){
 const exe=path.resolve(path.dirname(process.execPath),'../NikonFlow-FlexibleColor.exe');
 return {name:'NikonFlow-FlexibleColor',path:fs.existsSync(exe)?exe:process.execPath,args:[]};
}
function isolatedLogin(){
 return smoke||!app.isPackaged||process.platform!=='win32'||!!process.env.NODE_TEST_CONTEXT||process.env.NODE_ENV==='test';
}
function getAutoLaunchState(){
 if(isolatedLogin())return !!settings.autoLaunch;
 const opts=loginOptions(),state=app.getLoginItemSettings(opts);
 const match=p=>p?.toLowerCase()===opts.path.toLowerCase();
 const approved=loginValue('Explorer\\StartupApproved\\Run');
 if(/^0[37]/i.test(approved))return false;
 return !!(state.openAtLogin||state.executableWillLaunchAtLogin||state.launchItems?.some(x=>x.enabled&&match(x.path))||match(loginValue('Run').replace(/^"|"$/g,'')));
}
function loginValue(key){
 try{return require('node:child_process').execFileSync('reg.exe',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\'+key,'/v',loginOptions().name],{windowsHide:true,encoding:'utf8',timeout:2000}).split(/REG_(?:SZ|BINARY)\s+/)[1]?.trim()||'';}catch{return '';}
}
function setAutoLaunch(enabled){
 if(typeof enabled!=='boolean')throw Error('开机自启设置无效');
 if(!isolatedLogin())app.setLoginItemSettings({...loginOptions(),openAtLogin:enabled});
 if(!enabled&&!isolatedLogin()&&getAutoLaunchState()){
  app.setLoginItemSettings({openAtLogin:false});
  if(loginValue('Run').replace(/^"|"$/g,'').toLowerCase()===loginOptions().path.toLowerCase())
   require('node:child_process').execFileSync('reg.exe',['delete','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',loginOptions().name,'/f'],{windowsHide:true});
 }
 settings.autoLaunch=isolatedLogin()?enabled:getAutoLaunchState();
 saveSettings();refreshTrayMenu();broadcast();
 if(settings.autoLaunch!==enabled)throw Error('Windows 未应用开机自启动设置，请检查启动应用权限');
 return settings.autoLaunch;
}
function navigatePanel(panel){
 if(main.isMinimized())main.restore();
 main.show();main.focus();
 const send=()=>main.webContents.send('navigate-panel',panel);
 if(main.webContents.isLoadingMainFrame())main.webContents.once('did-finish-load',send);else send();
}
function refreshTrayMenu(){
 const pages=[['work','显影工作台'],['devices','手机连接与设备队列'],['outputs','输出结果与传输队列'],['filters','我的滤镜库'],['files','本地文件'],['settings','日志与设置']];
 tray.setContextMenu(Menu.buildFromTemplate([
  ...pages.map(([panel,title])=>({label:'打开'+title,click:()=>navigatePanel(panel)})),
  {type:'separator'},
  {label:'显示 / 隐藏悬浮导入窗',click:()=>floating&&!floating.isDestroyed()&&floating.isVisible()?floating.hide():float()},
  {label:settings.autoLaunch?'开机自启动：已开启（点击关闭）':'开机自启动：未开启（点击开启）',click:()=>{
   try{setAutoLaunch(!settings.autoLaunch);}catch(e){refreshTrayMenu();dialog.showErrorBox('开机自启动',e.message);}
  }},
  {type:'separator'},
  {label:'退出',click:()=>{quitting=true;app.quit();}}
 ]));
}
function floatPlacement(saved){
 const width=64,height=104;
 const valid=Number.isSafeInteger(saved?.x)&&Number.isSafeInteger(saved?.y);
 const area=(valid?screen.getDisplayMatching({x:saved.x,y:saved.y,width,height}):screen.getPrimaryDisplay()).workArea;
 const x=valid?saved.x:area.x+area.width-width-8;
 const y=valid?saved.y:area.y+Math.round((area.height-height)/2);
 return snapBoundsToWorkArea({width,height,x:Math.max(area.x,Math.min(x,area.x+area.width-width)),
  y:Math.max(area.y,Math.min(y,area.y+area.height-height))},area,0);
}
function float() {
 if (!floating || floating.isDestroyed()) {
  floating = windowFor('drop.html', {
   ...floatPlacement(settings.floatBounds),
   transparent: true,
   hasShadow: false,
   backgroundColor: '#00000000',
   frame: false,
   resizable: false,
   alwaysOnTop: true,
   skipTaskbar: true,
   title: '导入 · Nikon Flow-灵活色彩'
  });
  floating.setAlwaysOnTop(true, 'screen-saver');
  try { floating.setVisibleOnAllWorkspaces(true); } catch (_) {}
  floating.webContents.on('did-finish-load', () => {
   syncNativeTheme();
   floating.webContents.send('recent-imports', recentImports);
  });
 }
 floating.setBounds(floatPlacement(settings.floatBounds));
 floating.showInactive();
}

function queueDesktopResult(result, deviceId) {
 const record = { id: result.id, deviceId, idempotencyKey: result.id, state: 'ready', created: Date.now(), sourceType: 'desktop', name: result.source.name, batchFolderName: result.batchFolderName || null, result };
 const old = queue.jobs.find(x => x.id === record.id);
 if (old) {
  if (old.deviceId !== deviceId) throw Error('此结果已关联另一手机，请重新导出');
  old.result = result;
 } else {
  queue.jobs.push(record);
 }
 queue.save();
 journal?.write('transfer', 'job.ready.published', {
  deviceId,
  jobId: result.id,
  phoneArtifacts: (result.artifacts || []).filter(x => x.phone).length
 });
}

function encodeBitmap(bitmap, info) {
 return nativeImage.createFromBitmap(bitmap, { width: info.width, height: info.height }).toJPEG(info.quality || 98);
}

function syncDesktopExportAck(job) {
 const target = exportResults.find(x => x.id === job.id);
 if (!target) { broadcast(); return; }
 const map = new Map((job.result?.artifacts || []).map(a => [a.id, a]));
 for (const a of target.artifacts || []) {
  const updated = map.get(a.id);
  if (updated) {
   a.acknowledged = !!updated.acknowledged;
   if (updated.acknowledgedAt) a.acknowledgedAt = updated.acknowledgedAt;
  }
 }
 atomic(path.join(root, 'desktop-exports.json'), exportResults);
 broadcast();
}

async function ensureSdkReadyFor(rawPath) {
 if(sdkBenchmark)await sdkBenchmark.finished;
 if (sdk.localRawReady) return;
 await sdk.waitIdle();
 if (sdk.localRawReady) return;
 if (sdkValidationPromise) return sdkValidationPromise;
 sdkValidationPromise = (async () => {
 const target = sdk.config.folder || sdk.bundledRuntime;
 if (!target) throw Error('未检测到官方 SDK 运行目录，请在「日志与设置」中选择 SDK 文件夹');
 if (sdk.config.folder !== target || sdk.config.status === 'failed') await sdk.stage(target);
 journal.write('render', 'sdk.validation.started', { auto: true });
 const result = await sdk.healthCheck(rawPath);
 sdk.exportReady = true;
 journal.write('render', 'sdk.validation.completed', {
  auto: true,
  width: result.width,
  height: result.height,
  bytes: result.bytes_returned,
  elapsedMs: result.elapsedMs,
  sdkVersion: result.sdkVersion,
  pixelSha256: result.pixelSha256
 });
 await broadcast();
 })();
 try { return await sdkValidationPromise; } finally { sdkValidationPromise = null; }
}

function classifyFilterFile(sourcePath, name, ext, sha256) {
 const hash = sha256 || crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
 const row = catalogBySha.get(hash);
 return row ? { group: row.group, collection: row.collection } : { group: '我的滤镜', collection: '未分类' };
}

function filterCompatibility(item) {
 if (item.kind !== 'filter') return item;
 let result = compatibilityCache.get(item.sha256);
 if (!result) {
  try {
   const parsed = item.presetType==='cube'?readPreset(library.find(item.id).file):readNp3(library.find(item.id).file);
   result = {
    supported: true,
    label: parsed.label,
    values: parsed.values,
    hasUdc: parsed.hasUdc,
    renderMode: parsed.renderMode,
    control1400: parsed.control1400,
    udcPreview33: parsed.udc?.preview33 || null
   };
  } catch (e) { result = { supported: false, supportReason: e.message }; }
  compatibilityCache.set(item.sha256, result);
 }
 const source = catalogBySha.get(item.sha256);
 return {
  ...item,
  ...result,
  ...(source && !item.cloudId ? {
   favorite: source.favorite,
   originGroup: source.originGroup,
   sourcePaths: source.sourcePaths,
   displayName: source.displayName || source.name,
   creator: source.creator || null,
   originTag: source.originTag || null,
   sourceTag: source.sourceTag || null,
   usage: source.usage || null,
   description: source.description || null
  } : {})
 };
}

function whitelistedBundledFiles(dir) {
 const out = [];
 const walk = current => {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
   const full = path.join(current, entry.name);
   if (entry.isSymbolicLink()) continue;
   if (entry.isDirectory()) walk(full);
   else if (entry.isFile() && /\.np3$/i.test(entry.name)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (catalogBySha.has(hash)&&!cloud?.skip(entry.name,hash)) out.push(full);
   }
  }
 };
 walk(path.resolve(dir));
 return out.sort();
}

function updateTransferProgress({ done, ...transfer }, tracker) {
 if (done) activeTransfers.delete(tracker);
 else {
  activeTransfers.delete(tracker);
  activeTransfers.set(tracker, transfer);
 }
 pendingTransferChanges.set(transfer.key,done?null:transfer);
 const flush = () => {
  clearTimeout(transferBroadcastTimer);
  transferBroadcastTimer = null;
  lastTransferBroadcast = performance.now();
  const changes=[...pendingTransferChanges];
  pendingTransferChanges.clear();
  if(main&&!main.isDestroyed())main.webContents.send('transfer-progress',changes);
  if(done)broadcast();
 };
 const delay = 250 - (performance.now() - lastTransferBroadcast);
 if (done || delay <= 0) flush();
 else if (!transferBroadcastTimer) transferBroadcastTimer = setTimeout(flush, delay);
}

const ACTIVE_PHONE_JOBS = new Set(['queued','rendering','packaging']);
function outputFolders(results) {
 let pcFolder=null,cacheFolder=null;
 const exportsRoot=path.join(root,'sdk','exports');
 for(const result of results){
  for(const artifact of result.artifacts||[]){
   if(artifact.pcPath&&!pcFolder)pcFolder=artifact.pcFolder||result.pcFolder||(
    path.basename(path.dirname(artifact.pcPath))==='NKSC_PARAM'?path.dirname(path.dirname(artifact.pcPath)):path.dirname(artifact.pcPath));
  }
  if(!cacheFolder&&result.manifest&&fs.existsSync(result.manifest)){
   const itemFolder=path.dirname(result.manifest);
   const parent=path.dirname(itemFolder);
   const hasRealCache=Boolean(result.cacheFolder)||Boolean(result.workRawPath)||(result.artifacts||[]).some(item=>item.path&&item.path.startsWith(itemFolder+path.sep));
   if(hasRealCache){
    if(parent===exportsRoot)cacheFolder=itemFolder;
    else if(path.dirname(parent)===exportsRoot&&/_[a-f0-9-]{36}-?$/i.test(path.basename(parent)))cacheFolder=parent;
   }
  }
  if(pcFolder&&cacheFolder)break;
 }
 return {pcFolder,cacheFolder,folder:pcFolder||cacheFolder};
}

function phoneBatches(transfers = [...activeTransfers.values()], resolveFolders) {
 const active=new Set(['queued','rendering','packaging']),complete=new Set(['ready','delivering','acknowledged']);
 const labels={
  filter_backup:'相机界面的滤镜备份',
  instant_backup:'即拍即备滤镜备份',
  live_flexible:'即时提醒滤镜备份',
  local_filter:'相机本地滤镜备份'
 };
 const groups=new Map(),names=new Map(pairing.list().map(device=>[device.id,device.name]));
 const closures=typeof server==='undefined'?undefined:server?.phoneBatchClosures;
 const allJobs=queue.list(), uploadGroups=new Map();
 for(const closed of closures?.values()||[]){
  if(!closed.hiddenFromOutputs)groups.set(closed.id,{...closed.summary,jobs:[],uploads:[],declaredTotal:closed.summary.total});
 }
 for(const job of allJobs){
  if(job.sourceType!=='android'||job.hiddenFromOutputs)continue;
  const entry=job.sourceEntry||null,np3Name=job.np3Path?path.basename(job.np3Path):null;
  const baseGroup=job.batchId||job.batchFolderName||new Date(job.created||0).toISOString().slice(0,16);
  const id=job.liveBatchId||'phone:'+JSON.stringify(job.phoneGroupId?[job.deviceId,job.phoneGroupId]:
   [job.deviceId,baseGroup,entry,job.formats||'',job.routing?.jpgTarget||'',job.routing?.tiffTarget??job.routing?.jpgTarget??'',job.routing?.rawTarget||'',np3Name]);
  if(!groups.has(id))groups.set(id,{
   id,deviceId:job.deviceId,groupToken:job.batchId||null,sourceType:'android',sourceEntry:entry,
   sourceLabel:labels[entry]||'来自手机',deviceName:names.get(job.deviceId)||job.deviceId,
   np3Name,
   batchFolderName:job.result?.batchFolderName||job.batchFolderName||new Date(job.created||0).toISOString().slice(0,16),
   formats:job.formats,routing:job.routing,
   policySnapshot:job.policySnapshot||{formats:job.formats,jpegQualityPreset:job.jpegQualityPreset,jpegQuality:job.jpegQuality,...job.routing},
   created:job.created,declaredTotal:0,jobs:[],uploads:[]
  });
  const group=groups.get(id);
  group.jobs.push(job);
  if(job.batchId){
   const key=JSON.stringify([job.deviceId,job.batchId]);
   const matching=uploadGroups.get(key)||new Set();
   matching.add(group);uploadGroups.set(key,matching);
  }
  if(job.batchSettingsUpdatedAt && job.batchSettingsUpdatedAt >= (group.batchSettingsUpdatedAt||0)){
   Object.assign(group,{formats:job.formats,routing:job.routing,policySnapshot:job.policySnapshot,batchSettingsUpdatedAt:job.batchSettingsUpdatedAt});
  }
  group.declaredTotal=Math.max(group.declaredTotal,job.batchTotal||0);
 }
 const assigned=new Set(allJobs.filter(job=>job.sourceType==='android').map(job=>job.rawFileId));
 for(const upload of storage.rows){
  if(upload.abandoned||!/\.(nef|nrw)$/i.test(upload.name)||!['receiving','verified'].includes(upload.state)||assigned.has(upload.id))continue;
  if(typeof server!=='undefined'&&server?.isPhoneBatchClosed(upload.deviceId,upload.batchId,upload.id))continue;
  const matches=[...(uploadGroups.get(JSON.stringify([upload.deviceId,upload.batchId]))||[])].filter(group=>
   !upload.sourceEntry||group.sourceEntry===upload.sourceEntry||group.jobs.some(job=>job.batchId===upload.batchId&&job.phoneGroupId));
  const entry=upload.sourceEntry||null;
  const id='receiving:'+JSON.stringify([upload.deviceId,upload.batchId||'',entry||'']);
  if(matches.length===1){matches[0].uploads.push(upload);continue;}
  if(upload.state==='verified'&&!upload.batchId)continue;
  if(!groups.has(id))groups.set(id,{
   id,deviceId:upload.deviceId,sourceType:'android',sourceEntry:entry,
   sourceLabel:labels[entry]||'来自手机',deviceName:names.get(upload.deviceId)||upload.deviceId,
   batchFolderName:'正在接收',groupToken:upload.batchId||null,policySnapshot:pendingPhoneBatchSettings.get(phoneBatchSettingsKey(upload.deviceId,upload.batchId,entry))?.policySnapshot,created:upload.time,declaredTotal:0,jobs:[],uploads:[]
  });
  groups.get(id).uploads.push(upload);
 }
 const siblings=new Map();
 for(const group of groups.values()){
  if(!group.groupToken)continue;
  const key=JSON.stringify([group.deviceId,group.groupToken]);
  const peers=siblings.get(key)||[];
  peers.push(group);siblings.set(key,peers);
 }
 return [...groups.values()].map(({jobs,uploads,declaredTotal,...batch})=>{
  const results=jobs.flatMap(job=>job.result?[job.result]:[]);
  const phone=results.flatMap(result=>(result.artifacts||[]).filter(artifact=>artifact.phone));
  const phoneAckedCount=phone.filter(artifact=>artifact.acknowledged).length;
  const uploadedCount=new Set([...jobs.map(job=>job.rawFileId||job.id),...uploads.filter(upload=>upload.state==='verified').map(upload=>upload.id)]).size;
  const receivingCount=uploads.filter(upload=>upload.state==='receiving').length;
  const startedAt=[...jobs.filter(job=>active.has(job.state)).map(job=>job.created),
   ...uploads.filter(upload=>upload.state==='receiving').map(upload=>upload.time)].filter(Boolean).reduce((first,time)=>first?Math.min(first,time):time,0);
  const completedCount=jobs.filter(job=>complete.has(job.state)||job.result).length;
  const peers=siblings.get(JSON.stringify([batch.deviceId,batch.groupToken]))||[];
  const observed=new Set(peers.flatMap(peer=>peer.jobs.map(job=>job.rawFileId||job.id))).size;
  const total=Math.max(uploadedCount+receivingCount,jobs.length,peers.length>1&&observed>=declaredTotal?0:declaredTotal);
  const closed=closures?.get(batch.id);
  const batchState=closed?(completedCount?'partial_ended':'canceled'):
   jobs.some(job=>active.has(job.state))?'running':
   receivingCount||!jobs.length?'receiving':jobs.some(job=>job.state==='failed')?'failed':
   completedCount>=total?'completed':completedCount?'waiting':'canceled';
  const jobIds=jobs.map(job=>job.id),uploadIds=new Set(uploads.map(upload=>upload.id));
  const folders=resolveFolders?resolveFolders(results):{
   pcFolder:results.find(result=>result.pcFolder)?.pcFolder||null,
   cacheFolder:results.find(result=>result.cacheFolder)?.cacheFolder||null
  };
  const abandonable=['receiving','running','waiting'].includes(batchState);
  return {...batch,...folders,total,uploadedCount:Math.max(uploadedCount,closed?.summary.uploadedCount||0),receivingCount,completedCount,jobIds,uploadIds:[...uploadIds],abandonable,
   phoneTotalCount:phone.length,phoneAckedCount,phonePending:phone.length>phoneAckedCount,phoneAcked:phone.length>0&&phone.length===phoneAckedCount,
   returnedCount:jobs.filter(job=>job.state==='acknowledged').length,
   state:batchState,startedAt,results:[],error:closed?undefined:jobs.find(job=>job.error)?.error,
   elapsedMs:results.reduce((sum,result)=>sum+(result.elapsedMs||0),0),
   transfers:transfers.filter(transfer=>jobIds.includes(transfer.jobId)||uploadIds.has(transfer.fileId))
  };
 });
}

async function drainBatches() {
 if (batchDraining) return;
 const batch = desktopBatches.find(x => x.state === 'queued');
 let lastBatchWrite=0,lastBatchBroadcast=0;
 if (!batch) return;
 batchDraining = true;
 let drained;
 desktopDrain = { batch, finished: new Promise(resolve => { drained = resolve; }) };
 batch.state = 'running';
 batch.startedAt = Date.now();
 try {
  saveBatches();
  await broadcast();
  if(batch.state==='canceled')return;
  const rawItems = batch.rawIds.map(id => library.find(id));
  const rawPaths = rawItems.map(item => item.file);
  const np3Path = batch.pinnedFile||batch.lockedRecipe?.file||library.find(batch.np3Id).file;
  if(batch.lockedRecipe?.sha256&&readPreset(np3Path).sha256!==batch.lockedRecipe.sha256)throw Error('锁定配方已变化');
  const isInstantBatch = batch.renderEngine === 'z30';
  if (!isInstantBatch) await ensureSdkReadyFor(rawPaths[0]);
  const groups=new Map(), nameOrdinals=new Map();
  if(new Set(rawItems.map(x=>x.id)).size!==rawItems.length)throw Error('同一 RAW 被重复选中；未开始发布');
  for(const item of rawItems){
   const phone=item.origin==='phone';
   const folder=phone?(rememberedDirectory(settings.phonePcOutputDir,true)||path.join(root,'phone-backups',item.deviceId)):batch.routing.pcOutputDir;
   // The unchanged SDK reports failures by basename. Keep each basename unique within a call.
   const nameKey=JSON.stringify([phone,item.deviceId||null,folder,path.basename(item.file).toLowerCase()]);
   const ordinal=nameOrdinals.get(nameKey)||0;nameOrdinals.set(nameKey,ordinal+1);
   const key=JSON.stringify([phone,item.deviceId||null,folder,ordinal]);
   if(!groups.has(key))groups.set(key,{phone,folder,items:[]});
   groups.get(key).items.push(item);
  }
  const errText=typeof errorText==='function'?errorText:err=>{
   if(err&&typeof err.message==='string'&&err.message)return err.message;
   try{return String(err);}catch{return '未知错误';}
  };
  const writeJournal=typeof atomicJournal==='function'?atomicJournal:atomic;
  const runScoped=typeof withExportRun==='function'?withExportRun:(_ctx,work)=>work();
  const keyFor=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const resolveReceiptPath=(managedRoot,runId,gId,iId)=>typeof itemReceiptPath==='function'
   ?itemReceiptPath(managedRoot,runId,gId,iId)
   :path.join(managedRoot,'.nf-receipts-v2',keyFor(runId).slice(0,24),keyFor([gId,iId]).slice(0,32)+'.json');
  const attempt=crypto.randomUUID(), records=Object.create(null), notices=[];
  const runReceipt=path.join(root,'desktop-export-receipts-v2',keyFor(batch.id),attempt+'.json');
  for(const [key,g] of groups)for(const raw of g.items)records[raw.id]={runId:batch.id,groupId:keyFor(key),itemId:raw.id,name:path.basename(raw.file),state:'notStarted'};
  const saveRun=()=>writeJournal(runReceipt,{version:2,runId:batch.id,attempt,updated:new Date().toISOString(),
   requested:rawItems.length,counts:Object.values(records).reduce((n,row)=>(n[row.state]=(n[row.state]||0)+1,n),{}),items:Object.values(records),receiptWarnings:notices});
  saveRun();batch.receiptPath=runReceipt;
  let out;
  for(const [groupKey,{phone,folder,items}] of groups){
  if(batch.state==='canceled')break;
  const rawByPath=new Map(items.map(item=>[path.resolve(item.file).toLowerCase(),item]));
  const rawByName=new Map(items.map(item=>[path.basename(item.file).toLowerCase(),item]));
  const groupId=keyFor(groupKey);
  for(const x of items)records[x.id].state='unconfirmed';
  saveRun();
  const callbackJobs=[];
  const safeCallback=(fn,value)=>{try{fn(value);}catch(e){notices.push({groupId,itemId:value?.rawId||null,error:errText(e)});}};
  const batchCallbacks = {
   onProgress: value => safeCallback(value=>{
    if(batch.state==='canceled')return;
    batchProgress = { ...value, batchId: batch.id };
    batch.currentFileName = value.fileName || batch.currentFileName;
    if(Date.now()-lastBatchBroadcast>=250||value.stage==='completed'){
     lastBatchBroadcast=Date.now();
     if(typeof main!=='undefined'&&main&&!main.isDestroyed())main.webContents.send('progress',{...batchProgress,total:batch.total,completedCount:batch.completedCount,startedAt:batch.startedAt});
    }
   },value),
   onResult: value => safeCallback(value=>{
    const raw=value.sourcePath?rawByPath.get(path.resolve(value.sourcePath).toLowerCase()):rawByName.get(value.source.name.toLowerCase());
    if(raw){value.rawId=raw.id;value.sourcePath=raw.file;
     if(value.np3?.sha256){raw.recipeLocked=true;raw.lockedFilter={np3Id:batch.np3Id,np3Name:batch.np3Name,np3Sha256:value.np3.sha256,sourceType:'desktop',label:batch.np3Name};}
    }
    if(!raw)throw Error('无法确定单项原片身份');
    records[raw.id]={...records[raw.id],state:'succeeded',resultId:value.id,manifest:value.manifest};
    if((batch.results||[]).some(row=>row.id===value.id))return;
    batch.completedCount = (batch.completedCount || 0) + 1;
    batch.folder = value.folder || batch.folder;
    batch.results.push({ id: value.id, source: value.source.name, rawId:value.rawId, sourcePath:value.sourcePath, width: value.width, height: value.height, elapsedMs: value.elapsedMs, bitDepth: value.bitDepth });
    if(!exportResults.some(row=>row.id===value.id))exportResults.push(value);
    if (value.artifacts.some(x => x.phone)) {
     if(value.receiptReplay) notices.push({groupId,itemId:raw.id,error:'已恢复文件回执，不自动再次入队返图；请核对原发送记录'});
     else queueDesktopResult(value, value.routing.targetDeviceId);
    }
    if(batch.completedCount%10===0||Date.now()-lastBatchWrite>=3000){
     lastBatchWrite=Date.now();
     if(batch.completedCount%10===0){library.save();callbackJobs.push(Promise.resolve(broadcast()).catch(e=>{notices.push({groupId,error:errText(e)});}));}
     atomic(path.join(root,'desktop-exports.json'),exportResults);
     saveBatches();
    }
   },value)
  };
  try{
  await runScoped({runId:batch.id,groupId,items:new Map(items.map(x=>[path.resolve(x.file).toLowerCase(),x.id]))},async()=>{
  if (isInstantBatch) {
   out = await runInstantExportJob({
    items,
    np3Path,
    sourceType: 'desktop',
    formats: batch.formats,
    routing: { ...batch.routing, pcOutputDir: folder },
    batchName: batch.batchFolderName,
    skipCacheForPcOnly: true,
    jpegQualityPreset: batch.jpegQualityPreset,
    jpegQuality: batch.jpegQuality,
    applyCam2nx: settings.z30Cam2nx !== false,
    sdkFolder: sdk.config.folder || sdk.bundledRuntime || null,
    appVersion: app.getVersion(),
   }, {
    sdkLut,
    z30Sdk,
    decodeFullBase: rawItem => decodeInstantFullBase(rawItem, verifyDecodedJpeg),
    encodeBitmap,
    isCanceled: () => batch.state === 'canceled',
    ...batchCallbacks,
    managedRoot: path.join(sdk.root, 'exports'),
   });
  } else {
  out = await sdk.runExportJob({
   rawPaths:items.map(item=>item.file),
   linkedRawPaths:items.filter(item=>item.linked).map(item=>item.file),
   rawSourceDirs:items.map(item=>phone?null:item.sourceDir),
   np3Path,
   sourceType: 'desktop',
   formats: batch.formats,
   routing: {...batch.routing,pcOutputDir:folder},
   useFastLut: !!settings.useFastLut,
   batchName: batch.batchFolderName,
   skipCacheForPcOnly: true,
   jpegQualityPreset: batch.jpegQualityPreset, jpegQuality: batch.jpegQuality
  }, {
   encodeBitmap,
   resolvePlan: () => ({
    formats: batch.formats, routing: {...batch.routing,pcOutputDir:phone?folder:batch.routing.pcOutputDir},
    jpegQualityPreset: batch.jpegQualityPreset, jpegQuality: batch.jpegQuality
   }),
   ...batchCallbacks
  });
  }
  });
  for(const result of out?.results||[]){
   const raw=(result.sourcePath&&rawByPath.get(path.resolve(result.sourcePath).toLowerCase()))||(result.source?.name&&rawByName.get(String(result.source.name).toLowerCase()));
   if(raw)records[raw.id]={...records[raw.id],state:'succeeded',resultId:result.id,manifest:result.manifest};
  }
  for(const failure of out?.failedItems||[]){
   const raw=(failure.sourcePath&&rawByPath.get(path.resolve(failure.sourcePath).toLowerCase()))||(failure.fileName&&rawByName.get(String(failure.fileName).toLowerCase()));
   if(raw&&records[raw.id].state!=='succeeded'){
    const jf=resolveReceiptPath(path.join(sdk.root,'exports'),batch.id,groupId,raw.id);
    let doc=null;try{doc=JSON.parse(fs.readFileSync(jf,'utf8'));}catch(e){if(e.code!=='ENOENT')notices.push({groupId,itemId:raw.id,error:'单项回执不可读：'+errText(e)});}
    const state=doc?.state==='published_pending_receipt'?'publishedPendingReceipt':doc?.outputs?.length?'partialOrUncertainPublication':'failed';
    records[raw.id]={...records[raw.id],state,detail:failure.error,receipt:doc?jf:null,outputs:doc?.outputs||failure.outputs||[]};
   }
   else notices.push({groupId,itemId:raw?.id||null,error:'失败记录冲突或无法配对：'+failure.error});
  }
  for(const x of items)if(records[x.id].state==='unconfirmed'&&out?.canceled)records[x.id].state='canceledOrUnprocessed';
  for(const warning of out?.receiptWarnings||[])notices.push({...warning,groupId});
  }catch(e){notices.push({groupId,error:errText(e)});throw e;}
  finally{await Promise.all(callbackJobs);try{saveRun();}catch(saveErr){notices.push({groupId,error:'保存运行账本失败：'+errText(saveErr)});}}
   if(out?.failedCount){
    const unfinished=Object.values(records).filter(row=>['failed','partialOrUncertainPublication','publishedPendingReceipt'].includes(row.state));
    batch.failedItems=unfinished.map(row=>({itemId:row.itemId,fileName:row.name,error:row.detail}));
    batch.failedCount=unfinished.length;
    if(unfinished.length)batch.error=unfinished.length+' 张未完成 · '+unfinished[0].name+' · '+unfinished[0].detail;
   }
   if(out?.canceled)break;
  }
  batch.folder = out?.folder || batch.folder;
  if(notices.length){batch.error=(batch.error?batch.error+'；':'')+'回执或通知异常 '+notices.length+' 项：'+notices[0].error+'；详见 '+runReceipt;}
  const unconfirmedCount=Object.values(records).filter(r=>!['succeeded','failed','partialOrUncertainPublication','publishedPendingReceipt','canceledOrUnprocessed'].includes(r.state)).length;
  batch.state = batch.state==='canceled' || out?.canceled ? 'canceled' : (batch.failedCount||notices.length||Object.values(records).some(r=>r.state!=='succeeded')) ? 'failed' : 'completed';
  if(batch.state==='failed'&&!batch.error&&unconfirmedCount>0)batch.error=unconfirmedCount+' 张状态未确认（请核对本机回执）；详见 '+runReceipt;
  batch.finishedAt ||= Date.now();
  batch.elapsedMs = batch.finishedAt - batch.startedAt;
 } catch (e) {
  if(batch.state==='canceled')return;
  batch.state = 'failed';
  batch.error = typeof errorText==='function'?errorText(e):String(e?.message||e);
  batch.finishedAt = Date.now();
  journal.write('render', 'batch.failed', { batchId: batch.id, error: batch.error });
 } finally {
  batchProgress = null;
  try {
   library.save?.();
   atomic(path.join(root,'desktop-exports.json'),exportResults);
   saveBatches();
   await broadcast();
  } finally {
   desktopDrain=null;
   batchDraining=false;
   drained();
   setImmediate(() => drainBatches());
  }
 }
}

function cacheContext(){
 const active=queue.list().filter(job=>ACTIVE_PHONE_JOBS.has(job.state)||(
  ['ready','delivering'].includes(job.state)&&job.result?.artifacts?.some(item=>item.phone&&!item.acknowledged)));
 const batchRaws=new Set(desktopBatches.filter(batch=>['queued','running'].includes(batch.state)).flatMap(batch=>batch.rawIds||[]));
 const raws=library.items.filter(item=>item.kind==='raw');
 return {
  rawHashes:new Set(raws.map(item=>item.sha256)),
  protectedHashes:new Set([...active.map(job=>job.rawSha256),...raws.filter(item=>batchRaws.has(item.id)).map(item=>item.sha256)]),
  protectedUploads:new Set(active.flatMap(job=>job.sourceFileIds||[]))
 };
}

function managedExportCaches(now=Date.now()){
 const exportsRoot=path.join(root,'sdk','exports');
 if(!fs.existsSync(exportsRoot))return [];
 const rows=new Map();
 const jobs=queue.list(),known=new Set(jobs.map(job=>job.result?.id));
 for(const {result,state,deviceId} of [...jobs,...exportResults.filter(result=>!known.has(result.id)).map(result=>({result,state:'completed'}))]){
  if(!result?.manifest)continue;
  const folder=path.dirname(result.manifest),token=path.basename(folder);
  const parent=path.dirname(folder);
  if((parent!==exportsRoot&&(path.dirname(parent)!==exportsRoot||!/_[a-f0-9-]{36}-?$/i.test(path.basename(parent))))||!/^[-a-f0-9]{36}$/i.test(token)||!fs.existsSync(folder))continue;
  const artifacts=(result.artifacts||[]).filter(item=>item.path&&item.path.startsWith(folder+path.sep));
  if(!result.cacheFolder&&!artifacts.length&&!result.workRawPath)continue;
  const isPending=(result.artifacts||[]).some(item=>item.phone&&!item.acknowledged);
  const old=rows.get(token),time=Date.parse(result.created)||0;
  const held=!!old?.held||ACTIVE_PHONE_JOBS.has(state)||isPending;
  rows.set(token,{id:'export:'+token,token,kind:'transfer',folder,deviceId,status:state,held,
   name:result.batchFolderName||result.source?.name||token,
   workRawPath:result.workRawPath,bytes:artifacts.reduce((n,item)=>n+(item.bytes||0),result.workRawBytes||0),time,expired:!held&&time>0&&now-time>=24*60*60*1000,artifacts});
 }
 return [...rows.values()];
}

function scanArtifacts(files,context=cacheContext()){
 return [...files.map(({id,name,kind,bytes,origin,location,...rest})=>({id,name,kind,bytes,origin,location,appliedFilter:rest.appliedFilter,time:Date.parse(rest.created)})),
  ...storage.rows.map(row=>({id:'upload:'+row.id,kind:'transfer',name:row.name,origin:'phone',bytes:row.bytes,time:row.time,
   deviceId:row.deviceId,status:row.state,expired:storage.isExpired(row)&&!phoneImports.has(row.id)&&!context.protectedUploads.has(row.id)})),
  ...managedExportCaches().map(({folder,artifacts,held,token,workRawPath,...row})=>row),
  ...sdk.renderCache.managedEntries(context.rawHashes,context.protectedHashes).map(row=>({...row,id:'render:'+row.id,kind:'render',name:'SDK 显影 · '+row.rawSha256.slice(0,12)}))
 ];
}

function removeExpiredCache(cacheId,context){
 const [kind,key]=cacheId.split(':',2);
 if(kind==='upload'){
  if(phoneImports.has(key)||context.protectedUploads.has(key))return false;
  return storage.removeExpired(key);
 }
 if(kind==='render')return sdk.renderCache.removeExpired(key,context.rawHashes,context.protectedHashes);
 const row=managedExportCaches().find(item=>item.id===cacheId&&item.expired);
 if(kind!=='export'||!row)return false;
 const folder=row.folder;
 if(!fs.lstatSync(folder).isDirectory()||fs.realpathSync(folder)!==folder)throw Error('中转缓存路径无效');
 const allowed=new Set([...row.artifacts.map(item=>item.path),path.join(folder,'export-manifest.json'),path.join(folder,'pending-send.json'),row.workRawPath]);
 const files=fs.readdirSync(folder,{withFileTypes:true});
 const children=[];
 for(const file of files){
  const absolute=path.join(folder,file.name);
  if(file.isDirectory()&&file.name==='NKSC_PARAM'&&fs.realpathSync(absolute)===absolute){
   const sidecars=fs.readdirSync(absolute,{withFileTypes:true});
   if(sidecars.some(item=>!item.isFile()||!allowed.has(path.join(absolute,item.name))))throw Error('中转缓存目录含未知文件');
   children.push(...sidecars.map(item=>path.join(absolute,item.name)),absolute);
  }else{
   if(!file.isFile()||!allowed.has(absolute))throw Error('中转缓存目录含未知文件');
   children.push(absolute);
  }
 }
 for(const child of children){
  if(fs.lstatSync(child).isDirectory())fs.rmdirSync(child);
  else fs.unlinkSync(child);
 }
 fs.rmdirSync(folder);
 return true;
}

function attachAppliedFilters(files, jobs, results) {
 const filters = new Map(files.filter(file => file.kind === 'filter').map(file => [file.sha256, file.id]));
 const latest = new Map(), byJob = new Map(), completedJobs = new Map();
 const pathKey=value=>typeof value==='string'&&value?'path:'+path.resolve(value).toLowerCase():null;
 const keys=(sha,id,file)=>[sha?'sha:'+sha:null,id?'id:'+id:null,pathKey(file)].filter(Boolean);
 const newer=(candidate,previous)=>!previous||candidate.completedAt>previous.completedAt||
  (candidate.completedAt===previous.completedAt&&candidate.hasJpgArtifact&&!previous.hasJpgArtifact);
 const add = (result, job = null) => {
  if (!result) return;
  const rawSha = job?.rawSha256 || result.source?.sha256;
  const np3Sha256 = job?.np3Sha256 || result.np3?.sha256;
  const np3Name = result.np3?.name || (job?.np3Path && path.basename(job.np3Path));
  if (!np3Sha256 || !np3Name) return;
  const time = job?.readyAt || result.created || job?.created;
  const completedAt = (typeof time === 'number' ? time : Date.parse(time)) || 0;
  const hasJpgArtifact = (result.artifacts || []).some(a => a?.kind === 'jpg' && (a.path || a.pcPath) && a.bytes > 0 && /^[a-f0-9]{64}$/i.test(a.sha256));
  const info={
   np3Name, label: np3Name.replace(/\.np3$/i, ''), np3Sha256, np3Id: filters.get(np3Sha256) || null,
   jobId: job?.id || null, hasJpgArtifact, sourceType: job?.sourceType || 'desktop', completedAt
  };
  if(job){byJob.set(job.id,info);completedJobs.set(job.id,job);}
  for(const key of keys(rawSha,result.rawId,job?.rawPath||result.sourcePath)){
   if(newer(info,latest.get(key)))latest.set(key,info);
  }
 };
 for (const result of results) add(result);
 for (const job of jobs) if (isCompletedPreviewJob(job) && job.sourceType === 'android') add(job.result, job);
 return files.map(file=>{
  if(file.kind!=='raw')return file;
  if(file.origin==='phone'){
   const device=file.originDeviceId||file.deviceId, batch=file.originBatchId||file.batchId||null;
   const job=completedJobs.get(file.originJobId||file.lockedFilter?.jobId);
   const identityMatches=job&&job.deviceId===device&&(job.batchId||null)===batch&&
    (!file.originUploadId||job.rawFileId===file.originUploadId)&&job.rawSha256===file.sha256;
   const appliedFilter=identityMatches?byJob.get(job.id):null;
   const lockedFilter=file.lockedFilter;
   const invalidOrigin=lockedFilter?.sourceType==='android'&&lockedFilter.jobId!==appliedFilter?.jobId;
   return {...file,originJobId:identityMatches?job.id:file.originJobId,appliedFilter,lockedFilter:(!invalidOrigin&&lockedFilter)|| (file.recipeLocked?appliedFilter:null)};
  }
  let appliedFilter;
  for(const key of keys(file.sha256,file.id,file.location||file.file)){
   const candidate=latest.get(key);
   if(candidate&&newer(candidate,appliedFilter))appliedFilter=candidate;
  }
  return appliedFilter?{...file,appliedFilter, ...(file.recipeLocked&&!file.lockedFilter?{lockedFilter:appliedFilter}:{})}:file;
 });
}

function isCompletedPreviewJob(job) {
 return ['ready', 'delivering', 'acknowledged'].includes(job?.state);
}

async function state() {
 const transfers = [...activeTransfers.values()];
 const exportsById = new Map(exportResults.map(result => [result.id, result]));
 const autoReady = Boolean(sdk.localRawReady || (sdk.bundledRuntime && sdk.config.status !== 'failed') || (sdk.config.folder && sdk.config.status === 'staged-unverified'));
 const files = attachAppliedFilters(library.list().map(item => item.kind === 'filter' ? filterCompatibility(item) : item), queue.jobs, exportResults);
 const backfilled = new Map(files.filter(file=>file.recipeLocked).map(file=>[file.id,file]));
 let lockChanged = false;
 for (const item of library.items) {
  const update=backfilled.get(item.id);
  if(update&&((item.lockedFilter||null)!==(update.lockedFilter||null)||item.originJobId!==update.originJobId)){
   item.lockedFilter=update.lockedFilter||null;
   if(update.originJobId)item.originJobId=update.originJobId;
   lockChanged=true;
  }
 }
 if (lockChanged) library.save();
 return {
  cloudStats:{total:cloud.rows.length,missing:cloud.rows.filter(x=>!x.np3).length,incompatible:cloud.rows.filter(x=>x.np3&&cloud.excluded?.get(x.id)?.rejectedSha256===x.np3.sha256).length},
  exportResults: exportResults.map(({ id, folder, artifacts, width, height, elapsedMs, batchFolderName }) => {
   const phoneRows = (artifacts || []).filter(x => x.phone);
   const phoneAckedCount = phoneRows.filter(x => x.acknowledged).length;
   return {
    id,
    folder,
    batchFolderName: batchFolderName || null,
    width,
    height,
    elapsedMs,
    phonePending: phoneRows.some(x => !x.acknowledged),
    phoneTotalCount: phoneRows.length,
    phoneAckedCount,
    phoneAcked: phoneRows.length > 0 && phoneAckedCount === phoneRows.length
   };
  }),
  batches: [...desktopBatches.map(b => { const results = b.results.map(r => exportsById.get(r.id)).filter(Boolean); const artifacts = results.flatMap(r => r.artifacts || []).filter(x => x.phone), acked = artifacts.filter(x => x.acknowledged).length; return { ...b, ...outputFolders(results), sourceType: 'desktop', sourceLabel: '电脑本地工作台', deviceId:b.routing?.targetDeviceId||null, policySnapshot:{...b.policySnapshot,formats:b.formats,jpegQualityPreset:b.jpegQualityPreset,jpegQuality:b.jpegQuality,jpgTarget:b.routing?.jpgTarget,tiffTarget:b.routing?.tiffTarget??b.routing?.jpgTarget,rawTarget:b.routing?.rawTarget}, phoneTotalCount: artifacts.length, phoneAckedCount: acked, phonePending: artifacts.length > acked, phoneAcked: artifacts.length > 0 && artifacts.length === acked }; }), ...phoneBatches(transfers,outputFolders)].sort((a,b) => (b.created || 0) - (a.created || 0)),
  recentImports,
  exportProgress: batchProgress,
  settings: { ...settings },
  sdkBenchmark: { running:!!sdkBenchmark, progress:sdkBenchmark?.progress||null, result:sdkBenchmarkResult, prompt:!smoke&&!settings.sdkBenchmarkPromptSeen&&!!sdk.bundledRuntime, stale:!!settings.sdkBenchmark&&settings.sdkBenchmark.signature!==benchmarkSignature() },
  name: app.getName(),
  version: app.getVersion(),
  sdk: { ...sdk.state(), exportReady: !!sdk.exportReady, autoReady, bundledRuntime: sdk.bundledRuntime || null },
  z30Sdk: z30SdkStatus(),
  files,
  managedArtifacts: managedArtifacts(files),
  devices: pairing.list(),
  pending: [...pairing.pending.values()].filter(x => x.expires > Date.now()),
  activeTransfers: transfers,
  jobs: [
   ...transfers.filter(x => x.direction === 'receiving').map(x => ({
    id: x.key, name: x.name, deviceId: x.deviceId, state: 'receiving', transfers: [x], uploadOnly: true
   })),
   ...queue.list().map(job => ({
    ...(server ? server.sanitizeJob(job) : job),
    readyAt: job.readyAt||job.result?.created||null,
    transfers: transfers.filter(x => x.jobId === job.id)
   }))
  ],
  network: {
   ...(server?.status || {}),
   renderReady: server ? server.canRender() : false,
   discovery: !!server?.status?.discovery,
   discoveryPort: server?.status?.discoveryPort || null,
   portConflict: Boolean(server?.status?.port && server.status.port !== 49272)
  },
  cache: storage.rows.map(({ path: _, ...x }) => x),
  renderCache: sdk.renderCacheStats(),
  tagConfig: {
   customGroups: Array.isArray(settings.customGroups) ? settings.customGroups : [],
   customCollections: Array.isArray(settings.customCollections) ? settings.customCollections : [],
   hiddenGroups: Array.isArray(settings.hiddenGroups) ? settings.hiddenGroups : [],
   hiddenCollections: Array.isArray(settings.hiddenCollections) ? settings.hiddenCollections : [],
   groupOrder: settings.groupOrder||[],
   collectionOrder: settings.collectionOrder||[]
  },
  lastFilterSync: server ? [...server.lastFilterSync.values()] : [],
  logs: journal.recent,
  logCount,
  logError: journal.error || null,
  update: { status: '画质优先模式（纯 Nikon 官方 SDK）', automaticInstall: false }
 };
}

let statePush=null,lastStateFingerprint=null,stateDirty=false;
function broadcast(){
 if(!main||main.isDestroyed())return;
 stateDirty=true;
 if(statePush)return statePush;
 statePush=new Promise(resolve=>setTimeout(resolve,120)).then(async()=>{
  if(!main||main.isDestroyed())return;
  stateDirty=false;
  const value=await state();
  const fingerprint=JSON.stringify(value);
  if(fingerprint===lastStateFingerprint||main.isDestroyed())return;
  lastStateFingerprint=fingerprint;
  main.webContents.send('state',value);
 }).catch(error=>console.error('state push failed',error)).finally(()=>{
  statePush=null;
  if(stateDirty)broadcast();
 });
 return statePush;
}

function inspectLegacyData(directory, currentRoot) {
 const plainPath = (file, type) => {
  const target=path.resolve(file);
  const info=fs.lstatSync(target);
  if(info.isSymbolicLink()||!(type==='dir'?info.isDirectory():info.isFile())||
     path.resolve(fs.realpathSync(target)).toLowerCase()!==target.toLowerCase())throw Error('迁移路径包含重定向或无效文件');
  return target;
 };
 const picked=plainPath(directory,'dir');
 const source=path.basename(picked).toLowerCase()==='nikonflowdata'?picked:plainPath(path.join(picked,'NikonFlowData'),'dir');
 const current=fs.realpathSync(currentRoot);
 if(within(source,current)||within(current,source))throw Error('请选择独立的旧版数据目录');
 const json=(file,limit=8*1024*1024)=>{
  const full=plainPath(path.join(source,file),'file');
  if(!within(source,full)||fs.statSync(full).size>limit)throw Error('迁移索引超出范围');
  return JSON.parse(fs.readFileSync(full,'utf8'));
 };
 const tls=json('bridge/tls.json',64*1024);
 const certificate = new crypto.X509Certificate(tls.cert);
 if(!certificate.checkPrivateKey(crypto.createPrivateKey(tls.private)))throw Error('旧版证书与密钥不匹配');
 const devices=json('devices.json');
 if(!Array.isArray(devices)||devices.length>1000||new Set(devices.map(item=>item?.id)).size!==devices.length||
    devices.some(item=>typeof item?.id!=='string'||! /^[a-f0-9-]{36}$/i.test(item.id)||! /^[a-f0-9]{64}$/i.test(item.tokenHash||'')))
  throw Error('旧版配对记录无效');
 const MIGRATED_CACHE_DIR_NAMES = new Set(['render-cache','np3-lut-cache','z30-lut-cache','transfer-cache','cache','tmp','temp','.tmp']);
 const pathSettingKeys=new Set(['workspaceDir','defaultPcOutputDir','lastOutputDir','lastImportDir','lastFilterDir','phonePcOutputDir','np3LutOutDir','np3LutSampleDir','renderCacheDir']);
 const allowedSettings=['useFastLut','renderEngine','z30Cam2nx','liveShootGapMinutes','autoStartNewBackupFolder','filterSyncMode','renderCacheHighMiB','renderCacheLowMiB','sdkConcurrencyMode',...pathSettingKeys];
 const oldSettings=json('settings.json');
 if(!oldSettings||typeof oldSettings!=='object'||Array.isArray(oldSettings))throw Error('旧版设置无效');
 const preferences=Object.fromEntries(allowedSettings.filter(key=>{
  if(!(key in oldSettings))return false;
  if(pathSettingKeys.has(key)){
   return typeof oldSettings[key]==='string'&&path.isAbsolute(oldSettings[key]);
  }
  return typeof oldSettings[key]===typeof settings[key];
 }).filter(key=>typeof settings[key]!=='number'||(Number.isFinite(oldSettings[key])&&oldSettings[key]>0))
  .map(key=>[key,oldSettings[key]]));
 const oldItems=json('library/library.json');
 if(!Array.isArray(oldItems)||oldItems.length>12000)throw Error('旧版图库索引无效');
 const libRoot=plainPath(path.join(source,'library'),'dir');
 const {parseNp3}=require('./np3.cjs');
 let totalBytes=0;
 const filters=oldItems.filter(item=>item?.kind==='filter').map(item=>{
  const rawRef=typeof item.file==='string'?item.file:'';
  const resolvedRef=rawRef&&!path.isAbsolute(rawRef)?path.resolve(libRoot,rawRef):rawRef;
  const file=plainPath(resolvedRef,'file');
  if(!within(libRoot,file)||!/\.np3$/i.test(file)||fs.statSync(file).size>4*1024*1024)throw Error('旧版滤镜路径或大小无效');
  const bytes=fs.readFileSync(file);
  totalBytes+=bytes.length;
  if(totalBytes>128*1024**2)throw Error('旧版滤镜总量超出迁移上限');
  parseNp3(bytes);
  const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
  if(sha256!==item.sha256)throw Error('旧版滤镜摘要不符');
  return {name:path.basename(file),bytes,sha256,group:String(item.group||'我的滤镜').slice(0,80),collection:String(item.collection||'未分类').slice(0,80)};
 });
 const sdkLutDir=path.join(source,'sdk-lut-cache');
 const hasSdkLut=fs.existsSync(sdkLutDir)&&fs.statSync(sdkLutDir).isDirectory()&&!fs.lstatSync(sdkLutDir).isSymbolicLink();
 const np3LutStateFile=path.join(source,'np3-lut','state.json');
 const hasNp3LutState=fs.existsSync(np3LutStateFile)&&fs.statSync(np3LutStateFile).isFile();
 const otherFiles=[];
 for(const ent of fs.readdirSync(source,{withFileTypes:true})){
  const lower=ent.name.toLowerCase();
  if(MIGRATED_CACHE_DIR_NAMES.has(lower))continue;
  if(ent.isFile()&&/\.(json|txt)$/i.test(ent.name)&&!['devices.json','settings.json','backup-manifest.json'].includes(lower)&&ent.name!=='desktop.ini'){
   otherFiles.push(ent.name);
  }
 }
 return {source,tls,devices,preferences,filters,hasSdkLut,hasNp3LutState,otherFiles,fingerprint:certificate.fingerprint256};
}

function bind(channel, fn, window = () => null) {
 ipcMain.handle(channel, async (e, ...args) => {
  if (![main, floating].some(w => w && !w.isDestroyed() && w.webContents === e.sender) || e.senderFrame !== e.sender.mainFrame) {
   throw Error('无效窗口请求');
  }
  if(window()&&window().webContents!==e.sender)throw Error('无效窗口请求');
  try {
   return await fn(...args);
  } catch (err) {
   journal.write('general', 'ui.failed', { operation: channel, error: err.message });
   throw err;
  }
 });
 return fn;
}

 app.whenReady().then(async () => {
 settings = {
  autoApprovePairing: true,
 allowPasswordlessPairing: false,
  useFastLut: false,
  renderEngine: 'official',
  z30Cam2nx: true,
 sdkBenchmarkPromptSeen: false,
 sdkConcurrencyMode: 'auto',
  workspaceDir: '',
  defaultPcOutputDir: '',
  phonePcOutputDir: '',
  liveShootGapMinutes: 30,
  autoStartNewBackupFolder: true,
  filterSyncMode: 'latest',
  renderCacheDir: '',
  renderCacheHighMiB: 2048,
  renderCacheLowMiB: 1536,
  np3LutSampleDir: '',
  np3LutCacheDir: '',
  np3LutOutDir: '',
  np3LutSizes: [65],
  np3LutSampleCount: 100,
  np3LutTotalWorkers: 'auto',
  np3LutParallelPresets: 'auto',
  np3LutAllowCurve: false,
  np3LutAutoCleanCache72h: true,
  customGroups: [],
  customCollections: [],
  hiddenGroups: [],
  hiddenCollections: [],
  ...read(path.join(root, 'settings.json'), {})
 };
 settings.autoLaunch=getAutoLaunchState();
 if (!['official', 'z30'].includes(settings.renderEngine)) settings.renderEngine = 'official';
 settings.z30Cam2nx = settings.z30Cam2nx !== false;
 settings.np3LutAutoCleanCache72h = settings.np3LutAutoCleanCache72h !== false;
 for(const dirKey of ['workspaceDir','defaultPcOutputDir','phonePcOutputDir','lastOutputDir']){
  if(!settings[dirKey])continue;
  const remembered=rememberedDirectory(settings[dirKey],true);
  if(remembered)exportFolders.add(remembered);
  else settings[dirKey]='';
 }
 if (settings.renderCacheDir) {
  const rememberedCache = rememberedDirectory(settings.renderCacheDir, true);
  settings.renderCacheDir = rememberedCache || '';
 }
 exportResults = read(path.join(root, 'desktop-exports.json'), []);
 const storedBatches=read(path.join(root,'desktop-batches.json'),[]);
 const interrupted=storedBatches.some(b=>['running','queued'].includes(b.state));
 desktopBatches=storedBatches.map(b=>['running','queued'].includes(b.state)
  ? {...b,state:'failed',error:'应用重启，批次已中断'} : b);
 if(interrupted)saveBatches();

 journal = new Journal(path.join(root, 'logs'));
 const writeJournal = journal.write.bind(journal);
 journal.write = (...args) => { logCount++; return writeJournal(...args); };
 library = new Library(path.join(root, 'library'), journal);
 cloud=new CloudArchive(library,catalogBySha);
 pairing = new Pairing(path.join(root, 'devices.json'));
 let recategorized = false;
 for (const item of library.items) {
  const source = catalogBySha.get(item.sha256);
  if (item.kind === 'filter' && !item.cloudId && source && ['尼康云创滤镜', '精选 10 款日常'].includes(item.group)) { item.group = source.group; item.collection = source.collection; recategorized = true; }
 }
 if (recategorized) library.save();
 storage = new Storage(path.join(root, 'cache'));
 if (!CONCURRENCY_MODES.includes(settings.sdkConcurrencyMode)) settings.sdkConcurrencyMode = 'auto';
 sdk = new SdkManager(path.join(root, 'sdk'), {
  cacheDir: settings.renderCacheDir || path.join(root, 'render-cache'),
  highWaterMiB: settings.renderCacheHighMiB || 2048,
  lowWaterMiB: settings.renderCacheLowMiB || 1536
 });

 sdk.gradedHistogram=require('./sdk-manager.cjs').gradedHistogram;
 applySdkMode();
 const bundledCandidates = [path.resolve(path.dirname(app.getPath('exe')), '../SdkRuntime'), path.resolve(__dirname, '../../../../SdkRuntime')];
 const detectedBundled = bundledCandidates.find(folder => fs.existsSync(path.join(folder, 'Bin/x64/Release/sdk-worker.exe'))) || null;
 if (typeof sdk.setBundledRuntime === 'function') sdk.setBundledRuntime(detectedBundled);
 else sdk.bundledRuntime = detectedBundled;
 initZ30Sdk();
 initSdkLut();
 const snapshot=app.isPackaged?path.resolve(path.dirname(app.getPath('exe')),'../BundledCloudArchive'):path.resolve(__dirname,'../assets/bundled-cloud-archive');
 const cloudDir=fs.existsSync(snapshot)?snapshot:null;
 const bundledFilterDir = cloudDir?null:[path.resolve(path.dirname(app.getPath('exe')), '../BundledFilters'), path.resolve(__dirname, '../../../../滤镜包/全部滤镜_原版NP3')].find(x => fs.existsSync(x));

 queue = new Queue(path.join(root, 'jobs.json'), async job => {
  if (job.sourceType === 'android') {
   let finished;
   phoneWorkers.set(job.id,new Promise(resolve=>{finished=resolve;}));
   try {
   await ensureSdkReadyFor(job.rawPath);
   if(job.state==='canceled')return;
   const devicePolicy = pairing.getPolicy(job.deviceId);
   const fallbackPcOut = rememberedDirectory(job.phoneGroupId?job.phoneOutputDir:settings.phonePcOutputDir,true) || path.join(root, 'phone-backups', job.deviceId);
   const mergedJpgTarget = job.routing?.jpgTarget ?? devicePolicy.jpgTarget ?? 'phone';
   const mergedRouting = {
    jpgTarget: mergedJpgTarget,
    tiffTarget: job.routing?.tiffTarget ?? (job.routing?.jpgTarget !== undefined ? job.routing.jpgTarget : (devicePolicy.tiffTarget ?? mergedJpgTarget)),
    rawTarget: job.routing?.rawTarget ?? devicePolicy.rawTarget ?? 'phone',
    targetDeviceId: job.deviceId,
    pcOutputDir: fallbackPcOut
   };
   const rawTag = job.batchFolderName ? job.batchFolderName.replace(/^NikonFlow_/i, '') : null;
   const batchName = job.phoneGroupId ? job.batchFolderName : rawTag
    ? (rawTag.endsWith('-') || rawTag.includes(recipeFolderSuffix(path.basename(job.np3Path)))
     ? rawTag
     : rawTag + '_' + recipeFolderSuffix(path.basename(job.np3Path)))
    : makeBatchFolderName(null, new Date(job.created || Date.now()), path.basename(job.np3Path));
   const readPlan = () => {
    const pending = job.batchId && pendingPhoneBatchSettings.get(phoneBatchSettingsKey(job.deviceId,job.batchId,job.sourceEntry));
    if(pending?.batchSettingsUpdatedAt > (job.batchSettingsUpdatedAt||0))Object.assign(job,pending);
    const liveRouting = job.routing || {};
    const liveJpgTarget = liveRouting.jpgTarget ?? mergedRouting.jpgTarget;
    const liveTiffTarget = liveRouting.tiffTarget ?? (liveRouting.jpgTarget !== undefined ? liveRouting.jpgTarget : mergedRouting.tiffTarget);
    const liveRawTarget = liveRouting.rawTarget ?? mergedRouting.rawTarget;
    return {
     formats: /\.cube$/i.test(job.np3Path)?cubeFormats(job.formats||devicePolicy.formats):job.formats || devicePolicy.formats || 'raw_nksc_jpg',
     routing: {...mergedRouting,...liveRouting,jpgTarget:liveJpgTarget,tiffTarget:liveTiffTarget,rawTarget:liveRawTarget,pcOutputDir:fallbackPcOut},
     jpegQualityPreset: job.jpegQualityPreset || devicePolicy.jpegQualityPreset,
     jpegQuality: job.jpegQuality ?? devicePolicy.jpegQuality
    };
   };
   let effectivePolicy, effectivePolicyVersion;
   try {
    const out = await sdk.runExportJob({
     rawPaths: [job.rawPath],
     np3Path: job.np3Path,
     sourceType: 'android',
     useFastLut: job.useFastLut ?? !!settings.useFastLut,
     phoneGroupId: job.phoneGroupId,
     batchName,
     ...readPlan()
    }, { encodeBitmap, resolvePlan: () => {
     if(job.state==='canceled')throw Error('手机批次已结束');
     packagingPhoneJobs.add(job);
     const plan = readPlan();
     const quality = jpegOptions(plan.jpegQualityPreset,plan.jpegQuality);
     effectivePolicy = {
      formats:plan.formats,jpgTarget:plan.routing.jpgTarget,tiffTarget:plan.routing.tiffTarget??plan.routing.jpgTarget,rawTarget:plan.routing.rawTarget,
      jpegQualityPreset:quality.preset,jpegQuality:quality.quality
     };
     effectivePolicyVersion=job.policyVersion||1;
     return plan;
    } });
    // Packaging may already have committed while the user was ending the batch.
    if(out.results[0]&&(!job.cancelConfirmed||job.state!=='canceled')) {
     job.result={...out.results[0],effectivePolicy,policyVersion:effectivePolicyVersion};
     if(job.state==='canceled')job.state='ready';
    }
    if(!job.result&&job.state!=='canceled')throw Error(out.failedItems?.[0]?.error||'未生成显影成品');
    return job.result;
   } finally {
    packagingPhoneJobs.delete(job);
   }
   } finally {
    phoneWorkers.delete(job.id);
    finished();
   }
  }
  return sdk.render(job);
 }, journal, async job => {
  if (job?.sourceType !== 'android' || !job.rawPath || !job.np3Path) return false;
  try { return !!(await sdk.reusableRendered(job.rawPath, readPreset(job.np3Path))); } catch (_) { return false; }
 }, () => sdk.effectiveConcurrency());
 const saveQueue=queue.save.bind(queue);
 queue.save=()=>{saveQueue();broadcast();};

 server = new BridgeServer({
  root: path.join(root, 'bridge'),
  pairing,
  queue,
  storage,
  log: journal,
  sdk,
  // 手机协议仅识别 NP3，LUT 仅通过成品返图。
  library:{
   root:library.root,
   get items(){return library.items.filter(x=>x.presetType!=='cube');},
   import:library.import.bind(library),
   updateFilterCategory:library.updateFilterCategory.bind(library)
  },
  encodeBitmap,
  autoApprovePairing: !!settings.autoApprovePairing,
  getSettings: () => settings,
  catalogBySha,
  onJobUpdated: job => syncDesktopExportAck(job),
  onPolicyUpdated: () => broadcast(),
  onDeviceActivity: () => broadcast(),
  onFilterSync: () => broadcast(),
  onFilterImported: () => broadcast(),
  onTransferProgress: updateTransferProgress,
  onReceive: value => { registerPhoneRaw(value); value = { ...value, deviceName: pairing.list().find(x => x.id === value.deviceId)?.name || value.deviceId }; for (const win of [main, floating]) if (win && !win.isDestroyed()) win.webContents.send('receive', value); broadcast(); },
  onPairRequested: info => {
   broadcast();
   if (process.platform === 'win32' && tray && main && (!main.isVisible() || main.isMinimized())) {
    try {
     tray.displayBalloon({
      title: info.autoApproved ? '手机已自动配对连接' : '收到手机配对请求',
      content: (info.name || '新手机') + (info.autoApproved ? ' 已通过动态配对码自动授权接入。' : ' 请求连接，请在 60 秒内打开工作台确认。')
     });
    } catch (_) {}
   }
  }
 });

 bind('set-theme', mode => {
  if (!['system', 'light', 'dark'].includes(mode)) throw Error('主题无效');
  nativeTheme.themeSource = mode;
  return syncNativeTheme();
 });

 bind('set-settings', patch => {
  if (!patch || typeof patch !== 'object') throw Error('设置参数无效');
  if (patch.sdkConcurrencyMode !== undefined && !CONCURRENCY_MODES.includes(patch.sdkConcurrencyMode)) throw Error('SDK 并行档位无效');
  if(typeof patch.allowPasswordlessPairing==='boolean')settings.allowPasswordlessPairing=patch.allowPasswordlessPairing;
  if (patch.autoApprovePairing !== undefined) {
   settings.autoApprovePairing = !!patch.autoApprovePairing;
   server.setAutoApprovePairing(settings.autoApprovePairing);
  }
  if (patch.useFastLut !== undefined) settings.useFastLut = !!patch.useFastLut;
  if (patch.renderEngine !== undefined) {
   if (!['official', 'z30'].includes(patch.renderEngine)) throw Error('默认渲染引擎无效');
   settings.renderEngine = patch.renderEngine;
  }
  if (patch.z30Cam2nx !== undefined) settings.z30Cam2nx = !!patch.z30Cam2nx;
  if (patch.np3LutSizes !== undefined) {
   const validSizes = Array.isArray(patch.np3LutSizes) ? [...new Set(patch.np3LutSizes.map(Number).filter(x => x === 65 || x === 33))].sort((a, b) => b - a) : [];
   if (!validSizes.length) throw Error('NP3 → LUT 输出规格须包含 65 或 33');
   settings.np3LutSizes = validSizes;
  }
  if (patch.np3LutSampleCount !== undefined) {
   const cnt = Number(patch.np3LutSampleCount);
   if (!Number.isInteger(cnt) || cnt < 5 || cnt > 200) throw Error('NP3 → LUT 样本数须为 5..200 整数');
   settings.np3LutSampleCount = cnt;
  }
  if (patch.np3LutTotalWorkers !== undefined) {
   const w = patch.np3LutTotalWorkers;
   if (w === 'auto') settings.np3LutTotalWorkers = 'auto';
   else {
    const n = Number(w);
    if (!Number.isInteger(n) || n < 1 || n > 12) throw Error('NP3 → LUT 总并发 Worker 须为 auto 或 1..12 整数');
    settings.np3LutTotalWorkers = n;
   }
  }
  if (patch.np3LutParallelPresets !== undefined) {
   const p = patch.np3LutParallelPresets;
   if (p === 'auto') settings.np3LutParallelPresets = 'auto';
   else {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 10) throw Error('NP3 → LUT 并行配方数须为 auto 或 1..10 整数');
    settings.np3LutParallelPresets = n;
   }
  }
  if (patch.np3LutAllowCurve !== undefined) settings.np3LutAllowCurve = !!patch.np3LutAllowCurve;
  if (patch.np3LutAutoCleanCache72h !== undefined) settings.np3LutAutoCleanCache72h = !!patch.np3LutAutoCleanCache72h;
  if (patch.liveShootGapMinutes !== undefined) {
   const mins = Number(patch.liveShootGapMinutes);
   if (!Number.isInteger(mins) || mins < 1 || mins > 240) throw Error('断连新建间隔须为 1..240 分钟整数');
   settings.liveShootGapMinutes = mins;
  }
  if (patch.autoStartNewBackupFolder !== undefined) settings.autoStartNewBackupFolder = !!patch.autoStartNewBackupFolder;
  if (patch.filterSyncMode !== undefined) {
   if (!['latest', 'merge', 'prefer_pc', 'prefer_phone'].includes(patch.filterSyncMode)) throw Error('滤镜同步原则无效');
   settings.filterSyncMode = patch.filterSyncMode;
  }
  if (patch.sdkConcurrencyMode !== undefined) settings.sdkConcurrencyMode = patch.sdkConcurrencyMode;
  saveSettings();
  if (patch.sdkConcurrencyMode !== undefined || patch.useFastLut !== undefined) {
   applySdkMode();
   setImmediate(() => queue.drain());
  }
  broadcast();
  return { ...settings };
 });

 bind('set-device-policy', ({ deviceId, patch }) => {
  const next = pairing.updatePolicy(deviceId, patch);
  journal.write('general', 'policy.updated', { deviceId, source: 'desktop', ...next });
  broadcast();
  return next;
 });

 bind('choose-output', async () => {
  const defaultOut = rememberedDirectory(settings.lastOutputDir, true) || rememberedDirectory(settings.workspaceDir, true) || rememberedDirectory(settings.defaultPcOutputDir, true) || rememberedDirectory(settings.lastImportDir, true) || rememberedDirectory(settings.lastImportDir) || defaultLocalDialogRoot();
  const choice = await dialog.showOpenDialog(main, { title: '选择电脑输出目录', defaultPath: defaultOut, properties: ['openDirectory', 'createDirectory'] });
  if (choice.canceled) return null;
  const folder = rememberedDirectory(choice.filePaths[0], true);
  if (!folder) throw Error('请选择安全的本地普通目录');
  exportFolders.add(folder);
  settings.defaultPcOutputDir = folder;
  settings.lastOutputDir = folder;
  if (!settings.workspaceDir) settings.workspaceDir = folder;
  saveSettings();
  return folder;
 });

 const MIGRATION_EXCLUDED_CACHES = new Set(['render-cache','np3-lut-cache','z30-lut-cache','transfer-cache','cache','tmp','temp','.tmp']);
 const copyDirNoCache = (srcDir, dstDir, stats) => {
  if(!fs.existsSync(srcDir)||!fs.statSync(srcDir).isDirectory())return;
  fs.mkdirSync(dstDir,{recursive:true});
  for(const ent of fs.readdirSync(srcDir,{withFileTypes:true})){
   if(ent.isSymbolicLink()||MIGRATION_EXCLUDED_CACHES.has(ent.name.toLowerCase()))continue;
   const s=path.join(srcDir,ent.name),d=path.join(dstDir,ent.name);
   if(ent.isDirectory()){copyDirNoCache(s,d,stats);}
   else if(ent.isFile()){
    fs.copyFileSync(s,d);
    const sz=fs.statSync(d).size;
    stats.fileCount++;stats.bytes+=sz;
   }
  }
 };

 bind('export-legacy-data', async () => {
  const defaultDest=rememberedDirectory(settings.workspaceDir,true)||rememberedDirectory(settings.defaultPcOutputDir,true)||app.getPath('documents');
  const chosen=await dialog.showOpenDialog(main,{title:'选择导出备份目录（仅导出配置 / 滤镜 / LUT，不含缓存）',defaultPath:defaultDest,properties:['openDirectory','createDirectory']});
  if(chosen.canceled||!chosen.filePaths.length)return {exported:false};
  const now=new Date(),pad=n=>String(n).padStart(2,'0');
  const stamp=`${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backupRoot=path.join(chosen.filePaths[0],`NikonFlowData-backup-${stamp}`);
  const dataOut=path.join(backupRoot,'NikonFlowData');
  fs.mkdirSync(dataOut,{recursive:true});
  const catHabit={fileCount:0,bytes:0};
  const catFilterLut={fileCount:0,bytes:0};
  const catOther={fileCount:0,bytes:0};
  // 1. 数据与使用习惯（保留全部使用路径、设置与配对证书）
  const copySingle=(src,dst,stats)=>{
   if(!fs.existsSync(src)||!fs.statSync(src).isFile())return false;
   fs.mkdirSync(path.dirname(dst),{recursive:true});
   fs.copyFileSync(src,dst);
   stats.fileCount++;stats.bytes+=fs.statSync(dst).size;
   return true;
  };
  copySingle(path.join(root,'settings.json'),path.join(dataOut,'settings.json'),catHabit);
  copySingle(path.join(root,'bridge','tls.json'),path.join(dataOut,'bridge','tls.json'),catHabit);
  copySingle(path.join(root,'devices.json'),path.join(dataOut,'devices.json'),catHabit);
  // 2. NP3 滤镜与同源 LUT 文件（重写 library.json 路径以便新版原生迁入）
  const libOut=path.join(dataOut,'library');
  fs.mkdirSync(libOut,{recursive:true});
  const exportedItems=[];
  for(const item of library.items){
   if(item?.kind!=='filter'||!item.file||!fs.existsSync(item.file))continue;
   const rel=within(library.root,item.file)?path.relative(library.root,item.file):path.join(String(item.id||crypto.randomUUID()),path.basename(item.file));
   const dst=path.join(libOut,rel);
   if(copySingle(item.file,dst,catFilterLut)){
    const relPosix=path.relative(libOut,dst).split(path.sep).join('/');
    exportedItems.push({...item,file:relPosix});
   }
  }
  const libIdxDst=path.join(libOut,'library.json');
  atomic(libIdxDst,exportedItems);
  catFilterLut.fileCount++;catFilterLut.bytes+=fs.statSync(libIdxDst).size;
  copyDirNoCache(path.join(root,'sdk-lut-cache'),path.join(dataOut,'sdk-lut-cache'),catFilterLut);
  copySingle(path.join(root,'np3-lut','state.json'),path.join(dataOut,'np3-lut','state.json'),catFilterLut);
  // 3. 其他相关配置 / 元数据（严格排除一切缓存目录）
  for(const ent of fs.readdirSync(root,{withFileTypes:true})){
   const lower=ent.name.toLowerCase();
   if(ent.isSymbolicLink()||MIGRATION_EXCLUDED_CACHES.has(lower))continue;
   if(ent.isFile()&&/\.(json|txt)$/i.test(ent.name)&&!['devices.json','settings.json'].includes(lower)){
    copySingle(path.join(root,ent.name),path.join(dataOut,ent.name),catOther);
   }
  }
  const manifest={
   version:1,
   createdAt:now.toISOString(),
   sourceAppVersion:app.getVersion(),
   excludedCaches:[...MIGRATION_EXCLUDED_CACHES],
   categories:{
    habitsAndPaths:catHabit,
    filtersAndLuts:catFilterLut,
    otherMetadata:catOther,
   },
  };
  atomic(path.join(backupRoot,'backup-manifest.json'),manifest);
  const totalFiles=catHabit.fileCount+catFilterLut.fileCount+catOther.fileCount;
  const totalBytes=catHabit.bytes+catFilterLut.bytes+catOther.bytes;
  const fmt=b=>b>=1048576?`${(b/1048576).toFixed(2)} MiB`:`${Math.max(1,Math.round(b/1024))} KiB`;
  journal.write('general','migration.exported',{destDir:backupRoot,fileCount:totalFiles,bytes:totalBytes});
  const done=await dialog.showMessageBox(main,{
   type:'info',
   buttons:['打开导出文件夹','完成'],
   defaultId:0,
   cancelId:1,
   message:'数据导出完成（未包含可重建缓存）',
   detail:`导出路径：${backupRoot}\n1. 数据与使用习惯（含保存路径/设置/配对）：${catHabit.fileCount} 项 · ${fmt(catHabit.bytes)}\n2. NP3 滤镜与同源 LUT 文件：${catFilterLut.fileCount} 项 · ${fmt(catFilterLut.bytes)}\n3. 其他相关配置/元数据：${catOther.fileCount} 项 · ${fmt(catOther.bytes)}\n\n已严格排除 render-cache / np3-lut-cache / z30-lut-cache / transfer-cache 等缓存文件。新版可在同一入口直接选择此目录导入。`
  });
  if(done.response===0)await shell.openPath(backupRoot);
  return {exported:true,destDir:backupRoot,fileCount:totalFiles,bytes:totalBytes,excludedCaches:[...MIGRATION_EXCLUDED_CACHES],categories:manifest.categories};
 });

 bind('migrate-legacy-data', async () => {
  const chosen=await dialog.showOpenDialog(main,{title:'选择旧版 NikonFlowData 或导出的备份文件夹',properties:['openDirectory']});
  if(chosen.canceled)return {migrated:false};
  const snapshot=inspectLegacyData(chosen.filePaths[0],root);
  const decision=await dialog.showMessageBox(main,{
   type:'question',buttons:['迁入并重启','取消'],defaultId:1,cancelId:1,
   message:'导入 / 迁移 NikonFlowData（不含缓存）',
   detail:`来源：${snapshot.source}\n证书 SHA-256：${snapshot.fingerprint}\n1. 数据与使用习惯：配对 ${snapshot.devices.length} 项、设置/路径 ${Object.keys(snapshot.preferences).length} 项\n2. NP3 滤镜与同源 LUT：滤镜 ${snapshot.filters.length} 套${snapshot.hasSdkLut?'、含同源 LUT 库':''}${snapshot.hasNp3LutState?'、含转换记录':''}\n3. 其他元数据：${snapshot.otherFiles.length} 项\n\n注意：严格跳过 render-cache / np3-lut-cache / z30-lut-cache / transfer-cache 等缓存文件。`
  });
  if(decision.response!==0)return {migrated:false};
  const verified=inspectLegacyData(chosen.filePaths[0],root);
  const fingerprint=value=>JSON.stringify([value.fingerprint,value.devices,value.preferences,value.filters.map(item=>item.sha256)]);
  if(fingerprint(snapshot)!==fingerprint(verified))throw Error('旧数据在确认期间发生变化，请重新核验');
  if(pairing.devices.length&&server.fingerprint!==verified.fingerprint)throw Error('当前已有其他证书下的配对，请使用空白数据目录迁入');
  if(queue.busy||batchDraining||activeTransfers.size||phoneImports.size)throw Error('请等待当前处理和传输完成后再迁移');
  const added=[],known=new Set(library.items.map(item=>item.sha256)),folders=[];
  const pairedDevices=new Map(verified.devices.map(device=>[device.id,device]));
  for(const device of pairing.devices)pairedDevices.set(device.id,device);
  const changes=[
   [path.join(root,'bridge','tls.json'),verified.tls],
   [path.join(root,'devices.json'),[...pairedDevices.values()]],
   [path.join(root,'settings.json'),{...settings,...verified.preferences}]
  ];
  const backups=[];
  try{
   for(const filter of verified.filters){
    if(known.has(filter.sha256))continue;
    const id=crypto.randomUUID(),folder=path.join(library.root,id);
    fs.mkdirSync(folder);
    folders.push(folder);
    const file=path.join(folder,filter.name);
    fs.writeFileSync(file,filter.bytes,{flag:'wx'});
    added.push({id,file,name:filter.name,kind:'filter',bytes:filter.bytes.length,sha256:filter.sha256,
     group:filter.group,collection:filter.collection,created:new Date().toISOString()});
    known.add(filter.sha256);
   }
   changes.push([library.index,[...library.items,...added]]);
   for(const [file,value] of changes){
    const before=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):undefined;
    atomic(file,value);
    backups.push([file,before]);
   }
   // 同步迁入同源 LUT 库、NP3→LUT 记录及其他非缓存元数据（严格跳过缓存）
   const auxStats={fileCount:0,bytes:0};
   if(verified.hasSdkLut)copyDirNoCache(path.join(verified.source,'sdk-lut-cache'),path.join(root,'sdk-lut-cache'),auxStats);
   if(verified.hasNp3LutState){
    const dstState=path.join(root,'np3-lut','state.json');
    fs.mkdirSync(path.dirname(dstState),{recursive:true});
    fs.copyFileSync(path.join(verified.source,'np3-lut','state.json'),dstState);
   }
   for(const name of verified.otherFiles){
    const dst=path.join(root,name);
    if(!fs.existsSync(dst))fs.copyFileSync(path.join(verified.source,name),dst);
   }
  } catch(error) {
   const recoveryErrors=[];
   for(const [file,before] of backups.reverse()){
    try{if(before===undefined)fs.unlinkSync(file);else atomic(file,before);}
    catch(failure){recoveryErrors.push(failure.message);}
   }
   for(const item of added)try{fs.unlinkSync(item.file);}catch{}
   for(const folder of folders)try{fs.rmdirSync(folder);}catch{}
   if(recoveryErrors.length)throw Error('迁移回滚不完整：'+recoveryErrors.join(' / '));
   throw error;
  }
  journal.write('general','migration.complete',{fingerprint:verified.fingerprint,devices:verified.devices.length,filters:added.length,hasSdkLut:verified.hasSdkLut});
  app.relaunch();
  app.quit();
  return {migrated:true};
 });

 bind('choose-workspace-dir', async () => {
  const defaultWs = rememberedDirectory(settings.workspaceDir, true) || rememberedDirectory(settings.defaultPcOutputDir, true) || defaultLocalDialogRoot();
  const choice = await dialog.showOpenDialog(main, { title: '选择软件工作目录', defaultPath: defaultWs, properties: ['openDirectory', 'createDirectory'] });
  if (choice.canceled) return null;
  const folder = rememberedDirectory(choice.filePaths[0], true);
  if (!folder) throw Error('请选择安全的本地普通目录');
  exportFolders.add(folder);
  settings.workspaceDir = folder;
  settings.defaultPcOutputDir = folder;
  settings.lastOutputDir = folder;
  saveSettings();
  await broadcast();
  return folder;
 });

 bind('open-workspace-dir', async () => {
  const dir = settings.workspaceDir || settings.defaultPcOutputDir || path.join(root, 'workspace');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
 });

 bind('choose-phone-output', async () => {
  const defaultOut = rememberedDirectory(settings.phonePcOutputDir, true) || rememberedDirectory(settings.lastImportDir, true) || rememberedDirectory(settings.lastImportDir) || defaultLocalDialogRoot();
  const choice = await dialog.showOpenDialog(main, { title: '选择手机文件备份目录（手机 → 电脑）', defaultPath: defaultOut, properties: ['openDirectory', 'createDirectory'] });
  if (choice.canceled) return null;
  const folder = rememberedDirectory(choice.filePaths[0], true);
  if (!folder) throw Error('请选择安全的本地普通目录');
  exportFolders.add(folder);
  settings.phonePcOutputDir = folder;
  saveSettings();
  broadcast();
  return folder;
 });

 bind('open-phone-output', async () => {
  const dir = settings.phonePcOutputDir || path.join(root, 'phone-backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
 });

 bind('trigger-filter-sync', async ({ deviceId, mode }) => {
  const resolvedMode = ['latest', 'merge', 'prefer_pc', 'prefer_phone'].includes(mode) ? mode : (settings.filterSyncMode || 'latest');
  const dev = pairing.list().find(x => x.id === deviceId && !x.revoked);
  if (!dev) throw Error('请先选择已授权手机设备');
  settings.filterSyncMode = resolvedMode;
  saveSettings();
  const pcFilterIds = library.list().filter(x => x.kind === 'filter'&&x.presetType!=='cube').map(x => x.id);
  let pushed = [];
  if (resolvedMode !== 'prefer_phone' && pcFilterIds.length) {
   pushed = server.queueFilterPush(dev.id, pcFilterIds);
  }
  const syncInfo = {
   deviceId: dev.id,
   mode: resolvedMode,
   effectiveDirection: resolvedMode,
   pcTotal: pcFilterIds.length,
   pushedCount: pushed.length,
   syncedAt: new Date().toISOString()
  };
  server.lastFilterSync.set(dev.id, syncInfo);
  journal.write('transfer', 'filter.sync.triggered', syncInfo);
  await broadcast();
  return syncInfo;
 });

 function managedFile(key, kind) {
  const row = library.find(key);
  if (row.kind !== kind) throw Error('文件类型不符');
  return row.file;
 }

 function routingFor(input) {
  if (!input || typeof input !== 'object') throw Error('分流配置无效');
  const pcDir = input.pcOutputDir || settings.workspaceDir || settings.defaultPcOutputDir || undefined;
  const tiffTarget = input.tiffTarget ?? input.jpgTarget;
  const routing = { jpgTarget: input.jpgTarget, tiffTarget, rawTarget: input.rawTarget, targetDeviceId: input.targetDeviceId, pcOutputDir: pcDir };
  if (routing.pcOutputDir && (!exportFolders.has(routing.pcOutputDir) || rememberedDirectory(routing.pcOutputDir,true) !== routing.pcOutputDir)) {
   throw Error('输出目录未经选择授权');
  }
  if (routing.targetDeviceId && !pairing.list().some(x => x.id === routing.targetDeviceId && !x.revoked)) throw Error('目标手机未授权');
  return routing;
 }

 bind('open-output', async () => {
  const folder = settings.lastOutputDir || settings.workspaceDir || settings.defaultPcOutputDir;
  if (!folder || !exportFolders.has(folder) || !rememberedDirectory(folder, true)) {
   throw Error('尚未选择有效的电脑输出目录，请先点击“选择 / 更改目录”');
  }
  return shell.openPath(folder);
 });

 bind('choose-render-cache-dir', async () => {
  const current = sdk.renderCacheStats().dir;
  const defaultCache = rememberedDirectory(current, true) || defaultLocalDialogRoot();
  const choice = await dialog.showOpenDialog(main, { title: '选择渲染磁盘缓存目录', defaultPath: defaultCache, properties: ['openDirectory', 'createDirectory'] });
  if (choice.canceled) return null;
  const folder = rememberedDirectory(choice.filePaths[0], true);
  if (!folder) throw Error('请选择安全的本地普通目录');
  const next = sdk.configureRenderCache({
   dir: folder,
   highWaterMiB: settings.renderCacheHighMiB || 2048,
   lowWaterMiB: settings.renderCacheLowMiB || 1536,
   requireEDrive: false
  });
  settings.renderCacheDir = next.dir;
  saveSettings();
  await broadcast();
  return next;
 });

 bind('open-render-cache-dir', async () => {
  const dir = sdk.renderCacheStats().dir;
  if (!dir || !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
 });

 bind('set-render-cache-water', async patch => {
  const high = Math.round(Number(patch?.highWaterMiB ?? settings.renderCacheHighMiB ?? 2048));
  const low = Math.round(Number(patch?.lowWaterMiB ?? settings.renderCacheLowMiB ?? 1536));
  if (!Number.isInteger(high) || high < 128 || high > 65536) throw Error('高水位须为 128..65536 MiB 整数');
  if (!Number.isInteger(low) || low < 64 || low >= high) throw Error('低水位须为 64..高水位-1 MiB 整数');
  settings.renderCacheHighMiB = high;
  settings.renderCacheLowMiB = low;
  const stats = sdk.configureRenderCache({ highWaterMiB: high, lowWaterMiB: low });
  await sdk.renderCache.prune();
  saveSettings();
  await broadcast();
  return stats;
 });

 bind('remove-expired-cache', async cacheId => {
  if(cacheId!==null&&(typeof cacheId!=='string'||cacheId.length>240))throw Error('缓存标识无效');
  const context=cacheContext();
  const targets=cacheId===null?managedArtifacts([],context).filter(row=>row.expired).map(row=>row.id):[cacheId];
  let cleared=0;
  for(const target of targets)if(removeExpiredCache(target,context))cleared++;
  if(cacheId!==null&&!cleared)throw Error('该文件尚未过期、正在使用或等待手机确认');
  broadcast();
  return {cleared};
 });

 bind('clear-render-cache', async () => {
  const res = sdk.clearRenderCache();
  await broadcast();
  return res;
 });

 bind('manage-filter-tags', async payload => {
  const op = String(payload?.op || '');
  const scope = payload?.scope === 'collection' ? 'collection' : 'group';
  if(op==='reorder'){
   if(!['group','collection'].includes(payload.scope)||!Array.isArray(payload.order))throw Error('标签排序参数无效');
   const isGroup=scope==='group',fallback=isGroup?'我的滤镜':'未分类';
   const declared=isGroup?settings.customGroups:settings.customCollections;
   const allowed=new Set([...library.items.filter(item=>item.kind==='filter').map(item=>item[scope]||fallback),...(declared||[])]);
   const ordered=new Set(payload.order);
   if(ordered.size!==payload.order.length||ordered.size!==allowed.size||[...ordered].some(name=>!allowed.has(name)))throw Error('标签已变更，请刷新后重新排序');
   settings[isGroup?'groupOrder':'collectionOrder']=[...ordered];
   saveSettings();await broadcast();
   return {op,scope,order:[...ordered]};
  }
  const name = String(payload?.name || '').trim().slice(0, 80);
  if (!name) throw Error('标签名称不能为空');
  settings.customGroups = Array.isArray(settings.customGroups) ? settings.customGroups : [];
  settings.customCollections = Array.isArray(settings.customCollections) ? settings.customCollections : [];
  settings.hiddenGroups = Array.isArray(settings.hiddenGroups) ? settings.hiddenGroups : [];
  settings.hiddenCollections = Array.isArray(settings.hiddenCollections) ? settings.hiddenCollections : [];

  if (op === 'create') {
   const target = scope === 'collection' ? settings.customCollections : settings.customGroups;
   if (!target.includes(name)) target.push(name);
   saveSettings();
   await broadcast();
   return { op, scope, name, tagConfig: { customGroups: settings.customGroups, customCollections: settings.customCollections, hiddenGroups: settings.hiddenGroups, hiddenCollections: settings.hiddenCollections } };
  }
  if (op === 'delete') {
   let affected = 0;
   if (scope === 'collection') {
    settings.customCollections = settings.customCollections.filter(x => x !== name);
    for (const item of library.items) {
     if (item.kind === 'filter' && item.collection === name) {
      item.collection = '未分类';
      affected++;
     }
    }
   } else {
    settings.customGroups = settings.customGroups.filter(x => x !== name);
    for (const item of library.items) {
     if (item.kind === 'filter' && item.group === name) {
      item.group = '我的滤镜';
      affected++;
     }
    }
   }
   if (affected) library.save();
   saveSettings();
   await broadcast();
   return { op, scope, name, affected };
  }
  if (op === 'hide' || op === 'unhide') {
   const key = scope === 'collection' ? 'hiddenCollections' : 'hiddenGroups';
   if (op === 'hide') {
    if (!settings[key].includes(name)) settings[key].push(name);
   } else {
    settings[key] = settings[key].filter(x => x !== name);
   }
   saveSettings();
   await broadcast();
   return { op, scope, name };
  }
  throw Error('不支持的标签管理操作');
 });

 async function findCompletedPreviewArtifact(rawItem, np3Ref, preferredJob) {
  const candidates = [];
  for (let i = exportResults.length - 1; i >= 0; i--) {
   const r = exportResults[i];
   if (r?.source?.sha256 === rawItem.sha256 && r?.np3?.sha256 === np3Ref.sha256 && Boolean(r.useFastLut) === Boolean(settings.useFastLut)) {
    const jpg = (r.artifacts || []).find(a => a && a.kind === 'jpg');
    if (jpg) candidates.push({ artifact: jpg, label: '已完成成品复用', hasUdc: r.np3?.hasUdc });
   }
  }
  for (let i = queue.jobs.length - 1; i >= 0; i--) {
   const j = queue.jobs[i];
   if (isCompletedPreviewJob(j) && j.rawSha256 === rawItem.sha256 && j.np3Sha256 === np3Ref.sha256 &&
       (j === preferredJob || Boolean(j.result?.useFastLut) === Boolean(settings.useFastLut))) {
    const jpg = (j.result?.artifacts || []).find(a => a && a.kind === 'jpg');
    if (jpg) {
     const candidate = { artifact: jpg, label: '待收/已发成品复用', hasUdc: j.result?.np3?.hasUdc };
     if (j === preferredJob) candidates.unshift(candidate);
     else candidates.push(candidate);
    }
   }
  }
  for (const { artifact, label, hasUdc } of candidates) {
   for (const fileCandidate of [artifact.path, artifact.pcPath].filter(Boolean)) {
    try {
     if (!fs.existsSync(fileCandidate)) continue;
     const st = fs.lstatSync(fileCandidate);
     if (!st.isFile() || st.isSymbolicLink() || st.size !== artifact.bytes) continue;
     const buf = await fs.promises.readFile(fileCandidate);
     if (buf.length !== artifact.bytes || crypto.createHash('sha256').update(buf).digest('hex') !== artifact.sha256) continue;
     return {
      url: 'data:image/jpeg;base64,' + buf.toString('base64'),
      source: `${label} · ${np3Ref.name}`,
      hasUdc: Boolean(hasUdc),
      fromCache: true,
      reusedCompleted: true
     };
    } catch (_) {}
   }
  }
  return null;
 }

 function verifyTrustedNkscRecord(rawItem, np3Item) {
  for (let i = exportResults.length - 1; i >= 0; i--) {
   const r = exportResults[i];
   if (r?.source?.sha256 === rawItem.sha256 && r?.np3?.sha256 === np3Item.sha256) {
    const nksc = (r.artifacts || []).find(a => a && a.kind === 'nksc' && a.path && fs.existsSync(a.path));
    if (nksc) return { nksc, record: r };
   }
  }
  return null;
 }

 bind('sdk-preview', async input => {
  const request = ++previewRequest;
  const rawItem = library.find(input.rawId);
  if(rawItem.linked){
   const stat=fs.lstatSync(rawItem.file);
   if(!rawItem.sha256||rawItem.bytes!==stat.size||rawItem.mtimeMs!==stat.mtimeMs){
    const hash=await digest(rawItem.file),after=fs.lstatSync(rawItem.file);
    if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.isSymbolicLink())throw Error('校验期间原片发生变化');
    Object.assign(rawItem,{sha256:hash,bytes:stat.size,mtimeMs:stat.mtimeMs});
    library.save();
   }
  }
  if (rawItem.kind !== 'raw') throw Error('文件类型不符');
  let np3Item = input.np3Id ? library.find(input.np3Id)
   : library.list().find(item => item.kind === 'filter' && item.sha256 === input.np3Sha256);
  if(input.np3Sha256&&np3Item?.sha256!==input.np3Sha256&&(input.cacheOnly||rawItem.lockedFilter?.np3Sha256===input.np3Sha256)){
   const archived=cloud.archived(input.np3Sha256);
   if(archived)np3Item={kind:'filter',file:archived,sha256:input.np3Sha256,name:path.basename(archived)};
  }
  if (np3Item && (np3Item.kind !== 'filter' || (input.np3Sha256 && input.np3Sha256 !== np3Item.sha256))) throw Error('配方类型或摘要不符');
  const job = input.jobId ? queue.jobs.find(item => item.id === input.jobId) : null;
  if (input.jobId && (!isCompletedPreviewJob(job) || job.sourceType !== 'android' ||
    job.rawSha256 !== rawItem.sha256 || job.np3Sha256 !== (np3Item?.sha256 || input.np3Sha256))) throw Error('手机任务与原片或配方不符');
  if (!np3Item && !job) throw Error('未找到 NP3 配方');
  const np3Ref = np3Item || { sha256: job.np3Sha256, name: job.result?.np3?.name || path.basename(job.np3Path) };
  if(np3Item?.id)np3Item={...np3Item,file:cloud.pin(library.find(np3Item.id))};
  const completed = await findCompletedPreviewArtifact(rawItem, np3Ref, job);
  if (request !== previewRequest) return { skipped: true };
  if (completed) return {...completed,histogram:sdk.gradedHistogram?.(Buffer.from(completed.url.split(',')[1],'base64'))};
  if (!np3Item) {
   const file = job.np3Path;
   if (!file || !within(storage.root, file)) throw Error('手机配方路径无效');
   const stat = fs.lstatSync(file);
   if (!stat.isFile() || stat.isSymbolicLink() || !within(storage.root, fs.realpathSync(file))) throw Error('手机配方文件无效');
   np3Item = { ...np3Ref, file };
  }
  if ((/\.cube$/i.test(np3Item.file)?readPreset(np3Item.file):readNp3(np3Item.file)).sha256 !== np3Item.sha256) throw Error('NP3 配方摘要不符');
  if(input.cacheOnly)return sdk.renderPreview({rawPath:rawItem.file,np3Path:np3Item.file,useFastLut:!!settings.useFastLut},{cacheOnly:true,encodeBitmap});
  verifyTrustedNkscRecord(rawItem, np3Item);
  await ensureSdkReadyFor(rawItem.file);
  if (request !== previewRequest) return { skipped: true };
  const result = await sdk.renderPreview({ rawPath: rawItem.file, np3Path: np3Item.file, useFastLut: !!settings.useFastLut }, { encodeBitmap, shouldSkip: () => request !== previewRequest });
  sdk.exportReady = true;
  await broadcast();
  return result;
 });

 bind('export-job', input=>submitDesktopExports([prepareDesktopExport({
  rawIds:input.rawIds,np3Id:input.np3Id,routing:input.routing,formats:input.formats,
  jpegQualityPreset:input.jpegQualityPreset,jpegQuality:input.jpegQuality,
  renderEngine:input.renderEngine
 })]));

 function prepareDesktopExport(input, locked = false) {
  const routing = routingFor(input.routing);
  if (!Array.isArray(input.rawIds) || !input.rawIds.length || input.rawIds.length > 5000) throw Error('RAW清单无效');
  const raws = new Map(library.items.filter(item=>item.kind==='raw').map(item=>[item.id,item]));
  if (input.rawIds.some(id=>!raws.has(id))) throw Error('RAW清单含无效文件');
  if (input.rawIds.some(id=>(raws.get(id).recipeLocked ?? raws.get(id).origin==='phone')!==locked)) throw Error('RAW 清单的锁定状态已变化，请刷新后重试');
  const np3Item = input.phoneRecipe||library.find(input.np3Id);
  if (np3Item.kind !== 'filter') throw Error('请选择 NP3 配方');
  const preset=readPreset(np3Item.file);
  if(preset.sha256!==np3Item.sha256)throw Error('配方已变化，请重新导入');
  if(preset.presetType==='cube')input={...input,formats:cubeFormats(input.formats)};
  const { planRouting } = require('./exporter.cjs');
  const plan = planRouting({ sourceType: 'desktop', formats: input.formats, routing });
  const needPc = plan.outputs.some(x => x.pc);
  const proposedName = makeBatchFolderName(needPc ? routing.pcOutputDir : null, new Date(), np3Item.name);
  const batchFolderName=desktopBatches.some(batch=>batch.batchFolderName===proposedName)?proposedName+'_'+crypto.randomUUID().slice(0,8):proposedName;
  const quality = jpegOptions(input.jpegQualityPreset || 'max_444', input.jpegQuality);
  const batch = {
   renderEngine: input.renderEngine === 'z30' ? 'z30' : 'official',
   jpegQualityPreset: quality.preset, jpegQuality: quality.quality,
   id: crypto.randomUUID(),
   batchFolderName,
   np3Id: np3Item.id,
   pinnedFile:np3Item.id?cloud.pin(np3Item):null,
   lockedRecipe:locked?{sha256:np3Item.sha256,file:input.phoneRecipe?.file}:null,
   np3Name: np3Item.name,
   formats: input.formats,
   routing,
   rawIds: [...input.rawIds],
   total: input.rawIds.length,
   completedCount: 0,
   currentFileName: '',
   state: 'queued',
   folder: needPc ? path.join(routing.pcOutputDir, batchFolderName) : null,
   created: Date.now(),
   results: []
  };
  return batch;
 }

 async function submitDesktopExports(batches) {
  desktopBatches.push(...batches);
  try{saveBatches();}catch(error){desktopBatches.splice(-batches.length);throw error;}
  await broadcast();
  setImmediate(()=>drainBatches());
  return {queued:true,batch:batches[0],batches};
 }

 bind('export-locked', async input=>{
  const files=attachAppliedFilters(library.list(),queue.jobs,exportResults);
  const photos=files.filter(file=>file.kind==='raw'&&file.recipeLocked);
  if(!photos.length)throw Error('没有锁定配方的照片');
  const groups=new Map();
  const presets=new Map(files.filter(file=>file.kind==='filter').map(file=>[file.id,file]));
  for(const photo of photos){
   const recipe=photo.lockedFilter;
   if(!recipe)throw Error(photo.name+' 尚未关联配方');
   const preset=presets.get(recipe.np3Id);
   let reference;
   if(preset&&(!recipe.np3Sha256||preset.sha256===recipe.np3Sha256)){
    reference={np3Id:preset.id};
   }else if((preset||recipe.sourceType!=='android')&&cloud.archived(recipe.np3Sha256)){
    reference={phoneRecipe:{id:null,kind:'filter',file:cloud.archived(recipe.np3Sha256),sha256:recipe.np3Sha256,name:recipe.np3Name||'locked.NP3'}};
   }else{
    const job=queue.jobs.find(item=>item.id===recipe.jobId&&item.id===photo.originJobId&&
     item.deviceId===(photo.originDeviceId||photo.deviceId)&&(item.batchId||null)===(photo.originBatchId||photo.batchId||null));
    if(!job?.np3Path||!within(storage.root,job.np3Path)||readPreset(job.np3Path).sha256!==recipe.np3Sha256)
     throw Error(photo.name+' 的锁定配方已移除，请重新导入原配方');
    reference={phoneRecipe:{id:null,kind:'filter',file:job.np3Path,sha256:job.np3Sha256,name:path.basename(job.np3Path)}};
   }
   const key=JSON.stringify(reference);
   if(!groups.has(key))groups.set(key,{...reference,rawIds:[]});
   groups.get(key).rawIds.push(photo.id);
  }
  return submitDesktopExports([...groups.values()].map(group=>prepareDesktopExport({...input,...group,
   phoneRecipe:group.phoneRecipe||null},true)));
 });

 bind('set-raw-lock', ({ rawId, rawIds, locked, filter } = {}) => {
  const ids = rawIds ?? [rawId];
  if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || typeof locked !== 'boolean') throw Error('锁定参数无效');
  const items = ids.map(id => library.find(id));
  if (items.some(item => item.kind !== 'raw')) throw Error('只能锁定 RAW 配方');
  let snapshot = null;
  if (locked && filter != null) {
   if (typeof filter !== 'object' || Array.isArray(filter)) throw Error('配方快照无效');
   snapshot = Object.fromEntries(['np3Id','np3Name','label','np3Sha256','jobId','sourceType'].map(key =>
    [key, typeof filter[key] === 'string' ? filter[key].slice(0, 180) : null]));
   snapshot.hasJpgArtifact = filter.hasJpgArtifact === true;
   if (!snapshot.np3Id && !snapshot.np3Sha256 && !snapshot.jobId) throw Error('配方快照无效');
  }
  for (const item of items) {
   item.recipeLocked = locked;
   item.lockedFilter = locked ? snapshot || item.lockedFilter || null : null;
  }
  library.save();
  broadcast();
  return true;
 });

 bind('update-batch-settings', ({batchId,sourceType,patch}) => {
  const active = ['queued','running','rendering','receiving'];
  const batch = sourceType === 'desktop' ? desktopBatches.find(item=>item.id===batchId)
   : sourceType === 'android' ? phoneBatches().find(item=>item.id===batchId) : null;
  if(!batch || !active.includes(batch.state))throw Error('此任务已结束或无法更新');
  if(!patch || typeof patch.formats!=='string')throw Error('输出格式无效');
  if(sourceType==='desktop'&&/\.cube$/i.test(batch.np3Name))patch={...patch,formats:cubeFormats(patch.formats)};
  const quality = jpegOptions(patch.jpegQualityPreset,patch.jpegQuality);
  const nextTiffTarget = patch.tiffTarget ?? patch.jpgTarget;
  const routing = sourceType === 'desktop'
   ? routingFor({...batch.routing,jpgTarget:patch.jpgTarget,tiffTarget:nextTiffTarget,rawTarget:patch.rawTarget,targetDeviceId:patch.targetDeviceId||null})
   : {jpgTarget:patch.jpgTarget,tiffTarget:nextTiffTarget,rawTarget:patch.rawTarget,targetDeviceId:batch.deviceId};
  const {planRouting} = require('./exporter.cjs');
  const selectedJobs = sourceType === 'android' ? queue.jobs.filter(job=>batch.jobIds.includes(job.id)) : [];
  const groupIds = new Set(selectedJobs.map(job=>job.phoneGroupId).filter(Boolean));
  const activeJobs = sourceType === 'android' ? queue.jobs.filter(job=>job.sourceType==='android' && job.deviceId===batch.deviceId &&
   (selectedJobs.includes(job)||groupIds.has(job.phoneGroupId)) && !packagingPhoneJobs.has(job) && ['queued','rendering'].includes(job.state)) : [];
  const pcOutputDir = sourceType==='desktop' ? routing.pcOutputDir :
   rememberedDirectory(selectedJobs[0]?.phoneOutputDir||settings.phonePcOutputDir,true)||path.join(root,'phone-backups',batch.deviceId);
  planRouting({sourceType,formats:patch.formats,routing:{...routing,pcOutputDir}});
  const flags={};
  for(const key of ['autoDeletePhoneRawOnAck','deleteCameraRawAfterDone','deleteCameraJpgAfterDone','keepCameraJpgLocally','keepPhoneLocalRaw','keepPhoneLocalJpg','keepPolicyForConnection']){
   if(typeof patch[key]==='boolean')flags[key]=patch[key];
  }
  const updated={formats:patch.formats,routing,jpegQualityPreset:quality.preset,jpegQuality:quality.quality};
  const policySnapshot={...batch.policySnapshot,...flags,formats:updated.formats,jpegQualityPreset:quality.preset,jpegQuality:quality.quality,...routing};
  if(sourceType==='desktop'){
   Object.assign(batch,updated,{policySnapshot});
   saveBatches();
  }else{
   if(!activeJobs.length&&!(batch.groupToken&&(batch.state==='receiving'||batch.receivingCount>0||batch.total>selectedJobs.length)))throw Error('此批次已进入封装，没有待更新文件');
   const batchSettingsUpdatedAt=Math.max(Date.now(),...selectedJobs.map(job=>(job.batchSettingsUpdatedAt||0)+1));
   const policyVersion=batchSettingsUpdatedAt;
   for(const job of activeJobs){
    Object.assign(job,updated,{policySnapshot,batchSettingsUpdatedAt,policyVersion,liveBatchId:batchId});
   }
   const future = new Set(selectedJobs.filter(job=>job.batchId).map(job=>phoneBatchSettingsKey(job.deviceId,job.batchId,job.sourceEntry)));
   if(batch.groupToken)future.add(phoneBatchSettingsKey(batch.deviceId,batch.groupToken,batch.sourceEntry));
   for(const key of future)pendingPhoneBatchSettings.set(key,{...updated,policySnapshot,batchSettingsUpdatedAt,policyVersion});
   queue.save();
  }
  broadcast();
  return {updated:true};
 });

 bind('cancel-export', batchId => {
  const selected=batchId?desktopBatches.find(batch=>batch.id===batchId):null;
  if(batchId&&!selected)throw Error('批次不存在');
  const targets=(selected?[selected]:desktopBatches).filter(batch=>['queued','running'].includes(batch.state));
  if(!targets.length)return {message:'当前批次已结束'};
  for(const batch of targets){
   if(batch.state==='running')sdk.cancelExport();
   batch.state='canceled';
   batch.finishedAt=Date.now();
   if(batch.startedAt)batch.elapsedMs=batch.finishedAt-batch.startedAt;
  }
  batchProgress=null;
  saveBatches();
  broadcast();
  return {message:'已取消批次，已生成的成品保留'};
 });

 bind('open-batch', async batchId => {
  const batch = [...desktopBatches, ...phoneBatches(undefined,outputFolders)].find(x => x.id === batchId);
  if (!batch || !batch.folder) throw Error('批次目录不存在');
  return shell.openPath(batch.folder);
 });

 const abandonPhoneBatch =
 bind('abandon-phone-batch', async ({batchId,deviceId,entry}={})=>{
  const closed=server.phoneBatchClosures?.get(batchId);
  if(closed&&closed.deviceId===deviceId&&(closed.summary.sourceEntry||null)===(entry||null)){
   await phoneBatchCleanup.get(batchId);
   return {alreadyEnded:true};
  }
  const batch=phoneBatches().find(row=>row.id===batchId&&row.deviceId===deviceId&&
   (row.sourceEntry||null)===(entry||null));
  if(!batch?.abandonable)throw Error('没有可放弃的手机接收任务');
  const ids=new Set(batch.jobIds);
  const linkedJobs=queue.jobs.filter(job=>ids.has(job.id));
  const jobs=linkedJobs.filter(job=>!job.result&&['receiving','queued','rendering','packaging','failed'].includes(job.state));
  const removable=new Set([...batch.uploadIds,...jobs.map(job=>job.rawFileId)].filter(Boolean));
  const canceled=new Set(jobs.map(job=>job.id));
  const retained=new Set(queue.jobs.filter(job=>!canceled.has(job.id)).flatMap(job=>[job.rawFileId,job.np3FileId,...(job.sourceFileIds||[])]));
  const cacheRoot=fs.realpathSync(storage.root);
  const rows=storage.rows.filter(row=>row.deviceId===deviceId&&removable.has(row.id)&&!retained.has(row.id)&&
   !row.permanent&&!row.acknowledged&&!row.abandoned&&['receiving','verified'].includes(row.state)&&/\.(nef|nrw)$/i.test(row.name));
  for(const row of rows){
   const folder=path.resolve(row.path);
   if(path.dirname(folder).toLowerCase()!==cacheRoot.toLowerCase()||path.basename(folder)!==row.id)throw Error('暂存目录越界');
   if(fs.existsSync(folder)&&(fs.lstatSync(folder).isSymbolicLink()||fs.realpathSync(folder).toLowerCase()!==folder.toLowerCase()))throw Error('暂存路径无效');
  }
  const {id,groupToken,sourceType,sourceEntry,sourceLabel,deviceName,np3Name,batchFolderName,formats,routing,policySnapshot,created,total,uploadedCount}=batch;
  server.savePhoneBatchClosure?.({
   id,deviceId,tokens:[...new Set([groupToken,...linkedJobs.flatMap(job=>[job.batchId,job.sessionId&&'live:'+job.sessionId,
    job.phoneSessionRequestId&&'live:'+job.phoneSessionRequestId]),...rows.map(row=>row.batchId)].filter(Boolean))],
   rawIds:[...new Set([...batch.uploadIds,...linkedJobs.map(job=>job.rawFileId)].filter(Boolean))],
   summary:{id,deviceId,groupToken,sourceType,sourceEntry,sourceLabel,deviceName,np3Name,batchFolderName,formats,routing,policySnapshot,created,total,uploadedCount}
  });
  for(const job of linkedJobs)job.phoneBatchEnded=true;
  for(const job of jobs)job.state='canceled';
  if(linkedJobs.length)queue.save();
  const uploads=new Set(rows.map(row=>row.id));
  for(const row of rows)row.abandoned=true;
  const cleanup=(async()=>{
   try{
    await Promise.all(rows.map(row=>server.stopUpload(row.id)));
    if(jobs.length)await Promise.all(jobs.map(job=>phoneWorkers.get(job.id)));
    const keep=new Set(jobs.filter(job=>job.result).map(job=>job.rawFileId));
    let removed=0;
    for(const row of rows){
     if(keep.has(row.id)||row.acknowledged||row.permanent)continue;
     const folder=path.resolve(row.path);
     if(fs.existsSync(folder)){
      const entries=await fs.promises.readdir(folder,{withFileTypes:true});
      if(entries.some(item=>!item.isFile()||![row.name,row.name+'.part'].includes(item.name)))throw Error('暂存目录含未知文件');
      for(const item of entries)await fs.promises.unlink(path.join(folder,item.name));
      await fs.promises.rmdir(folder);
     }
     storage.rows=storage.rows.filter(item=>item!==row);
     removed++;
    }
    journal.write('transfer','phone.batch.abandoned',{deviceId,batchId,files:removed,jobs:jobs.length});
    return {files:removed,jobs:jobs.length};
   }finally{
    for(const row of rows)delete row.abandoned;
    for(const [key,transfer] of activeTransfers)if(uploads.has(transfer.fileId))activeTransfers.delete(key);
    storage.save();
    await broadcast();
   }
  })();
  if(typeof phoneBatchCleanup==='undefined')return cleanup;
  phoneBatchCleanup.set(batchId,cleanup);
  broadcast();
  try{return await cleanup;}
  finally{phoneBatchCleanup.delete(batchId);}
 });

 bind('delete-batch', async (batchId, removeFiles = false) => {
  if (/^(phone|receiving):/.test(String(batchId)) || (typeof server!=='undefined'&&server?.phoneBatchClosures.has(batchId))) {
   const allPhone = phoneBatches(undefined,outputFolders);
   const target = allPhone.find(x => x.id === batchId);
   if (!target) throw Error('手机批次不存在');
   if (['running', 'queued', 'rendering', 'receiving'].includes(target.state)) throw Error('运行中的手机批次不可删除');
   if(target.state==='waiting'&&target.phonePending)throw Error('手机尚未确认收件，请先完成或取消发送');
   if(target.state==='waiting')await abandonPhoneBatch({batchId,deviceId:target.deviceId,entry:target.sourceEntry});
   await phoneBatchCleanup.get(batchId);
   const ids=new Set(target.jobIds);
   const jobs=queue.jobs.filter(job=>ids.has(job.id));
   if(removeFiles){
    const allowedRoots=[...exportFolders,path.join(root,'phone-backups'),path.join(root,'sdk','exports')].filter(dir=>fs.existsSync(dir)).map(dir=>fs.realpathSync(dir));
    const owned=job=>(job.result?.artifacts||[]).filter(item=>!item.inPlaceRaw).flatMap(item=>[item.path,item.pcPath].filter(Boolean));
    const key=file=>path.resolve(file).toLowerCase();
    const otherFiles=new Set(queue.jobs.filter(job=>!jobs.includes(job)).flatMap(owned).concat(exportResults.flatMap(result=>owned({result}))).map(key));
    for(const job of queue.jobs)if(job.rawPath)otherFiles.add(key(job.rawPath));
    for(const item of library.items)if(item.kind==='raw')otherFiles.add(key(item.file));
    const files=[...new Set(jobs.flatMap(owned).map(file=>path.resolve(file)))].filter(file=>fs.existsSync(file)&&!otherFiles.has(key(file)));
    const expectedMeta=new Map();
    for(const job of jobs)for(const a of job.result?.artifacts||[]){
     if(a?.inPlaceRaw||!Number.isSafeInteger(a?.bytes)||!/^[a-f0-9]{64}$/i.test(a?.sha256||''))continue;
     for(const c of [a.path,a.pcPath].filter(Boolean))expectedMeta.set(key(c),{bytes:a.bytes,sha256:a.sha256.toLowerCase()});
    }
    for(const file of files){
     const before=fs.lstatSync(file,{throwIfNoEntry:false});
     if(!before?.isFile()||before.isSymbolicLink()||key(fs.realpathSync(file))!==key(file)||!allowedRoots.some(dir=>file!==dir&&within(dir,file)))throw Error('文件不在受管范围内，拒绝删除');
     const meta=expectedMeta.get(key(file));
     if(!meta||before.size!==meta.bytes)continue;
     if((await digest(file)).toLowerCase()!==meta.sha256)continue;
     const after=fs.lstatSync(file,{throwIfNoEntry:false});
     if(after?.isFile()&&after.ino===before.ino&&after.dev===before.dev&&after.size===before.size&&
        after.mtimeMs===before.mtimeMs&&after.ctimeMs===before.ctimeMs&&key(fs.realpathSync(file))===key(file))fs.unlinkSync(file);
    }
   }
   for(const job of jobs){
    cancelQueuedJobForDesktop(job.id);
    job.hiddenFromOutputs=true;
   }
   const closed=server.phoneBatchClosures.get(batchId);
   server.savePhoneBatchClosure(closed?{...closed,hiddenFromOutputs:true}:{
    id:batchId,deviceId:target.deviceId,hiddenFromOutputs:true,
    tokens:[...new Set([target.groupToken,...jobs.map(job=>job.batchId)].filter(Boolean))],
    rawIds:[...new Set(jobs.map(job=>job.rawFileId).filter(Boolean))],
    summary:{sourceEntry:target.sourceEntry}
   });
   queue.save();
   await broadcast();
   return true;
  }
  const idx = desktopBatches.findIndex(x => x.id === batchId);
  if (idx < 0) throw Error('批次不存在');
  const batch = desktopBatches[idx];
  if (['running', 'queued'].includes(batch.state)) throw Error('运行或排队中的批次不可删除');
  if(typeof desktopDrain!=='undefined'&&desktopDrain?.batch===batch)await desktopDrain.finished;
  if (removeFiles) {
   const resultIds = new Set(batch.results.map(row=>row.id));
   const ownResults = exportResults.filter(result=>resultIds.has(result.id));
   const fileKey = file=>path.resolve(file).toLowerCase();
   const artifactPaths = artifact=>[artifact.path,artifact.pcPath].filter(Boolean);
   const pathsFrom = result=>(result?.artifacts||[]).flatMap(artifactPaths);
   const sharedIds = new Set(desktopBatches.filter(row=>row!==batch).flatMap(row=>row.results.map(result=>result.id)));
   const knownJobs = typeof queue==='undefined'?[]:queue.jobs;
   const libraryRows = typeof library==='undefined'?[]:library.items;
   const protectedPaths = new Set([
    ...exportResults.filter(result=>!resultIds.has(result.id)||sharedIds.has(result.id)).flatMap(pathsFrom),
    ...knownJobs.flatMap(job=>[job.rawPath,job.np3Path,...pathsFrom(job.result)]),
    ...libraryRows.filter(item=>item.kind==='raw').map(item=>item.file),
    ...exportResults.map(result=>result.sourcePath),
    ...ownResults.flatMap(result=>(result.artifacts||[]).filter(item=>item.inPlaceRaw).flatMap(artifactPaths))
   ].filter(Boolean).map(fileKey));
   const roots = [...exportFolders,path.join(root,'sdk','exports'),path.join(root,'phone-backups')]
    .filter(dir=>fs.existsSync(dir)).map(dir=>fs.realpathSync(dir));
   const isManaged = file=>roots.some(dir=>fileKey(dir)!==fileKey(file)&&within(dir,file));
   const files = new Map();
   for(const result of ownResults){
    if(sharedIds.has(result.id))continue;
    for(const artifact of result.artifacts||[]){
     if(artifact.inPlaceRaw||!Number.isSafeInteger(artifact.bytes)||! /^[a-f0-9]{64}$/i.test(artifact.sha256||''))continue;
     for(const candidate of artifactPaths(artifact)){
      const file=path.resolve(candidate), key=fileKey(file);
      if(!protectedPaths.has(key))files.set(key,{file,artifact});
     }
    }
   }
   for(const {file,artifact} of files.values()){
    const before=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!before?.isFile()||before.isSymbolicLink()||before.size!==artifact.bytes)continue;
    if(fileKey(fs.realpathSync(file))!==fileKey(file)||!isManaged(file))continue;
    if(await digest(file)!==artifact.sha256)continue;
    if(libraryRows.some(item=>item.kind==='raw'&&fileKey(item.file)===fileKey(file)))continue;
    const after=fs.lstatSync(file,{throwIfNoEntry:false});
    if(after?.isFile()&&after.ino===before.ino&&after.dev===before.dev&&after.size===before.size&&
       after.mtimeMs===before.mtimeMs&&after.ctimeMs===before.ctimeMs&&fileKey(fs.realpathSync(file))===fileKey(file))fs.unlinkSync(file);
   }
   if(batch.folder){
    const folder=path.resolve(batch.folder);
    const stat=fs.lstatSync(folder,{throwIfNoEntry:false});
    if(stat?.isDirectory()&&fileKey(fs.realpathSync(folder))===fileKey(folder)&&isManaged(folder)){
     try{fs.rmdirSync(folder);}catch(error){if(!['ENOTEMPTY','ENOENT','EEXIST'].includes(error.code))throw error;}
    }
   }
  }
  const currentIndex=desktopBatches.indexOf(batch);
  if(currentIndex>=0)desktopBatches.splice(currentIndex,1);
  saveBatches();
  await broadcast();
  return true;
 });

 bind('open-export', async id => {
  const result = exportResults.find(x => x.id === id);
  if (!result) throw Error('成品不存在');
  return shell.openPath(result.folder);
 });

 bind('send-export', async (id, deviceId) => {
  if (!pairing.list().some(x => x.id === deviceId && !x.revoked)) throw Error('请选择已授权手机');
  const result = exportResults.find(x => x.id === id);
  if (!result) throw Error('成品不存在');
  if(result.artifacts.some(a=>a.inPlaceRaw&&a.path===a.pcPath))throw Error('请用原批次配方重新输出并选择发手机，以生成原片中转副本');
  atomic(path.join(path.dirname(result.manifest), 'pending-send.json'), { id: result.id, state: 'pending', deviceId, manifest: result.manifest, artifacts: result.artifacts, acknowledged: false });
  for (const a of result.artifacts) a.phone = true;
  queueDesktopResult(result, deviceId);
  atomic(path.join(root, 'desktop-exports.json'), exportResults);
  await broadcast();
  return { message: '已记录待发送任务；手机收到状态由传输端确认' };
 });

 bind('sdk-benchmark-dismiss',()=>{
  settings.sdkBenchmarkPromptSeen=true;
  saveSettings();
 });
 bind('sdk-benchmark-choose',async()=>{
  const chosen=await dialog.showOpenDialog(main,{title:'选择用于本机测速的 RAW 原片',properties:['openFile','multiSelections'],filters:[{name:'Nikon RAW',extensions:['nef','nrw']}]});
  if(chosen.canceled)return [];
  if(chosen.filePaths.length>20)throw Error('测速最多选择 20 张 RAW');
  const rows=await library.import(chosen.filePaths);
  broadcast();
  return rows.filter(row=>row.id).map(row=>row.id);
 });
 bind('sdk-benchmark-start',async ids=>{
  if(sdkBenchmark)throw Error('正在测速');
  if(!Array.isArray(ids)||ids.length>20)throw Error('测速样片无效');
  const photos=[...new Map(ids.map(id=>{const file=library.find(id);return [file.sha256,file];})).values()];
  if(photos.length<3||photos.some(file=>file.kind!=='raw'))throw Error('请选择至少 3 张不同的 RAW 样片');
  const filter=library.items.find(file=>file.kind==='filter'&&/FUFU_Cinematic_Contrast/i.test(file.name))||library.items.find(file=>file.kind==='filter');
  const benchmarkFile=filter&&cloud.pin(filter);
  if(!filter)throw Error('请先导入可显影的 NP3 滤镜');
  const runtime=sdk.config.folder||sdk.bundledRuntime;
  if(!runtime||!isSafeLocalOutputPath(root))throw Error('测速需要可用 SDK 及安全的本地数据目录');
  if(queue.busy||queue.jobs.some(job=>job.state==='queued')||batchDraining||desktopBatches.some(batch=>batch.state==='queued'))throw Error('请等待当前电脑和手机任务完成再测速');
  sdk.beginExclusive();
  let done;
  const task={finished:new Promise(resolve=>{done=resolve;}),canceled:false};
  sdkBenchmark=task;
  sdkBenchmarkResult=null;
  const parent=path.join(root,'sdk','benchmarks');
  let folder;
  const signature=benchmarkSignature(), rows=[], fast=!!settings.useFastLut;
  try{
   settings.sdkBenchmarkPromptSeen=true;
   saveSettings();
   fs.mkdirSync(parent,{recursive:true});
   folder=fs.mkdtempSync(path.join(parent,'run-'));
   const modes=CONCURRENCY_MODES.filter(mode=>typeof mode==='number'&&mode<=sdk.hardware.maxAllowed&&mode<=photos.length);
   for(const mode of modes){
    if(task.canceled)break;
    const dir=path.join(folder,String(mode));
    let firstMs=null;
    const bench=new SdkManager(path.join(dir,'sdk'));
    task.worker=bench;
    task.progress={mode,total:photos.length,completed:0};
    broadcast();
    try{
     bench.setConcurrency(mode);
     await bench.stage(runtime);
     if(task.canceled)break;
     await bench.healthCheck(photos[0].file);
     if(task.canceled)break;
     const start=performance.now();
     const result=await bench.runExportJob({rawPaths:photos.map(file=>file.file),np3Path:benchmarkFile,formats:'jpg_only',routing:{jpgTarget:'pc',pcOutputDir:path.join(dir,'output')},useFastLut:fast,skipCacheForPcOnly:true},{encodeBitmap,onResult:()=>{
      firstMs??=Math.round(performance.now()-start);
      task.progress.completed++;
      broadcast();
     }});
     if(!task.canceled)rows.push({mode,ms:Math.round(performance.now()-start),firstMs,count:result.results.length});
    }catch(error){
     rows.push({mode,error:error.message});
    }
   }
   const valid=rows.filter(row=>row.count===photos.length);
   const fastest=Math.min(...valid.map(row=>row.ms));
   const recommended=valid.find(row=>row.ms<=fastest*1.05)?.mode??null;
   return sdkBenchmarkResult={rows,canceled:task.canceled,recommended:task.canceled?null:recommended,signature,limited:photos.length<sdk.hardware.maxAllowed};
  }finally{
   try{
    if(folder&&path.dirname(folder)===parent&&fs.realpathSync(folder)===folder)fs.rmSync(folder,{recursive:true,force:true});
   }finally{
    sdkBenchmark=null;
    sdk.finishExclusive();
    done();
    broadcast();
   }
  }
 });
 bind('sdk-benchmark-cancel',()=>{
  if(!sdkBenchmark)return;
  sdkBenchmark.canceled=true;
  sdkBenchmark.worker?.cancelExport();
 });
 bind('sdk-benchmark-apply',()=>{
  const result=sdkBenchmarkResult;
  if(!result?.recommended||result.signature!==benchmarkSignature())throw Error('请重新测速');
  settings.sdkBenchmark={mode:result.recommended,signature:result.signature,rows:result.rows};
  settings.sdkConcurrencyMode='auto';
  saveSettings();
  applySdkMode();
  broadcast();
 });
 bind('state', state);
 bind('raw-cached-recipes',photoRecipes,()=>main);
 bind('z30-sdk-status', () => z30SdkStatus(), () => main);
 bind('z30-recipe-catalog', () => z30RecipeCatalog(), () => main);
 bind('z30-preview', async input => {
  const request = ++z30PreviewRequest;
  if (!input?.rawId) throw Error('请选择 RAW 照片');
  const maxEdge = Math.max(256, Math.min(2560, Math.round(Number(input.maxEdge) || 1400)));
  const applyCam2nx = input.applyCam2nx !== undefined ? Boolean(input.applyCam2nx) : (settings.z30Cam2nx !== false);
  const base = await resolveZ30BaseImage(input.rawId, 'preview', maxEdge, verifyDecodedJpeg);
  if (request !== z30PreviewRequest) return { skipped: true };
  if (!input.np3Id && !input.np3Sha256) {
   const img = nativeImage.createFromBitmap(base.bgra, { width: base.width, height: base.height });
   const jpeg = img.toJPEG(92);
   const hist = { available: true, ...computeHistogramFromBgra(base.bgra, base.width, base.height) };
   return {
    url: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
    source: `原始预览（无滤镜） · ${base.width}×${base.height}`,
    engine: 'z30',
    noFilter: true,
    hasCurve: false,
    applyCam2nx,
    width: base.width,
    height: base.height,
    histogram: hist,
    fromCache: true,
    elapsedMs: 0
   };
  }
  const { item: np3Item, file: np3File } = resolveZ30Np3(input);
  const lutEntry = sdkLut?.lookupBySha256(np3Item.sha256, { preferHighestSize: true }) || null;
  if (!lutEntry && !z30Sdk) throw Error(z30SdkError || 'Z30 渲染 SDK 不可用');
  const tierKey = lutEntry ? `sdk-lut:${lutEntry.origin}:${lutEntry.sha256}` : `whitebox:${applyCam2nx ? 'c1' : 'c0'}:${z30Sdk.version}`;
  const cacheKey = [base.rawItem.id, base.rawSha256, np3Item.sha256, maxEdge, tierKey].join(':');
  if (z30PreviewCache.has(cacheKey)) {
   const hit = z30PreviewCache.get(cacheKey);
   z30PreviewCache.delete(cacheKey);
   z30PreviewCache.set(cacheKey, hit);
   return { ...hit, fromCache: true };
  }
  await new Promise(resolve => setImmediate(resolve));
  if (request !== z30PreviewRequest) return { skipped: true };
  const rendered = lutEntry
   ? sdkLut.renderBgra8(base.bgra, base.width, base.height, lutEntry)
   : z30Sdk.renderBgra8(base.bgra, base.width, base.height, np3File, { applyCam2nx, mode: 'direct' });
  if (request !== z30PreviewRequest) return { skipped: true };
  const outImg = nativeImage.createFromBitmap(rendered.bgra, { width: base.width, height: base.height });
  const jpeg = outImg.toJPEG(92);
  const histSmall = outImg.resize({ width: Math.min(400, base.width) });
  const hs = histSmall.getSize();
  const histogram = { available: true, ...computeHistogramFromBgra(histSmall.toBitmap(), hs.width, hs.height) };
  const label = np3Item.displayName || catalogBySha.get(np3Item.sha256)?.displayName || np3Item.name.replace(/\.np3$/i, '');
  const previewTier = lutEntry ? 'sdk-lut' : 'whitebox';
  const lutSize = lutEntry ? lutEntry.size : 65;
  const hasCurve = lutEntry ? Boolean(np3Item.hasUdc) : Boolean(rendered.hasCurve);
  const curveTag = !lutEntry && hasCurve ? ' 含曲线' : '';
  const source = lutEntry
   ? `即刻 ${lutSize}³ · ${label}`
   : `白盒 65³${curveTag} · ${label}`;
  const payload = {
   url: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
   source,
   engine: 'z30',
   previewTier,
   lutSize,
   lutOrigin: lutEntry ? lutEntry.origin : null,
   noFilter: false,
   hasCurve,
   applyCam2nx: lutEntry ? false : applyCam2nx,
   np3Id: np3Item.id,
   np3Sha256: np3Item.sha256,
   np3Name: np3Item.name,
   label,
   width: base.width,
   height: base.height,
   histogram,
   elapsedMs: rendered.elapsedMs,
   fromCache: false
  };
  lruSet(z30PreviewCache, cacheKey, payload, 24);
  return payload;
 }, () => main);
 bind('z30-filter-thumb', async input => {
  if (!input?.rawId || (!input?.np3Id && !input?.np3Sha256)) return { supported: false, reason: '缺少原片或配方参数' };
  const applyCam2nx = input.applyCam2nx !== undefined ? Boolean(input.applyCam2nx) : (settings.z30Cam2nx !== false);
  let np3Ref;
  try { np3Ref = resolveZ30Np3(input); }
  catch (err) { return { supported: false, reason: err.message }; }
  const lutEntry = sdkLut?.lookupBySha256(np3Ref.item.sha256, { preferHighestSize: true }) || null;
  if (!lutEntry) {
   if (!z30Sdk) return { supported: false, reason: z30SdkError || 'Z30 渲染 SDK 不可用' };
   const support = z30Sdk.checkSupport(np3Ref.file);
   if (!support.supported) return { supported: false, reason: support.reason };
  }
  const base = await resolveZ30BaseImage(input.rawId, 'thumb', 288, verifyDecodedJpeg);
  const tierKey = lutEntry ? `sdk-lut:${lutEntry.origin}:${lutEntry.sha256}` : `whitebox:${applyCam2nx ? 'c1' : 'c0'}:${z30Sdk.version}`;
  const cacheKey = [base.rawItem.id, base.rawSha256, np3Ref.item.sha256, tierKey].join(':');
  if (z30ThumbCache.has(cacheKey)) {
   const hit = z30ThumbCache.get(cacheKey);
   z30ThumbCache.delete(cacheKey);
   z30ThumbCache.set(cacheKey, hit);
   return { ...hit, fromCache: true };
  }
  await new Promise(resolve => setImmediate(resolve));
  const rendered = lutEntry
   ? sdkLut.renderBgra8(base.bgra, base.width, base.height, lutEntry)
   : z30Sdk.renderBgra8(base.bgra, base.width, base.height, np3Ref.file, { applyCam2nx, mode: 'direct' });
  const jpeg = nativeImage.createFromBitmap(rendered.bgra, { width: base.width, height: base.height }).toJPEG(85);
  const previewTier = lutEntry ? 'sdk-lut' : 'whitebox';
  const lutSize = lutEntry ? lutEntry.size : 65;
  const hasCurve = lutEntry ? Boolean(np3Ref.item.hasUdc) : Boolean(rendered.hasCurve);
  const label = lutEntry
   ? `即刻 ${lutSize}³`
   : (hasCurve ? '白盒 65³ 含曲线' : '白盒 65³');
  const payload = {
   supported: true,
   engine: 'z30',
   previewTier,
   lutSize,
   lutOrigin: lutEntry ? lutEntry.origin : null,
   url: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
   hasCurve,
   label,
   applyCam2nx: lutEntry ? false : applyCam2nx,
   elapsedMs: rendered.elapsedMs,
   fromCache: false
  };
  lruSet(z30ThumbCache, cacheKey, payload, 420);
  return payload;
 }, () => main);
 bind('show-photo-context-menu',showPhotoMenu,()=>main);
 bind('set-auto-launch',setAutoLaunch,()=>main);

 bind('choose', async () => {
  const result = await dialog.showOpenDialog(main, { defaultPath: rememberedDirectory(settings.lastImportDir) || rememberedDirectory(settings.lastOutputDir || settings.defaultPcOutputDir), properties: ['openFile', 'multiSelections'], filters: [{ name: 'RAW与滤镜', extensions: ['nef', 'nrw', 'np3', 'cube'] }] });
  if (result.canceled) return [];
  settings.lastImportDir = rememberedDirectory(path.dirname(result.filePaths[0])); saveSettings();
  return imported(await library.import(result.filePaths), true);
 });

 bind('choose-folder', async category => {
  const fallbackDir = rememberedDirectory(settings.lastImportDir) || rememberedDirectory(settings.lastOutputDir || settings.defaultPcOutputDir);
  const result = await dialog.showOpenDialog(main, { title: '选择包含 RAW / NP3 / CUBE 的文件夹', defaultPath: rememberedDirectory(category ? settings.lastFilterDir : settings.lastImportDir) || fallbackDir, properties: ['openDirectory'] });
  if (result.canceled) return [];
  settings[category ? 'lastFilterDir' : 'lastImportDir'] = rememberedDirectory(result.filePaths[0]); saveSettings();
  return imported(await library.importDirectory(result.filePaths[0], category || { group: '我的滤镜', collection: '未分类' }), true);
 });

 bind('import', async (paths, category) => {
  if (Array.isArray(paths) && paths.length && typeof paths[0] === 'string') {
   const dir = rememberedDirectory(path.dirname(path.resolve(paths[0])));
   if (dir) { settings[category ? 'lastFilterDir' : 'lastImportDir'] = dir; saveSettings(); }
  }
  return imported(await library.import(paths, category), true);
 });

 bind('cloud-archive',async(action,recipe,filter)=>{
  const row=cloud.rows.find(r=>r.id===recipe);
  switch(action){
   case 'enable':if(cloud.seeding)await cloud.seeding;cloud.state.auto=true;cloud.save();startCloud();break;
   case 'disable':cloud.state.auto=false;cloud.save();cloud.controller?.abort();break;
   case 'check':if(cloud.seeding)await cloud.seeding;if(cloud.controller)throw Error('同步中');startCloud();break;
   case 'cancel':cloud.controller?.abort();break;
   case 'restore':{const count=cloud.restore();await refreshCloudReferences();return count;}
   case 'bind':
    if(cloud.controller)throw Error('同步中');
    if(!row||!cloud.state.report?.conflicts.some(x=>x.recipe===recipe&&x.options.some(y=>y.id===filter)))throw Error('待核对项已变化');
    startCloud(true,{recipe,filter});break;
   case 'detail':return cloud.detail(recipe,filter);
   case 'image':return cloud.image(row);
   case 'source':return shell.openExternal(archiveUrl(row.sourceUrl,'source'));
   case 'file':return shell.openExternal(archiveUrl(row.np3.downloadUrl,'file'));
   case 'list':return cloud.rows.map(r=>({id:r.id,title:[r.name,r.creator,r.categoryName,...r.searchAliases||[],...r.sceneTags||[],...r.subTags||[],r.design].join(' · '),status:r.np3?.status}));
   case 'status':break;
   default:throw Error('未知云创操作');
  }
  const busy=!!cloud.controller;
  return {auto:!!cloud.state.auto,success:cloud.state.success,busy,report:busy?{done:cloud.progress.done,total:cloud.progress.total}:cloud.state.report};
 },()=>main);
 bind('import-bundled-filters', async () => {
  if(cloudDir){const rows=await cloud.seed(cloudDir);broadcast();return rows;}
  const candidates = [
   path.resolve(path.dirname(app.getPath('exe')), '../BundledFilters'),
   path.resolve(__dirname, '../../../../滤镜包/全部滤镜_原版NP3')
  ];
  const dir = candidates.find(x => fs.existsSync(x));
  if (!dir) throw Error('未找到内置原版滤镜目录（BundledFilters）');
  const rows = await library.import(whitelistedBundledFiles(dir), classifyFilterFile);
  broadcast();
  return rows;
 });

 const withRawPixels = async (item,consume) => {
  const rendered=await sdk.render({rawPath:item.file},false,{priority:true,skipCachePersist:true});
  try{return await consume(rendered,await fs.promises.readFile(rendered.pixels));}
  finally{
   const validation=path.join(sdk.root,'validation');
   const folder=fs.realpathSync(rendered.folder);
   if(path.dirname(folder)===fs.realpathSync(validation)&&path.resolve(rendered.folder)===folder)
    await fs.promises.rm(folder,{recursive:true,force:true});
  }
 };
 const sdkRawPreview = async item => {
  await ensureSdkReadyFor(item.file);
  return withRawPixels(item,(rendered,pixels)=>{
   const {rgb16ToBitmap,orientRgb16,effectiveOrientation,readCamera}=require('./exporter.cjs');
   const image=orientRgb16(pixels,rendered.width,rendered.height,effectiveOrientation(rendered,readCamera(item.file)));
   const bitmap=rgb16ToBitmap(image.bytes,image.width,image.height);
   const jpeg=encodeBitmap(bitmap,{width:image.width,height:image.height});
   return {url:'data:image/jpeg;base64,'+jpeg.toString('base64'),orientation:1,width:image.width,height:image.height};
  });
 };
 bind('preview', key => library.preview(key, {decodeVerifier:verifyDecodedJpeg,sdkFallback:sdkRawPreview}));
 const histogramCache = new Map();
 const decodeToBitmap = buffer => {
  try {
   let image = nativeImage.createFromBuffer(buffer);
   if (image.isEmpty()) return null;
   const size = image.getSize();
   const scale = Math.min(1, 360 / Math.max(size.width,size.height));
   if (scale < 1) image = image.resize({width:Math.max(1,Math.round(size.width*scale)),height:Math.max(1,Math.round(size.height*scale))});
   return {...image.getSize(),bitmap:image.toBitmap()};
  } catch { return null; }
 };
 bind('raw-histogram', async id => {
  try {
   const {item,stat}=library.histogramSource(id);
   const key=[item.id,stat.size,stat.mtimeMs].join(':');
   const cached=histogramCache.get(key);
   if (cached) histogramCache.delete(key);
   const result=cached||library.rawHistogram(id,{
    decodeToBitmap,
    decodeVerifier:typeof verifyDecodedJpeg==='function'?verifyDecodedJpeg:null,
    sdkFallback:async raw=>{
     if (!sdk.localRawReady) return null;
     return withRawPixels(raw,(rendered,pixels)=>computeHistogramFromRgb16(pixels,rendered.width,rendered.height));
    }
   });
   histogramCache.set(key,result);
   if(histogramCache.size>128)histogramCache.delete(histogramCache.keys().next().value);
   try {return {available:true,...await result};}
   catch(error){if(histogramCache.get(key)===result)histogramCache.delete(key);throw error;}
  } catch(error) {return {available:false,reason:error.message};}
 });
 bind('thumbnail', key => library.thumbnail(key, { decodeVerifier: verifyDecodedJpeg }));
 function rememberRemovedBundled(keys){
  if(cloudDir){
   const ids=library.items.filter(x=>x.kind==='filter'&&x.cloudId&&keys.includes(x.id)).map(x=>x.cloudId);
   cloud.state.removedIds=[...new Set([...(cloud.state.removedIds||[]),...ids])];cloud.save();return;
  }
  if(!bundledFilterDir)return;
  const catalog=new Set(whitelistedBundledFiles(bundledFilterDir).map(file=>path.basename(file).toLowerCase()));
  const removed=library.list().filter(file=>file.kind==='filter'&&keys.includes(file.id)&&catalog.has(file.name.toLowerCase())).map(file=>file.name.toLowerCase());
  if(removed.length){settings.removedBundledFilters=[...new Set([...(settings.removedBundledFilters||[]),...removed])];saveSettings();}
 }
 bind('remove-filter', async key => {rememberRemovedBundled([key]);await library.removeFilter(key);broadcast();});
 bind('batch-remove-filters', async keys => {if(Array.isArray(keys))rememberRemovedBundled(keys);const count=await library.batchRemoveFilters(keys);broadcast();return count;});
 bind('set-filter-category', ({ keys, group, collection }) => { const count = library.updateFilterCategory(keys, group, collection); broadcast(); return count; });
 bind('remove-raws', async keys => { const count = await library.removeRaws(keys); pruneZ30RawCaches(); broadcast(); return count; });
 bind('clear-raws', async () => { const count = await library.clearRaws(); pruneZ30RawCaches(); broadcast(); return count; });

 bind('push-filters-to-phone', ({ deviceId, filterIds }) => {
  if (!pairing.list().some(x => x.id === deviceId && !x.revoked)) throw Error('请选择已授权手机');
  if (!Array.isArray(filterIds) || !filterIds.length) throw Error('请选择要推送的 NP3 滤镜');
  if(filterIds.some(key=>library.find(key).presetType==='cube'))throw Error('3D LUT 仅限电脑显影，可将成品发往手机');
  const rows = server.queueFilterPush(deviceId, filterIds);
  journal.write('transfer', 'filter.push.queued', { deviceId, count: rows.length });
  return { queued: rows.length, message: `已将 ${rows.length} 套滤镜加入手机待接收队列` };
 });

 const np3Lut = createNp3LutConverter({
  dataRoot: root,
  getConfig: () => ({
   sdkRoot: sdk.config.folder || sdk.bundledRuntime || '',
   sampleDir: rememberedDirectory(settings.np3LutSampleDir),
   cacheDir: rememberedDirectory(settings.np3LutCacheDir, true) || '',
   outDir: rememberedDirectory(settings.np3LutOutDir, true) || '',
   sizes: Array.isArray(settings.np3LutSizes) && settings.np3LutSizes.length ? settings.np3LutSizes : [65],
   sampleCount: Number(settings.np3LutSampleCount) || 100,
   totalWorkers: settings.np3LutTotalWorkers ?? 'auto',
   parallelPresets: settings.np3LutParallelPresets ?? 'auto',
   allowCurve: Boolean(settings.np3LutAllowCurve),
   autoCleanCache72h: settings.np3LutAutoCleanCache72h !== false
  }),
  onUpdate: snap => {
   if (main && !main.isDestroyed()) main.webContents.send('np3-lut-update', snap);
  },
  onBusyChange: busy => {
   journal.write('render', busy ? 'np3lut.started' : 'np3lut.idle', {});
  },
  onLutReady: async info => {
   if (!sdkLut) return { registered: false, reason: '同源 LUT 引擎未初始化' };
   const entry = sdkLut.registerCubeFile(info);
   invalidateZ30CachesForSha(entry.np3Sha256);
   journal.write('render', 'sdklut.registered', { np3Name: entry.np3Name, size: entry.size, sha256: entry.np3Sha256 });
   await broadcast();
   return { registered: true, sha256: entry.np3Sha256, size: entry.size };
  },
  onBatchComplete: async ({ batchDir, phonePackSize, completed }) => {
   if (!sdkLut) return null;
   const size = Number(phonePackSize) === 65 ? 65 : 33;
   const { readCubeLut } = require('./np3.cjs');
   const items = [];
   for (const rec of completed || []) {
    let entry = null;
    try { entry = sdkLut.resolveEntryWithRaw(rec.sha256, size); } catch {}
    if (!entry) {
     const srcOut = (rec.outputs || []).find(o => o.size === size) || (rec.outputs || []).find(o => o.size === 65) || (rec.outputs || [])[0];
     if (srcOut?.path && fs.existsSync(srcOut.path)) {
      const parsed = readCubeLut(srcOut.path);
      const n = parsed.size;
      if (parsed?.data?.length === n * n * n * 3 && (n === 33 || n === 65)) {
       const u16 = new Uint16Array(parsed.data.length);
       for (let i = 0; i < parsed.data.length; i++) {
        const v = parsed.data[i];
        u16[i] = v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
       }
       entry = { np3Sha256: rec.sha256, np3Name: rec.fileName, label: rec.label, size: n, source: 'windows-batch-export', buffer: Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength) };
      }
     }
    }
    if (entry && !(size === 65 && entry.size === 33)) items.push(entry);
   }
   if (!items.length) return null;
   const outPath = path.join(batchDir, `NikonFlow-SdkLuts-${items.length}款_${size}.zip`);
   const res = exportSdkLutPack({ items, targetSize: size, format: 'zip', outputPath: outPath });
   journal.write('render', 'sdklut.batch_exported', { count: res.count, size: res.size, bytes: res.bytes });
   return res;
  }
 });
 registerLutIpc({
  bind,
  getMain: () => main,
  dialog,
  shell,
  app,
  settings,
  saveSettings,
  rememberedDirectory,
  library,
  cloud,
  np3Lut,
  sdkLut,
  sdk,
  readNp3,
  exportSdkLutPack,
  importSdkLutPack,
  invalidateZ30CachesForSha,
  journal,
  broadcast,
 });
 const updateChecker = createUpdateChecker({
  dataDir: root,
  currentVersion: app.getVersion(),
 });
 bind('update:getState', () => updateChecker.getState(), () => main);
 bind('update:checkNow', async opts => {
  const force = opts?.silent === true ? false : true;
  const res = await updateChecker.checkNow({ force });
  if (opts?.silent === true && res?.shouldPrompt && res?.primary?.tag) {
   updateChecker.markPrompted(res.primary.tag);
   return { ...res, promptNow: true };
  }
  return { ...res, promptNow: false };
 }, () => main);
 bind('update:ignoreTag', tag => updateChecker.ignoreTag(tag), () => main);
 bind('update:openUrl', async rawUrl => {
  const safeUrl = validateUpdateUrl(rawUrl);
  await shell.openExternal(safeUrl);
  return { opened: true, url: safeUrl };
 }, () => main);
 bind('np3-lut-reveal', filePath => {
  if (!filePath || !np3Lut.isKnownOutputFile(filePath)) throw Error('仅允许定位本工具生成的 .cube 输出文件');
  if (!fs.existsSync(filePath)) throw Error('输出文件已移动或不存在');
  shell.showItemInFolder(filePath);
  return true;
 }, () => main);
 bind('np3-lut-add-to-library', async filePath => {
  if (!filePath || !/\.cube$/i.test(filePath) || !np3Lut.isKnownOutputFile(filePath)) throw Error('仅允许将已生成的 .cube 文件加入滤镜库');
  if (!fs.existsSync(filePath)) throw Error('.cube 文件不存在');
  const rows = await library.import([filePath], { group: '3D LUT 滤镜', collection: 'SDK 同源 LUT' });
  broadcast();
  return rows;
 }, () => main);

 bind('select-sdk', async () => {
  const choice = await dialog.showOpenDialog(main, { properties: ['openDirectory'], defaultPath: sdk.config.folder || sdk.bundledRuntime || undefined, title: '选择用于更新或切换的 Nikon SDK 运行目录' });
  if (choice.canceled) return null;
  try {
   const staging = sdk.stage(choice.filePaths[0]);
   staging.catch(() => {});
   await broadcast();
   await staging;
   journal.write('render', 'sdk.staged', { bundled: false });
   return { ...sdk.state(), message: '已切换并校验新的 SDK 文件夹，下次显影将自动调用。' };
  } catch (e) {
   journal.write('render', 'sdk.validation.failed', { error: e.message });
   throw e;
  } finally {
   await broadcast();
  }
 });

 bind('verify-bundled-sdk', async () => {
  if (!sdk.bundledRuntime) throw Error('未检测到随包 SdkRuntime，请手动选择 SDK 运行目录');
  try {
   if (sdk.config.folder !== sdk.bundledRuntime || sdk.config.status === 'failed') {
    const staging = sdk.stage(sdk.bundledRuntime);
    staging.catch(() => {});
    await broadcast();
    await staging;
    await broadcast();
   }
   const sample = await dialog.showOpenDialog(main, { properties: ['openFile'], title: '用随包 SDK 验片：请选择一张 RAW（原片只读）', filters: [{ name: 'Nikon RAW', extensions: ['nef', 'nrw'] }] });
   if (sample.canceled) return sdk.state();
   journal.write('render', 'sdk.validation.started', { bundled: true });
   const validation = sdk.healthCheck(sample.filePaths[0]);
   validation.catch(() => {});
   await broadcast();
   const result = await validation;
   journal.write('render', 'sdk.validation.completed', { width: result.width, height: result.height, bytes: result.bytes_returned, elapsedMs: result.elapsedMs, sdkVersion: result.sdkVersion, pixelSha256: result.pixelSha256 });
   return sdk.state();
  } catch (e) {
   journal.write('render', 'sdk.validation.failed', { error: e.message });
   throw e;
  } finally {
   await broadcast();
  }
 });

 bind('open', async key => {
  if (key === 'logs') return shell.openPath(journal.root);
  if (key === 'library') return shell.openPath(library.root);
  if (key === 'cache') return shell.openPath(storage.root);
  const row = library.find(key);
  shell.showItemInFolder(row.file);
 });
 bind('logs', () => shell.openPath(journal.root));
 bind('floating', float);
 bind('hide-float', () => floating?.hide());
 bind('move-float', ({dx,dy,snap=false}={}) => {
  if(!floating||floating.isDestroyed()||!Number.isInteger(dx)||!Number.isInteger(dy)||Math.abs(dx)>400||Math.abs(dy)>400||typeof snap!=='boolean')throw Error('无效悬浮窗位移');
  const bounds=floating.getBounds(),next={...bounds,x:bounds.x+dx,y:bounds.y+dy};
  const area=screen.getDisplayMatching(next).workArea;
  next.x=Math.max(area.x,Math.min(next.x,area.x+area.width-next.width));
  next.y=Math.max(area.y,Math.min(next.y,area.y+area.height-next.height));
  floating.setBounds(snap?snapBoundsToWorkArea(next,area):next);
  if(snap){settings.floatBounds=floating.getBounds();saveSettings();}
 },()=>floating);
 const windowState=()=>({isFullScreen:main.isFullScreen(),isMaximized:main.isMaximized()});
 bind('win-minimize',()=>{if(main.isFullScreen())main.setFullScreen(false);main.minimize();},()=>main);
 bind('win-maximize',()=>{if(main.isFullScreen())main.setFullScreen(false);else if(main.isMaximized())main.unmaximize();else main.maximize();},()=>main);
 bind('win-fullscreen',()=>main.setFullScreen(!main.isFullScreen()),()=>main);
 bind('win-close',()=>main.close(),()=>main);
 bind('show', () => { main.show(); main.focus(); main.webContents.send('workflow', { rawId: recentImports.find(x => x.kind === 'raw')?.id || null }); });
 bind('approve', key => { server.approve(key); broadcast(); });
 bind('reject', key => { server.reject(key); broadcast(); });
 function cancelQueuedJobForDesktop(jobId) {
  const job = queue.cancelFromDesktop(jobId);
  if (!job) return null;
  for (const a of job.result?.artifacts || []) {
   if (a && a.phone && !a.acknowledged) {
    a.phone = false;
    a.phoneCanceled = true;
   }
  }
  const exp = exportResults.find(x => x.id === job.id);
  if (exp) {
   for (const a of exp.artifacts || []) {
    if (a && a.phone && !a.acknowledged) {
     a.phone = false;
     a.phoneCanceled = true;
    }
   }
  }
  for (const [k, t] of activeTransfers) {
   if (t.jobId === job.id) activeTransfers.delete(k);
  }
  server?.syncPendingSend(job);
  server?.releaseSourceLeases(job);
  journal.write('transfer', 'job.send.canceled', { deviceId: job.deviceId, jobId: job.id, sourceType: job.sourceType });
  return job;
 }

 bind('cancel-job', async jobId => {
  const canceled = cancelQueuedJobForDesktop(jobId);
  if (!canceled) throw Error('当前任务不存在或已完成收到，不可取消');
  queue.save();
  atomic(path.join(root, 'desktop-exports.json'), exportResults);
  await broadcast();
  return true;
 });

 bind('cancel-phone-send', async batchId => {
  let targetJobIds = [];
  if (String(batchId).startsWith('phone:')) {
   const ids=new Set(phoneBatches().find(batch=>batch.id===batchId)?.jobIds||[]);
   if(!ids.size)throw Error('手机批次不存在');
   targetJobIds = queue.jobs
    .filter(j => j.sourceType === 'android' && ['queued', 'ready', 'delivering'].includes(j.state) && ids.has(j.id))
    .map(j => j.id);
  } else {
   const batch = desktopBatches.find(x => x.id === batchId);
   if (!batch) throw Error('输出批次不存在');
   const resultIds = new Set((batch.results || []).map(r => r.id));
   targetJobIds = queue.jobs
    .filter(j => resultIds.has(j.id) && ['queued', 'ready', 'delivering'].includes(j.state))
    .map(j => j.id);
   for (const rid of resultIds) {
    const exp = exportResults.find(x => x.id === rid);
    if (exp) {
     for (const a of exp.artifacts || []) {
      if (a && a.phone && !a.acknowledged) {
       a.phone = false;
       a.phoneCanceled = true;
      }
     }
    }
   }
  }
  let canceledCount = 0;
  for (const jid of targetJobIds) {
   if (cancelQueuedJobForDesktop(jid)) canceledCount++;
  }
  queue.save();
  atomic(path.join(root, 'desktop-exports.json'), exportResults);
  await broadcast();
  return { batchId, canceledCount };
 });
 bind('revoke', key => { pairing.revoke(key); broadcast(); });
 bind('pair-code', async opts => {
  if (opts?.forceRotate || Date.now() >= pairing.expires - 2000) pairing.rotate();
  const allInterfaces = rankLanInterfaces();
  const physical = allInterfaces.filter(x => !x.virtual);
  const interfaces = physical.length ? physical : allInterfaces;
  const preferred = typeof opts?.host === 'string' && interfaces.some(x => x.address === opts.host) ? opts.host : null;
  const host = preferred || interfaces[0]?.address || '127.0.0.1';
  const addresses = interfaces.map(x => x.address + ':' + server.status.port);
  const uri = 'nfpair://v2?' + new URLSearchParams({
   role: 'color-bridge',
   host,
   port: String(server.status.port),
   fingerprint: server.fingerprint || '',
   nonce: pairing.nonce,
   expires: String(pairing.expires),
   code: pairing.code
  }).toString();
  return {
   code: pairing.code,
   expires: pairing.expires,
   addresses,
   interfaces,
   selectedHost: host,
   discovery: !!server.status.discovery,
   discoveryPort: server.status.discoveryPort || null,
   fingerprint: server.fingerprint,
   qr: await require('qrcode').toDataURL(uri, { width: 260, margin: 1 })
  };
 });

 main = windowFor('index.html', { width: 1320, height: 860, titleBarStyle: 'hidden', minWidth: 980, minHeight: 680, title: 'Nikon Flow-灵活色彩' });
 main.webContents.on('did-finish-load',()=>main.webContents.send('window-mode',windowState()));
 for(const name of ['enter-full-screen','leave-full-screen','maximize','unmaximize'])main.on(name,()=>main.webContents.send('window-mode',windowState()));
 let mainSnapTimer = null, snappingMain = false;
 main.on('moved', () => {
  if (snappingMain || !main || main.isDestroyed() || main.isMaximized() || main.isFullScreen()) return;
  clearTimeout(mainSnapTimer);
  mainSnapTimer = setTimeout(() => {
   if (!main || main.isDestroyed() || main.isMaximized() || main.isFullScreen()) return;
   const b = main.getBounds();
   const area = screen.getDisplayMatching(b).workArea;
   const next = snapBoundsToWorkArea(b, area, 24);
   if (next.x !== b.x || next.y !== b.y) {
    snappingMain = true;
    try { main.setBounds({ x: next.x, y: next.y, width: b.width, height: b.height }); } finally { snappingMain = false; }
   }
  }, 80);
 });
 main.on('close', e => { if (!quitting && !smoke) { e.preventDefault(); main.hide(); float(); } });
 tray = new Tray(nativeImage.createFromPath(iconFile));
 tray.setToolTip('Nikon Flow-灵活色彩');
 refreshTrayMenu();
 tray.on('double-click',()=>navigatePanel('work'));
 screen.on('display-removed',()=>{if(floating&&!floating.isDestroyed())floating.setBounds(floatPlacement(settings.floatBounds));});
 journal.write('general', 'app.ready', { version: app.getVersion(), sdkReady: false });
 const initializeServices=async()=>{
 try {
  await server.start(49272, { fallbackRandom: true });
 } catch (e) {
  journal.write('general', 'bridge.failed', { error: e.message });
 }

  await broadcast();
 if (sdk.bundledRuntime && !sdk.config.folder) {
  try{await sdk.stage(sdk.bundledRuntime);}
  catch(e){journal.write('render','sdk.bundled.failed',{error:e.message});}
 }

 if(cloudDir)await cloud.seed(cloudDir);
 if(bundledFilterDir){
  const existing=new Set(library.list().filter(x=>x.kind==='filter').map(x=>x.name.toLowerCase()));
  const removed=new Set(settings.removedBundledFilters||[]);
  const missing=whitelistedBundledFiles(bundledFilterDir).filter(file=>{
   const name=path.basename(file).toLowerCase();
   return !existing.has(name)&&!removed.has(name);
  });
  if(missing.length)await library.import(missing,classifyFilterFile);
 }

  await broadcast();
  const checkCloud=()=>{
   if(!quitting&&!smoke&&cloud.state.auto&&!(cloud.state.errors>=2))startCloud();
  };
  checkCloud();
  setInterval(checkCloud,86400000).unref();
  const runNp3CacheAutoClean=()=>{
   if(quitting||smoke||settings.np3LutAutoCleanCache72h===false)return;
   let np3LutDeleted=0,np3LutFreed=0,sdkLutOrphanDeleted=0,sdkLutFreed=0,renderTempDeleted=0,renderTempFreed=0,renderEvicted=0,storageTmpDeleted=0,storageTmpFreed=0;
   try{
    const res=np3Lut.cleanExpiredCache();
    if(res&&!res.skippedBusy){
     np3LutDeleted=Number(res.deletedFiles)||0;
     np3LutFreed=Number(res.freedBytes)||0;
     if(np3LutDeleted>0){
      journal.write('render','np3lut.cache.auto_cleaned',{deletedFiles:np3LutDeleted,freedBytes:np3LutFreed,remainingFiles:res.remainingFiles});
     }
    }
   }catch(_){}
   try{
    if(sdkLut?.cleanOrphanFiles){
     const oRes=sdkLut.cleanOrphanFiles();
     sdkLutOrphanDeleted=Number(oRes?.deletedFiles)||0;
     sdkLutFreed=Number(oRes?.freedBytes)||0;
    }
   }catch(_){}
   try{
    if(sdk?.renderCache?.cleanStaleTemps){
     const rcRes=sdk.renderCache.cleanStaleTemps();
     renderTempDeleted=Number(rcRes?.deletedFiles)||0;
     renderTempFreed=Number(rcRes?.freedBytes)||0;
    }
    if(sdk?.renderCache?.prune&&!sdk.busy){
     sdk.renderCache.prune().then(pr=>{
      if(pr?.evicted>0)journal.write('render','render_cache.auto_pruned',{evicted:pr.evicted,totalBytes:pr.totalBytes});
     }).catch(()=>{});
    }
   }catch(_){}
   try{
    // Safe orphan temp cleanup in storage.root (strictly only .tmp/.part not referenced by active uploads, never touching .cube/.np3/.ncp)
    const activeIds=new Set((storage?.rows||[]).map(r=>r.id));
    const cutoff=Date.now()-24*60*60*1000;
    if(storage?.root&&fs.existsSync(storage.root)&&!fs.lstatSync(storage.root).isSymbolicLink()){
     for(const name of fs.readdirSync(storage.root)){
      if(name.toLowerCase()==='entries.json'||activeIds.has(name))continue;
      const full=path.join(storage.root,name);
      const st=fs.lstatSync(full);
      if(st.isSymbolicLink()||!st.isFile())continue;
      const ext=path.extname(name).toLowerCase();
      if((ext==='.tmp'||ext==='.part')&&Math.max(st.atimeMs||0,st.mtimeMs||0)<cutoff){
       fs.unlinkSync(full);storageTmpDeleted++;storageTmpFreed+=Number(st.size)||0;
      }
     }
    }
   }catch(_){}
   const totalDeleted=np3LutDeleted+sdkLutOrphanDeleted+renderTempDeleted+storageTmpDeleted;
   const totalFreed=np3LutFreed+sdkLutFreed+renderTempFreed+storageTmpFreed;
   if(totalDeleted>0||renderEvicted>0){
    journal.write('render','cache.auto_cleaned',{deletedFiles:totalDeleted,freedBytes:totalFreed,np3LutDeleted,sdkLutOrphanDeleted,renderTempDeleted,storageTmpDeleted});
   }
  };
  setTimeout(runNp3CacheAutoClean,10000).unref();
  setInterval(runNp3CacheAutoClean,6*60*60*1000).unref();
 };
 const servicesReady=new Promise((resolve,reject)=>{
  main.webContents.once('did-finish-load',()=>setImmediate(()=>initializeServices().then(resolve,reject)));
 });
 servicesReady.catch(error=>{journal.write('general','app.initialization.failed',{error:error.message});broadcast();});

 if (powerMonitor && typeof powerMonitor.on === 'function') {
  const refreshBridge = async () => {
   if (quitting) return;
   try { await server?.ensureDiscoveryAlive?.(); }
   catch (error) { journal.write('general', 'bridge.discovery.recovery-failed', { error: error.message }); }
   broadcast();
  };
  powerMonitor.on('resume', refreshBridge);
  powerMonitor.on('unlock-screen', refreshBridge);
 }

 if (smoke) {
  await servicesReady;
  await main.webContents.executeJavaScript("new Promise(r=>document.readyState==='complete'?r():window.addEventListener('load',r,{once:true}))");
  await new Promise(r => setTimeout(r, 900));
  fs.mkdirSync(path.join(root, 'smoke'), { recursive: true });
  if (capture) fs.writeFileSync(path.join(root, 'smoke', 'main.png'), (await main.webContents.capturePage()).toPNG());
  float();
  await new Promise(r => floating.webContents.once('did-finish-load', r));
  if (capture) fs.writeFileSync(path.join(root, 'smoke', 'floating.png'), (await floating.webContents.capturePage()).toPNG());
  const check = await main.webContents.executeJavaScript("({title:document.title,drop:!!document.querySelector('#dropzone'),panels:document.querySelectorAll('[data-panel]').length})");
  check.nativeTheme = syncNativeTheme();
  check.appUserModelId = process.platform === 'win32' ? 'com.nikonflow.flexiblecolor' : null;
  check.iconFile = path.basename(iconFile);
  check.loginIsolated=isolatedLogin();
  check.floatBounds=floating.getBounds();
  check.primaryArea=screen.getPrimaryDisplay().workArea;
  check.cloudRows=cloud.rows.length;check.cloudFilters=library.items.filter(x=>x.cloudId).length;
  check.bundledRuntime = !!sdk.bundledRuntime;
  check.runtimeStaged = sdk.config.status;
  check.captureRequested = capture;
  check.floatingTitle = await floating.webContents.executeJavaScript('document.title');
  if (!check.drop || check.panels < 5) throw Error('UI structure check failed');
  fs.writeFileSync(path.join(root, 'smoke', 'result.json'), JSON.stringify(check, null, 2));
  quitting = true;
  await server.close();
  app.quit();
 }
}).catch(e => {
 console.error(e);
 app.exit(1);
});

app.on('before-quit', () => { try { np3Lut?.cancelJob?.(); } catch (_) {} cloud?.controller?.abort();cloud?.stop.abort();quitting = true; });
app.on('window-all-closed', () => { if (quitting) app.quit(); });
