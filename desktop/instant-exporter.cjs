'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { digest, safeName } = require('./core.cjs');
const { readPreset } = require('./np3.cjs');
const { buildExifSegment } = require('./exif-meta.cjs');
const {
  isSafeLocalOutputPath,
  jpegOptions,
  findWicEncoder,
  planRouting,
  encodeTiff16,
  makeNksc,
  makeBatchFolderName,
  readCamera,
  cameraMetadata,
  assertNewSidecarPath,
  publishNewSidecar, itemJournal, atomicJournal, errorText, prepareReceipt, completeReceipt, partialError,receiptGroupKey,
} = require('./exporter.cjs');

function wicEncode(bitmap, info, exe) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      [String(info.width), String(info.height), String(info.quality), String(info.subsampling)],
      { encoding: 'buffer', windowsHide: true, timeout: 120000, maxBuffer: 200 * 1024 ** 2 },
      (error, out) => (error ? reject(error) : resolve(out))
    );
    child.stdin.on('error', () => {});
    child.stdin.end(bitmap);
  });
}

function segment(marker, payload) {
  if (payload.length > 65533) throw Error('JPEG段过大');
  const head = Buffer.alloc(4);
  head[0] = 255;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function findDefaultSrgbIcc(sdkFolder) {
  const candidates = [];
  if (sdkFolder) candidates.push(path.join(sdkFolder, 'Profiles', 'NKsRGB.icm'));
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  candidates.push(path.join(sysRoot, 'System32', 'spool', 'drivers', 'color', 'sRGB Color Space Profile.icm'));
  candidates.push(path.join(sysRoot, 'System32', 'spool', 'drivers', 'color', 'sRGB.icc'));
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p);
        if (buf.length >= 128 && buf.toString('ascii', 36, 40) === 'acsp' && buf.toString('ascii', 16, 20) === 'RGB ') {
          return { path: p, name: path.basename(p), buffer: buf };
        }
      }
    } catch {}
  }
  return null;
}

function embedInstantMetadata(jpeg, iccBuf, camera = {}, dims = {}) {
  if (!Buffer.isBuffer(jpeg) || jpeg[0] !== 255 || jpeg[1] !== 216) throw Error('编码器未返回JPEG');
  const meta = cameraMetadata(camera);
  const parts = [jpeg.subarray(0, 2), buildExifSegment(meta, { ...dims, orientation: 1 })];
  if (Buffer.isBuffer(iccBuf) && iccBuf.length >= 128) {
    const size = 65519;
    const total = Math.ceil(iccBuf.length / size);
    if (total <= 255) {
      for (let i = 0; i < total; i++) {
        parts.push(segment(226, Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([i + 1, total]), iccBuf.subarray(i * size, (i + 1) * size)])));
      }
    }
  }
  parts.push(jpeg.subarray(2));
  return Buffer.concat(parts);
}

function applyCube3dBgra8(bgra, width, height, cubeParsed) {
  const t0 = performance.now();
  const n = cubeParsed.size;
  const data = cubeParsed.data;
  const n1 = n - 1;
  const n2 = n - 2;
  const strideG = n * 3;
  const strideB = n * n * 3;
  const dMin = cubeParsed.domainMin || [0, 0, 0];
  const dMax = cubeParsed.domainMax || [1, 1, 1];
  const invR = 1.0 / ((dMax[0] - dMin[0]) || 1.0);
  const invG = 1.0 / ((dMax[1] - dMin[1]) || 1.0);
  const invB = 1.0 / ((dMax[2] - dMin[2]) || 1.0);
  const out = Buffer.allocUnsafe(width * height * 4);
  const pxCount = width * height;

  for (let p = 0; p < pxCount; p++) {
    const off = p * 4;
    const r0 = Math.max(0, Math.min(1, ((bgra[off + 2] / 255.0) - dMin[0]) * invR));
    const g0 = Math.max(0, Math.min(1, ((bgra[off + 1] / 255.0) - dMin[1]) * invG));
    const b0 = Math.max(0, Math.min(1, ((bgra[off] / 255.0) - dMin[2]) * invB));

    const vr = r0 * n1;
    const vg = g0 * n1;
    const vb = b0 * n1;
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

    const rOut = (data[idx000] * w000 + data[idx001] * w001 + data[idx010] * w010 + data[idx011] * w011 + data[idx100] * w100 + data[idx101] * w101 + data[idx110] * w110 + data[idx111] * w111) * 255.0;
    const gOut = (data[idx000 + 1] * w000 + data[idx001 + 1] * w001 + data[idx010 + 1] * w010 + data[idx011 + 1] * w011 + data[idx100 + 1] * w100 + data[idx101 + 1] * w101 + data[idx110 + 1] * w110 + data[idx111 + 1] * w111) * 255.0;
    const bOut = (data[idx000 + 2] * w000 + data[idx001 + 2] * w001 + data[idx010 + 2] * w010 + data[idx011 + 2] * w011 + data[idx100 + 2] * w100 + data[idx101 + 2] * w101 + data[idx110 + 2] * w110 + data[idx111 + 2] * w111) * 255.0;

    out[off] = bOut <= 0 ? 0 : bOut >= 255 ? 255 : (bOut + 0.5) | 0;
    out[off + 1] = gOut <= 0 ? 0 : gOut >= 255 ? 255 : (gOut + 0.5) | 0;
    out[off + 2] = rOut <= 0 ? 0 : rOut >= 255 ? 255 : (rOut + 0.5) | 0;
    out[off + 3] = bgra[off + 3];
  }
  return { bgra: out, size: n, elapsedMs: Number((performance.now() - t0).toFixed(2)) };
}

function bgra8ToRgb16(bgra, width, height) {
  const out = Buffer.allocUnsafe(width * height * 6);
  const pxCount = width * height;
  for (let p = 0; p < pxCount; p++) {
    const s = p * 4;
    const d = p * 6;
    const r16 = bgra[s + 2] * 257;
    const g16 = bgra[s + 1] * 257;
    const b16 = bgra[s] * 257;
    out[d] = r16 & 255;
    out[d + 1] = r16 >> 8;
    out[d + 2] = g16 & 255;
    out[d + 3] = g16 >> 8;
    out[d + 4] = b16 & 255;
    out[d + 5] = b16 >> 8;
  }
  return out;
}

function cubeFormats(formats) {
  const map = { raw_nksc_jpg: 'jpg_only', raw_nksc_tiff16: 'tiff16_only', raw_nksc_jpg_tiff16: 'jpg_tiff16' };
  const next = map[formats] || formats;
  if (!['jpg_only', 'tiff16_only', 'jpg_tiff16'].includes(next)) {
    throw Error('3D LUT 仅支持导出 JPEG 或 16-bit TIFF，无法生成 NKSC');
  }
  return next;
}

async function runInstantExportJob(
  {
    items,
    np3Path,
    sourceType = 'desktop',
    formats,
    routing,
    batchName = null,
    skipCacheForPcOnly = false,
    jpegQualityPreset = 'max_444',
    jpegQuality,
    applyCam2nx = true,
    sdkFolder = null,
    appVersion = '5.0.0-preview.44',
  },
  deps = {}
) {
  const {
    sdkLut = null,
    z30Sdk = null,
    decodeFullBase,
    encodeBitmap,
    wicPath = findWicEncoder(),
    isCanceled = () => false,
    onProgress = null,
    onResult = null,
    managedRoot,
  } = deps;

  if (!Array.isArray(items) || !items.length || items.length > 5000) throw Error('请选择1至5000张RAW');
  if (typeof decodeFullBase !== 'function') throw Error('缺少即刻全分辨率底图解码器');
  const profile = readPreset(np3Path);
  const effectiveFormats = profile.presetType === 'cube' ? cubeFormats(formats) : formats;
  const plan = planRouting({ sourceType, formats: effectiveFormats, routing });
  const needPc = plan.outputs.some(x => x.pc);
  const resolvedBatchName = batchName || (needPc ? makeBatchFolderName(plan.pcOutputDir, new Date(), path.basename(np3Path)) : makeBatchFolderName(null));
  const batchPcDir = needPc ? path.join(plan.pcOutputDir, resolvedBatchName) : null;
  const needImage = plan.outputs.some(x => x.kind === 'jpg' || x.kind === 'tiff16');

  const lutEntry = profile.presetType === 'cube'
    ? null
    : (sdkLut?.lookupBySha256(profile.sha256, { preferHighestSize: true }) || null);
  if (needImage && profile.presetType !== 'cube' && !lutEntry && !z30Sdk) {
    throw Error('即刻引擎未命中该配方的同源 LUT 且白盒兜底不可用，请先在滤镜库导入对应 .cube 或切换至官方 SDK');
  }

  const iccInfo = findDefaultSrgbIcc(sdkFolder);
  const iccSha = iccInfo ? crypto.createHash('sha256').update(iccInfo.buffer).digest('hex') : null;
  const quality = jpegOptions(jpegQualityPreset, jpegQuality);

  const results = [];
  const failedItems = [], receiptWarnings=[], callbackJobs=[];
  const groupKey=receiptGroupKey();
  const notify=(cb,value)=>{const warn=e=>receiptWarnings.push({itemId:value.id||value.fileName||null,error:errorText(e)});try{const p=cb?.(value);if(p&&typeof p.then==='function')callbackJobs.push(Promise.resolve(p).catch(warn));}catch(e){warn(e);}};
  const finish=(value,i,fileName)=>{results.push(value);notify(onResult,value);notify(onProgress,{index:i+1,total:items.length,stage:'completed',completedCount:results.length,elapsedMs:value.elapsedMs,fileName,batchFolderName:resolvedBatchName,engine:'instant'});};

  for (let i = 0; i < items.length; i++) {
    if (isCanceled()) break;
    const rawItem = items[i];
    const rawPath = rawItem.file;
    const fileName = path.basename(rawPath);
    const hintDirs = rawItem.sourceDir ? [rawItem.sourceDir] : [];
    const inPlaceLinkedRaw = sourceType === 'desktop' && Boolean(rawItem.linked);

    const linkedLocalOnly = inPlaceLinkedRaw && !plan.outputs.some(x => x.kind === 'raw' && x.phone);
    let tx=null;
    try {
      notify(onProgress,{
        index: i + 1,
        total: items.length,
        stage: 'rendering',
        completedCount: results.length,
        fileName,
        batchFolderName: resolvedBatchName,
        engine: 'instant',
      });

      const sourceStat = () => fs.lstatSync(rawPath, { bigint: true });
      const initialStat = linkedLocalOnly ? sourceStat() : null;
      if (initialStat && (!initialStat.isFile() || initialStat.isSymbolicLink())) throw Error('原片路径无效');
      const before = await digest(rawPath);
      tx=itemJournal(managedRoot,rawPath,before,profile.sha256,['instant',plan,resolvedBatchName,jpegQualityPreset,jpegQuality,applyCam2nx,inPlaceLinkedRaw,lutEntry?.sha256||null,lutEntry?.size||null],{plan,batchPcDir,skipCacheForPcOnly,inPlaceLinkedRaw});
      if(tx.prior){const saved=await completeReceipt(tx);Object.defineProperty(saved,'receiptReplay',{value:true});finish(saved,i,fileName);continue;}
      if (inPlaceLinkedRaw && plan.outputs.some(x => x.pc && x.kind === 'nksc')) {
        assertNewSidecarPath(path.join(path.dirname(rawPath), 'NKSC_PARAM', safeName(fileName) + '.nksc'));
      }
      let pendingSidecar = null;

      let finalWidth = 0;
      let finalHeight = 0;
      let elapsedMs = 0;
      let jpeg = null;
      let tiff16 = null;
      let previewTier = profile.presetType === 'cube' ? 'cube' : (lutEntry ? 'sdk-lut' : 'whitebox');
      let lutSize = profile.presetType === 'cube' ? profile.size : (lutEntry ? lutEntry.size : 65);

      const camera = readCamera(rawPath, { hintDirs });
      if (needImage) {
        const base = await decodeFullBase(rawItem);
        if (isCanceled()) break;
        finalWidth = base.width;
        finalHeight = base.height;

        let renderedBgra;
        let renderedRgb16 = null;
        if (profile.presetType === 'cube') {
          const r = applyCube3dBgra8(base.bgra, base.width, base.height, profile);
          renderedBgra = r.bgra;
          elapsedMs = r.elapsedMs;
        } else if (lutEntry) {
          const r = sdkLut.renderBgra8(base.bgra, base.width, base.height, lutEntry);
          renderedBgra = r.bgra;
          elapsedMs = r.elapsedMs;
          if (plan.outputs.some(x => x.kind === 'tiff16') && typeof sdkLut.renderRgb16 === 'function') {
            renderedRgb16 = sdkLut.renderRgb16(base.bgra, base.width, base.height, lutEntry).rgb16;
          }
        } else {
          const r = z30Sdk.renderBgra8(base.bgra, base.width, base.height, np3Path, { applyCam2nx, mode: 'direct' });
          renderedBgra = r.bgra;
          elapsedMs = r.elapsedMs;
        }

        notify(onProgress,{
          index: i + 1,
          total: items.length,
          stage: 'packaging',
          completedCount: results.length,
          fileName,
          batchFolderName: resolvedBatchName,
          engine: 'instant',
        });

        if (plan.outputs.some(x => x.kind === 'jpg')) {
          const info = { width: finalWidth, height: finalHeight, ...quality };
          const rawJpeg = wicPath
            ? await wicEncode(renderedBgra, info, wicPath)
            : await encodeBitmap(renderedBgra, info);
          jpeg = embedInstantMetadata(rawJpeg, iccInfo?.buffer || null, { ...camera, orientation: 1 }, { width: finalWidth, height: finalHeight });
        }
        if (plan.outputs.some(x => x.kind === 'tiff16')) {
          if (!iccInfo?.buffer) throw Error('导出 16-bit TIFF 需要 sRGB ICC 配置文件');
          const rgb16 = renderedRgb16 || bgra8ToRgb16(renderedBgra, finalWidth, finalHeight);
          tiff16 = encodeTiff16(rgb16, finalWidth, finalHeight, iccInfo.buffer, { ...camera, orientation: 1 });
        }
      }

      // Cancellation boundary: do not start publication after cancellation. Once started, finish the current item's receipts.
      if(isCanceled()) break;
      const id = crypto.randomUUID();
      const baseName = safeName(path.basename(rawPath));
      const stem = path.parse(baseName).name;
      const needCache = !(skipCacheForPcOnly && plan.outputs.every(x => x.pc && !x.phone));
      const cache = needCache ? path.join(managedRoot, id) : null;
      if (cache) fs.mkdirSync(cache, { recursive: true });
      const pc = plan.outputs.some(x => x.pc && (!inPlaceLinkedRaw || !['raw', 'nksc'].includes(x.kind)))
        ? (batchPcDir || path.join(plan.pcOutputDir, 'NikonFlow-' + id))
        : null;
      if (pc && !isSafeLocalOutputPath(pc)) throw Error('目标输出目录不是安全的本地目录');
      if (pc) fs.mkdirSync(pc, { recursive: true });

      const artifacts = [];
      for (const route of plan.outputs) {
        const name = route.kind === 'jpg'
          ? stem + '.jpg'
          : route.kind === 'tiff16'
            ? stem + '.tif'
            : route.kind === 'raw'
              ? baseName
              : path.join('NKSC_PARAM', baseName + '.nksc');
        const payload = route.kind === 'jpg'
          ? jpeg
          : route.kind === 'tiff16'
            ? tiff16
            : route.kind === 'nksc'
              ? Buffer.from(makeNksc(fs.readFileSync(np3Path), appVersion), 'utf8')
              : null;

        let stagedPath = null;
        let pcPath = null;
        let sha256;
        let bytes;

        const inPlace = inPlaceLinkedRaw && route.pc && ['raw', 'nksc'].includes(route.kind);
        if (cache && (!inPlaceLinkedRaw || route.phone || !inPlace)) {
          stagedPath = path.join(cache, name);
          fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
          if (route.kind === 'raw') fs.copyFileSync(rawPath, stagedPath, fs.constants.COPYFILE_EXCL);
          else fs.writeFileSync(stagedPath, payload, { flag: 'wx' });
          sha256 = await digest(stagedPath);
          if (route.kind === 'raw' && sha256 !== before) throw Error('RAW复制校验失败');
          bytes = fs.statSync(stagedPath).size;
        }

        if (inPlace) {
          pcPath = route.kind === 'raw' ? rawPath : path.join(path.dirname(rawPath), name);
          if (route.kind === 'raw') {
            sha256 = before;
            bytes = fs.statSync(rawPath).size;
          } else {
            pendingSidecar = { pcPath, payload };
            sha256 = crypto.createHash('sha256').update(payload).digest('hex');
            bytes = payload.length;
          }
        } else if (route.pc) {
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
          ...(inPlace ? { inPlaceRaw: route.kind === 'raw', inPlaceSidecar: route.kind === 'nksc' } : {}),
          phone: route.phone,
        });
      }

      const sourceUnchanged = initialStat
        ? (() => {
            const cur = sourceStat();
            return cur.isFile() && !cur.isSymbolicLink() && ['size', 'mtimeNs', 'ctimeNs', 'ino', 'dev'].every(k => cur[k] === initialStat[k]);
          })()
        : (await digest(rawPath)) === before;
      if (!sourceUnchanged || (await digest(np3Path)) !== profile.sha256) throw Error('导出期间输入发生改变');

      const manifest = {
        id,
        engine: 'instant',
        previewTier,
        lutSize,
        lutOrigin: lutEntry ? lutEntry.origin : null,
        batchFolderName: resolvedBatchName,
        created: new Date().toISOString(),
        source: { name: baseName, sha256: before },
        np3: {
          name: path.basename(np3Path),
          sha256: profile.sha256,
          renderMode: `instant-${previewTier}`,
          hasUdc: Boolean(profile.hasUdc),
          udcSha256: profile.udc?.sha256 || null,
          fields: profile.fields || null,
        },
        sdkVersion: previewTier === 'sdk-lut' ? (sdkLut?.version || 'instant-sdklut') : (z30Sdk?.version || 'instant-whitebox'),
        width: finalWidth,
        height: finalHeight,
        orientation: 1,
        bitDepth: plan.outputs.some(x => x.kind === 'tiff16') ? 16 : 8,
        tiff16Source: plan.outputs.some(x => x.kind === 'tiff16') ? 'embedded-jpeg-8bit-interpolated' : null,
        imageSource: needImage ? 'embedded-jpeg-8bit' : null,
        sensorResolutionVerified: needImage ? false : null,
        jpegQualityPreset,
        jpegSubsampling: wicPath ? quality.subsampling : '420-fallback',
        jpegQuality: plan.outputs.some(x => x.kind === 'jpg') ? quality.quality : null,
        icc: iccInfo ? { name: iccInfo.name, sha256: iccSha } : null,
        routing: plan,
        artifacts,
        elapsedMs,
      };

      const metadataDir=path.join(managedRoot,id),manifestPath=path.join(metadataDir,'export-manifest.json');
      const result={...manifest,sourcePath:rawPath,folder:pc||cache||metadataDir,pcFolder:pc,cacheFolder:cache,manifest:manifestPath};
      const sideIntent=pendingSidecar?tx.plan(pendingSidecar.pcPath,crypto.createHash('sha256').update(pendingSidecar.payload).digest('hex'),pendingSidecar.payload.length):null;
      prepareReceipt(tx,result);
      if(pendingSidecar){publishNewSidecar(pendingSidecar.pcPath,pendingSidecar.payload,rawPath);tx.published(sideIntent);}
      await completeReceipt(tx);
      finish(result,i,fileName);
    } catch (err) {
      if(tx&&!tx.prior&&tx.doc.state==='published_pending_receipt')try{const repaired=await completeReceipt(tx);finish(repaired,i,fileName);continue;}catch(repair){err=Error(errorText(err)+'；一次仅补回执仍未完成：'+errorText(repair));}
      const issue=partialError(err,tx);
      // Keep visible files and uncertain cache evidence, including files potentially changed externally.
      failedItems.push({itemId:rawItem.id||null,fileName,sourcePath:rawPath,error:issue.message,receipt:issue.receipt||null,outputs:issue.outputs||[]});
    }
  }

  await Promise.all(callbackJobs);
  const pcFolders = new Set(results.map(r => r.pcFolder).filter(Boolean));
  if (batchPcDir && failedItems.length && fs.existsSync(batchPcDir)) pcFolders.add(batchPcDir);
  for (const manifestDir of pcFolders) {
    const folderResults = results.filter(r => r.pcFolder === manifestDir);
    const guard=path.join(manifestDir,'.nf-instant-manifest-v2.lock');
    let guardFd=null;
    try {
    guardFd=fs.openSync(guard,'wx');
    const manifestFile=path.join(manifestDir,'export-manifest.json');
    let prior=null;try{prior=JSON.parse(fs.readFileSync(manifestFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
    if(prior&&(!Array.isArray(prior.items)||prior.batchFolderName!==resolvedBatchName||prior.engine!=='instant'||prior.ledgerRevision!==2))throw Error('目标存在其他或未知格式的清单，不覆盖');
    const previous=(prior?.items||[]).filter(x=>!folderResults.some(r=>r.id===x.id));
    const previousGroups=prior?.groups||{};
    const groups={...previousGroups,[groupKey]:{requested:items.length,succeeded:results.length,failed:failedItems.length,unprocessed:Math.max(0,items.length-results.length-failedItems.length),failedItems:failedItems.map(x=>({itemId:x.itemId,fileName:x.fileName,error:'未完成，详见本机作业回执'}))}};
    const groupList=Object.values(groups);
    const groupCounts={
      requested:groupList.reduce((n,g)=>n+(Number(g?.requested)||0),0),
      succeeded:groupList.reduce((n,g)=>n+(Number(g?.succeeded)||0),0),
      failed:groupList.reduce((n,g)=>n+(Number(g?.failed)||0),0),
      unprocessed:groupList.reduce((n,g)=>n+Math.max(0,Number(g?.unprocessed)||0),0),
    };
    const lastResult=folderResults.at(-1);
    const fallbackPreviewTier=profile.presetType==='cube'?'cube':(lutEntry?'sdk-lut':'whitebox');
    const fallbackLutSize=profile.presetType==='cube'?profile.size:(lutEntry?lutEntry.size:65);
    atomicJournal(manifestFile, {
      ledgerRevision:2,
      engine: 'instant',
      previewTier: folderResults[0]?.previewTier || prior?.previewTier || fallbackPreviewTier,
      lutSize: folderResults[0]?.lutSize || prior?.lutSize || fallbackLutSize,
      batchFolderName: resolvedBatchName,
      created: new Date().toISOString(),
      np3: folderResults[0]?.np3?.name || prior?.np3 || path.basename(np3Path),
      formats: lastResult?.routing?.formats || prior?.formats || plan.formats,
      jpegQualityPreset: lastResult?.jpegQualityPreset || prior?.jpegQualityPreset || jpegQualityPreset,
      jpegQuality: lastResult?.jpegQuality ?? prior?.jpegQuality ?? (plan.outputs.some(x => x.kind === 'jpg') ? quality.quality : null),
      total: previous.length+folderResults.length, // compatibility: successful items listed in this folder
      groupCounts,
      groups,
      failedItems:groupList.flatMap(g=>g.failedItems||[]),
      canceled: Boolean(prior?.canceled || isCanceled()),
      items: [...previous,...folderResults.map(r => ({
        id: r.id,
        engine: 'instant',
        previewTier: r.previewTier,
        lutSize: r.lutSize,
        formats: r.routing.formats,
        jpegQualityPreset: r.jpegQualityPreset,
        source: r.source,
        width: r.width,
        height: r.height,
        bitDepth: r.bitDepth,
        tiff16Source: r.tiff16Source,
        imageSource: r.imageSource,
        sensorResolutionVerified: r.sensorResolutionVerified,
        artifacts: r.artifacts.map(a => ({ id: a.id, kind: a.kind, name: a.name, sha256: a.sha256, bytes: a.bytes })),
      }))],
    });
    }catch(e){receiptWarnings.push({folder:manifestDir,error:errorText(e)});}
    finally{if(guardFd!==null){try{fs.closeSync(guardFd);}catch{}try{fs.unlinkSync(guard);}catch{}}}
  }

  return {
    results,
    failedItems,
    failedCount: failedItems.length,
    receiptWarnings,
    reusedCacheCount: 0,
    canceled: Boolean(isCanceled()),
    batchFolderName: resolvedBatchName,
    folder: results.find(r => r.pcFolder)?.pcFolder || results[0]?.folder || batchPcDir,
  };
}

module.exports = {
  findDefaultSrgbIcc,
  applyCube3dBgra8,
  bgra8ToRgb16,
  runInstantExportJob,
};
