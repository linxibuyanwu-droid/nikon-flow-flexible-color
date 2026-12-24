'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const { rankLanInterfaces, isVirtualInterface } = require('../desktop/network.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Queue } = require('../desktop/queue.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { Journal } = require('../desktop/logs.cjs');
const { BridgeServer } = require('../desktop/server.cjs');

const base = path.resolve(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't046-network-tests');
fs.mkdirSync(base, { recursive: true });

function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function request(server, method, route, body) {
 return new Promise((resolve, reject) => {
  const bytes = body == null ? null : Buffer.from(JSON.stringify(body));
  const req = https.request({
   host: '127.0.0.1',
   port: server.status.port,
   path: '/v1/color-bridge/' + route,
   method,
   rejectUnauthorized: false,
   headers: bytes ? { 'Content-Length': bytes.length } : {}
  }, res => {
   const parts = [];
   res.on('data', b => parts.push(b));
   res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(parts).toString('utf8')) }));
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

test('T046 多网卡优选：物理WLAN/以太网优先于WSL/Hyper-V/VPN/APIPA虚拟网卡', () => {
 assert.equal(isVirtualInterface('vEthernet (WSL)', '172.24.0.1'), true);
 assert.equal(isVirtualInterface('以太网', '169.254.12.34'), true);
 assert.equal(isVirtualInterface('Clash', '198.18.0.1'), true);
 assert.equal(isVirtualInterface('WLAN', '192.168.31.88'), false);

 const ranked = rankLanInterfaces({
  'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.24.80.1' }],
  'VMware Network Adapter VMnet8': [{ family: 'IPv4', internal: false, address: '192.168.136.1' }],
  'Mihomo': [{ family: 'IPv4', internal: false, address: '198.18.0.1' }],
  'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  'WLAN': [{ family: 'IPv4', internal: false, address: '192.168.31.88' }],
  '以太网': [{ family: 'IPv4', internal: false, address: '10.0.0.5' }]
 });
 assert.equal(ranked[0].address, '192.168.31.88');
 assert.equal(ranked[0].virtual, false);
 assert.equal(ranked[1].address, '10.0.0.5');
 assert.equal(ranked[1].virtual, false);
 assert.ok(ranked.slice(2).every(x => x.virtual));
});

test('T046 端口占用自动回退、配对请求即时回调与拒绝清理', async t => {
 const root = tempDir(t);
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const log = new Journal(path.join(root, 'logs'));
 const sdk = new SdkManager(path.join(root, 'sdk'));
 const storage = new Storage(path.join(root, 'cache'));
 const queue = new Queue(path.join(root, 'jobs.json'), j => sdk.render(j), log);

 const holder = new BridgeServer({ root: path.join(root, 'tls-hold'), pairing, storage, queue, log, sdk, discovery: false });
 await holder.start(0);
 t.after(() => holder.close());

 const requested = [];
 const server = new BridgeServer({
  root: path.join(root, 'tls'),
  pairing,
  storage,
  queue,
  log,
  sdk,
  discovery: false,
  onPairRequested: info => requested.push(info)
 });
 // 请求一个已被占用的端口，开启 fallbackRandom 必须自动回退并成功监听
 const status = await server.start(holder.status.port, { fallbackRandom: true });
 t.after(() => server.close());
 assert.equal(status.listening, true);
 assert.notEqual(status.port, holder.status.port);

 // 手机发起配对后触发即时回调，电脑拒绝后 claim 必须返 403 且待审列表清空
 const begin = await request(server, 'POST', 'pair/request', { code: pairing.code, name: '被拒手机' });
 assert.equal(begin.status, 202);
 assert.equal(requested.length, 1);
 assert.equal(requested[0].name, '被拒手机');
 assert.equal(pairing.pending.size, 1);

 assert.equal(server.reject(begin.data.requestId), true);
 assert.equal(pairing.pending.size, 0);
 const claimed = await request(server, 'POST', 'pair/claim', begin.data);
 assert.equal(claimed.status, 403);
});
