'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { randomUUID, createHash } = require('node:crypto');
const { BridgeServer, TransferRateTracker, formatTransferRate } = require('../desktop/server.cjs');
const { Storage } = require('../desktop/storage.cjs');

test('T051 速率单位、窗口淘汰、节流和完成百分比', () => {
 assert.equal(formatTransferRate(0), '0 KB/s');
 assert.equal(formatTransferRate(1023 * 1024), '1023 KB/s');
 assert.equal(formatTransferRate(1048576), '1.0 MB/s');
 assert.equal(formatTransferRate(19 * 1048576), '19.0 MB/s');
 let now = 0;
 const updates = [];
 const tracker = new TransferRateTracker({ total: 400 }, x => updates.push(x), { now: () => now });
 now = 100; tracker.update(100, 100);
 now = 200; tracker.update(100, 200);
 assert.equal(updates.length, 1);
 now = 500; tracker.update(100, 300);
 assert.equal(updates.at(-1).bytesPerSec, 600);
 assert.equal(updates.at(-1).percent, 75);
 now = 2200; tracker.update(60, 360);
 assert.equal(updates.at(-1).bytesPerSec, 160 / 1.8);
 tracker.update(100, 460, true);
 assert.equal(updates.at(-1).percent, 100);
 assert.equal(updates.at(-1).done, true);
});

async function waitForDone(updates, start) {
 for (let i = 0; i < 100; i++) {
  const events = updates.slice(start);
  if (events.some(x => x.done)) return events;
  await new Promise(resolve => setTimeout(resolve, 20));
 }
 assert.fail('缺少传输结束事件');
}

function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function request(server, method, route, bytes, headers = {}, abort = false) {
 return new Promise((resolve, reject) => {
  const req = https.request({
   hostname: '127.0.0.1', port: server.status.port, path: '/v1/color-bridge/' + route,
   method, rejectUnauthorized: false, headers: {
    Authorization: 'Bearer fixture', ...(bytes ? { 'Content-Length': bytes.length } : {}), ...headers
   }
  }, res => {
   const chunks = [];
   res.on('error', error => { if (!abort) reject(error); });
   res.on('data', chunk => {
    if (abort) { req.destroy(); resolve(res.statusCode); }
    else chunks.push(chunk);
   });
   res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

test('T051 HTTPS 上传续传、返图 Range、HEAD 和断流清理', { timeout: 25000 }, async t => {
 const temp = fs.mkdtempSync(path.join(process.env.TEMP, 't051-https-'));
 const storage = new Storage(path.join(temp, 'cache'));
 const updates = [];
 const device = { id: 'phone-fixture' };
 const jobId = randomUUID(), artifactId = randomUUID();
 const artifactPath = path.join(temp, 'demo.jpg');
 const artifactBytes = Buffer.alloc(16 * 1024 ** 2, 0x42);
 fs.writeFileSync(artifactPath, artifactBytes);
 const job = { id: jobId, state: 'ready', result: { artifacts: [{
  id: artifactId, phone: true, kind: 'jpg', name: 'demo.jpg',
  bytes: artifactBytes.length, sha256: sha(artifactBytes), path: artifactPath
 }] } };
 const server = new BridgeServer({
  root: path.join(temp, 'bridge'), storage, discovery: false, log: { write() {} },
  pairing: { auth: token => token === 'fixture' ? device : null },
  queue: { find: (id, owner) => id === jobId && owner === device.id ? job : null, save() {} },
  onTransferProgress: value => updates.push(value)
 });
 t.after(async () => { await server.close(); fs.rmSync(temp, { recursive: true, force: true }); });
 await server.start();
 const raw = Buffer.alloc(256 * 1024, 0x33);
 const declared = await request(server, 'POST', 'files', Buffer.from(JSON.stringify({ name: 'demo.NEF', bytes: raw.length, sha256: sha(raw) })));
 assert.equal(declared.status, 201);
 const upload = 'files/' + JSON.parse(declared.body).fileId;
 for (const offset of [0, raw.length / 2]) {
  const reply = await request(server, 'PUT', upload, raw.subarray(offset, offset + raw.length / 2), { 'x-offset': offset });
  assert.equal(reply.status, 200);
 }
 const rx = updates.filter(x => x.direction === 'receiving');
 assert.ok(rx.some(x => !x.done && x.bytesPerSec > 0));
 assert.deepEqual(rx.filter(x => x.done).map(x => x.percent), [50, 100]);
 assert.equal(rx.at(-1).transferred, raw.length);

 const artifact = 'jobs/' + jobId + '/artifacts/' + artifactId;
 const before = updates.length;
 assert.equal((await request(server, 'HEAD', artifact)).status, 200);
 assert.equal(updates.length, before);
 const range = await request(server, 'GET', artifact, null, { Range: 'bytes=1024-263167' });
 assert.equal(range.status, 206);
 assert.deepEqual(range.body, artifactBytes.subarray(1024, 263168));
 let tx = await waitForDone(updates, before);
 assert.ok(tx.some(x => !x.done && x.bytesPerSec > 0 && x.jobId === jobId));
 assert.equal(tx.at(-1).percent, 100);
 assert.equal(tx.at(-1).done, true);
 assert.ok(tx.every(x => !Object.hasOwn(x, 'path')));
 const abortStart = updates.length;
 assert.equal(await request(server, 'GET', artifact, null, {}, true), 200);
 tx = await waitForDone(updates, abortStart);
 assert.equal(tx[0].direction, 'delivering');
 assert.equal(tx.at(-1).done, true);
 assert.ok(tx.at(-1).transferred < artifactBytes.length);
 assert.equal(tx.filter(x => x.done).length, 1);
});
