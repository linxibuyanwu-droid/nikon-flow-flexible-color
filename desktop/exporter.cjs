const {readExif,readSidecarOriginalExif,buildExifSegment,tiffMetadata,number,ascii}=require('./exif-meta.cjs');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { atomic, digest, safeName } = require('./core.cjs');
const { readPreset, buildUdcLut16, applyUdcLuma601Lut16 } = require('./np3.cjs');
const { execFile } = require('node:child_process');
const udcLutCache = new Map();
function maybeApplyUdc(rgb16, rendered) {
 if (!rendered?.hasUdc || !Array.isArray(rendered.udcLut257) || rendered.udcLut257.length !== 257) return rgb16;
 const key = rendered.udcSha256 || rendered.np3Sha256 || crypto.createHash('sha256').update(JSON.stringify(rendered.udcLut257)).digest('hex');
 let lut16 = udcLutCache.get(key);
 if (!lut16) {
  lut16 = buildUdcLut16(rendered.udcLut257);
  if (udcLutCache.size >= 32) udcLutCache.delete(udcLutCache.keys().next().value);
  udcLutCache.set(key, lut16);
 }
 return applyUdcLuma601Lut16(rgb16, lut16);
}
const JPEG_PRESETS={max_444:{quality:100,subsampling:444},high_95:{quality:95,subsampling:422},standard_90:{quality:90,subsampling:420}};
function jpegOptions(preset='max_444',quality){if(!JPEG_PRESETS[preset])throw Error('JPEG画质预设无效');if(quality!==undefined&&(!Number.isInteger(quality)||quality<70||quality>100))throw Error('JPEG质量须为70..100');return {preset,...JPEG_PRESETS[preset],quality:quality??JPEG_PRESETS[preset].quality};}
function effectiveOrientation(rendered, camera) {
 if (rendered.orientationNormalized) return rendered.orientation;
 return rendered.orientation >= 2 && rendered.orientation <= 8 ? rendered.orientation : camera.orientation || 1;
}

// GetImageData contains the transform reported by GetImageInfo. The SDK's
// CW270/CW90 values (6/8) are inverse to the EXIF rotation operations below.
// Apply only the remaining transform, retaining the original worker metadata.
function remainingSdkOrientation(sdkOrientation, cameraOrientation) {
 const matrices = [[1,0,0,1],[-1,0,0,1],[-1,0,0,-1],[1,0,0,-1],[0,1,1,0],[0,-1,1,0],[0,-1,-1,0],[0,1,-1,0]];
 const sdkToExif = [0,1,2,3,4,5,8,7,6];
 const applied = matrices[sdkToExif[sdkOrientation] - 1] || matrices[0];
 const target = matrices[(cameraOrientation || 1) - 1] || matrices[0];
 // Orthogonal orientation matrices have their transpose as the inverse.
 const remaining = [target[0]*applied[0]+target[1]*applied[1], target[0]*applied[2]+target[1]*applied[3], target[2]*applied[0]+target[3]*applied[1], target[2]*applied[2]+target[3]*applied[3]];
 return matrices.findIndex(m => m.every((v,i) => v === remaining[i])) + 1;
}
function wicEncode(bitmap,info,exe){return new Promise((resolve,reject)=>{const child=execFile(exe,[String(info.width),String(info.height),String(info.quality),String(info.subsampling)],{encoding:'buffer',windowsHide:true,timeout:120000,maxBuffer:200*1024**2},(error,out)=>error?reject(error):resolve(out));child.stdin.on('error',()=>{});child.stdin.end(bitmap);});}
function findWicEncoder(){return [path.join(__dirname,'../native/wic-jpeg.exe'),path.join(process.execPath,'../wic-jpeg.exe'),path.join(__dirname,'../../../../SdkRuntime/wic-jpeg.exe')].find(x=>fs.existsSync(x));}

const VALID_FORMATS = ['raw_nksc_jpg', 'jpg_only', 'raw_nksc_only', 'tiff16_only', 'raw_nksc_tiff16', 'jpg_tiff16', 'raw_nksc_jpg_tiff16'];
const FORMAT_KINDS = {
 raw_nksc_jpg: ['jpg', 'raw', 'nksc'],
 jpg_only: ['jpg'],
 raw_nksc_only: ['raw', 'nksc'],
 tiff16_only: ['tiff16'],
 raw_nksc_tiff16: ['tiff16', 'raw', 'nksc'],
 jpg_tiff16: ['jpg', 'tiff16'],
 raw_nksc_jpg_tiff16: ['jpg', 'tiff16', 'raw', 'nksc']
};

// 按格式规划去向；手机路径仅表示待发送，不能冒充已送达或已ACK。
function isSafeLocalOutputPath(folder) {
 if(typeof folder!=='string'||!(/^[a-z]:[\\/]/i.test(folder))||folder.slice(2).includes(':'))return false;
 const win=path.win32, normal=win.resolve(folder);
 const parts=normal.slice(win.parse(normal).root.length).split('\\').filter(Boolean);
 if(!parts.length||parts.some(part=>/[. ]$/.test(part)))return false;
 if(/^(?:windows|program files(?: \(x86\))?|programdata|system volume information|\$recycle\.bin|recovery|documents and settings)$/i.test(parts[0]))return false;
 for(const configured of [process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.ProgramData]){
  if(!configured)continue;
  const base=win.resolve(configured).toLowerCase(),candidate=normal.toLowerCase();
  if(candidate===base||candidate.startsWith(base+'\\'))return false;
 }
 let candidate=normal;
 while(candidate!==win.parse(candidate).root){
  let stat;
  try{stat=fs.lstatSync(candidate,{throwIfNoEntry:false});}
  catch(error){if(error.code!=='ENOENT')return false;}
  if(stat){
   try{return stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(candidate).toLowerCase()===candidate.toLowerCase();}
   catch(_){return false;}
  }
  candidate=win.dirname(candidate);
 }
 return true;
}

function planRouting({ sourceType = 'desktop', formats = 'raw_nksc_jpg', routing = {} } = {}) {
 if (!['desktop', 'android'].includes(sourceType)) throw Error('来源无效');
 if (!VALID_FORMATS.includes(formats)) throw Error('输出格式无效');
 const fallback = sourceType === 'android' ? 'phone' : 'pc';
 const jpgTarget = routing.jpgTarget ?? fallback;
 const tiffTarget = routing.tiffTarget ?? jpgTarget;
 const targets = { jpg: jpgTarget, tiff16: tiffTarget, raw: routing.rawTarget ?? fallback };
 for (const value of Object.values(targets)) if (!['pc', 'phone', 'both'].includes(value)) throw Error('输出去向无效');
 const kinds = FORMAT_KINDS[formats];
 const outputs = kinds.map(kind => {
  const target = targets[kind === 'nksc' ? 'raw' : kind];
  return { kind, target, pc: target !== 'phone', phone: target !== 'pc' };
 });
 if (outputs.some(x => x.phone) && (typeof routing.targetDeviceId !== 'string' || !routing.targetDeviceId.trim())) {
  throw Error('请选择目标手机');
 }
 if (outputs.some(x => x.pc) && !isSafeLocalOutputPath(routing.pcOutputDir)) {
  throw Error('请选择安全的本地电脑输出目录');
 }
 return { sourceType, formats, targetDeviceId: routing.targetDeviceId ?? null, pcOutputDir: routing.pcOutputDir ?? null, outputs };
}

const U16_TO_U8 = new Uint8Array(65536);
for (let v = 0; v < 65536; v++) U16_TO_U8[v] = Math.round(v / 257);

function rgb16ToBitmap(bytes, width, height, useFastLut = false) {
 if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 180000000 || bytes.length !== width * height * 6) {
  throw Error('RGB16长度或尺寸无效');
 }
 const out = Buffer.allocUnsafe(width * height * 4);
 if (useFastLut) {
  for (let i = 0, j = 0; i < bytes.length; i += 6, j += 4) {
   out[j] = U16_TO_U8[bytes[i + 4] | (bytes[i + 5] << 8)];
   out[j + 1] = U16_TO_U8[bytes[i + 2] | (bytes[i + 3] << 8)];
   out[j + 2] = U16_TO_U8[bytes[i] | (bytes[i + 1] << 8)];
   out[j + 3] = 255;
  }
 } else {
  for (let i = 0, j = 0; i < bytes.length; i += 6, j += 4) {
   out[j] = Math.round(bytes.readUInt16LE(i + 4) / 257);
   out[j + 1] = Math.round(bytes.readUInt16LE(i + 2) / 257);
   out[j + 2] = Math.round(bytes.readUInt16LE(i) / 257);
   out[j + 3] = 255;
  }
 }
 return out;
}

function orientRgb16(bytes, width, height, orientation = 1) {
 if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || bytes.length !== width * height * 6) {
  throw Error('RGB16长度或尺寸无效');
 }
 if (!Number.isInteger(orientation) || orientation <= 1 || orientation > 8) {
  return { bytes, width, height, orientation: 1 };
 }
 const swap = orientation >= 5;
 const outW = swap ? height : width;
 const outH = swap ? width : height;
 const out = Buffer.allocUnsafe(bytes.length);
 for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
   let dx = x, dy = y;
   switch (orientation) {
    case 2: dx = width - 1 - x; dy = y; break;
    case 3: dx = width - 1 - x; dy = height - 1 - y; break;
    case 4: dx = x; dy = height - 1 - y; break;
    case 5: dx = y; dy = x; break;
    case 6: dx = height - 1 - y; dy = x; break;
    case 7: dx = height - 1 - y; dy = width - 1 - x; break;
    case 8: dx = y; dy = width - 1 - x; break;
   }
   const si = (y * width + x) * 6;
   const di = (dy * outW + dx) * 6;
   out[di] = bytes[si];
   out[di + 1] = bytes[si + 1];
   out[di + 2] = bytes[si + 2];
   out[di + 3] = bytes[si + 3];
   out[di + 4] = bytes[si + 4];
   out[di + 5] = bytes[si + 5];
  }
 }
 return { bytes: out, width: outW, height: outH, orientation: 1 };
}

function segment(marker, payload) {
 if (payload.length > 65533) throw Error('JPEG段过大');
 const head = Buffer.alloc(4);
 head[0] = 255;
 head[1] = marker;
 head.writeUInt16BE(payload.length + 2, 2);
 return Buffer.concat([head, payload]);
}

function readCamera(raw, { hintDirs = [] } = {}) {
 const exif=readExif(raw), sidecar=readSidecarOriginalExif(raw,hintDirs);
 let sidecarApplied=false;
 for(const key of ['ifd0','exif','gps'])for(const [tag,item] of sidecar[key]){
  if(!exif[key].has(tag)){exif[key].set(tag,item);sidecarApplied=true;}
 }
 const str=tag=>exif.ifd0.get(tag)?.data.toString('utf8').split('\0')[0].trim();
 const direction=exif.ifd0.get(274);
 const orientation=direction?.type===3?direction.data.readUInt16LE(0):1;
 return {make:str(271)||'NIKON',model:str(272)||'',orientation:orientation>=1&&orientation<=8?orientation:1,exif,sidecarApplied};
}

function cameraMetadata(camera = {}) {
 const ifd0=new Map(camera.exif?.ifd0);
 if(!ifd0.has(271))ifd0.set(271,ascii(271,camera.make||'NIKON'));
 if(!ifd0.has(272))ifd0.set(272,ascii(272,camera.model||''));
 return {...camera.exif,ifd0};
}

function embedMetadata(jpeg, icc, camera = {}, dims = {}) {
 if (!Buffer.isBuffer(jpeg) || jpeg[0] !== 255 || jpeg[1] !== 216) throw Error('编码器未返回JPEG');
 if (!Buffer.isBuffer(icc) || icc.length < 128 || icc.toString('ascii', 36, 40) !== 'acsp' || icc.toString('ascii', 16, 20) !== 'RGB ') {
  throw Error('无效RGB ICC');
 }
 const chunks = [], size = 65519, total = Math.ceil(icc.length / size);
 if (total > 255) throw Error('ICC过大');
 for (let i = 0; i < total; i++) {
  chunks.push(segment(226, Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([i + 1, total]), icc.subarray(i * size, (i + 1) * size)])));
 }
 return Buffer.concat([jpeg.subarray(0, 2), buildExifSegment(cameraMetadata(camera), { ...dims, orientation: camera.orientation || 1 }), ...chunks, jpeg.subarray(2)]);
}

function encodeTiff16(rgb16, width, height, icc, camera = {}) {
 if (!Buffer.isBuffer(rgb16) || rgb16.length !== width * height * 6) throw Error('RGB16像素长度与TIFF尺寸不符');
 if (!Buffer.isBuffer(icc) || icc.length < 128 || icc.toString('ascii', 36, 40) !== 'acsp' || icc.toString('ascii', 16, 20) !== 'RGB ') {
  throw Error('无效RGB ICC');
 }
 const bps=Buffer.from([16,0,16,0,16,0]);
 const raster=[
  number(256,4,width), number(257,4,height), {tag:258,type:3,count:3,data:bps},
  number(259,3,1), number(262,3,2), number(273,4,0), number(277,3,3),
  number(278,4,height), number(279,4,rgb16.length), number(284,3,1),
  {tag:34675,type:7,count:icc.length,data:icc}
 ];
 return tiffMetadata(cameraMetadata(camera),{width,height,orientation:camera.orientation||1,raster,pixels:rgb16});
}

function makeNksc(np3, appVersion = '5.0.0-preview.44') {
 const ver = String(appVersion || '5.0.0-preview.44').replace(/[<>&"']/g, '');
 // 字段结构取自本地 NX Studio 1.11 官方输出；不复制原片相关的其他编辑。
 const b64 = np3.toString('base64'), size = np3.length;
 const edits = '<userData><filter id="nikon::PictureControl"><active>true</active><parameters><Export><ExportData>' + b64 + '</ExportData><ExportDataSize>' + size + '</ExportDataSize></Export><SelectedPictureControl>0</SelectedPictureControl><AutoContrast>255</AutoContrast><AutoSaturation>255</AutoSaturation><Custom><CustomData>' + b64 + '</CustomData><CustomDataSize>' + size + '</CustomDataSize></Custom><SelectedPictureControlVersion2>0</SelectedPictureControlVersion2><SavedPicConProcess>0</SavedPicConProcess><PictureControl>1</PictureControl></parameters></filter></userData>';
 const escaped = edits.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
 return '<?xml version="1.0" encoding="UTF-8"?><?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:sdc="http://ns.nikon.com/sdc/1.0/" xmlns:nine="http://ns.nikon.com/nine/1.0/"><sdc:about>nikon sidecar/1.0</sdc:about><sdc:version>1.1.0</sdc:version><sdc:appname>Nikon Flow</sdc:appname><sdc:appversion>' + ver + '</sdc:appversion><nine:about>nine-tags</nine:about><nine:version>2.0.0</nine:version><nine:NineEdits>' + escaped + '</nine:NineEdits><nine:Label>0</nine:Label><nine:Rating>0</nine:Rating><nine:Trim>/////////////////////w==</nine:Trim></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
}

function recipeFolderSuffix(name) {
 const cleaned = String(name || '').replace(/\.(np3|cube)$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
 return [...cleaned].slice(0, 48).join('').replace(/[. ]+$/, '') || '滤镜';
}

function makeBatchFolderName(parentDir, now = new Date(), recipeName) {
 const pad = n => String(n).padStart(2, '0');
 const time = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
 const base = recipeName ? recipeFolderSuffix(recipeName) + '_' + time + pad(now.getSeconds()) : time;
 if (!parentDir) return base;
 let name = base, seq = 2;
 while (fs.existsSync(path.join(parentDir, name))) {
  name = `${base}_${pad(seq++)}`;
 }
 return name;
}

async function encodeRendered(rendered, { rawPath, iccPath, encodeBitmap, useFastLut = false, jpegQualityPreset = 'max_444', jpegQuality, wicPath = findWicEncoder(), hintDirs = [] }) {
 if (rendered.renderMode!=='sdk-cube16'&&(!rendered.np3Applied || rendered.parameter_count !== 44)) throw Error('成品输出须先通过静态44参数NP3显影');
 const icc = fs.readFileSync(iccPath);
 const camera = readCamera(rawPath, { hintDirs });
 const orientation = effectiveOrientation(rendered,camera);
 const curved = maybeApplyUdc(fs.readFileSync(rendered.pixels), rendered);
 const oriented = orientRgb16(curved, rendered.width, rendered.height, orientation);
 const bitmap = rgb16ToBitmap(oriented.bytes, oriented.width, oriented.height, useFastLut);
 const quality=jpegOptions(jpegQualityPreset,jpegQuality);
 const info={width:oriented.width,height:oriented.height,...quality};
 const jpeg = wicPath?await wicEncode(bitmap,info,wicPath):await encodeBitmap(bitmap, info);
 return embedMetadata(jpeg, icc, { ...camera, orientation: 1 }, oriented);
}

async function encodeRenderedTiff16(rendered, { rawPath, iccPath, hintDirs = [] }) {
 if (rendered.renderMode!=='sdk-cube16'&&(!rendered.np3Applied || rendered.parameter_count !== 44)) throw Error('成品输出须先通过静态44参数NP3显影');
 const icc = fs.readFileSync(iccPath);
 const camera = readCamera(rawPath, { hintDirs });
 const orientation = effectiveOrientation(rendered,camera);
 const curved = maybeApplyUdc(fs.readFileSync(rendered.pixels), rendered);
 const oriented = orientRgb16(curved, rendered.width, rendered.height, orientation);
 return {
  buffer: encodeTiff16(oriented.bytes, oriented.width, oriented.height, icc, { ...camera, orientation: 1 }),
  width: oriented.width,
  height: oriented.height
 };
}

function withinSourceDirectory(dir, rawPath){
 return path.dirname(fs.realpathSync(dir)).toLowerCase()===fs.realpathSync(path.dirname(rawPath)).toLowerCase();
}

// lstat also sees dangling symlinks; never treat an existing sidecar as disposable.
function assertNewSidecarPath(pcPath) {
 try { fs.lstatSync(pcPath); }
 catch (error) { if (error.code === 'ENOENT') return; throw error; }
 throw Error('已有 NKSC 侧车，已保护原有编辑。请改用仅 JPG/TIFF 输出或先处理原有侧车。');
}

function publishNewSidecar(pcPath, payload, rawPath) {
 const dir=path.dirname(pcPath);
 fs.mkdirSync(dir,{recursive:true});
 if(fs.lstatSync(dir).isSymbolicLink()||!withinSourceDirectory(dir,rawPath))throw Error('NKSC 目录不能是重定向路径');
 assertNewSidecarPath(pcPath);
 const temp=path.join(dir,crypto.randomUUID()+'.tmp');
 let fd=null, ownsTemp=false;
 try {
  fd=fs.openSync(temp,'wx');
  ownsTemp=true;
  fs.writeFileSync(fd,payload);
  fs.closeSync(fd);fd=null;
  // An atomic hard-link publishes the complete file and fails if the destination
  // appeared after the precheck. Never fall back to overwrite/rename.
  try { fs.linkSync(temp,pcPath); }
  catch(error) {
   if(error.code==='EEXIST') throw Error('NKSC 侧车已出现，已保护原有编辑。');
   throw Error('无法安全新建 NKSC 侧车（目标文件系统需支持独占硬链接）：'+error.message);
  }
 } finally {
  if(fd!==null)try{fs.closeSync(fd);}catch{}
  if(ownsTemp)try{fs.unlinkSync(temp);}catch{}
 }
}

// Private publication journal. No user output is removed on item failure.
const { AsyncLocalStorage } = require('node:async_hooks');
const runContext = new AsyncLocalStorage();
const keyOf = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const errorText = err => {
 if (err && typeof err.message === 'string' && err.message) return err.message;
 try { return String(err); } catch { return '未知错误'; }
};
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function atomicJournal(file, data) {
 const body = Buffer.from(JSON.stringify(data, null, 2));
 fs.mkdirSync(path.dirname(file), { recursive: true });
 const temp = file + '.' + crypto.randomUUID() + '.tmp';
 let fd = null, owns = false;
 try {
  fd = fs.openSync(temp, 'wx');
  owns = true;
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); fd = null; }
  for (let attempt = 1; attempt <= 5; attempt++) {
   try { fs.renameSync(temp, file); owns = false; return; }
   catch (e) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt === 5) throw e;
    sleepSync(20 * attempt);
   }
  }
 } finally {
  if (fd !== null) try { fs.closeSync(fd); } catch {}
  if (owns) try { fs.unlinkSync(temp); } catch {}
 }
}
function itemReceiptPath(managedRoot, runId, groupId, itemId) {
 return path.join(managedRoot, '.nf-receipts-v2', keyOf(runId).slice(0, 24), keyOf([groupId, itemId]).slice(0, 32) + '.json');
}
const withExportRun = (context, work) => runContext.run(context, work);
const receiptGroupKey=()=>{const ctx=runContext.getStore();return ctx?keyOf([ctx.runId,ctx.groupId]):crypto.randomUUID();};
function itemJournal(managedRoot, rawPath, inputHash, recipeHash, settings, limits) {
 const ctx=runContext.getStore(), itemId=ctx?.items.get(path.resolve(rawPath).toLowerCase())||crypto.randomUUID();
 const runId=ctx?.runId||crypto.randomUUID(), groupId=ctx?.groupId||'standalone';
 const file=itemReceiptPath(managedRoot,runId,groupId,itemId);
 const fingerprint=keyOf([runId,groupId,itemId,path.resolve(rawPath),inputHash,recipeHash,settings]);
 // Refuse to reinterpret an earlier attempt with different inputs/parameters.
 let doc;try{doc=JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 if(doc&&doc.fingerprint!==fingerprint)throw Error('已有回执与本次输入或参数不符：'+file);
 const prior=!!doc && !(doc.state==='preparing' && doc.outputs?.length===0 && !doc.result);
 if(!doc){doc={version:2,runId,groupId,itemId,fingerprint,state:'preparing',outputs:[]};atomicJournal(file,doc);}
 const save=()=>atomicJournal(file,doc);
 const plan=(target,sha256,bytes)=>{const entry={target,sha256,bytes,state:'intent'};doc.outputs.push(entry);save();return entry;};
 const published=entry=>{entry.state='published';save();};
 return {file,managedRoot,doc,prior,plan,published,save,limits:{...limits,rawPath,inputHash,recipeHash}};
}
async function verifiedOutput(file,expected,bytes) {
 const st=fs.lstatSync(file,{bigint:true});
 if(!st.isFile()||st.isSymbolicLink()||st.size!==BigInt(bytes)||await digest(file)!==expected)throw Error('已有产物不符，已保留现场：'+file);
 const end=fs.lstatSync(file,{bigint:true});
 if(!['ino','dev','size','ctimeNs','mtimeNs'].every(k=>st[k]===end[k]))throw Error('校验期间产物变化：'+file);
}
function verifyReceiptBytes(file, body) {
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.size!==body.length||!fs.readFileSync(file).equals(body))throw Error('回执已存在且内容不同，未覆盖：'+file);
}
function writeReceiptOnce(file,value) {
 // Publish a complete private receipt without replacing an older receipt.
 const body=Buffer.from(JSON.stringify(value,null,2));fs.mkdirSync(path.dirname(file),{recursive:true});
 const tmp=path.join(path.dirname(file),crypto.randomUUID()+'.receipt-tmp');
 let owns=false;
 try{const fd=fs.openSync(tmp,'wx');owns=true;try{fs.writeFileSync(fd,body);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  try{fs.linkSync(tmp,file);}
  catch(e){
   if(e.code==='EEXIST'){verifyReceiptBytes(file,body);return;}
   if(['ENOTSUP','EXDEV','EPERM','UNKNOWN'].includes(e.code)){
    let wfd=null;
    try{wfd=fs.openSync(file,'wx');fs.writeFileSync(wfd,body);fs.fsyncSync(wfd);return;}
    catch(fe){if(fe.code==='EEXIST'){verifyReceiptBytes(file,body);return;}throw fe;}
    finally{if(wfd!==null)try{fs.closeSync(wfd);}catch{}}
   }
   throw e;
  }
 }finally{if(owns)try{fs.unlinkSync(tmp);}catch{}}
}
function prepareReceipt(tx,result) {
 tx.doc.result=result;tx.doc.state='prepared';tx.save();
}
async function completeReceipt(tx) {
 const r=tx.doc.result;
 if(!r||!['prepared','published_pending_receipt','receipted'].includes(tx.doc.state))
  throw Error('上次作业尚未形成完整回执；保留产物，不重复发布。核对：'+tx.file);
 // Intent alone cannot prove ownership after a crash or an EEXIST race.
 if(tx.doc.outputs.some(o=>o.state!=='published'))throw Error('存在未确认的发布意图，不接管同名文件：'+tx.file);
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.id))throw Error('无效回执标识');
 const {plan,batchPcDir,skipCacheForPcOnly,inPlaceLinkedRaw,rawPath,inputHash,recipeHash}=tx.limits;
 const same=(a,b)=>a==null||b==null?a===b:path.resolve(a)===path.resolve(b);
 const needCache=!(skipCacheForPcOnly&&plan.outputs.every(x=>x.pc&&!x.phone));
 const cache=needCache?path.join(tx.managedRoot,r.id):null;
 const pc=plan.outputs.some(x=>x.pc&&(!inPlaceLinkedRaw||!['raw','nksc'].includes(x.kind)))?(batchPcDir||path.join(plan.pcOutputDir,'NikonFlow-'+r.id)):null;
 if(!same(r.sourcePath,rawPath)||r.source?.sha256!==inputHash||r.np3?.sha256!==recipeHash||!same(r.cacheFolder,cache)||!same(r.pcFolder,pc)||!same(r.folder,pc||cache||path.join(tx.managedRoot,r.id))||JSON.stringify(r.routing)!==JSON.stringify(plan)||r.artifacts?.length!==plan.outputs.length)throw Error('回执与当前输入、目标或路由不符');
 const base=safeName(path.basename(rawPath)),stem=path.parse(base).name;
 for(const [i,a] of r.artifacts.entries()){
  const route=plan.outputs[i],kind=route.kind;
  const name=kind==='raw'?base:kind==='nksc'?path.join('NKSC_PARAM',base+'.nksc'):kind==='jpg'?stem+'.jpg':kind==='tiff16'?stem+'.tif':null;
  const inplace=inPlaceLinkedRaw&&route.pc&&['raw','nksc'].includes(kind);
  const staged=cache&&(!inPlaceLinkedRaw||route.phone||!inplace)?path.join(cache,name):null;
  const target=inplace?(kind==='raw'?rawPath:path.join(path.dirname(rawPath),name)):route.pc?path.join(pc,name):null;
  if(!name||a.kind!==kind||a.name!==name||a.phone!==route.phone||!same(a.path,staged||target)||!same(a.pcPath,target)||!Number.isSafeInteger(a.bytes)||a.bytes<0||!/^[0-9a-f]{64}$/.test(a.sha256))throw Error('回执产物不属于此次作业');
  for(const [p,baseDir] of [[staged,tx.managedRoot],[target,inplace?path.dirname(rawPath):plan.pcOutputDir]])if(p){
   const anchor=fs.realpathSync(baseDir),rel=path.relative(baseDir,p),parent=fs.realpathSync(path.dirname(p));
   if(path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep)||path.normalize(parent).toLowerCase()!==path.resolve(anchor,path.dirname(rel)).toLowerCase())throw Error('拒绝重定向产物目录');
   await verifiedOutput(p,a.sha256,a.bytes);
  }
 }
 const manifestDir=path.join(tx.managedRoot,r.id);
 const manifestFile=path.join(manifestDir,'export-manifest.json');
 if(path.resolve(r.manifest)!==path.resolve(manifestFile))throw Error('回执路径不匹配');
 const {sourcePath,folder,pcFolder,cacheFolder,manifest,...manifestData}=r;
 // Private receipts always have a per-item directory, including PC-only and sidecar-only routes.
 // Do not resurrect an already-consumed phone queue marker on replay of a completed receipt.
 if(tx.doc.state==='receipted') {
  if(!fs.lstatSync(manifestFile).isFile()||JSON.stringify(JSON.parse(fs.readFileSync(manifestFile,'utf8')))!==JSON.stringify(manifestData))throw Error('已有回执不符：'+manifestFile);
  return r;
 }
 tx.doc.state='published_pending_receipt';tx.save();
 writeReceiptOnce(manifestFile,manifestData);
 if(r.artifacts.some(a=>a.phone)&&cacheFolder){
  if(path.resolve(cacheFolder)!==path.resolve(manifestDir))throw Error('缓存目录与回执不匹配');
  const pending=path.join(manifestDir,'pending-send.json');
  if(tx.prior&&tx.doc.pendingWritten&&!fs.existsSync(pending))throw Error('发送回执状态不确定，不重复入队：'+tx.file);
  tx.doc.pendingIntent=true;tx.save();
  writeReceiptOnce(pending,{id:r.id,state:'pending',deviceId:r.routing.targetDeviceId,manifest:r.manifest,artifacts:r.artifacts.filter(a=>a.phone),acknowledged:false});
  tx.doc.pendingWritten=true;tx.save();
 }
 if(pc&&!batchPcDir)writeReceiptOnce(path.join(pc,'export-manifest.json'),manifestData);
 tx.doc.state='receipted';tx.save();return r;
}
function partialError(err,tx) {
 if(!tx)return err;
 const outputs=tx.doc.outputs.map(o=>({path:o.target,sha256:o.sha256,bytes:o.bytes,state:o.state}));
 const wrapped=Error(errorText(err)+'；发布账本：'+tx.file+(outputs.length?'；已确认发布 '+outputs.filter(x=>x.state==='published').length+' 项，其他意图需核验':''));
 wrapped.outputs=outputs;wrapped.receipt=tx.file;return wrapped;
}

async function exportRendered({ rendered, rawPath, np3Path, plan, managedRoot, iccPath, encodeBitmap, useFastLut = false, batchPcDir = null, batchName = null, skipCacheForPcOnly = false, inPlaceLinkedRaw = false, jpegQualityPreset = 'max_444', jpegQuality, hintDirs = [] }) {
 const profile = readPreset(np3Path);
 if(profile.presetType==='cube'){
  if(rendered.renderMode!=='sdk-cube16'||plan.outputs.some(x=>!['jpg','tiff16'].includes(x.kind)))throw Error('3D LUT 仅可输出 JPEG 或 TIFF，无法生成 NKSC');
 }else if(rendered.renderMode==='sdk-cube16')throw Error('显影模式与配方不符');
 if (profile.sha256 !== rendered.np3Sha256) throw Error('NP3与显影结果不一致');
 const linkedLocalOnly=inPlaceLinkedRaw&&!plan.outputs.some(x=>x.kind==='raw'&&x.phone);
 const sourceStat=()=>fs.lstatSync(rawPath,{bigint:true});
 const initialStat=linkedLocalOnly?sourceStat():null;
 if(initialStat&&(!initialStat.isFile()||initialStat.isSymbolicLink()))throw Error('原片路径无效');
 const before=await digest(rawPath);
 if (before !== rendered.inputSha256) throw Error('RAW与显影结果不一致');

 const tx=itemJournal(managedRoot,rawPath,before,profile.sha256,['sdk',plan,batchName,batchPcDir,jpegQualityPreset,jpegQuality,useFastLut,inPlaceLinkedRaw,rendered.renderMode,rendered.sdkVersion],{plan,batchPcDir,skipCacheForPcOnly,inPlaceLinkedRaw});
 try {
 if(tx.prior){const repaired=await completeReceipt(tx);Object.defineProperty(repaired,'receiptReplay',{value:true});return repaired;}
 const id = crypto.randomUUID(), base = safeName(path.basename(rawPath)), stem = path.parse(base).name;
 if(inPlaceLinkedRaw&&plan.outputs.some(x=>x.pc&&x.kind==='nksc')){
  assertNewSidecarPath(path.join(path.dirname(rawPath),'NKSC_PARAM',base+'.nksc'));
 }
 let pendingSidecar=null;
 const needCache = !(skipCacheForPcOnly && plan.outputs.every(x => x.pc && !x.phone));
 const cache = needCache ? path.join(managedRoot, id) : null;
 if (cache) fs.mkdirSync(cache, { recursive: true });
 const pc = plan.outputs.some(x => x.pc && (!inPlaceLinkedRaw || !['raw','nksc'].includes(x.kind))) ? (batchPcDir || path.join(plan.pcOutputDir, 'NikonFlow-' + id)) : null;
 if(pc&&!isSafeLocalOutputPath(pc))throw Error('目标输出目录不是安全的本地目录');
 if (pc) fs.mkdirSync(pc, { recursive: true });

 const camera = readCamera(rawPath, { hintDirs });
 const orientation = effectiveOrientation(rendered,camera);
 const swap = orientation >= 5;
 const finalWidth = swap ? rendered.height : rendered.width;
 const finalHeight = swap ? rendered.width : rendered.height;

 const artifacts = [];
 let jpeg = null, tiff16 = null;
 if (plan.outputs.some(x => x.kind === 'jpg')) {
  jpeg = await encodeRendered(rendered, { rawPath, iccPath, encodeBitmap, useFastLut, jpegQualityPreset, jpegQuality, hintDirs });
 }
 if (plan.outputs.some(x => x.kind === 'tiff16')) {
  tiff16 = (await encodeRenderedTiff16(rendered, { rawPath, iccPath, hintDirs })).buffer;
 }

 for (const route of plan.outputs) {
  const name = route.kind === 'jpg'
   ? stem + '.jpg'
   : route.kind === 'tiff16'
    ? stem + '.tif'
    : route.kind === 'raw'
     ? base
     : path.join('NKSC_PARAM', base + '.nksc');

  const payload = route.kind === 'jpg' ? jpeg : route.kind === 'tiff16' ? tiff16 : route.kind === 'nksc' ? Buffer.from(makeNksc(fs.readFileSync(np3Path)), 'utf8') : null;
  let stagedPath = null, pcPath = null, sha256, bytes;

  const inPlace = inPlaceLinkedRaw && route.pc && ['raw','nksc'].includes(route.kind);
  if (cache && (!inPlaceLinkedRaw || route.phone || !inPlace)) {
   stagedPath = path.join(cache, name);
   fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
   if (route.kind === 'raw') fs.copyFileSync(rawPath, stagedPath, fs.constants.COPYFILE_EXCL);
   else fs.writeFileSync(stagedPath, payload, { flag: 'wx' });
   sha256 = await digest(stagedPath);
   if (route.kind === 'raw' && sha256 !== before) throw Error('RAW复制校验失败');
   bytes = fs.statSync(stagedPath).size;
  }

  if(inPlace){
   pcPath=route.kind==='raw'?rawPath:path.join(path.dirname(rawPath),name);
   if(route.kind==='raw'){
    sha256=before;
    bytes=fs.statSync(rawPath).size;
   }else{
    pendingSidecar={pcPath,payload};
    sha256=crypto.createHash('sha256').update(payload).digest('hex');
    bytes=payload.length;
   }
  }else if (route.pc) {
   pcPath = path.join(pc, name);
   fs.mkdirSync(path.dirname(pcPath), { recursive: true });
   const expected=stagedPath?sha256:route.kind==='raw'?before:crypto.createHash('sha256').update(payload).digest('hex');
   const expectedBytes=stagedPath?bytes:route.kind==='raw'?fs.statSync(rawPath).size:payload.length;
   const outputIntent=tx.plan(pcPath,expected,expectedBytes);
   if (stagedPath) {
    fs.copyFileSync(stagedPath, pcPath, fs.constants.COPYFILE_EXCL);
    if (await digest(pcPath) !== sha256) throw Error('电脑成品复制校验失败');
   } else {
    if (route.kind === 'raw') fs.copyFileSync(rawPath, pcPath, fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(pcPath, payload, { flag: 'wx' });
    sha256 = await digest(pcPath);
    if (route.kind === 'raw' && sha256 !== before) throw Error('RAW复制校验失败');
    bytes = fs.statSync(pcPath).size;
   }
   if(sha256!==expected||bytes!==expectedBytes)throw Error('电脑成品字节或摘要不一致');
   tx.published(outputIntent);
  }

  artifacts.push({
   id: crypto.randomUUID(),
   kind: route.kind,
   name,
   sha256,
   bytes,
   path: stagedPath || pcPath,
   pcPath,
   ...(inPlace?{inPlaceRaw:route.kind==='raw',inPlaceSidecar:route.kind==='nksc'}:{}),
   phone: route.phone
  });
 }

 const sourceUnchanged=initialStat?(()=>{
  const current=sourceStat();
  return current.isFile()&&!current.isSymbolicLink()&&['size','mtimeNs','ctimeNs','ino','dev'].every(key=>current[key]===initialStat[key]);
 })():await digest(rawPath)===before;
 if(!sourceUnchanged||await digest(np3Path)!==profile.sha256)throw Error('导出期间输入发生改变');
 const manifest = {
  id,
  batchFolderName: batchName || (pc ? path.basename(pc) : null),
  created: new Date().toISOString(),
  source: { name: base, sha256: before },
  np3: {
   name: path.basename(np3Path),
   sha256: profile.sha256,
   renderMode: profile.renderMode,
   hasUdc: profile.hasUdc,
   udcSha256: profile.udc?.sha256 || null,
   control1400: profile.control1400,
   fields: profile.fields,
   ...(profile.presetType==='cube'?{presetType:'cube',size:profile.size,interpolation:'tetrahedral',domainMin:profile.domainMin,domainMax:profile.domainMax}:{values:rendered.parameters})
  },
  sdkVersion: rendered.sdkVersion,
  width: finalWidth,
  height: finalHeight,
  orientation: 1,
  bitDepth: plan.outputs.some(x => x.kind === 'tiff16') ? 16 : 8,
  useFastLut: !!useFastLut,
  jpegQualityPreset,
  jpegSubsampling:findWicEncoder()?jpegOptions(jpegQualityPreset,jpegQuality).subsampling:'420-fallback',
  jpegQuality: plan.outputs.some(x => x.kind === 'jpg') ? jpegOptions(jpegQualityPreset,jpegQuality).quality : null,
  icc: { name: 'NKsRGB.icm', sha256: await digest(iccPath) },
  nksc: { structure: 'NX Studio 1.11 PictureControl/Export/Custom', nxStudioReadback: '未验证' },
  routing: plan,
  artifacts,
  elapsedMs: rendered.elapsedMs
 };

 const metadataDir=path.join(managedRoot,id);
 const manifestPath=path.join(metadataDir,'export-manifest.json');
 const result={...manifest,sourcePath:rawPath,folder:pc||cache||metadataDir,pcFolder:pc,cacheFolder:cache,manifest:manifestPath};
 const sideIntent=pendingSidecar?tx.plan(pendingSidecar.pcPath,crypto.createHash('sha256').update(pendingSidecar.payload).digest('hex'),pendingSidecar.payload.length):null;
 prepareReceipt(tx,result);
 if(pendingSidecar){publishNewSidecar(pendingSidecar.pcPath,pendingSidecar.payload,rawPath);tx.published(sideIntent);}
 await completeReceipt(tx);
 return result;
 }catch(error){
  if(!tx.prior&&tx.doc.state==='published_pending_receipt')try{return await completeReceipt(tx);}catch(repair){throw partialError(Error(errorText(error)+'；一次仅补回执仍未完成：'+errorText(repair)),tx);}
  throw partialError(error,tx);
 }
}

module.exports = {
 isSafeLocalOutputPath,
 JPEG_PRESETS, jpegOptions, effectiveOrientation, remainingSdkOrientation, wicEncode, findWicEncoder,
 maybeApplyUdc,
 VALID_FORMATS,
 planRouting,
 rgb16ToBitmap,
 orientRgb16,
 encodeTiff16,
 embedMetadata,
 makeNksc,
 makeBatchFolderName,
 recipeFolderSuffix,
 readCamera,
 cameraMetadata,
 encodeRendered,
 encodeRenderedTiff16,
 assertNewSidecarPath,
 publishNewSidecar,
 itemJournal,itemReceiptPath,atomicJournal,writeReceiptOnce,errorText,prepareReceipt,completeReceipt,partialError,withExportRun,receiptGroupKey,
 exportRendered
};
