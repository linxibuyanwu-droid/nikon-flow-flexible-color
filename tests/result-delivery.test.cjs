'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const { Pairing } = require('../desktop/pairing.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Queue } = require('../desktop/queue.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { Journal } = require('../desktop/logs.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { exportRendered, planRouting } = require('../desktop/exporter.cjs');
const { atomic, digest } = require('../desktop/core.cjs');

const base = path.resolve(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't045-delivery-tests');
fs.mkdirSync(base, { recursive: true });

function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function validStaticNp3Bytes(withUdc = false) {
 const rows = new Map([
  [0x100, Buffer.from('0310')],
  [0x200, Buffer.alloc(20)],
  [0x300, Buffer.from([0, 32])]
 ]);
 Buffer.from('T045 TEST NP3').copy(rows.get(0x200));
 const rawHex = [
  '0000', 'ff01', '7a04', '7804', 'ff04', 'ff04', 'ff04', 'ff04', 'ff00', 'ff00',
  'ff04', 'ff01', 'ff01', 'ff01', 'ff01', 'ff01', 'ff01', 'ff0a', '8404', 'ff04',
  'ff04', '8001', '8001', '7b01', '8a01', '7101', '9401'
 ];
 rawHex.forEach((hex, i) => rows.set((i + 4) * 256, Buffer.from(hex, 'hex')));
 rows.set(0x1f00, Buffer.from('71717694768f85ad8a588085947694808085717b7153767601010100', 'hex'));
 rows.set(0x2000, Buffer.from('80508f80800080a880f09480010101009e018001', 'hex'));
 if (withUdc) rows.set(0x2, Buffer.alloc(578, 1));
 const out = [Buffer.from([78, 67, 80, 0])];
 for (const [tag, value] of rows) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(tag);
  head.writeUInt32BE(value.length, 4);
  out.push(head, value);
 }
 out.push(Buffer.alloc(4));
 return Buffer.concat(out);
}

function minimalIcc() {
 const icc = Buffer.alloc(160);
 icc.write('RGB ', 16);
 icc.write('acsp', 36);
 return icc;
}

function rawRequest(server, method, route, body, token, extra = {}) {
 return new Promise((resolve, reject) => {
  const bytes = Buffer.isBuffer(body) ? body : body == null ? null : Buffer.from(JSON.stringify(body));
  const req = https.request({
   host: '127.0.0.1',
   port: server.status.port,
   path: '/v1/color-bridge/' + route,
   method,
   rejectUnauthorized: false,
   headers: {
    ...(bytes ? { 'Content-Length': bytes.length } : {}),
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...extra
   }
  }, res => {
   const cert = res.socket.getPeerCertificate();
   assert.equal(cert.fingerprint256, server.fingerprint);
   const parts = [];
   res.on('data', b => parts.push(b));
   res.on('end', () => {
    const raw = Buffer.concat(parts);
    const type = String(res.headers['content-type'] || '');
    const data = type.includes('application/json') && raw.length ? JSON.parse(raw.toString('utf8')) : raw;
    resolve({ status: res.statusCode, headers: res.headers, raw, data });
   });
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

async function setupServer(t, extra = {}) {
 const root = tempDir(t);
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const storage = new Storage(path.join(root, 'cache'));
 const log = new Journal(path.join(root, 'logs'));
 const sdk = new SdkManager(path.join(root, 'sdk'));
 const queue = new Queue(path.join(root, 'jobs.json'), extra.worker || (j => sdk.render(j)), log);
 const updated = [];
 const server = new BridgeServer({
  root: path.join(root, 'tls'),
  pairing,
  storage,
  queue,
  log,
  sdk,
  discovery: false,
  encodeBitmap: extra.encodeBitmap || null,
  onJobUpdated: job => updated.push({ id: job.id, state: job.state })
 });
 await server.start();
 t.after(() => server.close());

 async function pair(name) {
  const begin = await rawRequest(server, 'POST', 'pair/request', { code: pairing.code, name });
  assert.equal(begin.status, 202);
  server.approve(begin.data.requestId);
  const claim = await rawRequest(server, 'POST', 'pair/claim', begin.data);
  assert.equal(claim.status, 200);
  return claim.data;
 }

 return { root, pairing, storage, log, sdk, queue, server, pair, updated };
}

test('T045 结果交付：脱敏、越权隔离、Range断点续取与错误ACK拒绝', async t => {
 const { root, queue, server, pair, log } = await setupServer(t);
 const phoneA = await pair('手机A');
 const phoneB = await pair('手机B');

 const inputs = path.join(root, 'inputs');
 const pcOut = 'E:\\Software\\nikonapp\\08-Tools\\.tmp\\t045-delivery-tests\\pc-out-' + crypto.randomUUID();
 t.after(() => fs.rmSync(pcOut, { recursive: true, force: true }));
 fs.mkdirSync(inputs, { recursive: true });
 const rawFile = path.join(inputs, 'DSC_0001.NEF');
 const np3File = path.join(inputs, 'style.NP3');
 const rgbFile = path.join(inputs, 'frame.rgb');
 const iccFile = path.join(inputs, 'srgb.icm');
 fs.writeFileSync(rawFile, 'RAW_SOURCE_KEEP_UNCHANGED');
 fs.writeFileSync(np3File, validStaticNp3Bytes());
 fs.writeFileSync(rgbFile, Buffer.alloc(12, 128));
 fs.writeFileSync(iccFile, minimalIcc());

 const plan = planRouting({
  sourceType: 'desktop',
  formats: 'raw_nksc_jpg',
  routing: { jpgTarget: 'phone', rawTarget: 'pc', targetDeviceId: phoneA.deviceId, pcOutputDir: pcOut }
 });
 const rendered = {
  np3Applied: true,
  parameter_count: 44,
  pixels: rgbFile,
  width: 2,
  height: 1,
  orientation: 1,
  sdkVersion: '1.47.0.3000',
  elapsedMs: 120,
  np3Sha256: await digest(np3File),
  inputSha256: await digest(rawFile)
 };
 // 生成一段大于 1KB 的有效 JPEG 载荷以便测试 Range 分片续取。
 const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(2048, 0x42), Buffer.from([0xff, 0xd9])]);
 const exported = await exportRendered({
  rendered,
  rawPath: rawFile,
  np3Path: np3File,
  plan,
  managedRoot: path.join(root, 'exports'),
  iccPath: iccFile,
  encodeBitmap: () => fakeJpeg
 });
 queue.jobs.push({
  id: exported.id,
  deviceId: phoneA.deviceId,
  idempotencyKey: exported.id,
  sourceType: 'desktop',
  name: exported.source.name,
  state: 'ready',
  created: Date.now(),
  result: exported
 });
 queue.save();

 // 1. 查询列表与单任务：仅见 phone=true 的 JPG，且无任何 PC 绝对路径泄露
 const listA = await rawRequest(server, 'GET', 'jobs', null, phoneA.token);
 assert.equal(listA.status, 200);
 assert.equal(listA.data.jobs.length, 1);
 const jobView = listA.data.jobs[0];
 assert.equal(jobView.totalPhoneArtifacts, 1);
 assert.equal(jobView.acknowledgedCount, 0);
 assert.equal(jobView.artifacts.length, 1);
 assert.equal(jobView.artifacts[0].kind, 'jpg');
 assert.doesNotMatch(JSON.stringify(jobView), /t045-delivery-tests|exports|pc-out|pcPath/);

 // 2. 越权隔离：手机B访问返回404；手机A访问仅存PC的RAW返回404
 assert.equal((await rawRequest(server, 'GET', `jobs/${exported.id}`, null, phoneB.token)).status, 404);
 const pcOnlyRaw = exported.artifacts.find(x => x.kind === 'raw');
 assert.equal((await rawRequest(server, 'GET', `jobs/${exported.id}/artifacts/${pcOnlyRaw.id}`, null, phoneA.token)).status, 404);

 // 3. HEAD 预检、Range 断点续取与非法 Range 416
 const jpgMeta = jobView.artifacts[0];
 const head = await rawRequest(server, 'HEAD', `jobs/${exported.id}/artifacts/${jpgMeta.id}`, null, phoneA.token);
 assert.equal(head.status, 200);
 assert.equal(head.headers['accept-ranges'], 'bytes');
 assert.equal(head.headers['x-artifact-sha256'], jpgMeta.sha256);
 assert.equal(Number(head.headers['content-length']), jpgMeta.bytes);
 assert.equal(head.raw.length, 0);

 const mid = Math.floor(jpgMeta.bytes / 2);
 const part1 = await rawRequest(server, 'GET', `jobs/${exported.id}/artifacts/${jpgMeta.id}`, null, phoneA.token, { Range: `bytes=0-${mid - 1}` });
 assert.equal(part1.status, 206);
 assert.equal(part1.headers['content-range'], `bytes 0-${mid - 1}/${jpgMeta.bytes}`);
 assert.equal((await rawRequest(server, 'GET', `jobs/${exported.id}`, null, phoneA.token)).data.job.state, 'delivering');

 const part2 = await rawRequest(server, 'GET', `jobs/${exported.id}/artifacts/${jpgMeta.id}`, null, phoneA.token, { Range: `bytes=${mid}-` });
 assert.equal(part2.status, 206);
 const merged = Buffer.concat([part1.raw, part2.raw]);
 assert.equal(merged.length, jpgMeta.bytes);
 assert.equal(crypto.createHash('sha256').update(merged).digest('hex'), jpgMeta.sha256);

 const badRange = await rawRequest(server, 'GET', `jobs/${exported.id}/artifacts/${jpgMeta.id}`, null, phoneA.token, { Range: `bytes=${jpgMeta.bytes + 10}-` });
 assert.equal(badRange.status, 416);

 // 4. 错误摘要 / 错误字节拒绝 ACK (409)
 const badAck1 = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${jpgMeta.id}/ack`, { sha256: '0'.repeat(64), bytes: jpgMeta.bytes }, phoneA.token);
 assert.equal(badAck1.status, 409);
 const badAck2 = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${jpgMeta.id}/ack`, { sha256: jpgMeta.sha256, bytes: jpgMeta.bytes - 1 }, phoneA.token);
 assert.equal(badAck2.status, 409);

 // 5. 正确 ACK 后收敛为 acknowledged 且日志脱敏
 const okAck = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${jpgMeta.id}/ack`, { sha256: jpgMeta.sha256, bytes: jpgMeta.bytes }, phoneA.token);
 assert.equal(okAck.status, 200);
 assert.equal(okAck.data.jobState, 'acknowledged');
 assert.equal(okAck.data.acknowledgedCount, 1);

 const transferLog = fs.readFileSync(path.join(log.root, 'transfer.jsonl'), 'utf8');
 assert.match(transferLog, /artifact\.acknowledged/);
 assert.doesNotMatch(transferLog, new RegExp(phoneA.token));
 assert.doesNotMatch(transferLog, /t045-delivery-tests/);
});

test('T045 多件成品逐件ACK收敛：部分收妥不误报整组成功，全收妥同步pending-send并支持幂等', async t => {
 const { root, queue, server, pair, updated } = await setupServer(t);
 const phone = await pair('多件手机');

 const inputs = path.join(root, 'inputs2');
 fs.mkdirSync(inputs, { recursive: true });
 const rawFile = path.join(inputs, 'DSC_0002.NEF');
 const np3File = path.join(inputs, 'style.NP3');
 const rgbFile = path.join(inputs, 'frame.rgb');
 const iccFile = path.join(inputs, 'srgb.icm');
 fs.writeFileSync(rawFile, 'RAW_TWO');
 fs.writeFileSync(np3File, validStaticNp3Bytes());
 fs.writeFileSync(rgbFile, Buffer.alloc(12, 64));
 fs.writeFileSync(iccFile, minimalIcc());

 const plan = planRouting({
  sourceType: 'android',
  formats: 'raw_nksc_jpg',
  routing: { jpgTarget: 'phone', rawTarget: 'phone', targetDeviceId: phone.deviceId }
 });
 const exported = await exportRendered({
  rendered: {
   np3Applied: true,
   parameter_count: 44,
   pixels: rgbFile,
   width: 2,
   height: 1,
   orientation: 1,
   sdkVersion: '1.47.0.3000',
   elapsedMs: 90,
   np3Sha256: await digest(np3File),
   inputSha256: await digest(rawFile)
  },
  rawPath: rawFile,
  np3Path: np3File,
  plan,
  managedRoot: path.join(root, 'exports2'),
  iccPath: iccFile,
  encodeBitmap: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])
 });
 queue.jobs.push({
  id: exported.id,
  deviceId: phone.deviceId,
  idempotencyKey: exported.id,
  sourceType: 'android',
  name: 'DSC_0002.NEF',
  state: 'ready',
  created: Date.now(),
  result: exported
 });
 queue.save();

 assert.equal(exported.artifacts.length, 3);
 const pendingFile = path.join(path.dirname(exported.manifest), 'pending-send.json');
 assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).acknowledged, false);

 // 第1件 ACK 后状态必须仍是 delivering，不能误报整组 acknowledged
 const first = exported.artifacts[0];
 const r1 = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${first.id}/ack`, { sha256: first.sha256, bytes: first.bytes }, phone.token);
 assert.equal(r1.status, 200);
 assert.equal(r1.data.jobState, 'delivering');
 assert.equal(r1.data.acknowledgedCount, 1);
 assert.equal(r1.data.totalPhoneArtifacts, 3);
 assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).acknowledged, false);

 // 第2、3件 ACK（含重复 ACK 幂等）
 for (const art of exported.artifacts.slice(1)) {
  const dl = await rawRequest(server, 'GET', `jobs/${exported.id}/artifacts/${art.id}`, null, phone.token);
  assert.equal(dl.status, 200);
  assert.equal(crypto.createHash('sha256').update(dl.raw).digest('hex'), art.sha256);
  const ackRes = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${art.id}/ack`, { sha256: art.sha256, bytes: art.bytes }, phone.token);
  assert.equal(ackRes.status, 200);
 }
 const repeat = await rawRequest(server, 'POST', `jobs/${exported.id}/artifacts/${first.id}/ack`, { sha256: first.sha256, bytes: first.bytes }, phone.token);
 assert.equal(repeat.status, 200);
 assert.equal(repeat.data.jobState, 'acknowledged');
 assert.equal(repeat.data.acknowledgedCount, 3);
 assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).acknowledged, true);
 assert.ok(updated.some(x => x.id === exported.id && x.state === 'acknowledged'));
});

test('T045 端到端：手机上传 -> 门禁校验 -> 提交显影 -> 逐件下载ACK -> 释放storage租约', async t => {
 let exportsRoot;
 const encodeBitmap = () => Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xd9]);
 const { root, storage, sdk, server, pair, queue } = await setupServer(t, {
  encodeBitmap,
  worker: async job => {
   const icc = path.join(exportsRoot, 'srgb.icm');
   const rgb = path.join(exportsRoot, 'out-' + job.id + '.rgb');
   fs.mkdirSync(exportsRoot, { recursive: true });
   fs.writeFileSync(icc, minimalIcc());
   fs.writeFileSync(rgb, Buffer.alloc(12, 200));
   const plan = planRouting({
    sourceType: 'android',
    formats: job.formats,
    routing: { jpgTarget: 'phone', rawTarget: 'phone', targetDeviceId: job.deviceId }
   });
   return exportRendered({
    rendered: {
     np3Applied: true,
     parameter_count: 44,
     pixels: rgb,
     width: 2,
     height: 1,
     orientation: 1,
     sdkVersion: '1.47.0.3000',
     elapsedMs: 50,
     np3Sha256: job.np3Sha256,
     inputSha256: job.rawSha256
    },
    rawPath: job.rawPath,
    np3Path: job.np3Path,
    plan,
    managedRoot: path.join(exportsRoot, 'out'),
    iccPath: icc,
    encodeBitmap
   });
  }
 });
 exportsRoot = path.join(root, 'worker-out');
 const phone = await pair('端到端手机');

 // 门禁未开时 renderReady=false 且 POST jobs 返回 409
 assert.equal((await rawRequest(server, 'GET', 'capabilities', null, phone.token)).data.renderReady, false);
 assert.equal((await rawRequest(server, 'POST', 'jobs', {}, phone.token)).status, 409);

 // 上传合规 RAW + 合规 NP3 + 含 UDC 的 NP3
 async function upload(name, buf) {
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const begin = await rawRequest(server, 'POST', 'files', { name, bytes: buf.length, sha256: sha }, phone.token);
  assert.equal(begin.status, 201);
  const put = await rawRequest(server, 'PUT', 'files/' + begin.data.fileId, buf, phone.token, { 'X-Offset': '0' });
  assert.equal(put.status, 200);
  assert.equal(put.data.state, 'verified');
  return { fileId: begin.data.fileId, sha256: sha };
 }

 const rawUp = await upload('DSC_9999.NEF', Buffer.from('RAW_E2E_BYTES'));
 const np3Up = await upload('ok.NP3', validStaticNp3Bytes(false));
 const udcUp = await upload('udc.NP3', validStaticNp3Bytes(true));

 // 打开 SDK 门禁
 sdk.localRawReady = true;
 sdk.exportReady = true;
 const cap = await rawRequest(server, 'GET', 'capabilities', null, phone.token);
 assert.equal(cap.data.renderReady, true);
 assert.equal(cap.data.resultTransfer, true);
 assert.equal(cap.data.ackRequired, true);

 // 含 UDC 的 NP3 必须被拒绝
 const udcRes = await rawRequest(server, 'POST', 'jobs', { rawFileId: rawUp.fileId, np3FileId: udcUp.fileId, idempotencyKey: 'k-udc' }, phone.token);
 assert.equal(udcRes.status, 400);
 assert.match(udcRes.data.error, /UDC|曲线/);

 // 提交合法任务 + 幂等重复提交去重
 const submit1 = await rawRequest(server, 'POST', 'jobs', { rawFileId: rawUp.fileId, np3FileId: np3Up.fileId, idempotencyKey: 'k-e2e', formats: 'jpg_only' }, phone.token);
 assert.equal(submit1.status, 201);
 const submit2 = await rawRequest(server, 'POST', 'jobs', { rawFileId: rawUp.fileId, np3FileId: np3Up.fileId, idempotencyKey: 'k-e2e', formats: 'jpg_only' }, phone.token);
 assert.equal(submit2.status, 200);
 assert.equal(submit2.data.deduplicated, true);
 assert.equal(submit2.data.job.id, submit1.data.job.id);

 // 等待受控 worker 处理就绪
 for (let i = 0; i < 60 && queue.find(submit1.data.job.id).state !== 'ready'; i++) {
  await new Promise(r => setTimeout(r, 15));
 }
 const readyJob = await rawRequest(server, 'GET', `jobs/${submit1.data.job.id}`, null, phone.token);
 assert.equal(readyJob.data.job.state, 'ready');
 assert.equal(readyJob.data.job.artifacts.length, 1);

 // 收妥前已完成任务不能取消 (409)
 assert.equal((await rawRequest(server, 'POST', `jobs/${submit1.data.job.id}/cancel`, {}, phone.token)).status, 409);

 // 下载并 ACK，验证源输入租约被释放且可被后续配额淘汰
 const art = readyJob.data.job.artifacts[0];
 const dl = await rawRequest(server, 'GET', `jobs/${submit1.data.job.id}/artifacts/${art.id}`, null, phone.token);
 assert.equal(dl.status, 200);
 const ack = await rawRequest(server, 'POST', `jobs/${submit1.data.job.id}/artifacts/${art.id}/ack`, { sha256: art.sha256, bytes: art.bytes }, phone.token);
 assert.equal(ack.status, 200);
 assert.equal(ack.data.jobState, 'acknowledged');

 const rawRow = storage.rows.find(x => x.id === rawUp.fileId);
 const np3Row = storage.rows.find(x => x.id === np3Up.fileId);
 assert.equal(rawRow.leased, false);
 assert.equal(rawRow.acknowledged, true);
 assert.equal(np3Row.leased, false);
 assert.equal(np3Row.acknowledged, true);

 // 限制配额等于当前总占用后，申请释放rawUp+np3Up之和，验证已收妥的源件可被正常淘汰而未使用的udcUp保留
 const totalBefore = storage.usage(phone.deviceId);
 storage.limits.set(phone.deviceId, totalBefore);
 storage.reserve(phone.deviceId, rawRow.bytes + np3Row.bytes);
 assert.ok(!storage.rows.some(x => x.id === rawUp.fileId));
 assert.ok(!storage.rows.some(x => x.id === np3Up.fileId));
 assert.ok(storage.rows.some(x => x.id === udcUp.fileId));
});
