const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { atomic, read, digest } = require('./core.cjs');
const { readPreset, encodeParameters, applyCubeLut16, cubeFormats } = require('./np3.cjs');
const { RenderCache } = require('./render-cache.cjs');

// T038 已核验的官方 1.47.0.3000 原件；不信任导入目录中自行填写的清单。
const trusted = {
 'NkImgSDK.dll': 'f181e9b1bae7d1fa591022f2cd4f94e0a43c04bd89a21995506053419cc30495',
 'Elm.dll': '0ea8672c96bcffc32a13b4aab9b80060110759abdc5cb33bed01a0e148ebf72f',
 'Elm.nlf': 'b639d8b2a3175aaad1daee802d492ffe7d522890a68810f21b64d5e7e76fbf20',
 'tbb.dll': '003a4e4da728b5daaff9556a615d2c14994ae4b8285a143d6efd06d2026d5d31',
 'tbbmalloc.dll': 'c8dfb217f241cc0325b742d7a5bbe799178cc452faed37fa03297ff711990be9',
 'RCSigProc.dll': 'ab99fbd4305157be714fe0a5a04445231d7e3e67a35a24e29b84cc8666d5b189',
 'prm.bin': 'cf86b6370c0abfa393bf617824df0bedfe6adc9b7e04034fda984401f3f0b986',
 'sdk-worker.exe': '3055fa2803e7be511aad444b3114192ec1166d6f50192a92ccccc6e7ae45bc7e'
};
const trustedProfiles = '380bbd887b86a7ea96f066b1da230e5fa6accfb155abcf18f1ee976156125ca2';

function regular(file) {
 const s = fs.lstatSync(file);
 if (!s.isFile() || s.isSymbolicLink()) throw Error('非普通文件：' + path.basename(file));
 return s;
}

// 只在隔离的 Worker 输出上逐块处理，缓存保存已套色的 RGB16，编码时不再重复套色。
async function transformCubePixels(rgb,profile){
 const handle=await fs.promises.open(rgb,'r+');
 try{
  const block=Buffer.allocUnsafe(6*65536),size=(await handle.stat()).size;
  if(size%6)throw Error('RGB16 像素长度异常');
  for(let offset=0;offset<size;offset+=block.length){
   const length=Math.min(block.length,size-offset);
   const {bytesRead}=await handle.read(block,0,length,offset);
   if(bytesRead!==length)throw Error('RGB16 读取不完整');
   const transformed=applyCubeLut16(block.subarray(0,length),profile);
   const {bytesWritten}=await handle.write(transformed,0,length,offset);
   if(bytesWritten!==length)throw Error('LUT 写入不完整');
  }
 }finally{await handle.close();}
}
function runWorker(exe, args, cwd, timeoutMs) {
 return new Promise((resolve, reject) => {const child=execFile(exe, args, {
  cwd,
  windowsHide: true,
  timeout: timeoutMs,
  killSignal: 'SIGKILL',
  maxBuffer: 256 * 1024,
  env: { ...process.env, TEMP: cwd, TMP: cwd }
 }, (error, stdout, stderr) => {
  if (error) {
   const reason = error.killed ? 'SDK进程超时或输出超限' : ('SDK进程失败 ' + (error.code ?? ''));
   const failure = Error(reason + '：' + String(stderr || stdout).slice(-1800));
   failure.code = error.code;
   reject(failure);
  } else {
   resolve({ stdout, stderr });
  }
 });
 if(child.pid)try{os.setPriority(child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL);}catch{}
 });
}

const gradedCache=new Map();
function gradedHistogram(buffer){
 const key=crypto.createHash('sha256').update(buffer).digest('hex');
 if(gradedCache.has(key))return gradedCache.get(key);
 try{
  const image=require('electron').nativeImage.createFromBuffer(buffer);
  if(image.isEmpty())return null;
  const small=image.resize({width:400}),{width,height}=small.getSize();
  const value={available:true,...require('./imports.cjs').computeHistogramFromBgra(small.toBitmap(),width,height)};
  if(gradedCache.size>=64)gradedCache.delete(gradedCache.keys().next().value);gradedCache.set(key,value);return value;
 }catch{return null;}
}
function validatePixels(meta, bytes) {
 if (!meta || !Number.isSafeInteger(meta.width) || !Number.isSafeInteger(meta.height) || meta.width <= 0 || meta.height <= 0 || meta.bytes_per_component !== 2 || !Number.isInteger(meta.orientation) || meta.orientation < 1 || meta.orientation > 8) {
  throw Error('SDK输出元信息无效或不是16bit RGB');
 }
 const expected = meta.width * meta.height * 6;
 if (!Number.isSafeInteger(expected) || expected > 1024 ** 3 || meta.bytes_returned !== expected || bytes !== expected) {
  throw Error('SDK像素长度与全尺寸16bit RGB不符');
 }
 return meta;
}

const CONCURRENCY_MODES = ['auto', 1, 2, 3, 4, 6];

function recommendSdkConcurrency({ totalMemBytes = os.totalmem(), cpuCount = os.cpus().length } = {}) {
 const cpus = Number.isFinite(cpuCount) ? Math.max(1, Math.floor(cpuCount)) : 1;
 const memory = Number.isFinite(totalMemBytes) ? Math.max(0, totalMemBytes) / 1024 ** 3 : 0;
 const memoryCap = memory >= 96 ? 6 : memory >= 48 ? 4 : memory >= 24 ? 3 : memory >= 12 ? 2 : 1;
 const cpuCap = Math.max(1, Math.floor(cpus / 2));
 const maxAllowed = Math.min(6, memoryCap, cpuCap);
 return {
  recommended: maxAllowed, maxAllowed, totalMemGb: Math.round(memory * 10) / 10, cpuCount: cpus,
  reason: '内存允许 '+memoryCap+' 路，逻辑核允许 '+Math.min(cpuCap,6)+' 路'
 };
}

class ExportSlots {
 constructor(limit) {
  this.limit = limit;
  this.active = 0;
  this.waiters = [];
 }
 acquire() {
  return new Promise(resolve => {
   this.waiters.push(resolve);
   this.drain();
  });
 }
 drain() {
  while (this.active < this.limit() && this.waiters.length) {
   this.active++;
   this.waiters.shift()(() => {
    this.active--;
    this.drain();
   });
  }
 }
}

class SdkManager {
 constructor(root, cacheOptions = {}) {
  this.root = path.resolve(root);
  fs.mkdirSync(this.root, { recursive: true });
  const old = read(path.join(this.root, 'sdk.json'), {});
  this.bundledRuntime = null;
  this.config = { folder: old.folder || null, status: 'unverified', version: null };
  this.localRawReady = false;
  this.activeWorkerCount = 0;
  this.activePreviewWorkers = 0;
  this.activeExportCount = 0;
  this.exclusiveBusy = false;
  this.activePromises = new Set();
  this.manifestLocks = new Map();
  this.configLocks = new Map();
  this.desktopExportActive = false;
  this.forceExportBusy = false;
  this.hardware = recommendSdkConcurrency(cacheOptions.hardware);
  this.concurrencyMode = 1;
  this.maxWorkers = 1;
  this.pipelineSlots = new ExportSlots(() => this.effectiveConcurrency() === 1 ? 1 : this.effectiveConcurrency() + 1);
  this.encodingSlots = new ExportSlots(() => Math.min(2, this.effectiveConcurrency()));
  this.previewCache = new Map();
  this.inFlightRenders = new Map();
  this.inFlightPreviews = new Map();
  this.priorityWaiters = [];
  this.normalWaiters = [];
  this.renderCache = cacheOptions.renderCache || new RenderCache(cacheOptions.cacheDir || path.join(this.root, 'render-cache'), {
   highWaterMiB: cacheOptions.highWaterMiB ?? 2048,
   lowWaterMiB: cacheOptions.lowWaterMiB ?? 1536,
   highWaterBytes: cacheOptions.highWaterBytes,
   lowWaterBytes: cacheOptions.lowWaterBytes,
   requireEDrive: false
  });
  if (cacheOptions.maxWorkers !== undefined) this.setConcurrency(cacheOptions.maxWorkers);
 }

 configureRenderCache(opts = {}) {
  return this.renderCache.configure(opts);
 }

 renderCacheStats() {
  return this.renderCache.stats();
 }

 clearRenderCache() {
  return this.renderCache.clearUnleased();
 }

 get busy() {
  return Boolean(this.exclusiveBusy || this.activeWorkerCount);
 }

 get exportBusy() { return this.forceExportBusy || this.activeExportCount > 0; }

 set exportBusy(value) { this.forceExportBusy = Boolean(value); }

 async withLock(locks, key, operation) {
  const previous = locks.get(key);
  let unlock;
  const current = new Promise(resolve => { unlock = resolve; });
  locks.set(key, current);
  try {
   if (previous) await previous;
   return await operation();
  } finally {
   unlock();
   if (locks.get(key) === current) locks.delete(key);
  }
 }

 track(task) {
  this.activePromises.add(task);
  const release = () => this.activePromises.delete(task);
  task.then(release, release);
  return task;
 }

 effectiveConcurrency() {
  return this.maxWorkers ?? 1;
 }

 setConcurrency(mode) {
  if (!CONCURRENCY_MODES.includes(mode)) throw Error('SDK 并行档位无效');
  this.concurrencyMode = mode;
  this.maxWorkers = mode === 'auto' ? this.hardware.recommended : Math.min(mode, this.hardware.maxAllowed);
  this.dispatchWorkers();
  this.pipelineSlots.drain();
  this.encodingSlots.drain();
  return this.effectiveConcurrency();
 }

 acquireWorkerTurn(priority = false, request = null) {
  return new Promise(resolve => {
   let isPreview = Boolean(priority);
   const grant = () => {
    if (isPreview) this.activePreviewWorkers = (this.activePreviewWorkers || 0) + 1;
    if (request) request.promote = null;
    resolve(() => {
     if (isPreview) this.activePreviewWorkers--;
     this.activeWorkerCount--;
     this.dispatchWorkers();
    });
   };
   (priority ? this.priorityWaiters : this.normalWaiters).push(grant);
   if (request && !priority) request.promote = () => {
    const index = this.normalWaiters.indexOf(grant);
    if (index < 0) return;
    this.normalWaiters.splice(index, 1);
    isPreview = true;
    this.priorityWaiters.push(grant);
    this.dispatchWorkers();
   };
   this.dispatchWorkers();
  });
 }

 dispatchWorkers() {
  while (!this.exclusiveBusy && (this.activeWorkerCount || 0) < this.effectiveConcurrency()) {
   const preview = (this.activePreviewWorkers || 0) < 1 && this.priorityWaiters.shift();
   const next = preview || this.normalWaiters.shift();
   if (!next) break;
   this.activeWorkerCount = (this.activeWorkerCount || 0) + 1;
   next();
  }
 }

 beginExclusive() {
  if (this.busy || this.exportBusy || this.activeExportCount) throw Error('SDK正在使用，请等待当前验证完成');
  this.exclusiveBusy = true;
 }

 finishExclusive() {
  this.exclusiveBusy = false;
  this.dispatchWorkers();
 }

 state() {
  return {
   ...this.config,
   busy: this.busy,
   activeWorkers: this.activeWorkerCount,
   ...this.hardware,
   recommendedConcurrency: this.hardware.recommended,
   effectiveConcurrency: this.effectiveConcurrency(),
   localRawReady: this.localRawReady,
   renderReady: false,
   message: this.busy
    ? '官方 SDK 正在处理，请稍候…'
    : this.localRawReady
     ? '官方 SDK 已就绪（支持 44 参数、Quick Sharp 与 16-bit 曲线）'
     : this.config.folder
      ? '已加载官方 SDK 运行库，首次预览或显影时自动启用'
      : '未加载 SDK 运行库，请在「日志与设置」中选择 SDK 文件夹'
  };
 }

 inspect(folder) {
  const root = path.resolve(folder);
  const candidates = ['Bin/x64/Release/NkImgSDK.dll', 'Library/win/Bin/x64/Release/NkImgSDK.dll', 'Image SDK/Library/win/Bin/x64/Release/NkImgSDK.dll'];
  const dll = candidates.map(p => path.join(root, p)).find(p => fs.existsSync(p));
  if (!dll) throw Error('未找到完整官方Windows x64 SDK结构');
  const win = path.resolve(path.dirname(dll), '../../..');
  for (const name of Object.keys(trusted)) regular(path.join(path.dirname(dll), name));
  const profiles = path.join(win, 'Profiles');
  if (!fs.statSync(profiles).isDirectory()) throw Error('缺少Profiles');
  for (const dir of [win, path.join(win, 'Bin'), path.join(win, 'Bin/x64'), path.dirname(dll), profiles]) {
   if (fs.lstatSync(dir).isSymbolicLink()) throw Error('SDK运行目录不允许链接');
  }
  return { folder: win, status: 'staged-unverified', version: '1.47.0.3000' };
 }

 async verifyRuntime(folder) {
  const result = this.inspect(folder), bin = path.join(result.folder, 'Bin/x64/Release');
  for (const [name, sha] of Object.entries(trusted)) {
   if (await digest(path.join(bin, name)) !== sha) throw Error('SDK运行文件未经验证或已改变：' + name);
  }
  const profiles = path.join(result.folder, 'Profiles'), rows = [];
  for (const name of fs.readdirSync(profiles).sort()) {
   regular(path.join(profiles, name));
   rows.push([name, await digest(path.join(profiles, name))]);
  }
  if (crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== trustedProfiles) {
   throw Error('SDK Profiles未经验证或已改变');
  }
  return result;
 }

 stage(folder) {
  return this.track(this.stageRuntime(folder));
 }

 async stageRuntime(folder) {
  this.beginExclusive();
  this.exportReady = false;
  this.localRawReady = false;
  try {
   const verified = await this.verifyRuntime(folder);
   await this.commitConfig(() => verified);
  } catch (e) {
   this.config = { status: 'failed', version: null };
   throw e;
  } finally {
   this.finishExclusive();
  }
  return this.state();
 }

 async waitIdle() {
  while (this.activePromises.size) await Promise.allSettled([...this.activePromises]);
 }

 async healthCheck(rawPath) {
  return this.render({ rawPath }, true);
 }

 render(job, health = false, options = {}) {
  return this.track(this.renderWorker(job, health, options));
 }

 async renderWorker(job, health, options) {
  if (health && (this.busy || this.exportBusy || this.activeExportCount)) throw Error('SDK正在使用，请等待当前验证完成');
  if (!this.config.folder || (!health && !this.localRawReady)) throw Error('SDK G0未通过：请先执行本机RAW显影验证');
  if (!job || typeof job.rawPath !== 'string' || !path.isAbsolute(job.rawPath) || !/^\.(nef|nrw)$/i.test(path.extname(job.rawPath))) {
   throw Error('请选择本地NEF/NRW原片');
  }
  if (Object.keys(job).some(k => !['rawPath', 'rawSha256', 'np3Path', 'np3Sha256'].includes(k))) {
   throw Error('NP3仅接受本地np3Path，成品输出参数尚未开放');
  }
  if (job.np3Path !== undefined && (health || typeof job.np3Path !== 'string' || !path.isAbsolute(job.np3Path) || !/^\.(np3|cube)$/i.test(path.extname(job.np3Path)))) {
   throw Error('NP3须为本地绝对路径，健康检查仅使用默认RAW');
  }
  if (job.np3Sha256 && !job.np3Path) throw Error('NP3摘要缺少对应原件');
  if (!/^[eE]:[\\/]/.test(this.root)) throw Error('SDK验证输出必须位于E盘');
  const raw = path.resolve(job.rawPath), size = regular(raw).size;
  if (!size || size > 2 * 1024 ** 3) throw Error('RAW大小超出验证范围');

  if (health) this.beginExclusive();
  const releaseTurn = health ? () => this.finishExclusive() : await this.acquireWorkerTurn(Boolean(options.priority), options);
  if (health) this.localRawReady = false;
  let folder;
  try {
    if (!health && !this.localRawReady) throw Error('SDK G0未通过：请先执行本机RAW显影验证');
    let runtime;
    try{runtime=await this.verifyRuntime(this.config.folder);}
    catch(error){error.runtimeInvalid=true;throw error;}
    const inputSha256 = await digest(raw);
    if (job.rawSha256 && job.rawSha256 !== inputSha256) throw Error('RAW摘要与任务不符');
    const profile = job.np3Path ? readPreset(job.np3Path) : null;
    const cube=profile?.presetType==='cube';
    if (profile && job.np3Sha256 && job.np3Sha256 !== profile.sha256) throw Error('NP3摘要与任务不符');

    folder = path.join(this.root, 'validation', crypto.randomUUID());
    fs.mkdirSync(folder, { recursive: true });
    const prefix = path.join(folder, 'image'), started = Date.now();
    let parameterFile, parameterSha256;
    if (profile && !cube) {
     parameterFile = path.join(folder, 'preset.params');
     fs.writeFileSync(parameterFile, encodeParameters(profile), { flag: 'wx', mode: 0o600 });
     parameterSha256 = await digest(parameterFile);
     const presetSummary = { ...profile, udc: profile.udc ? { ...profile.udc, lut257: undefined } : null };
     atomic(path.join(folder, 'preset.json'), presetSummary);
    }

    const execute = () => this.run(path.join(runtime.folder, 'Bin/x64/Release/sdk-worker.exe'), [runtime.folder, raw, prefix, parameterFile || 'default'], folder, 120000);
    let run;
    try { run = await execute(); }
    catch (error) {
     if (!/OpenSession|SDK进程失败 5\b/.test(error.message)) throw error;
     await new Promise(resolve => setTimeout(resolve, 250));
     run = await execute();
    }
    fs.writeFileSync(path.join(folder, 'worker.log'), run.stdout + '\n' + run.stderr);
    const rgb = prefix + '.rgb', metaFile = prefix + '.json';
    regular(metaFile);
    const meta = validatePixels(read(metaFile, null), regular(rgb).size);
    if (!run.stdout.includes(profile && !cube ? 'NP3_OUTPUT_SUCCESS' : 'DEFAULT_OUTPUT_SUCCESS')) throw Error('SDK缺少实际输出完成标记');

    if(cube){
     if(await digest(job.np3Path)!==profile.sha256)throw Error('显影期间 LUT 文件发生改变');
     await transformCubePixels(rgb,profile);
    }else if (profile) {
     if (meta.picture_control !== 32 || meta.raw_quality !== 1 || meta.parameter_count !== 44 || meta.flags_verified !== true || !Number.isFinite(meta.max_difference) || meta.max_difference < 0 || meta.max_difference > 0.00001 || !Array.isArray(meta.parameters) || meta.parameters.length !== 44 || meta.parameters.some((v, i) => !Number.isFinite(v) || Math.abs(v - profile.values[i]) > 0.00001)) {
      throw Error('NP3全部44参数或控制标志回读不符');
     }
     if (await digest(job.np3Path) !== profile.sha256) throw Error('验证期间NP3发生改变');
     if (await digest(parameterFile) !== parameterSha256) throw Error('验证期间受管参数发生改变');
    }
    if (await digest(raw) !== inputSha256) throw Error('验证期间RAW发生改变');

    const { remainingSdkOrientation, readCamera } = require('./exporter.cjs');
    const result = {
     ...meta,
     sdkOrientation: meta.orientation,
     orientation: remainingSdkOrientation(meta.orientation, readCamera(raw).orientation),
     orientationNormalized: true,
     inputSha256,
     pixelSha256: await digest(rgb),
     elapsedMs: Date.now() - started,
     folder,
     pixels: rgb,
     sdkVersion: runtime.version,
     encoding: 'RGB16-native-internal',
     developColorMode: 'AppliedInCamera',
     colorMode: cube?'AppliedInCamera + 16-bit LUT':profile ? 'Latest/FlexibleColor' : 'AppliedInCamera',
     icc: profile ? 'NKsRGB.icm' : '未完成输出ICC验收',
     np3Applied: !!profile&&!cube,
     ...(profile ? {
      np3Sha256: profile.sha256,
      parameterSha256,
      contract: profile.contract,
      profileLabel: profile.label,
      hasUdc: !!profile.hasUdc,
      renderMode: profile.renderMode,
      control1400: profile.control1400,
      udcSha256: profile.udc?.sha256 || null
     } : {})
    };
    atomic(path.join(folder, 'validation.json'), result);
    await this.commitConfig(() => {
     if (!health && !this.localRawReady) return null;
     return { ...runtime, status: profile && !cube ? 'np3-validated' : 'raw-validated', lastValidation: { ...meta, inputSha256, pixelSha256: result.pixelSha256, elapsedMs: result.elapsedMs, np3Sha256: profile?.sha256 || null, hasUdc: !!profile?.hasUdc, renderMode: profile?.renderMode || 'default', udcSha256: profile?.udc?.sha256 || null } };
    }, true);
    if (!health && profile && !options.skipCachePersist) {
     const cKey = this.renderCache.makeKey(inputSha256, profile.sha256, runtime.version);
     try {
      const stored=await this.renderCache.putRgb16(cKey,result,rgb);
      if(options.sharedFlight&&stored&&this.renderCache.leases.has(cKey)&&fs.existsSync(stored.pixels)){
       await fs.promises.rm(folder,{recursive:true,force:true}).catch(()=>{});
       return {...result,pixels:stored.pixels,folder:stored.folder,udcLut257:profile.udc?.lut257||null};
      }
     } catch (_) {}
    }
    return { ...result, udcLut257: profile?.udc?.lut257 || null };
   } catch (e) {
    if (health || e.runtimeInvalid || /SDK进程失败 [34]\b|LoadLibrary/.test(e.message)) {
     this.localRawReady = false;
     this.config = { ...this.config, status: 'failed' };
    }
    if (folder) {
     try { atomic(path.join(folder, 'failure.json'), { error: e.message }); } catch (_) {}
    }
    throw e;
   } finally {
    releaseTurn();
   }
 }

 setBundledRuntime(folder) {
  this.bundledRuntime = folder || null;
  if (!this.bundledRuntime) return this.config.folder;
  const cur = this.config.folder;
  const isPortableMarker = cur === 'app:SdkRuntime';
  const isStalePortable = typeof cur === 'string' &&
   /NikonFlow-FlexibleColor-[^\\/]+[\\/]SdkRuntime[\\/]?$/i.test(cur) &&
   path.resolve(cur).toLowerCase() !== path.resolve(this.bundledRuntime).toLowerCase();
  if (isPortableMarker || isStalePortable) {
   this.config = { ...this.config, folder: this.bundledRuntime };
  }
  return this.config.folder;
 }

 commitConfig(update, markReady = false) {
  const file = path.join(this.root,'sdk.json');
  return this.withLock(this.configLocks,file,()=>{
   const next = update(this.config);
   if (!next) return;
   const disk = (this.bundledRuntime && next.folder && path.isAbsolute(next.folder) &&
    path.resolve(next.folder).toLowerCase() === path.resolve(this.bundledRuntime).toLowerCase())
    ? { ...next, folder: 'app:SdkRuntime' }
    : next;
   atomic(file,disk);
   this.config = next;
   if (markReady) this.localRawReady = true;
  });
 }

 run(...args) {
  return runWorker(...args);
 }

 cacheKey(rawSha256, np3Sha256) {
  return `${rawSha256}:${np3Sha256}:${this.config?.version||"1.47.0.3000"}`;
 }

 rememberPreview(key, entry) {
  this.previewCache.delete(key);
  this.previewCache.set(key, entry);
  while (this.previewCache.size > 6) {
   this.previewCache.delete(this.previewCache.keys().next().value);
  }
 }

 async renderWithSharedFlight(rawPath, np3Path, profile, { priority = false } = {}) {
  const rawSha = await digest(path.resolve(rawPath));
  const flightKey = this.cacheKey(rawSha, profile.sha256);
  const existing = this.inFlightRenders.get(flightKey);
  if(existing){
   if(priority){existing.options.priority=true;existing.options.promote?.();}
   return existing.promise;
  }
  const options={priority,sharedFlight:true};
  const promise = this.render({ rawPath, np3Path }, false, options);
  const flight={promise,options};
  this.inFlightRenders.set(flightKey,flight);
  try {
   return await promise;
  } finally {
   if (this.inFlightRenders.get(flightKey) === flight) this.inFlightRenders.delete(flightKey);
  }
 }

 async reusableRendered(rawPath, profile, remember = true) {
  const rawSha = await digest(path.resolve(rawPath));
  const key = this.cacheKey(rawSha, profile.sha256);
  const cached = this.previewCache.get(key);
  if (cached?.rendered?.pixels && fs.existsSync(cached.rendered.pixels)) {
   if (cached.rendered.inputSha256 === rawSha && cached.rendered.np3Sha256 === profile.sha256 && await digest(cached.rendered.pixels) === cached.rendered.pixelSha256) {
    this.previewCache.delete(key);
    this.previewCache.set(key, cached);
    return cached;
   }
  }
  const sdkVersion = this.config?.version || '1.47.0.3000';
  const diskKey = this.renderCache.makeKey(rawSha, profile.sha256, sdkVersion);
  const restored = await this.renderCache.getRgb16(diskKey, rawSha, profile.sha256);
  if (restored) {
   const rendered = { ...restored, udcLut257: profile?.udc?.lut257 || null };
   const entry = { rendered, preview: null, previewFile: null, useFastLut: false };
   if(remember)this.rememberPreview(key, entry);
   return entry;
  }
  return null;
 }

 async renderPreview({ rawPath, np3Path, useFastLut = false, jpegQualityPreset = 'max_444', jpegQuality = 100 }, options = {}) {
  if (options.shouldSkip?.()) return { skipped: true };
  const profile = readPreset(np3Path);
  const rawSha = await digest(path.resolve(rawPath));
  const { encodeRendered, effectiveOrientation, readCamera } = require('./exporter.cjs');
  const camOrientation = readCamera(rawPath).orientation || 1;
  const sdkVersion = this.config?.version || '1.47.0.3000';
  const diskKey = this.renderCache.makeKey(rawSha, profile.sha256, sdkVersion);
  const encodeKey = this.renderCache.makeEncodeKey({
   useFastLut: !!useFastLut,
   preset: jpegQualityPreset,
   quality: jpegQuality,
   orientation: camOrientation,
   udcSha256: profile?.udc?.sha256 || null,
   iccTag: 'NKsRGB'
  });

  const releaseLease = this.renderCache.acquireLease(diskKey);
  try {
   const diskEncoded = await this.renderCache.getEncoded(diskKey, encodeKey);
   if (diskEncoded) {
    if (options.shouldSkip?.()) return { skipped: true };
    return {
     histogram:gradedHistogram(diskEncoded.buffer),url: 'data:image/jpeg;base64,' + diskEncoded.buffer.toString('base64'),
     source: diskEncoded.source || ((profile.presetType==='cube'?'官方 SDK + 16-bit LUT · ':profile.hasUdc ? 'SDK 参数 + 本地曲线 · ' : '官方 SDK 实显预览 · ') + profile.label),
     renderMode: diskEncoded.renderMode || profile.renderMode,
     hasUdc: !!diskEncoded.hasUdc,
     elapsedMs: diskEncoded.elapsedMs || 0,
     width: diskEncoded.width,
     height: diskEncoded.height,
     fromCache: true
    };
   }

   if (options.shouldSkip?.()) return { skipped: true };
   const flightPreviewKey = `${diskKey}:${encodeKey}`;
   let pendingPreview = this.inFlightPreviews.get(flightPreviewKey);
   if (!pendingPreview) {
    pendingPreview = (async () => {
     const cached = await this.reusableRendered(rawPath, profile);
     if(options.cacheOnly&&!cached)throw Error('缓存已失效');
     const rendered = cached?.rendered || await this.renderWithSharedFlight(rawPath, np3Path, profile, { priority: true });
     if (!this.config?.folder || !this.localRawReady) throw Error('SDK G0未通过：请先执行本机RAW显影验证');
     const jpeg = await encodeRendered(rendered, {
      rawPath,
      iccPath: path.join(this.config.folder, 'Profiles/NKsRGB.icm'),
      encodeBitmap: options.encodeBitmap,
      useFastLut,
      qualityPreset: jpegQualityPreset,
      quality: jpegQuality
     });
     const orientation = effectiveOrientation(rendered, { orientation: camOrientation }), swap = orientation >= 5;
     const preview = {
      histogram:gradedHistogram(jpeg),source: (profile.presetType==='cube'?'官方 SDK + 16-bit LUT · ':rendered.hasUdc ? 'SDK 参数 + 本地曲线 · ' : '官方 SDK 实显预览 · ') + rendered.profileLabel,
      renderMode: rendered.renderMode,
      hasUdc: !!rendered.hasUdc,
      elapsedMs: rendered.elapsedMs,
      width: swap ? rendered.height : rendered.width,
      height: swap ? rendered.width : rendered.height
     };
     await this.renderCache.putEncoded(diskKey, encodeKey, jpeg, {
      ...preview,
      rawSha256: rendered.inputSha256,
      np3Sha256: rendered.np3Sha256,
      sdkVersion: rendered.sdkVersion
     });
     this.rememberPreview(this.cacheKey(rendered.inputSha256, rendered.np3Sha256), { rendered, preview, previewFile: null, useFastLut: !!useFastLut });
     return {
      url: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      ...preview,
      fromCache: false
     };
    })();
    this.inFlightPreviews.set(flightPreviewKey, pendingPreview);
    pendingPreview.finally(() => {
     if (this.inFlightPreviews.get(flightPreviewKey) === pendingPreview) this.inFlightPreviews.delete(flightPreviewKey);
    }).catch(()=>{});
   }
   const result = await pendingPreview;
   if (options.shouldSkip?.()) return { skipped: true };
   return result;
  } finally {
   releaseLease();
  }
 }

 async runExportJob({ rawPaths, rawSourceDirs = [], linkedRawPaths = [], np3Path, sourceType = 'desktop', formats, routing, useFastLut = false, batchName = null, phoneGroupId = null, skipCacheForPcOnly = false, jpegQualityPreset = 'max_444', jpegQuality }, options = {}) {
  if (this.exclusiveBusy) throw Error('SDK正在使用，请等待当前验证完成');
  const desktop = sourceType === 'desktop';
  if (desktop) {
   while (this.desktopExportActive) await new Promise(resolve => setTimeout(resolve, 25));
   if (this.exclusiveBusy) throw Error('SDK正在使用，请等待当前验证完成');
   this.desktopExportActive = true;
   this.exportCanceled = false;
  }
  const canceled = () => desktop && Boolean(this.exportCanceled);
  this.activeExportCount++;
  try {
  if (!Array.isArray(rawPaths) || !rawPaths.length || rawPaths.length > 5000) throw Error('请选择1至5000张RAW');
  const profile = readPreset(np3Path);
  if(profile.presetType==='cube')formats=cubeFormats(formats);
  const { planRouting, exportRendered, makeBatchFolderName } = require('./exporter.cjs');
  const plan = planRouting({ sourceType, formats, routing });
  const needPc = plan.outputs.some(x => x.pc);
  const resolvedBatchName = batchName || (needPc ? makeBatchFolderName(plan.pcOutputDir) : makeBatchFolderName(null));
  const batchPcDir = needPc ? path.join(plan.pcOutputDir, resolvedBatchName) : null;
  const linkedPaths = new Set(linkedRawPaths);

  const entries = rawPaths.map((rawPath, index) => ({ rawPath, rawSourceDir: rawSourceDirs[index] || null, preCached: false }));
  let probeIndex = 0;
  const width = this.effectiveConcurrency();
  await Promise.all(Array.from({ length: Math.min(width, entries.length) }, async () => {
   while (!canceled() && probeIndex < entries.length) {
    const entry = entries[probeIndex++];
    const release = await this.pipelineSlots.acquire();
    try {
     if (!canceled()) entry.preCached = Boolean(await this.reusableRendered(entry.rawPath, profile, false));
    } catch (_) {
     entry.preCached = false;
    } finally {
     release();
    }
   }
  }));
  const orderedEntries = [...entries.filter(entry => entry.preCached), ...entries.filter(entry => !entry.preCached)];
  const results = [];
  let reusedCacheCount = 0;
  let cursor = 0;
  const failedItems = [];
  const runPhoto = async (entry, i) => {
    const currentRawPath = entry.rawPath;
    const currentHintDirs = entry.rawSourceDir ? [entry.rawSourceDir] : [];
    const fileName = path.basename(currentRawPath);
    const rawSha = await digest(path.resolve(currentRawPath));
    const sdkVersion = this.config?.version || '1.47.0.3000';
    const diskKey = this.renderCache.makeKey(rawSha, profile.sha256, sdkVersion);
    const releaseLease = this.renderCache.acquireLease(diskKey);
    try {
     const cached = await this.reusableRendered(currentRawPath, profile, false);
     options.onProgress?.({ index: i + 1, total: orderedEntries.length, stage: cached ? 'packaging' : 'rendering', completedCount: results.length, fileName, batchFolderName: resolvedBatchName, reusedCache: !!cached });
     let rendered;
     if (cached) {
      rendered = cached.rendered;
     } else {
      rendered = await this.renderWithSharedFlight(currentRawPath, np3Path, profile, { priority: false });
     }
     options.onProgress?.({ index: i + 1, total: orderedEntries.length, stage: 'packaging', completedCount: results.length, fileName, batchFolderName: resolvedBatchName, reusedCache: !!cached });
     const releaseEncoding = await this.encodingSlots.acquire();
     let result;
     try {
      const live = options.resolvePlan?.() || {};
      const photoFormats = profile.presetType==='cube'?cubeFormats(live.formats??formats):(live.formats ?? formats);
      const photoPlan = live.routing || live.formats
       ? planRouting({ sourceType, formats: photoFormats, routing: live.routing ?? routing }) : plan;
      const photoQualityPreset = live.jpegQualityPreset ?? jpegQualityPreset;
      const photoQuality = live.jpegQuality ?? jpegQuality;
      const photoPcDir = photoPlan.outputs.some(x => x.pc) ? path.join(photoPlan.pcOutputDir, resolvedBatchName) : null;
      result = await exportRendered({
      rendered,
      rawPath: currentRawPath,
      hintDirs: currentHintDirs,
      np3Path,
      plan: photoPlan,
      managedRoot: path.join(this.root, 'exports', phoneGroupId&&path.basename(resolvedBatchName)===resolvedBatchName&&resolvedBatchName.replace(/-$/,'').endsWith('_'+phoneGroupId)?resolvedBatchName:''),
      iccPath: path.join(this.config.folder, 'Profiles/NKsRGB.icm'),
      encodeBitmap: options.encodeBitmap,
      useFastLut,
      batchPcDir: photoPcDir,
      batchName: resolvedBatchName,
      skipCacheForPcOnly, inPlaceLinkedRaw: desktop && linkedPaths.has(currentRawPath), jpegQualityPreset: photoQualityPreset, jpegQuality: photoQuality
      });
     } finally {
      releaseEncoding();
     }
     if(phoneGroupId&&result.cacheFolder){
      const sourceName=path.basename(currentRawPath);
      const workRawPath=path.join(result.cacheFolder,'work-'+sourceName);
      await fs.promises.copyFile(currentRawPath,workRawPath,fs.constants.COPYFILE_EXCL);
      if(await digest(workRawPath)!==result.source.sha256){await fs.promises.unlink(workRawPath);throw Error('手机批次工作副本校验失败');}
      result.workRawPath=workRawPath;
      result.workRawBytes=(await fs.promises.stat(workRawPath)).size;
     }
     if (cached) reusedCacheCount++;
     results.push({ ...result, reusedPreviewCache: !!cached });
     options.onResult?.(result);
     options.onProgress?.({ index: i + 1, total: orderedEntries.length, stage: 'completed', completedCount: results.length, elapsedMs: result.elapsedMs, fileName, batchFolderName: resolvedBatchName, reusedCache: !!cached });
    } finally {
     releaseLease();
    }
   }
   const pipelineWidth = width === 1 ? 1 : width + 1;
   const runThrough = async limit => Promise.all(Array.from({ length: Math.min(pipelineWidth, limit - cursor) }, async () => {
    while (!canceled() && cursor < limit) {
     const release = await this.pipelineSlots.acquire();
     let entry;
     try {
      if (canceled() || cursor >= limit) return;
      const i = cursor++;
      entry = orderedEntries[i];
      await runPhoto(entry, i);
     } catch (err) {
      failedItems.push({fileName:path.basename(entry.rawPath),error:err.message});
     } finally {
      release();
     }
    }
   }));
   await runThrough(entries.filter(entry => entry.preCached).length);
   if (!canceled()) await runThrough(orderedEntries.length);
   const pcFolders = new Set(results.map(result => result.pcFolder).filter(Boolean));
   for (const manifestDir of pcFolders) {
    const folderResults = results.filter(result => result.pcFolder === manifestDir);
    const lockKey = fs.realpathSync(manifestDir).toLowerCase();
    await this.withLock(this.manifestLocks,lockKey,()=>{
     const manifestFile=path.join(manifestDir,'export-manifest.json');
     const previous=phoneGroupId||options.resolvePlan?read(manifestFile,{}):{};
     const previousItems=Array.isArray(previous.items)?previous.items:[];
     atomic(manifestFile, {
      batchFolderName: resolvedBatchName,
      created: new Date().toISOString(),
      np3: results[0].np3.name,
      formats: folderResults.at(-1).routing.formats,
      jpegQualityPreset: folderResults.at(-1).jpegQualityPreset,
      jpegQuality: folderResults.at(-1).jpegQuality,
      total: previousItems.length+folderResults.length,
      reusedCacheCount:(previous.reusedCacheCount||0)+folderResults.filter(result=>result.reusedPreviewCache).length,
      canceled: canceled(),
      items: [...previousItems,...folderResults.map(r => ({ id: r.id, formats: r.routing.formats, jpegQualityPreset: r.jpegQualityPreset, source: r.source, width: r.width, height: r.height, bitDepth: r.bitDepth, reusedPreviewCache: !!r.reusedPreviewCache, artifacts: r.artifacts.map(a => ({ id: a.id, kind: a.kind, name: a.name, sha256: a.sha256, bytes: a.bytes })) }))]
     });
    });
   }
   if (!results.length && failedItems.length && !desktop) throw Error(failedItems[0].error);
   return { results, failedItems, failedCount: failedItems.length, reusedCacheCount, canceled: canceled(), batchFolderName: resolvedBatchName, folder: results.find(result=>result.pcFolder)?.pcFolder || results[0]?.folder || batchPcDir };
  } finally {
   this.activeExportCount--;
   if (desktop) this.desktopExportActive = false;
  }
 }

 cancelExport() {
  this.exportCanceled = true;
  return { message: '当前照片完成后取消，后续照片不再处理' };
 }
}

module.exports = { gradedHistogram,SdkManager, validatePixels, runWorker, recommendSdkConcurrency, CONCURRENCY_MODES };
