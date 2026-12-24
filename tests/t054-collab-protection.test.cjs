'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { Pairing } = require('../desktop/pairing.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Queue } = require('../desktop/queue.cjs');
const { Library } = require('../desktop/imports.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { obfuscateCjs, protectAppDir } = require('../scripts/pack-protected.cjs');

const baseTemp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't054-tests');
fs.mkdirSync(baseTemp, { recursive: true });
function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(baseTemp, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function reqHttps(server, method, route, body = null, token = null, headers = {}) {
 return new Promise((resolve, reject) => {
  const bytes = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
  const req = https.request({
   host: '127.0.0.1',
   port: server.status.port,
   path: '/v1/color-bridge/' + route,
   method,
   rejectUnauthorized: false,
   headers: {
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(bytes ? { 'Content-Length': bytes.length, ...(Buffer.isBuffer(body) ? {} : { 'Content-Type': 'application/json' }) } : {}),
    ...headers
   }
  }, res => {
   const chunks = [];
   res.on('data', b => chunks.push(b));
   res.on('end', () => {
    const buf = Buffer.concat(chunks);
    let data = buf;
    try { data = JSON.parse(buf.toString('utf8')); } catch (_) {}
    resolve({ status: res.statusCode, headers: res.headers, data, raw: buf });
   });
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

function sampleNp3(name) {
 return fs.readFileSync(path.join('E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3', name));
}

test('T054 悬浮窗右上角为无边框居中 SVG 叉号，设备页与设置页含保存路径与备份选项', () => {
 const dropHtml = fs.readFileSync(path.join(__dirname, '../desktop/ui/drop.html'), 'utf8');
 const dropCss = fs.readFileSync(path.join(__dirname, '../desktop/ui/drop.css'), 'utf8');
 assert.match(dropHtml, /<title>悬浮导入<\/title>/);
 assert.doesNotMatch(dropHtml, /id="close"/);
 assert.match(dropCss, /#drop\{[^}]*flex-direction:column;[^}]*border-radius:999px/);
 assert.match(fs.readFileSync(path.join(__dirname, "../desktop/ui/drop.js"), "utf8"), /contextmenu[^\n]*flow\.hideFloat\(\)/);

 const html = fs.readFileSync(path.join(__dirname, '../desktop/ui/index.html'), 'utf8');
 assert.match(html, /id="choose-phone-output"/);
 assert.match(html, /id="open-phone-output"/);
 assert.match(html, /id="sync-filters-now"/);
 assert.match(html, /id="filter-sync-mode"/);
 assert.match(html, /id="auto-new-backup"/);
 assert.match(html, /id="live-gap-minutes"/);
});

test('T054 手机批次合并(batchId/batchTotal)、即拍30分钟断连分目录及phoneBatches合并与删记录', async t => {
 const root = tempDir(t);
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const storage = new Storage(path.join(root, 'cache'));
 const library = new Library(path.join(root, 'lib'));
 const settings = { liveShootGapMinutes: 30, autoStartNewBackupFolder: true };
 const pending = pairing.challenge('127.0.0.1', pairing.code, 'Xiaomi 15');
 const device = pairing.approve(pending);
 const queue = new Queue(path.join(root, 'jobs.json'), async job => ({
  folder: path.join(root, 'pc-out', job.batchFolderName || 'default'),
  batchFolderName: job.batchFolderName,
  artifacts: []
 }));
 const server = new BridgeServer({
  root: path.join(root, 'bridge'),
  pairing,
  storage,
  queue,
  library,
  log: { write() {} },
  sdk: { localRawReady: true, exportReady: true, state() { return { localRawReady: true, exportReady: true }; } },
  encodeBitmap() {},
  discovery: false,
  getSettings: () => settings
 });
 await server.start();
 t.after(() => server.close());

 const cap = await reqHttps(server, 'GET', 'capabilities', null, device.token);
 assert.equal(cap.status, 200);
 assert.equal(cap.data.supportsFilterSync, true);
 assert.equal(cap.data.supportsLiveSession, true);
 assert.equal(cap.data.supportsBatchMeta, true);

 const pol = await reqHttps(server, 'GET', 'policy', null, device.token);
 assert.equal(pol.data.policy.jpegQuality, 100);
 assert.equal(pol.data.backupSettings.liveShootGapMinutes, 30);
 assert.equal(pol.data.backupSettings.instantGapMinutes, 30);

 const stageFile = (name, bytes) => {
  const fid = crypto.randomUUID(), dir = path.join(storage.root, fid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), bytes);
  storage.rows.push({ id: fid, deviceId: device.deviceId, path: dir, name, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), state: 'verified', leased: true });
  return fid;
 };
 const raw1 = stageFile('DSC_0001.NEF', Buffer.from('RAW1'));
 const raw2 = stageFile('DSC_0002.NEF', Buffer.from('RAW2'));
 const np3 = stageFile('07_FUFU_Cinematic_Contrast.np3', sampleNp3('07_FUFU_Cinematic_Contrast.np3'));
 storage.save();

 const j1 = await reqHttps(server, 'POST', 'jobs', { rawFileId: raw1, np3FileId: np3, idempotencyKey: 'b1-1', batchId: 'mobile-batch-01', batchTotal: 2, batchTag: '20261202_1220' }, device.token);
 const j2 = await reqHttps(server, 'POST', 'jobs', { rawFileId: raw2, np3FileId: np3, idempotencyKey: 'b1-2', batchId: 'mobile-batch-01', batchTotal: 2, batchTag: '20261202_1220' }, device.token);
 assert.equal(j1.status, 201);
 assert.equal(j2.status, 201);
 assert.equal(j2.data.job.batchId, 'mobile-batch-01');
 assert.equal(j2.data.job.batchTotal, 2);

 const jInst1 = await reqHttps(server, 'POST', 'jobs', { rawFileId: raw1, np3FileId: np3, idempotencyKey: 'inst-1', sessionMode: 'instant', instantSessionKey: 'instant_sess_01' }, device.token);
 const jInst2 = await reqHttps(server, 'POST', 'jobs', { rawFileId: raw2, np3FileId: np3, idempotencyKey: 'inst-2', sessionMode: 'instant', instantSessionKey: 'instant_sess_01' }, device.token);
 assert.equal(jInst1.status, 201);
 assert.equal(jInst2.status, 201);
 assert.equal(jInst1.data.job.batchMode, 'live_shoot');
 assert.equal(jInst1.data.job.sessionId, jInst2.data.job.sessionId);
 assert.equal(jInst1.data.job.batchFolderName, jInst2.data.job.batchFolderName);
 assert.match(jInst1.data.job.batchFolderName, /-$/);

 const mainSrc = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
 const startFn = mainSrc.indexOf('function phoneBatches(');
 const endFn = mainSrc.indexOf('async function drainBatches(', startFn);
 assert.ok(startFn >= 0 && endFn > startFn);
 const phoneBatches = vm.runInNewContext('(' + mainSrc.slice(startFn, endFn).trim() + ')', { queue, pairing, storage, path, activeTransfers: new Map() });
 const grouped = phoneBatches();
 assert.equal(grouped.length, 2, '同 batchId 的两张手机照片合并为 1 条记录，同 instantSession 的两张合并为 1 条记录');
 assert.equal(grouped[0].total, 2);
 assert.equal(grouped[1].total, 2);

 // 即拍即传会话与 30 分钟超时切换新文件夹测试
 server.liveSessions.clear();
 const t0 = Date.UTC(2026, 11, 2, 12, 0, 0);
 const s1 = server.resolveLiveSession(device.deviceId, '07_FUFU_Cinematic_Contrast.np3', null, t0);
 assert.match(s1.folderName, /-$/);
 assert.equal(s1.reused, false);
 const s2 = server.resolveLiveSession(device.deviceId, '07_FUFU_Cinematic_Contrast.np3', s1.sessionId, t0 + 10 * 60000);
 assert.equal(s2.reused, true);
 assert.equal(s2.folderName, s1.folderName);
 const s3 = server.resolveLiveSession(device.deviceId, '07_FUFU_Cinematic_Contrast.np3', s1.sessionId, t0 + 41 * 60000);
 assert.equal(s3.reused, false);
 assert.notEqual(s3.sessionId, s1.sessionId);
 settings.autoStartNewBackupFolder = false;
 const s4 = server.resolveLiveSession(device.deviceId, '07_FUFU_Cinematic_Contrast.np3', s3.sessionId, t0 + 105 * 60000);
 assert.equal(s4.reused, true);
});

test('T054 双端滤镜同步四种原则 + .NP3 上传与按 SHA 下载 + 源码AES加密与ASAR封装', async t => {
 const root = tempDir(t);
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const storage = new Storage(path.join(root, 'cache'));
 const queue = new Queue(path.join(root, 'jobs.json'), async () => ({}));
 const library = new Library(path.join(root, 'lib'));
 const tmpNp3Dir = path.join(root, 'src-np3');
 fs.mkdirSync(tmpNp3Dir, { recursive: true });
 const f1Path = path.join(tmpNp3Dir, '07_FUFU_Cinematic_Contrast.np3');
 fs.writeFileSync(f1Path, sampleNp3('07_FUFU_Cinematic_Contrast.np3'));
 await library.import([f1Path], { group: '精选', collection: '电影' });

 const pending = pairing.challenge('127.0.0.1', pairing.code, 'Xiaomi 15');
 const device = pairing.approve(pending);
 const server = new BridgeServer({
  root: path.join(root, 'bridge'), pairing, storage, queue, library, log: { write() {} },
  sdk: { localRawReady: true, exportReady: true }, encodeBitmap() {}, discovery: false
 });
 await server.start();
 t.after(() => server.close());

 const man = await reqHttps(server, 'GET', 'filters/manifest', null, device.token);
 assert.equal(man.status, 200);
 assert.equal(man.data.total, 1);

 const pcSha = man.data.filters[0].sha256;
 const bySha = await reqHttps(server, 'GET', 'filters/by-sha/' + pcSha, null, device.token);
 assert.equal(bySha.status, 200);
 assert.equal(crypto.createHash('sha256').update(bySha.raw).digest('hex'), pcSha);

 const f2Bytes = sampleNp3('09_CyanFilms2_Cyan_Cinema.np3');
 const f2Sha = crypto.createHash('sha256').update(f2Bytes).digest('hex');
 for (const mode of ['latest', 'merge', 'prefer_pc', 'prefer_phone']) {
  const syncRes = await reqHttps(server, 'POST', 'filters/sync', {
   mode,
   updatedAt: '2099-01-01T00:00:00.000Z',
   items: [{ name: '09_CyanFilms2_Cyan_Cinema.np3', sha256: f2Sha, group: '手机组', collection: '冷调' }]
  }, device.token);
  assert.equal(syncRes.status, 200);
  if (mode === 'prefer_pc') {
   assert.equal(syncRes.data.pcOnly.length, 1);
   assert.equal(syncRes.data.phoneOnly.length, 0);
  } else if (mode === 'prefer_phone' || mode === 'latest') {
   assert.equal(syncRes.data.phoneOnly.length, 1);
   assert.equal(syncRes.data.pcOnly.length, 0);
  } else {
   assert.equal(syncRes.data.pcOnly.length, 1);
   assert.equal(syncRes.data.phoneOnly.length, 1);
  }
 }

 const up = await reqHttps(server, 'POST', 'filters/upload', f2Bytes, device.token, {
  'Content-Type': 'application/octet-stream',
  'X-File-Name': encodeURIComponent('09_CyanFilms2_Cyan_Cinema.np3'),
  'X-File-SHA256': f2Sha,
  'X-Filter-Group': encodeURIComponent('手机导入')
 });
 assert.equal(up.status, 200);
 assert.equal(up.data.filter.sha256, f2Sha);
 assert.equal(library.items.filter(x => x.kind === 'filter').length, 2);

 // 源码混淆与 ASAR 封装运行验证
 const obf = obfuscateCjs('module.exports = { ok: 42, secretProtocol: "nikon_aes_secret" };', 'demo.cjs');
 assert.doesNotMatch(obf, /secretProtocol/);
 const mod = { exports: {} };
 vm.runInNewContext('(function(exports,require,module,__filename,__dirname){' + obf + '})', { require, Buffer, console })(mod.exports, require, mod, 'demo.cjs', root);
 assert.equal(mod.exports.ok, 42);
 assert.equal(mod.exports.secretProtocol, 'nikon_aes_secret');

 const fakeRes = path.join(root, 'resources');
 const fakeApp = path.join(fakeRes, 'app');
 fs.mkdirSync(path.join(fakeApp, 'desktop/ui'), { recursive: true });
 fs.mkdirSync(path.join(fakeApp, 'docs'), { recursive: true });
 fs.writeFileSync(path.join(fakeApp, 'docs/SECRET.md'), 'secret');
 fs.writeFileSync(path.join(fakeApp, 'README.md'), 'readme');
 fs.writeFileSync(path.join(fakeApp, 'package.json'), '{"name":"test","main":"desktop/main.cjs"}');
 fs.writeFileSync(path.join(fakeApp, 'desktop/np3.cjs'), 'const secretTag = 0x1400; module.exports = { secretTag };');
 fs.writeFileSync(path.join(fakeApp, 'desktop/ui/app.css'), '/* comment */\nbody { color: #fff; }\n');

 const packed = protectAppDir(fakeApp, { removeSourceDir: true });
 assert.equal(fs.existsSync(fakeApp), false, '明文 resources/app 目录封装后必须移除');
 assert.equal(fs.existsSync(packed.asarPath), true);
 const asarBytes = fs.readFileSync(packed.asarPath);
 assert.equal(asarBytes.includes(Buffer.from('secretTag')), false, '核心 CJS 标识符不得以明文出现在 app.asar 中');
 assert.equal(asarBytes.includes(Buffer.from('SECRET.md')), false, 'docs 目录不得封入 app.asar');
});
