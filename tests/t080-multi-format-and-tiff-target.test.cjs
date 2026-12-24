'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { VALID_FORMATS, planRouting, exportRendered } = require('../desktop/exporter.cjs');
const { Pairing, VALID_FORMATS: PAIRING_FORMATS } = require('../desktop/pairing.cjs');
const { cubeFormats, parseNp3 } = require('../desktop/np3.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { digest } = require('../desktop/core.cjs');

const EXPECTED_FORMATS = [
 'raw_nksc_jpg',
 'jpg_only',
 'raw_nksc_only',
 'tiff16_only',
 'raw_nksc_tiff16',
 'jpg_tiff16',
 'raw_nksc_jpg_tiff16'
];

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function tempDir(t, prefix = 't080-') {
 const root = fs.mkdtempSync(path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', prefix));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 return root;
}

function makeIcc() {
 const icc = Buffer.alloc(128);
 icc.write('RGB ', 16);
 icc.write('acsp', 36);
 return icc;
}

function buildMinimalNp3(name = 'T080') {
 const parts = [];
 const push = (tag, buf) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(tag, 0);
  head.writeUInt32BE(buf.length, 4);
  parts.push(head, buf);
 };
 const nameBuf = Buffer.alloc(20);
 nameBuf.write(name, 'utf8');
 push(0x100, Buffer.from('0300'));
 push(0x200, nameBuf);
 push(0x300, Buffer.from([0x00, 0x20]));
 const defaults = {
  0x400: '0000', 0x500: 'ff01', 0x600: '8004', 0x700: '8004',
  0x800: 'ff04', 0x900: 'ff04', 0xa00: 'ff04', 0xb00: 'ff04',
  0xc00: 'ff00', 0xd00: 'ff00', 0xe00: 'ff04', 0xf00: 'ff01',
  0x1000: 'ff01', 0x1100: 'ff01', 0x1200: 'ff01', 0x1300: 'ff01',
  0x1400: 'ff01', 0x1500: 'ff0a', 0x1600: '8004', 0x1700: 'ff04',
  0x1800: 'ff04', 0x1900: '8001', 0x1a00: '8001', 0x1b00: '8001',
  0x1c00: '8001', 0x1d00: '8001', 0x1e00: '8001'
 };
 for (let tag = 0x400; tag <= 0x1e00; tag += 0x100) {
  push(tag, Buffer.from(defaults[tag], 'hex'));
 }
 const blender = Buffer.alloc(28, 128);
 Buffer.from([1, 1, 1, 0]).copy(blender, 24);
 push(0x1f00, blender);
 const grading = Buffer.alloc(20, 128);
 grading[0] = 0x80; grading[1] = 0;
 grading[4] = 0x80; grading[5] = 0;
 grading[8] = 0x80; grading[9] = 0;
 Buffer.from([1, 1, 1, 0]).copy(grading, 12);
 grading[17] = 1; grading[19] = 1;
 push(0x2000, grading);
 return Buffer.concat([Buffer.from([78, 67, 80, 0]), ...parts, Buffer.alloc(4)]);
}

test('T080 统一 7 项导出格式、独立 tiffTarget 混合路由与未选格式免校验', t => {
 const dir = tempDir(t);
 assert.deepEqual(VALID_FORMATS, EXPECTED_FORMATS);
 assert.deepEqual(PAIRING_FORMATS, EXPECTED_FORMATS);

 // 3 格式独立混合路由：JPG 发手机 + TIFF 存电脑 + RAW/NKSC 双端
 const mixed = planRouting({
  sourceType: 'desktop',
  formats: 'raw_nksc_jpg_tiff16',
  routing: {
   jpgTarget: 'phone',
   tiffTarget: 'pc',
   rawTarget: 'both',
   targetDeviceId: 'dev-1',
   pcOutputDir: dir
  }
 });
 assert.deepEqual(mixed.outputs, [
  { kind: 'jpg', target: 'phone', pc: false, phone: true },
  { kind: 'tiff16', target: 'pc', pc: true, phone: false },
  { kind: 'raw', target: 'both', pc: true, phone: true },
  { kind: 'nksc', target: 'both', pc: true, phone: true }
 ]);

 // jpg_tiff16 仅含 jpg + tiff16，无 raw/nksc
 const jt = planRouting({
  sourceType: 'android',
  formats: 'jpg_tiff16',
  routing: { jpgTarget: 'phone', tiffTarget: 'pc', targetDeviceId: 'dev-1', pcOutputDir: dir }
 });
 assert.deepEqual(jt.outputs.map(x => [x.kind, x.target]), [['jpg', 'phone'], ['tiff16', 'pc']]);

 // 旧客户端省略 tiffTarget 自动回退 jpgTarget
 const legacyFallback = planRouting({
  sourceType: 'desktop',
  formats: 'raw_nksc_jpg_tiff16',
  routing: { jpgTarget: 'phone', rawTarget: 'pc', targetDeviceId: 'dev-1', pcOutputDir: dir }
 });
 assert.equal(legacyFallback.outputs.find(x => x.kind === 'tiff16').target, 'phone');
 assert.equal(legacyFallback.outputs.find(x => x.kind === 'tiff16').phone, true);

 // 未选格式去向绝不触发目录或设备校验
 const rawOnly = planRouting({
  sourceType: 'android',
  formats: 'raw_nksc_only',
  routing: { jpgTarget: 'pc', tiffTarget: 'pc', rawTarget: 'phone', targetDeviceId: 'dev-1' }
 });
 assert.deepEqual(rawOnly.outputs.map(x => x.kind), ['raw', 'nksc']);

 const jpgOnly = planRouting({
  sourceType: 'android',
  formats: 'jpg_only',
  routing: { jpgTarget: 'phone', tiffTarget: 'pc', rawTarget: 'pc', targetDeviceId: 'dev-1' }
 });
 assert.deepEqual(jpgOnly.outputs.map(x => x.kind), ['jpg']);

 const tiffOnly = planRouting({
  sourceType: 'android',
  formats: 'tiff16_only',
  routing: { jpgTarget: 'pc', tiffTarget: 'phone', rawTarget: 'pc', targetDeviceId: 'dev-1' }
 });
 assert.deepEqual(tiffOnly.outputs.map(x => x.kind), ['tiff16']);

 // 非法 tiffTarget 与格式必须拒绝
 assert.throws(() => planRouting({ sourceType: 'desktop', formats: 'jpg_tiff16', routing: { tiffTarget: 'cloud', pcOutputDir: dir } }), /去向/);
 assert.throws(() => planRouting({ sourceType: 'desktop', formats: 'unknown_fmt', routing: { pcOutputDir: dir } }), /格式/);
});

test('T080 cubeFormats 同步扩展 jpg_tiff16 与 raw_nksc_jpg_tiff16 并继续拦截 raw_nksc_only', () => {
 assert.throws(() => cubeFormats('raw_nksc_only'), /NKSC/);
 assert.equal(cubeFormats('raw_nksc_jpg'), 'jpg_only');
 assert.equal(cubeFormats('jpg_only'), 'jpg_only');
 assert.equal(cubeFormats('raw_nksc_tiff16'), 'tiff16_only');
 assert.equal(cubeFormats('tiff16_only'), 'tiff16_only');
 assert.equal(cubeFormats('jpg_tiff16'), 'jpg_tiff16');
 assert.equal(cubeFormats('raw_nksc_jpg_tiff16'), 'jpg_tiff16');
});

test('T080 Pairing 旧记录 tiffTarget 自动回退、独立更新与契约校验', t => {
 const dir = tempDir(t);
 const file = path.join(dir, 'devices.json');
 const oldHash = sha(Buffer.from('legacy-token'));
 fs.writeFileSync(file, JSON.stringify([{
  id: 'legacy-dev',
  name: '旧手机',
  tokenHash: oldHash,
  created: Date.now(),
  revoked: false,
  policy: { formats: 'tiff16_only', jpgTarget: 'pc', rawTarget: 'both', policyVersion: 2 }
 }]));
 const pairing = new Pairing(file);
 const loaded = pairing.getPolicy('legacy-dev');
 assert.equal(loaded.tiffTarget, 'pc');
 assert.equal(loaded.jpgTarget, 'pc');

 assert.throws(() => pairing.updatePolicy('legacy-dev', { tiffTarget: 'invalid' }), /TIFF去向无效/);
 const updated = pairing.updatePolicy('legacy-dev', {
  formats: 'raw_nksc_jpg_tiff16',
  jpgTarget: 'phone',
  tiffTarget: 'pc',
  rawTarget: 'both',
  policyVersion: 2
 });
 assert.equal(updated.formats, 'raw_nksc_jpg_tiff16');
 assert.equal(updated.jpgTarget, 'phone');
 assert.equal(updated.tiffTarget, 'pc');
 assert.equal(updated.rawTarget, 'both');
 assert.equal(updated.policyVersion, 3);

 // 仅更新 jpgTarget 不覆盖已独立设置的 tiffTarget
 const next = pairing.updatePolicy('legacy-dev', { jpgTarget: 'both', policyVersion: 3 });
 assert.equal(next.jpgTarget, 'both');
 assert.equal(next.tiffTarget, 'pc');
 assert.equal(next.policyVersion, 4);

 // 配对与令牌逻辑未受损
 const dev = pairing.approve(pairing.challenge('127.0.0.1', pairing.code, '新手机'));
 assert.ok(pairing.auth(dev.token));
 assert.equal(dev.policy.tiffTarget, 'phone');
});

test('T080 HTTPS capabilities、policy、jobs 独立 tiffTarget 与 phoneSettingsKey 区分', async t => {
 const dir = tempDir(t);
 const pairing = new Pairing(path.join(dir, 'devices.json'));
 const storage = new Storage(path.join(dir, 'cache'));
 const device = pairing.approve(pairing.challenge('127.0.0.1', pairing.code, 'T080-Phone'));
 const submitted = [];
 const bridge = new BridgeServer({
  root: dir,
  pairing,
  storage,
  discovery: false,
  log: { write() {} },
  sdk: { state: () => ({ status: 'ready' }) },
  queue: {
   list: () => submitted,
   enqueue: job => {
    const record = { ...job, id: crypto.randomUUID(), state: 'queued', created: Date.now() };
    submitted.push(record);
    return { created: true, job: record };
   }
  }
 });
 bridge.canRender = () => true;
 await bridge.start();
 t.after(async () => await bridge.close());

 const request = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
  const payload = body ? (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))) : null;
  const req = https.request({
   hostname: '127.0.0.1',
   port: bridge.status.port,
   method,
   path: '/v1/color-bridge/' + route,
   rejectUnauthorized: false,
   headers: {
    Authorization: 'Bearer ' + device.token,
    ...(payload ? { 'Content-Length': payload.length, 'Content-Type': 'application/json' } : {}),
    ...headers
   }
  }, res => {
   const chunks = [];
   res.on('data', c => chunks.push(c));
   res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(Buffer.concat(chunks)) }));
  });
  req.on('error', reject);
  if (payload) req.write(payload);
  req.end();
 });

 const cap = await request('GET', 'capabilities');
 assert.equal(cap.status, 200);
 assert.equal(cap.supportsTiffTarget, true);
 assert.deepEqual(cap.formats, EXPECTED_FORMATS);

 const putRes = await request('PUT', 'policy', {
  formats: 'raw_nksc_jpg_tiff16',
  jpgTarget: 'phone',
  tiffTarget: 'pc',
  rawTarget: 'both'
 });
 assert.equal(putRes.status, 200);
 assert.equal(putRes.policy.tiffTarget, 'pc');
 assert.equal(putRes.policy.formats, 'raw_nksc_jpg_tiff16');

 const upload = async (name, buf) => {
  const r = await request('POST', 'files', { name, bytes: buf.length, sha256: sha(buf) });
  assert.equal(r.status, 201);
  const put = await request('PUT', 'files/' + r.fileId, buf, { 'X-Offset': 0, 'Content-Type': 'application/octet-stream' });
  assert.equal(put.state, 'verified');
  return r.fileId;
 };

 const np3Buf = buildMinimalNp3('T080Mix');
 assert.equal(parseNp3(np3Buf).values.length, 44);
 const rawFileId = await upload('shot.NEF', Buffer.from('raw-payload'));
 const np3FileId = await upload('mix.NP3', np3Buf);

 // 1) 继承策略：jpg=phone, tiff=pc, raw=both
 const j1 = await request('POST', 'jobs', { rawFileId, np3FileId, idempotencyKey: 'k1' });
 assert.equal(j1.status, 201, j1.error);
 assert.deepEqual(submitted[0].routing, { jpgTarget: 'phone', tiffTarget: 'pc', rawTarget: 'both' });

 // 2) 仅改变 tiffTarget -> phoneSettingsKey 必须不同，且不误并入同一 phoneGroupId
 const j2 = await request('POST', 'jobs', {
  rawFileId, np3FileId, idempotencyKey: 'k2',
  routing: { jpgTarget: 'phone', tiffTarget: 'both', rawTarget: 'both' }
 });
 assert.equal(j2.status, 201, j2.error);
 assert.notEqual(submitted[0].phoneSettingsKey, submitted[1].phoneSettingsKey);
 assert.notEqual(submitted[0].phoneGroupId, submitted[1].phoneGroupId);

 // 3) 旧客户端覆盖 jpgTarget='pc' 但省略 tiffTarget -> tiffTarget 自动跟随 jpgTarget='pc'
 const j3 = await request('POST', 'jobs', {
  rawFileId, np3FileId, idempotencyKey: 'k3',
  formats: 'jpg_tiff16',
  routing: { jpgTarget: 'pc', rawTarget: 'pc' }
 });
 assert.equal(j3.status, 201, j3.error);
 assert.equal(submitted[2].routing.tiffTarget, 'pc');
 assert.equal(submitted[2].policySnapshot.tiffTarget, 'pc');
 assert.equal(submitted[2].formats, 'jpg_tiff16');
});

test('T080 同一 RAW 只调一次渲染即可同时产出 JPG + TIFF16 并按独立去向分流', async t => {
 const dir = tempDir(t);
 const rawPath = path.join(dir, 'DSC_0001.NEF');
 const np3Path = path.join(dir, 'look.NP3');
 const sdkDir = path.join(dir, 'sdk');
 const profileDir = path.join(sdkDir, 'Profiles');
 const managedRoot = path.join(dir, 'managed');
 const pcOut = path.join(dir, 'pc-out');
 fs.mkdirSync(profileDir, { recursive: true });
 fs.mkdirSync(managedRoot, { recursive: true });
 fs.mkdirSync(pcOut, { recursive: true });
 fs.writeFileSync(rawPath, 'fake-raw-bytes');
 const np3Bytes = buildMinimalNp3('SinglePass');
 fs.writeFileSync(np3Path, np3Bytes);
 const iccPath = path.join(profileDir, 'NKsRGB.icm');
 fs.writeFileSync(iccPath, makeIcc());

 const sdk = new SdkManager(path.join(dir, 'sdk-state'));
 sdk.config = { folder: sdkDir, status: 'verified', version: '1.47.0.3000' };
 sdk.localRawReady = true;

 const pixelsPath = path.join(dir, 'rendered.rgb16');
 fs.writeFileSync(pixelsPath, Buffer.alloc(2 * 2 * 6, 128));
 const rawSha = await digest(rawPath);
 const np3Sha = sha(np3Bytes);

 let renderCalls = 0;
 sdk.reusableRendered = async () => null;
 sdk.renderWithSharedFlight = async () => {
  renderCalls++;
  return {
   pixels: pixelsPath,
   width: 2,
   height: 2,
   orientation: 1,
   inputSha256: rawSha,
   np3Sha256: np3Sha,
   np3Applied: true,
   parameter_count: 44,
   parameters: parseNp3(np3Bytes).values,
   sdkVersion: '1.47.0.3000',
   elapsedMs: 10
  };
 };

 const out = await sdk.runExportJob({
  rawPaths: [rawPath],
  np3Path,
  sourceType: 'desktop',
  formats: 'jpg_tiff16',
  routing: {
   jpgTarget: 'phone',
   tiffTarget: 'pc',
   rawTarget: 'pc',
   targetDeviceId: 'dev-1',
   pcOutputDir: pcOut
  },
  skipCacheForPcOnly: true,
  batchName: 't080_batch'
 }, {
  encodeBitmap: () => Buffer.from([255, 216, 255, 217])
 });

 assert.equal(renderCalls, 1, '同一 RAW 必须只调用一次 SDK 渲染');
 assert.equal(out.results.length, 1);
 const result = out.results[0];
 assert.equal(result.bitDepth, 16);
 const jpg = result.artifacts.find(a => a.kind === 'jpg');
 const tif = result.artifacts.find(a => a.kind === 'tiff16');
 assert.ok(jpg && tif);
 assert.equal(jpg.phone, true);
 assert.equal(jpg.pcPath, null);
 assert.equal(tif.phone, false);
 assert.ok(tif.pcPath && fs.existsSync(tif.pcPath));
 assert.equal(fs.existsSync(path.join(pcOut, 't080_batch', 'DSC_0001.jpg')), false);
 assert.equal(fs.existsSync(path.join(pcOut, 't080_batch', 'DSC_0001.tif')), true);
 assert.equal(fs.existsSync(path.join(pcOut, 't080_batch', 'DSC_0001.NEF')), false);
 assert.equal(result.artifacts.some(a => a.kind === 'raw' || a.kind === 'nksc'), false);

 // 验证 exportRendered 直接接收 raw_nksc_jpg_tiff16 也能单次 rendered 产出全部 4 件
 const plan4 = planRouting({
  sourceType: 'desktop',
  formats: 'raw_nksc_jpg_tiff16',
  routing: { jpgTarget: 'phone', tiffTarget: 'pc', rawTarget: 'both', targetDeviceId: 'dev-1', pcOutputDir: pcOut }
 });
 const rendered4 = await sdk.renderWithSharedFlight();
 const exported4 = await exportRendered({
  rendered: rendered4, rawPath, np3Path, plan: plan4, managedRoot, iccPath,
  encodeBitmap: () => Buffer.from([255, 216, 255, 217]),
  batchName: 't080_all4'
 });
 assert.deepEqual(exported4.artifacts.map(a => [a.kind, a.phone, Boolean(a.pcPath)]), [
  ['jpg', true, false],
  ['tiff16', false, true],
  ['raw', true, true],
  ['nksc', true, true]
 ]);
});

test('T080 main.cjs 与 ui/app.js 契约覆盖 tiffTarget 与 7 项格式', () => {
 const mainJs = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
 const appJs = fs.readFileSync(path.join(__dirname, '../desktop/ui/app.js'), 'utf8');
 assert.match(mainJs, /tiffTarget:\s*job\.routing\?\.tiffTarget/);
 assert.match(mainJs, /effectivePolicy\s*=\s*\{[\s\S]*?tiffTarget:/);
 assert.match(mainJs, /job\.routing\?\.tiffTarget\?\?job\.routing\?\.jpgTarget\?\?''/);
 assert.match(appJs, /jpg_tiff16:\s*'JPG \+ 16-bit TIFF'/);
 assert.match(appJs, /raw_nksc_jpg_tiff16:\s*'RAW \+ JPG \+ 16-bit TIFF（含 NKSC）'/);
 assert.match(appJs, /16-bit TIFF 去向/);
 assert.match(appJs, /tiff\.id='tiff-target'/);
 assert.match(appJs, /function formatParts\(/);
});
