'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { BridgeServer, resolvePhoneGroup } = require('../desktop/server.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
const { within, digest } = require('../desktop/core.cjs');

const read = file => fs.readFileSync(path.join(__dirname, '../desktop', file), 'utf8');
const main = read('main.cjs');
function temporaryRoot(t) {
 const dir = fs.mkdtempSync(path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't071-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function fixture(root, { jobs = [], desktopBatches = [], phoneWorkers = new Map() } = {}) {
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const cache = new Storage(path.join(root, 'cache'));
 const queue = { jobs, list: () => jobs, save() {} };
 const log = { write() {} };
 const config = { root: path.join(root, 'bridge'), storage: cache, queue, pairing, discovery: false, log };
 const server = new BridgeServer(config);
 const canceledSends = [];
 const handlers = {};
 const context = vm.createContext({
  root, fs, path, within, digest, queue, pairing, server, storage: cache, desktopBatches, phoneWorkers,
  phoneBatchCleanup: new Map(), activeTransfers: new Map(), journal: log, library: { items: [] },
  batchProgress: null, exportResults: [], exportFolders: [root], desktopDrain: null,
  outputFolders: results => ({ cacheFolder: results[0]?.cacheFolder }),
  cancelQueuedJobForDesktop: id => canceledSends.push(id),
  saveBatches() {}, broadcast() {}, bind(name, fn) { return handlers[name] = fn; }
 });
 const state = vm.runInContext(main.slice(main.indexOf('function phoneBatches('), main.indexOf('async function drainBatches('))+'\nphoneBatches',context);
 vm.runInContext(main.slice(main.indexOf(" bind('cancel-export'"), main.indexOf(" bind('open-export'")).replace(/ bind\('open-batch',[\s\S]*?\n \}\);\n/, ''), context);
 return { cache, pairing, state, server, handlers, config, context, canceledSends };
}

function phoneJob(overrides = {}) {
 return {
  id: 'job-1', deviceId: 'phone-a', sourceType: 'android', sourceEntry: 'local_filter', created: Date.now(),
  batchId: 'round-old', phoneGroupId: 'group-old', batchTotal: 21, phoneSettingsKey: 'same-settings',
  rawFileId: 'raw-1', state: 'acknowledged', result: { artifacts: [{ phone: true, acknowledged: true }] },
  ...overrides
 };
}

test('T071 旧 1/21 全 ACK 批次保持等待，收尾可重试，重启及删除均保留旧批隔离', async t => {
 const dir = temporaryRoot(t);
 const job = phoneJob();
 const jobs = [job];
 const view = fixture(dir, { jobs });
 const [waiting] = view.state();
 assert.equal(waiting.state, 'waiting');
 assert.equal(waiting.startedAt, 0);
 assert.equal(waiting.total - waiting.uploadedCount, 20);
 assert.equal(waiting.phonePending, false);
 assert.equal(waiting.abandonable, true);
 const request = { batchId: waiting.id, deviceId: job.deviceId, entry: job.sourceEntry };
 await view.handlers['abandon-phone-batch'](request);
 assert.equal((await view.handlers['abandon-phone-batch'](request)).alreadyEnded, true);
 assert.equal(view.state()[0].state, 'partial_ended');
 assert.equal(job.result.artifacts[0].acknowledged, true);
 const restarted = fixture(dir, { jobs });
 assert.equal(restarted.state()[0].state, 'partial_ended');
 assert.equal(restarted.server.isPhoneBatchClosed(job.deviceId, job.batchId), true);
 assert.equal(Boolean(restarted.server.isPhoneBatchClosed('phone-b', job.batchId)), false);
 assert.notEqual(resolvePhoneGroup(jobs, { deviceId: job.deviceId, batchId: 'round-new',
  phoneSettingsKey: job.phoneSettingsKey, defaultFolderName: 'new' }, 30).phoneGroupId, job.phoneGroupId);
 assert.equal(await restarted.handlers['delete-batch'](waiting.id), true);
 assert.equal(fixture(dir, { jobs }).state().length, 0);
 assert.equal(fixture(dir, { jobs }).server.isPhoneBatchClosed(job.deviceId, job.batchId), true);
});

test('T071 活跃手机批次立即取消，待 SDK 释放后只清理未完成暂存，随后可删除', async t => {
 const dir = temporaryRoot(t);
 const job = phoneJob({ state: 'rendering', result: undefined });
 let release;
 const done = new Promise(resolve => { release = resolve; });
 const view = fixture(dir, { jobs: [job], phoneWorkers: new Map([[job.id, done]]) });
 const folder = path.join(view.cache.root, job.rawFileId);
 fs.mkdirSync(folder);
 fs.writeFileSync(path.join(folder, 'photo.NEF'), 'pending');
 view.cache.rows.push({ id: job.rawFileId, path: folder, deviceId: job.deviceId, name: 'photo.NEF', state: 'verified' });
 const [batch] = view.state();
 assert.equal(batch.state, 'running');
 const cancel = view.handlers['abandon-phone-batch']({ batchId: batch.id, deviceId: job.deviceId, entry: job.sourceEntry });
 assert.equal(job.state, 'canceled');
 assert.equal(view.state()[0].state, 'canceled');
 assert.equal(fs.existsSync(folder), true);
 const deletion = view.handlers['delete-batch'](batch.id, true);
 release();
 assert.equal((await cancel).files, 1);
 assert.equal(await deletion, true);
 assert.equal(fs.existsSync(folder), false);
 assert.equal(view.state().length, 0);
});

test('T071 等待态可直接删记录与文件，保护同批原片和其它文件', async t => {
 const dir = temporaryRoot(t);
 const raw = path.join(dir, 'original.NEF'), jpg = path.join(dir, 'generated.jpg');
 fs.writeFileSync(raw, 'RAW');
 const jpgBytes = Buffer.from('JPG');
 fs.writeFileSync(jpg, jpgBytes);
 const job = phoneJob({ rawPath: raw, result: { artifacts: [
  { path: jpg, phone: true, acknowledged: true, bytes: jpgBytes.length, sha256: await digest(jpg) }, { path: raw, inPlaceRaw: true }
 ] } });
 const view = fixture(dir, { jobs: [job] });
 assert.equal(await view.handlers['delete-batch'](view.state()[0].id, true), true);
 assert.equal(fs.existsSync(jpg), false);
 assert.equal(fs.readFileSync(raw, 'utf8'), 'RAW');
 assert.equal(view.state().length, 0);
});

test('T071 本地运行与排队取消后即可发起删除，运行批次等写入结束才删除', async t => {
 const dir = temporaryRoot(t);
 const running = { id: 'active', state: 'running', startedAt: Date.now()-1234 };
 const queued = { id: 'next', state: 'queued' };
 const desktopBatches = [running, queued];
 const view = fixture(dir, { desktopBatches });
 let sdkCanceled = 0, drained;
 view.context.sdk = { cancelExport() { sdkCanceled++; } };
 view.context.desktopDrain = { batch: running, finished: new Promise(resolve => { drained = resolve; }) };
 view.handlers['cancel-export'](running.id);
 assert.equal(sdkCanceled, 1);
 assert.equal(running.state, 'canceled');
 assert.ok(running.elapsedMs >= 1234);
 const removed = view.handlers['delete-batch'](running.id);
 assert.equal(desktopBatches.length, 2);
 view.handlers['cancel-export'](queued.id);
 assert.equal(queued.state, 'canceled');
 await view.handlers['delete-batch'](queued.id);
 drained();
 await removed;
 assert.equal(desktopBatches.length, 0);
});

async function post(server, token, route, data) {
 const body = JSON.stringify(data);
 return new Promise((resolve, reject) => {
  const req = https.request({
   host: '127.0.0.1', port: server.status.port, path: '/v1/color-bridge/'+route,
   method: 'POST', rejectUnauthorized: false,
   headers: { Authorization: 'Bearer '+token, 'Content-Length': Buffer.byteLength(body) }
  }, res => { res.resume(); res.on('end',()=>resolve(res.statusCode)); });
  req.on('error',reject);
  req.end(body);
 });
}

test('T071 HTTPS 拒绝已结束批次的迟到 RAW 和作业，同设备新一轮可上传', async t => {
 const view = fixture(temporaryRoot(t));
 const dev = view.pairing.approve(view.pairing.challenge('127.0.0.1',view.pairing.code,'Test Phone'));
 view.server.savePhoneBatchClosure({ id: 'old', deviceId: dev.deviceId, tokens: ['round-old'], rawIds: ['old-raw'], summary: {} });
 const server = new BridgeServer({ ...view.config, sdk: { localRawReady: true }, encodeBitmap() {} });
 await server.start();
 t.after(() => server.close());
 const photo = { name: 'photo.NEF', bytes: 4, sha256: 'a'.repeat(64) };
 assert.equal(await post(server,dev.token,'files',{...photo,batchId:'round-old'}),409);
 assert.equal(await post(server,dev.token,'jobs',{batchId:'round-old',rawFileId:'old-raw',idempotencyKey:'late'}),409);
 assert.equal(await post(server,dev.token,'files',{...photo,batchId:'round-new'}),201);
 assert.equal(view.cache.rows.length, 1);
 assert.equal(view.cache.rows[0].batchId, 'round-new');
});

test('T071 计时跨小时保持同行，只改可见文本并在无活动时停表', () => {
 const app = read('ui/app.js'), html = read('ui/index.html'), css = read('ui/style.css');
 const code = app.slice(app.indexOf('const liveBatchStates='),app.indexOf('function renderBatches('));
 let now = 3623000, timer, intervals = 0, clears = 0, writes = 0;
 const node = { dataset: { batchStart: '1000' }, closest: () => false,
  get textContent(){return this.value;}, set textContent(value){writes++;this.value=value;} };
 let nodes = [node];
 const update = vm.runInNewContext(code+'\nupdateBatchElapsed',{
  document:{querySelectorAll:()=>nodes}, Date:{now:()=>now},
  setInterval(fn){intervals++;timer=fn;return 1;}, clearInterval(){clears++;}
 });
 update();
 assert.equal(node.textContent, '已用时 01:00:22');
 timer();
 assert.equal(writes, 1);
 now += 1000;
 timer();
 assert.equal(node.textContent, '已用时 01:00:23');
 nodes = [];
 timer();
 assert.equal(intervals, 1);
 assert.equal(clears, 1);
 assert.match(html, /batch-float-status[^\n]+batch-float-detail[^\n]+batch-float-elapsed/);
 assert.match(app, /summary.append\(clock\)/);
 assert.match(css, /\.row \.batch-summary,\.batch-float-card \.batch-float-status\{display:flex/);
});
