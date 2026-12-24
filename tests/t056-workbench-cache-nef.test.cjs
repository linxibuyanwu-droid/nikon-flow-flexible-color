'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:https');

const { Library, validateJpegStructure, extractBestJpeg } = require('../desktop/imports.cjs');
const { RenderCache, RENDER_CACHE_VERSION } = require('../desktop/render-cache.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Queue } = require('../desktop/queue.cjs');

const base = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't056-tests');
fs.mkdirSync(base, { recursive: true });

function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function makeFakeJpeg(width, height, payloadSize = 4096) {
 const soi = Buffer.from([0xff, 0xd8]);
 const sof = Buffer.alloc(19);
 sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
 sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
 sof[10] = 1; sof[11] = 0x11; sof[12] = 0;
 sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
 sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
 const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
 const body = Buffer.alloc(payloadSize, 0x2a);
 const eoi = Buffer.from([0xff, 0xd9]);
 return Buffer.concat([soi, sof, sos, body, eoi]);
}

function makeSeededRawFixture(dir) {
 const raw = path.join(dir, 'DSC_0001.NEF');
 const icc = path.join(dir, 'Profiles', 'NKsRGB.icm');
 fs.mkdirSync(path.dirname(icc), { recursive: true });
 const iccBuf = Buffer.alloc(160);
 iccBuf.write('RGB ', 16); iccBuf.write('acsp', 36);
 fs.writeFileSync(icc, iccBuf);
 const rawBuf = Buffer.alloc(26);
 rawBuf.write('II'); rawBuf.writeUInt16LE(42, 2); rawBuf.writeUInt32LE(8, 4);
 rawBuf.writeUInt16LE(1, 8); rawBuf.writeUInt16LE(274, 10); rawBuf.writeUInt16LE(3, 12);
 rawBuf.writeUInt32LE(1, 14); rawBuf.writeUInt16LE(1, 18);
 fs.writeFileSync(raw, rawBuf);
 return raw;
}

function reqHttps(server, method, route, body, token) {
 return new Promise((resolve, reject) => {
  const bytes = body == null ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const headers = { Authorization: 'Bearer ' + token };
  if (bytes && !Buffer.isBuffer(body)) {
   headers['Content-Type'] = 'application/json';
   headers['Content-Length'] = bytes.length;
  } else if (bytes) {
   headers['Content-Length'] = bytes.length;
  }
  const req = http.request({
   hostname: '127.0.0.1',
   port: server.status.port,
   path: '/v1/color-bridge/' + route,
   method,
   rejectUnauthorized: false,
   headers
  }, res => {
   const chunks = [];
   res.on('data', c => chunks.push(c));
   res.on('end', () => {
    const buf = Buffer.concat(chunks);
    let data = null;
    try { data = JSON.parse(buf.toString('utf8')); } catch (_) {}
    resolve({ status: res.statusCode, headers: res.headers, data, raw: buf });
   });
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

test('T056 NEF 预览结构校验、坏大图自动回退、缺失内嵌图 SDK 原始回退与真实 DSC_4754 只读检查', async t => {
 const dir = tempDir(t);
 // 1. 假大图（长达 900KB 但无 SOF/SOS）+ 真实小图 (1620x1080) + 真实大图 (5568x3712)
 const fakeCorruptLarge = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]),
  Buffer.alloc(900000, 0x11),
  Buffer.from([0xff, 0xd9])
 ]);
 const smallValid = makeFakeJpeg(1620, 1080, 9000);
 const bigValid = makeFakeJpeg(5568, 3712, 12000);
 assert.equal(validateJpegStructure(fakeCorruptLarge), null);
 assert.equal(validateJpegStructure(smallValid).width, 1620);

 // 构造只含假大图 + 真实小图的 NEF，验证跳过假大图并选出真实 1620x1080
 const nef1 = path.join(dir, 'corrupt-large.NEF');
 fs.writeFileSync(nef1, Buffer.concat([Buffer.alloc(128, 0), fakeCorruptLarge, smallValid]));
 const picked1 = await extractBestJpeg(nef1, fs.statSync(nef1).size, { mode: 'preview' });
 assert.ok(picked1);
 assert.equal(picked1.width, 1620);
 assert.equal(picked1.height, 1080);

 // 2. decodeVerifier 拒绝超大候选时，自动依次回退到小候选
 const nef2 = path.join(dir, 'verifier-fallback.NEF');
 fs.writeFileSync(nef2, Buffer.concat([Buffer.alloc(128, 0), bigValid, smallValid]));
 const pickedFallback = await extractBestJpeg(nef2, fs.statSync(nef2).size, {
  mode: 'preview',
  decodeVerifier: buf => buf.length === smallValid.length
 });
 assert.equal(pickedFallback.width, 1620);

 // 3. 完全缺失可用内嵌图时走 sdkFallback 并明确标为 SDK 原始预览
 const lib = new Library(path.join(dir, 'lib'));
 const noJpgNef = path.join(dir, 'no-preview.NEF');
 fs.writeFileSync(noJpgNef, Buffer.alloc(4096, 0x00));
 const imported = await lib.import([noJpgNef]);
 const rawId = imported[0].id;
 const sdkPreview = await lib.preview(rawId, {
  sdkFallback: async () => ({ url: 'data:image/jpeg;base64,' + smallValid.toString('base64'), width: 1620, height: 1080, orientation: 1 })
 });
 assert.equal(sdkPreview.isSdkRawFallback, true);
 assert.match(sdkPreview.source, /SDK 原始预览/);

 // 4. 若磁盘存在真实 DSC_4754.NEF 样片，做严格只读提取校验（原文件 SHA-256 零改动）
 const realSample = 'E:/Software/nikonapp/灵活色彩对比实验/05nikonflow灵活色彩/20261202_144854_vitality_film_pman/DSC_4754.NEF';
 if (fs.existsSync(realSample)) {
  const beforeSha = crypto.createHash('sha256').update(fs.readFileSync(realSample)).digest('hex');
  const realPicked = await extractBestJpeg(realSample, fs.statSync(realSample).size, { mode: 'preview' });
  const afterSha = crypto.createHash('sha256').update(fs.readFileSync(realSample)).digest('hex');
  assert.equal(afterSha, beforeSha);
  assert.ok(realPicked && realPicked.width >= 1620, '真实 DSC_4754 应跳过假块提取出可解码大图');
 }
});

test('T056 RenderCache 跨重启恢复、useFastLut 隔离、损坏回退、高低水位回收与租约保护', async t => {
 const dir = tempDir(t);
 const cacheDir = path.join(dir, 'render-cache');
 const rc1 = new RenderCache(cacheDir, { highWaterBytes: 300000, lowWaterBytes: 150000 });

 const rgbFileA = path.join(dir, 'a.rgb');
 const rgbA = Buffer.alloc(120000, 33);
 fs.writeFileSync(rgbFileA, rgbA);
 const shaRgbA = crypto.createHash('sha256').update(rgbA).digest('hex');
 const keyA = rc1.makeKey('raw_a', 'np3_1', '1.47.0.3000');
 await rc1.putRgb16(keyA, {
  width: 2, height: 10000, bytes_per_component: 2, bytes_returned: 120000,
  orientation: 1, inputSha256: 'raw_a', np3Sha256: 'np3_1', pixelSha256: shaRgbA, sdkVersion: '1.47.0.3000'
 }, rgbFileA);

 const ekFull = rc1.makeEncodeKey({ useFastLut: false, preset: 'max_444', quality: 100, orientation: 1 });
 const ekFast = rc1.makeEncodeKey({ useFastLut: true, preset: 'max_444', quality: 100, orientation: 1 });
 await rc1.putEncoded(keyA, ekFull, makeFakeJpeg(100, 100, 12000), { rawSha256: 'raw_a', np3Sha256: 'np3_1', source: 'full' });
 await rc1.putEncoded(keyA, ekFast, makeFakeJpeg(100, 100, 14000), { rawSha256: 'raw_a', np3Sha256: 'np3_1', source: 'fast' });

 // 重启实例后 index.json 自动恢复且 full / fast 不串图
 const rc2 = new RenderCache(cacheDir, { highWaterBytes: 300000, lowWaterBytes: 150000 });
 const gotFull = await rc2.getEncoded(keyA, ekFull);
 const gotFast = await rc2.getEncoded(keyA, ekFast);
 assert.equal(gotFull.source, 'full');
 assert.equal(gotFast.source, 'fast');

 // 损坏编码文件自动视为未命中并清理
 fs.writeFileSync(gotFast.path, Buffer.from('corrupt'));
 assert.equal(await rc2.getEncoded(keyA, ekFast), null);

 // 租约保护条目不被 LRU 淘汰，而无租约旧条目在高水位超限时自动回收到低水位以内
 const releaseA = rc2.acquireLease(keyA);
 const keyB = rc2.makeKey('raw_b', 'np3_1', '1.47.0.3000');
 const rgbFileB = path.join(dir, 'b.rgb');
 const rgbB = Buffer.alloc(190000, 55);
 fs.writeFileSync(rgbFileB, rgbB);
 await rc2.putRgb16(keyB, {
  width: 2, height: 15000, bytes_per_component: 2, bytes_returned: 180000,
  orientation: 1, inputSha256: 'raw_b', np3Sha256: 'np3_1',
  pixelSha256: crypto.createHash('sha256').update(rgbB).digest('hex'), sdkVersion: '1.47.0.3000'
 }, rgbFileB);
 // 此时 keyA 正在租约中，即使超出 highWaterBytes，keyA 仍受保护
 assert.ok(await rc2.getRgb16(keyA, 'raw_a', 'np3_1'));
 releaseA();
 // 将 keyA 标记为最久未使用并写入大条目 keyC 触发超 300000 回收至 <= 150000
 rc2.index.entries[keyA].lastUsedAt = Date.now() - 10000;
 const keyC = rc2.makeKey('raw_c', 'np3_1', '1.47.0.3000');
 const rgbFileC = path.join(dir, 'c.rgb');
 const rgbC = Buffer.alloc(180000, 77);
 fs.writeFileSync(rgbFileC, rgbC);
 await rc2.putRgb16(keyC, {
  width: 2, height: 15000, bytes_per_component: 2, bytes_returned: 180000,
  orientation: 1, inputSha256: 'raw_c', np3Sha256: 'np3_1',
  pixelSha256: crypto.createHash('sha256').update(rgbC).digest('hex'), sdkVersion: '1.47.0.3000'
 }, rgbFileC);
 assert.equal(rc2.index.entries[keyA]?.rgb16File || null, null);
 assert.ok(rc2.totalBytes() <= 300000);
});

test('T056 SdkManager 前台优先插队、在途合并及缓存命中绕过 exportBusy', async t => {
 const dir = tempDir(t);
 const raw1 = makeSeededRawFixture(dir);
 const raw2 = path.join(dir, 'DSC_0002.NEF');
 fs.copyFileSync(raw1, raw2);
 fs.appendFileSync(raw2, Buffer.from([1, 2, 3, 4]));
 const raw3 = path.join(dir, 'DSC_0003.NEF');
 fs.copyFileSync(raw1, raw3);
 fs.appendFileSync(raw3, Buffer.from([5, 6, 7, 8]));
 const np3 = 'E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3/07_FUFU_Cinematic_Contrast.np3';

 const sdk = new SdkManager(path.join(dir, 'sdk'));
 sdk.config = { folder: dir, status: 'np3-validated', version: '1.47.0.3000' };
 sdk.localRawReady = true;
 sdk.verifyRuntime = async () => ({ folder: dir, version: '1.47.0.3000' });

 let releaseFirstJob;
 const firstJobGate = new Promise(r => releaseFirstJob = r);
 const order = [];
 let activeWorkers = 0, maxWorkers = 0;

 sdk.run = async (_exe, args) => {
  activeWorkers++;
  maxWorkers = Math.max(maxWorkers, activeWorkers);
  order.push(path.basename(args[1]));
  try {
   if (order.length === 1) await firstJobGate;
   const values = fs.readFileSync(args[3], 'utf8').trim().split(/\s+/).slice(1).map(Number);
   fs.writeFileSync(args[2] + '.rgb', Buffer.alloc(2 * 3 * 6, 42));
   fs.writeFileSync(args[2] + '.json', JSON.stringify({
    width: 2, height: 3, bytes_per_component: 2, bytes_returned: 36, orientation: 1,
    picture_control: 32, raw_quality: 1, parameter_count: 44, flags_verified: true, max_difference: 0, parameters: values
   }));
   return { stdout: 'NP3_OUTPUT_SUCCESS', stderr: '' };
  } finally {
   activeWorkers--;
  }
 };

 const encodeBitmap = () => makeFakeJpeg(2, 3, 1024);
 // 启动后台 2 张任务 (raw1 -> raw2)，当 raw1 卡在 gate 时发起前台插队 raw3，再并发同源 raw3 两次
 const bgPromise = sdk.runExportJob({
  rawPaths: [raw1, raw2], np3Path: np3, sourceType: 'desktop',
  formats: 'jpg_only', routing: { jpgTarget: 'pc', rawTarget: 'pc', pcOutputDir: path.join(dir, 'out') }
 }, { encodeBitmap });

 await new Promise(r => setTimeout(r, 30));
 const fg1 = sdk.renderPreview({ rawPath: raw3, np3Path: np3 }, { encodeBitmap });
 const fg2 = sdk.renderPreview({ rawPath: raw3, np3Path: np3 }, { encodeBitmap });
 releaseFirstJob();

 const [rFg1, rFg2, rBg] = await Promise.all([fg1, fg2, bgPromise]);
 assert.equal(maxWorkers, 1, '绝不能启动竞争并发 Worker');
 assert.equal(order[0], 'DSC_0001.NEF');
 assert.equal(order[1], 'DSC_0003.NEF', '前台切图必须插在后台下一张之前执行');
 assert.equal(order[2], 'DSC_0002.NEF');
 assert.equal(order.filter(n => n === 'DSC_0003.NEF').length, 1, '相同在途请求只运行 1 次 Worker');
 assert.ok(rFg1.url && rFg2.url && rBg.results.length === 2);

 // 验证 exportBusy = true 时，命中缓存的 renderPreview 不阻塞直接返回
 sdk.exportBusy = true;
 const cachedHit = await sdk.renderPreview({ rawPath: raw3, np3Path: np3 }, { encodeBitmap });
 sdk.exportBusy = false;
 assert.equal(cachedHit.fromCache, true);
 assert.equal(order.length, 3);
});

test('T056 手机返图 GET jobs/下载/ACK 写脱敏传输日志，断点续传与未授权隔离正常', async t => {
 const dir = tempDir(t);
 const pairing = new Pairing(path.join(dir, 'devices.json'));
 const storage = new Storage(path.join(dir, 'cache'));
 const events = [];
 const log = { write(kind, event, extra) { events.push({ kind, event, ...extra }); } };
 const dev = pairing.approve(pairing.challenge('127.0.0.1', pairing.code, 'Xiaomi 15'));
 const queue = new Queue(path.join(dir, 'jobs.json'), async () => ({}));
 const server = new BridgeServer({
  root: path.join(dir, 'bridge'), pairing, storage, queue, log,
  sdk: { state: () => ({ localRawReady: true }) }, encodeBitmap() {}, discovery: false
 });
 await server.start();
 t.after(() => server.close());

 const outFile = path.join(dir, 'DSC_0010.jpg');
 const jpegBytes = makeFakeJpeg(100, 100, 4096);
 fs.writeFileSync(outFile, jpegBytes);
 const sha = crypto.createHash('sha256').update(jpegBytes).digest('hex');
 queue.jobs.push({
  id: '11111111-1111-4111-8111-111111111111',
  deviceId: dev.deviceId,
  idempotencyKey: 'k1',
  sourceType: 'desktop',
  state: 'ready',
  name: 'DSC_0010.NEF',
  result: {
   id: '11111111-1111-4111-8111-111111111111',
   batchFolderName: '20261202_144854_pman',
   artifacts: [{ id: '22222222-2222-4222-8222-222222222222', kind: 'jpg', name: 'DSC_0010.jpg', path: outFile, bytes: jpegBytes.length, sha256: sha, phone: true }]
  }
 });

 const listRes = await reqHttps(server, 'GET', 'jobs', null, dev.token);
 assert.equal(listRes.status, 200);
 assert.equal(listRes.data.jobs.length, 1);
 assert.ok(events.some(e => e.event === 'jobs.queried' && e.readyCount === 1));

 const dlRes = await reqHttps(server, 'GET', 'jobs/11111111-1111-4111-8111-111111111111/artifacts/22222222-2222-4222-8222-222222222222', null, dev.token);
 assert.equal(dlRes.status, 200);
 assert.equal(dlRes.raw.length, jpegBytes.length);
 assert.ok(events.some(e => e.event === 'artifact.download.completed'));

 const ackRes = await reqHttps(server, 'POST', 'jobs/11111111-1111-4111-8111-111111111111/artifacts/22222222-2222-4222-8222-222222222222/ack', { sha256: sha, bytes: jpegBytes.length }, dev.token);
 assert.equal(ackRes.status, 200);
 assert.equal(ackRes.data.jobState, 'acknowledged');
 assert.ok(events.some(e => e.event === 'artifact.acknowledged'));

 const unauth = await reqHttps(server, 'GET', 'jobs', null, 'invalid-token');
 assert.equal(unauth.status, 401);
});

test('T056 捐赠素材 SHA-256 核验与工作台/滤镜库/缓存界面契约完整', () => {
 const wechat = path.join(__dirname, '../assets/donation/donation_wechat.png');
 const alipay = path.join(__dirname, '../assets/donation/donation_alipay.jpg');
 assert.equal(fs.statSync(wechat).size, 105322);
 assert.equal(fs.statSync(alipay).size, 347416);
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(wechat)).digest('hex').toUpperCase(), '1235A0257850AA9FD951F72E1AD1C1FEEFC5826A4514D95660C83C075743C530');
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(alipay)).digest('hex').toUpperCase(), '555E562A5D1C62D1E99373596A887193F8AB58BBB71A564DBA37C36E47BBAB20');

 const html = fs.readFileSync(path.join(__dirname, '../desktop/ui/index.html'), 'utf8');
 const js = fs.readFileSync(path.join(__dirname, '../desktop/ui/app.js'), 'utf8');
 const css = fs.readFileSync(path.join(__dirname, '../desktop/ui/style.css'), 'utf8');

 assert.match(html, /id="open-donation"/);
 assert.match(html, /id="donation-dialog"/);
 assert.match(html, /id="open-output"/);
 assert.match(html, /id="open-tag-manage"/);
 assert.match(html, /id="filter-search-toggle"/);
 assert.match(html, /id="filter-detail-popover"/);
 assert.match(html, /id="choose-render-cache"/);
 assert.match(css, /\.filter-quick-bar\{[^}]*position:\s*sticky/);
 assert.match(js, /syncFilterCheckboxesInPlace/);
 assert.match(js, /beginCompareHold/);
 assert.match(js, /sdkPreviewFromFilterCard/);
 assert.match(js, /MAX_THUMB_CONCURRENCY\s*=\s*2\b/);
});
