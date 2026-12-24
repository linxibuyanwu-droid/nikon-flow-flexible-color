'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const https = require('node:https');
const { once } = require('node:events');
const { Pairing } = require('../desktop/pairing.cjs');
const { BridgeServer } = require('../desktop/server.cjs');

function bridge(t, discovery = false) {
 const root = fs.mkdtempSync(path.join(process.env.TEMP, 't072-'));
 const logs = [];
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const instance = new BridgeServer({ root, pairing, discovery, discoveryPort: 0,
  log: { write: (...args) => logs.push(args) }, sdk: { state: () => ({ status: 'ready' }) } });
 t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
 return { instance, logs, pairing };
}

test('T072 HTTPS keeps a real socket reusable and advertises bridge metadata', async t => {
 const { instance, pairing } = bridge(t);
 const device = pairing.approve(pairing.challenge('127.0.0.1', pairing.code, 'T072'));
 await instance.start();
 const server = instance.server;
 assert.deepEqual([server.keepAliveTimeout, server.headersTimeout, server.requestTimeout, server.timeout],
  [65000, 70000, 120000, 120000]);
 const agent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });
 t.after(() => agent.destroy());
 const request = () => new Promise((resolve, reject) => {
  const req = https.get({ hostname: '127.0.0.1', port: instance.status.port, agent,
   headers: { Authorization: 'Bearer ' + device.token }, path: '/v1/color-bridge/capabilities' }, res => {
    const body = [];
    res.on('data', chunk => body.push(chunk));
    res.on('end', () => {
     try { resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(body)), reused: req.reusedSocket }); }
     catch (error) { reject(error); }
    });
   });
   req.on('error', reject);
 });
 const { status, data } = await request();
 assert.equal(status, 200);
 assert.equal(data.apiVersion, 1);
 assert.match(data.hostName, /^[\p{L}\p{N}_.-]{1,64}$/u);
 assert.equal(data.keepAliveTimeoutMs, 65000);
 assert.equal((await request()).reused, true);
});

for (const transient of [true, false]) {
 test('T072 occupied port ' + (transient ? 'recovers the original port' : 'falls back after retries'), async t => {
  const { instance, logs } = bridge(t);
  const holder = net.createServer().listen(0, '0.0.0.0');
  await once(holder, 'listening');
  t.after(() => { if (holder.listening) holder.close(); });
  const port = holder.address().port;
  // Warm the certificate so the release is timed against bind, not key generation.
  await instance.start();
  await instance.close();
  if (transient) setTimeout(() => holder.close(), 200);
  const start = Date.now();
  await instance.start(port, { fallbackRandom: true });
  assert.equal(instance.status.port === port, transient);
  assert.ok(Date.now() - start >= (transient ? 200 : 725));
  assert.equal(logs.some(([, event]) => event === 'bridge.port.fallback'), !transient);
 });
}

test('T072 UDP runtime failure recovers once and Windows power events invoke recovery', async t => {
 const { instance, logs } = bridge(t, true);
 await instance.start();
 const old = instance.discovery;
 assert.ok(instance.status.discovery);
 old.emit('error', Object.assign(new Error('network down'), { code: 'ENETDOWN' }));
 assert.equal(instance.status.discovery, false);
 assert.equal(instance.discovery, null);
 const results = await Promise.all([instance.ensureDiscoveryAlive(), instance.ensureDiscoveryAlive()]);
 assert.deepEqual(results, [true, false]);
 assert.ok(instance.status.discovery);
 assert.notEqual(instance.discovery, old);
 assert.equal(logs.filter(([, event]) => event === 'bridge.discovery.recovered').length, 1);
 const main = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
 assert.match(main, /powerMonitor\.on\('resume', refreshBridge\)/);
 assert.match(main, /powerMonitor\.on\('unlock-screen', refreshBridge\)/);
 assert.match(main, /await server\?\.ensureDiscoveryAlive\?\.\(\)/);
 assert.ok(main.indexOf("powerMonitor.on('resume', refreshBridge)") < main.indexOf('if (smoke) {'),
  'powerMonitor recovery hooks must register outside the smoke-only branch');
});

test('T072 pairing.cjs retains T068 passwordless anti-hijack contract', t => {
 const root = fs.mkdtempSync(path.join(process.env.TEMP, 't072-pair-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const pair = new Pairing(path.join(root, 'devices.json'));
 const original = pair.approve(pair.challenge('127.0.0.1', pair.code, '原设备', 'shared-client'));
 const passwordless = pair.approve(pair.challengePasswordless('127.0.0.1', '新免密设备', 'shared-client'));
 assert.notEqual(passwordless.deviceId, original.deviceId);
 assert.notEqual(passwordless.token, original.token);
 assert.ok(pair.auth(original.token), 'original token must remain valid');
 assert.ok(pair.auth(passwordless.token), 'new passwordless device gets isolated credentials');
});

