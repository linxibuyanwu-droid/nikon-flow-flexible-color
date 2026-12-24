'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const { rankLanInterfaces, isVirtualInterface } = require('../desktop/network.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
const { Library, readOrientation, withOrientationExif } = require('../desktop/imports.cjs');
const { orientRgb16, encodeTiff16, makeBatchFolderName, exportRendered } = require('../desktop/exporter.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { readNp3 } = require('../desktop/np3.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { Queue } = require('../desktop/queue.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { Journal } = require('../desktop/logs.cjs');

const base = path.resolve(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't049-tests');
fs.mkdirSync(base, { recursive: true });
function temp(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function request(server, method, route, body, token) {
 return new Promise((resolve, reject) => {
  const bytes = Buffer.isBuffer(body) ? body : body == null ? null : Buffer.from(JSON.stringify(body));
  const req = https.request({
   host: '127.0.0.1',
   port: server.status.port,
   path: '/v1/color-bridge/' + route,
   method,
   rejectUnauthorized: false,
   headers: {
    ...(bytes ? { 'Content-Length': bytes.length, 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
    ...(token ? { Authorization: 'Bearer ' + token } : {})
   }
  }, res => {
   const parts = [];
   res.on('data', b => parts.push(b));
   res.on('end', () => {
    const buf = Buffer.concat(parts);
    const ct = String(res.headers['content-type'] || '');
    resolve({ status: res.statusCode, headers: res.headers, body: ct.includes('json') && buf.length ? JSON.parse(buf) : buf });
   });
  });
  req.on('error', reject);
  req.end(bytes);
 });
}

test('T049 网卡识别过滤 192.168.137.* 与 本地连接* 并优先 WLAN', () => {
 const list = rankLanInterfaces({
  '本地连接* 12': [{ family: 'IPv4', internal: false, address: '192.168.137.1' }],
  '以太网': [{ family: 'IPv4', internal: false, address: '10.193.37.183' }],
  'WLAN': [{ family: 'IPv4', internal: false, address: '192.168.1.100' }],
  'vEthernet (Default Switch)': [{ family: 'IPv4', internal: false, address: '172.25.80.1' }]
 });
 assert.equal(list[0].address, '192.168.1.100');
 assert.equal(isVirtualInterface('本地连接* 12', '192.168.137.1'), true);
 assert.equal(isVirtualInterface('WLAN', '192.168.1.100'), false);
 const nonVirtual = list.filter(x => !x.virtual);
 assert.equal(nonVirtual.some(x => x.address === '192.168.137.1'), false);
});

test('T049 配对码自动配对、同 clientId 去重与双向保存策略乐观锁', async t => {
 const root = temp(t);
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const server = new BridgeServer({
  root: path.join(root, 'tls'),
  pairing,
  storage: new Storage(path.join(root, 'cache')),
  queue: new Queue(path.join(root, 'jobs.json'), async () => ({ ok: true })),
  log: new Journal(path.join(root, 'logs')),
  sdk: new SdkManager(path.join(root, 'sdk')),
  autoApprovePairing: true,
  discovery: false
 });
 await server.start();
 t.after(() => server.close());

 const req1 = await request(server, 'POST', 'pair/request', { code: pairing.code, name: '23127PN0CC', clientId: 'phone-guid-1' });
 assert.equal(req1.status, 202);
 assert.equal(req1.body.autoApproved, true);

 const claim1 = await request(server, 'POST', 'pair/claim', { requestId: req1.body.requestId, claim: req1.body.claim });
 assert.equal(claim1.status, 200);
 assert.ok(claim1.body.token);

 // Same clientId reconnects with new dynamic code -> in-place update, still only 1 device
 const req2 = await request(server, 'POST', 'pair/request', { code: pairing.code, name: '23127PN0CC', clientId: 'phone-guid-1' });
 assert.equal(req2.status, 202);
 const claim2 = await request(server, 'POST', 'pair/claim', { requestId: req2.body.requestId, claim: req2.body.claim });
 assert.equal(claim2.status, 200);
 assert.equal(pairing.devices.filter(d => !d.revoked).length, 1);
 assert.notEqual(claim2.body.token, claim1.body.token);
 assert.equal((await request(server, 'GET', 'capabilities', null, claim1.body.token)).status, 401);

 // Two-way policy GET / PUT + 409 optimistic concurrency check
 const p0 = await request(server, 'GET', 'policy', null, claim2.body.token);
 assert.equal(p0.status, 200);
 assert.equal(p0.body.policy.policyVersion, 1);

 const p1 = await request(server, 'PUT', 'policy', {
  policyVersion: 1,
  formats: 'tiff16_only',
  jpgTarget: 'both',
  rawTarget: 'pc'
 }, claim2.body.token);
 assert.equal(p1.status, 200);
 assert.equal(p1.body.policy.formats, 'tiff16_only');
 assert.equal(p1.body.policy.policyVersion, 2);

 const stale = await request(server, 'PUT', 'policy', { policyVersion: 1, formats: 'jpg_only' }, claim2.body.token);
 assert.equal(stale.status, 409);
 assert.equal(stale.body.policy.policyVersion, 2);
});

test('T049 竖屏 Orientation 读取/EXIF 注入、16-bit 无损 TIFF 编码与文件夹隔离', async t => {
 const root = temp(t);
 // Build minimal TIFF LE with IFD0 tag 274 (Orientation=8)
 const tiffHdr = Buffer.alloc(64);
 tiffHdr.write('II', 0);
 tiffHdr.writeUInt16LE(42, 2);
 tiffHdr.writeUInt32LE(8, 4);
 tiffHdr.writeUInt16LE(1, 8); // 1 entry
 tiffHdr.writeUInt16LE(274, 10); // Orientation
 tiffHdr.writeUInt16LE(3, 12); // SHORT
 tiffHdr.writeUInt32LE(1, 14);
 tiffHdr.writeUInt16LE(8, 18); // 270 deg CCW
 const fakeNef = path.join(root, 'portrait.NEF');
 fs.writeFileSync(fakeNef, tiffHdr);
 assert.equal(readOrientation(fakeNef), 8);

 const bareJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xD9]);
 const withExif = withOrientationExif(bareJpeg, 8);
 assert.equal(withExif[0], 0xFF);
 assert.equal(withExif[1], 0xD8);
 assert.equal(withExif[2], 0xFF);
 assert.equal(withExif[3], 0xE1); // APP1 Exif injected
 assert.equal(withExif.subarray(6, 12).toString('ascii'), 'Exif\0\0');

 // Verify orientRgb16 (3x2 image, 6 pixels, orientation=6 -> 2x3 image)
 const src16 = Buffer.alloc(3 * 2 * 6);
 for (let i = 0; i < 6; i++) {
  src16.writeUInt16LE(1000 * (i + 1), i * 6);
  src16.writeUInt16LE(1000 * (i + 1), i * 6 + 2);
  src16.writeUInt16LE(1000 * (i + 1), i * 6 + 4);
 }
 const rot6 = orientRgb16(src16, 3, 2, 6);
 assert.equal(rot6.width, 2);
 assert.equal(rot6.height, 3);
 // For orientation 6 (rotate 90 CW): top-left output is bottom-left source (x=0,y=1 -> index 3 -> 4000)
 assert.equal(rot6.bytes.readUInt16LE(0), 4000);

 // Verify encodeTiff16 uncompressed 16-bit RGB + ICC profile
 const icc = Buffer.alloc(128, 0);
 icc.write('RGB ', 16, 'ascii');
 icc.write('acsp', 36, 'ascii');
 const tiffOut = encodeTiff16(rot6.bytes, rot6.width, rot6.height, icc, { make: 'NIKON CORPORATION', model: 'NIKON Z 30' });
 assert.equal(tiffOut.subarray(0, 4).toString('binary'), 'II*\0');
 assert.equal(tiffOut.includes(icc), true);
 assert.ok(tiffOut.length > rot6.bytes.length + icc.length);

 // Export with skipCacheForPcOnly + single timestamped folder (use a real valid NP3 from repo)
 const realNp3Dir = path.resolve(__dirname, '../../../../滤镜包/全部滤镜_原版NP3');
 let np3 = null, parsedNp3 = null;
 for (const f of fs.readdirSync(realNp3Dir).filter(x => /\.np3$/i.test(x))) {
  const candidate = path.join(realNp3Dir, f);
  try { parsedNp3 = readNp3(candidate); np3 = path.join(root, 'look.NP3'); fs.copyFileSync(candidate, np3); break; } catch {}
 }
 assert.ok(np3 && parsedNp3, '需要仓库内支持静态44字段的原版 NP3 滤镜用于测试');
 const pixels = path.join(root, 'raw16.bin');
 fs.writeFileSync(pixels, src16);
 const iccFile = path.join(root, 'NKsRGB.icm');
 fs.writeFileSync(iccFile, icc);
 const pcOutRoot = path.join(root, 'pc_exports');
 const cacheOutRoot = path.join(root, 'cache_should_stay_empty');
 fs.mkdirSync(pcOutRoot, { recursive: true });
 fs.mkdirSync(cacheOutRoot, { recursive: true });

 const batchFolderName = makeBatchFolderName(pcOutRoot, new Date('2026-12-01T15:30:00Z'));
 assert.match(batchFolderName, /^\d{8}_\d{4}$/);
 const batchPcDir = path.join(pcOutRoot, batchFolderName);
 const res = await exportRendered({
  rawPath: fakeNef,
  np3Path: np3,
  rendered: {
   width: 3,
   height: 2,
   pixels,
   sdkVersion: '1.47.0',
   parameters: parsedNp3.values,
   np3Applied: true,
   parameter_count: 44,
   np3Sha256: parsedNp3.sha256,
   inputSha256: crypto.createHash('sha256').update(tiffHdr).digest('hex'),
   elapsedMs: 1200
  },
  plan: { outputs: [{ kind: 'raw', pc: true, phone: false }, { kind: 'nksc', pc: true, phone: false }, { kind: 'tiff16', pc: true, phone: false }], jpgTarget: 'pc', rawTarget: 'pc', targetDeviceId: null, pcOutputDir: pcOutRoot },
  managedRoot: cacheOutRoot,
  batchPcDir,
  batchName: batchFolderName,
  skipCacheForPcOnly: true,
  iccPath: iccFile,
  encodeBitmap: () => Buffer.from('unused')
 });
 assert.equal(fs.readdirSync(cacheOutRoot).length, 0);
 assert.ok(fs.existsSync(path.join(batchPcDir, 'portrait.NEF')));
 assert.ok(fs.existsSync(path.join(batchPcDir, 'portrait.tif')));
 assert.ok(fs.existsSync(path.join(batchPcDir, 'NKSC_PARAM', 'portrait.NEF.nksc')));
 assert.equal(res.width, 2);
 assert.equal(res.height, 3);
 assert.equal(res.bitDepth, 16);
});

test('T049 文件夹导入、滤镜库分类/批量删除、一键清空 RAW（保源片）与滤镜同步接口', async t => {
 const root = temp(t);
 const srcDir = path.join(root, 'source_mix');
 fs.mkdirSync(srcDir, { recursive: true });
 const raw1 = path.join(srcDir, 'IMG_001.NEF');
 const np31 = path.join(srcDir, 'F1.NP3');
 const np32 = path.join(srcDir, 'F2.NP3');
 fs.writeFileSync(raw1, 'RAW_1');
 fs.writeFileSync(np31, 'NP3_1');
 fs.writeFileSync(np32, 'NP3_2');

 const library = new Library(path.join(root, 'lib'));
 const rows = await library.importDirectory(srcDir, {
  recursive: false,
  category: (_src, name) => ({ group: '测试大类', collection: name.startsWith('F1') ? '子一' : '子二' })
 });
 assert.equal(rows.filter(x => x.status === 'imported').length, 3);

 const filtersBefore = library.list().filter(x => x.kind === 'filter');
 assert.equal(filtersBefore.length, 2);
 await library.updateFilterCategory([filtersBefore[0].id], '人像精选', '常用');
 assert.equal(library.find(filtersBefore[0].id).group, '人像精选');

 // Start BridgeServer with library wired and test filter sync endpoints
 const pairing = new Pairing(path.join(root, 'devices.json'));
 const server = new BridgeServer({
  root: path.join(root, 'tls'),
  pairing,
  storage: new Storage(path.join(root, 'cache')),
  queue: new Queue(path.join(root, 'jobs.json'), async () => ({ ok: true })),
  log: new Journal(path.join(root, 'logs')),
  sdk: new SdkManager(path.join(root, 'sdk')),
  library,
  autoApprovePairing: true,
  discovery: false
 });
 await server.start();
 t.after(() => server.close());
 const pairedReq = await request(server, 'POST', 'pair/request', { code: pairing.code, name: 'Phone', clientId: 'ph-1' });
 const pairedClaim = await request(server, 'POST', 'pair/claim', { requestId: pairedReq.body.requestId, claim: pairedReq.body.claim });
 const token = pairedClaim.body.token;

 const listRes = await request(server, 'GET', 'filters', null, token);
 assert.equal(listRes.status, 200);
 assert.equal(listRes.body.filters.length, 2);

 const dlRes = await request(server, 'GET', 'filters/' + filtersBefore[0].id, null, token);
 assert.equal(dlRes.status, 200);
 const filterMeta = library.find(filtersBefore[0].id);
 assert.equal(dlRes.body.toString(), fs.readFileSync(filterMeta.file, 'utf8'));

 const queuedPushes = server.queueFilterPush(pairedClaim.body.deviceId, [filtersBefore[0].id]);
 assert.equal(queuedPushes.length, 1);
 const pushedList = await request(server, 'GET', 'filters/pushed', null, token);
 assert.equal(pushedList.status, 200);
 assert.equal(pushedList.body.items.length, 1);
 const ackRes = await request(server, 'POST', `filters/pushed/${queuedPushes[0].pushId}/ack`, {
  sha256: filterMeta.sha256,
  bytes: filterMeta.bytes
 }, token);
 assert.equal(ackRes.status, 200);
 assert.equal(ackRes.body.acknowledged, true);

 // Clear RAWs and batch-remove filter: library cleans managed copies, original source files remain untouched!
 assert.equal(await library.clearRaws(), 1);
 assert.equal(library.list().filter(x => x.kind === 'raw').length, 0);
 assert.equal(await library.batchRemoveFilters([filtersBefore[1].id]), 1);
 assert.equal(library.list().filter(x => x.kind === 'filter').length, 1);
 assert.ok(fs.existsSync(raw1) && fs.existsSync(np32));
});
