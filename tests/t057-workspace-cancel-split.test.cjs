'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:https');

const { Queue } = require('../desktop/queue.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { BridgeServer } = require('../desktop/server.cjs');

const base = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't057-tests');
fs.mkdirSync(base, { recursive: true });

function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function reqHttps(server, method, route, body, token) {
 return new Promise((resolve, reject) => {
  const bytes = body == null ? undefined : Buffer.from(JSON.stringify(body));
  const headers = { Authorization: 'Bearer ' + token };
  if (bytes) {
   headers['Content-Type'] = 'application/json';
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
    resolve({ status: res.statusCode, data });
   });
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

test('T057 Queue.cancelFromDesktop 支持取消待收/传输任务并保留手机端 409 契约与 pending-send 更新', async t => {
 const dir = tempDir(t);
 const pairing = new Pairing(path.join(dir, 'devices.json'));
 const storage = new Storage(path.join(dir, 'cache'));
 const dev = pairing.approve(pairing.challenge('127.0.0.1', pairing.code, 'Xiaomi 15'));
 const queue = new Queue(path.join(dir, 'jobs.json'), async () => ({}));
 const server = new BridgeServer({
  root: path.join(dir, 'bridge'),
  pairing,
  storage,
  queue,
  log: { write() {} },
  sdk: { state: () => ({ localRawReady: true }) },
  encodeBitmap() {},
  discovery: false
 });
 await server.start();
 t.after(() => server.close());

 const exportDir = path.join(dir, 'exports', 'batch1');
 fs.mkdirSync(exportDir, { recursive: true });
 const manifestPath = path.join(exportDir, 'export-manifest.json');
 const pendingPath = path.join(exportDir, 'pending-send.json');
 const jpgPath = path.join(exportDir, 'DSC_0001.jpg');
 fs.writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
 fs.writeFileSync(manifestPath, '{}');
 fs.writeFileSync(pendingPath, JSON.stringify({ id: 'j1', state: 'pending', acknowledged: false }));

 const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const artId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 queue.jobs.push({
  id: jobId,
  deviceId: dev.deviceId,
  idempotencyKey: 'k-ready',
  sourceType: 'desktop',
  state: 'ready',
  name: 'DSC_0001.NEF',
  result: {
   id: jobId,
   manifest: manifestPath,
   artifacts: [{ id: artId, kind: 'jpg', name: 'DSC_0001.jpg', path: jpgPath, bytes: 4, sha256: 'a'.repeat(64), phone: true }]
  }
 });
 queue.save();

 // 手机端 POST jobs/{id}/cancel 对已成片 ready 任务仍保持拒绝 (409)
 const mobileCancel = await reqHttps(server, 'POST', `jobs/${jobId}/cancel`, {}, dev.token);
 assert.equal(mobileCancel.status, 409);
 assert.equal(queue.find(jobId).state, 'ready');

 // 电脑端调用 cancelFromDesktop 成功取消并更新 pending-send.json，且不影响硬盘上的正式成品文件
 const canceled = queue.cancelFromDesktop(jobId);
 assert.ok(canceled);
 assert.equal(canceled.state, 'canceled');
 server.syncPendingSend(canceled);
 const pendingDoc = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
 assert.equal(pendingDoc.state, 'canceled');
 assert.equal(pendingDoc.acknowledged, false);
 assert.ok(fs.existsSync(jpgPath), '取消发送手机绝不能删除电脑成品 JPG');

 // 取消后手机继续请求下载或 ACK 必须返回 409 拒绝
 const dlAfter = await reqHttps(server, 'GET', `jobs/${jobId}/artifacts/${artId}`, null, dev.token);
 assert.equal(dlAfter.status, 409);

 // 已收妥 (acknowledged) 的任务不可再被桌面取消
 const doneId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 queue.jobs.push({ id: doneId, deviceId: dev.deviceId, idempotencyKey: 'k-done', state: 'acknowledged' });
 assert.equal(queue.cancelFromDesktop(doneId), null);
});

test('T057 设置工作目录、手机备份目录解耦、发送取消按钮及画布右下角对照与左右滑块对比契约', () => {
 const mainJs = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
 const preloadJs = fs.readFileSync(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
 const html = fs.readFileSync(path.join(__dirname, '../desktop/ui/index.html'), 'utf8');
 const js = fs.readFileSync(path.join(__dirname, '../desktop/ui/app.js'), 'utf8');
 const css = fs.readFileSync(path.join(__dirname, '../desktop/ui/style.css'), 'utf8');
 const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));

 assert.equal(pkg.version, '5.0.0-preview.40');
 assert.match(preloadJs, /chooseWorkspaceDir/);
 assert.match(preloadJs, /openWorkspaceDir/);
 assert.match(preloadJs, /cancelPhoneSend/);
 assert.match(mainJs, /bind\('choose-workspace-dir'/);
 assert.match(mainJs, /bind\('open-workspace-dir'/);
 assert.match(mainJs, /bind\('cancel-phone-send'/);
 // 手机来图默认备份目录不得混用 defaultPcOutputDir / workspaceDir
 assert.match(mainJs, /settings\.phonePcOutputDir\s*\|\|\s*path\.join\(root,\s*'phone-backups'/);

 assert.match(html, /id="choose-workspace-dir"/);
 assert.match(html, /id="open-workspace-dir"/);
 assert.match(html, /id="workspace-dir-path"/);
 assert.match(html, /手机文件备份目录（手机 → 电脑）/);
 assert.match(html, /id="canvas-compare-dock"[\s\S]*id="compare-original"[\s\S]*id="compare-split-toggle"/);
 assert.match(html, /id="photo-compare-original"/);
 assert.match(html, /id="compare-divider"/);
 assert.match(css, /\.canvas-compare-dock\{[^}]*right:\s*12px;[^}]*bottom:\s*12px/);
 assert.match(css, /\.compare-original-layer\{[^}]*clip-path:\s*inset/);
 assert.match(js, /toggleSplitCompare/);
 assert.match(js, /setSplitPct/);
 assert.match(js, /flow\.cancelPhoneSend/);
 assert.match(js, /'取消发送'/);
});
