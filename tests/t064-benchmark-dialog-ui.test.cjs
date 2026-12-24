const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { selectDiscoveryReplySourceIp } = require('../desktop/server.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'desktop', 'ui', name), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('benchmark uses four fixed action columns and renders independent, ordered rows', () => {
 const css = read('style.css');
 assert.match(css, /width:min\(680px,92vw\)/);
 assert.match(css, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
 assert.match(css, /white-space:nowrap/);
 const html = read('index.html');
 assert.match(html, /id="sdk-benchmark-summary" hidden/);
 assert.match(html, /id="sdk-benchmark-choose">选择 RAW 样片/);
 assert.match(html, /id="sdk-benchmark-start" class="primary" disabled[^>]+>开始测速/);
 assert.match(html, /id="sdk-benchmark-cancel" class="danger-outline" hidden>取消测速/);
 assert.match(html, /id="sdk-benchmark-apply" class="primary" hidden>应用推荐/);
 assert.match(html, /id="sdk-benchmark-close">稍后再试/);
 assert.match(css, /button:disabled\{cursor:not-allowed/);
 const node = () => ({
  children: [], classList: new Set(), textContent: '',
  replaceChildren() { this.children = []; this.textContent = ''; },
  append(child) { this.children.push(child); }
 });
 const report = node(), summary = node();
 const app = read('app.js');
 const render = vm.runInNewContext(
  '(' + app.slice(app.indexOf('function renderBenchmarkReport('), app.indexOf("$('#sdk-benchmark-open').onclick=")) + ')',
  { $: id => id.endsWith('report') ? report : summary, document: { createElement: node } }
 );
 render(true, { mode: 2, completed: 1, total: 3 }, null, 3);
 assert.equal(report.children[0].children[1].textContent, '测速中 · 1/3');
 assert.equal(summary.hidden, true);
 render(false, null, { recommended: 1, rows: [
  { mode: 3, error: 'SDK error' },
  { mode: 2, ms: 1200, firstMs: 800 },
  { mode: 1, ms: 1100, firstMs: 700 }
 ] }, 3);
 assert.deepEqual(report.children.map(row => row.children[0].textContent), ['1 路', '2 路', '3 路']);
 assert.equal(report.children[0].children[1].textContent, '整批 1.10 秒');
 assert.equal(report.children[0].children[2].textContent, '首张 0.70 秒');
 assert.equal(report.children[0].classList.has('is-recommended'), true);
 assert.equal(report.children[2].children[1].textContent, '失败 · SDK error');
 assert.equal(summary.textContent, '推荐 1 路');
});

test('discovery selects source IPv4 based on the phone subnet with two LAN adapters', () => {
 const hotspot = [{ family: 'IPv4', address: '192.168.137.1', internal: false }];
 const wifi = [{ family: 4, address: '192.168.1.100', internal: false }];
 assert.equal(selectDiscoveryReplySourceIp('192.168.1.102', { hotspot, wifi }), '192.168.1.100');
 assert.equal(selectDiscoveryReplySourceIp('192.168.137.9', { hotspot, wifi }), '192.168.137.1');
 assert.equal(selectDiscoveryReplySourceIp('192.168.137.9', { hotspot }), null);
 assert.equal(selectDiscoveryReplySourceIp('192.168.2.10', { hotspot, wifi }), null);
 assert.equal(selectDiscoveryReplySourceIp('127.0.0.1', { hotspot, wifi }), null);
});

test('preview uses one slot, takes the next available batch slot, and leaves other slots usable', async () => {
 const sdk = Object.assign(Object.create(SdkManager.prototype), {
  activeWorkerCount: 0, activePreviewWorkers: 0, priorityWaiters: [], normalWaiters: [],
  effectiveConcurrency: () => 3
 });
 const releases = await Promise.all(Array.from({ length: 3 }, () => sdk.acquireWorkerTurn()));
 const order = [];
 const next = (name, priority, request) => sdk.acquireWorkerTurn(priority, request).then(release => {
  order.push(name);
  return release;
 });
 const promotedRequest = {};
 const promoted = next('promoted', false, promotedRequest);
 const batch = next('batch', false);
 const preview = next('preview', true);
 promotedRequest.promote();
 await tick();
 assert.deepEqual(order, []);
 releases[0]();
 const releasePreview = await preview;
 assert.deepEqual(order, ['preview']);
 assert.equal(sdk.activePreviewWorkers, 1);
 releases[1]();
 const releaseBatch = await batch;
 assert.deepEqual(order, ['preview', 'batch']);
 releasePreview();
 const releasePromoted = await promoted;
 assert.equal(sdk.activePreviewWorkers, 1);
 releasePromoted();
 releaseBatch();
 releases[2]();
 assert.equal(sdk.activeWorkerCount, 0);
 assert.equal(sdk.activePreviewWorkers, 0);
});

test('three simultaneous pure previews never use more than one SDK slot', async () => {
 const sdk = Object.assign(Object.create(SdkManager.prototype), {
  activeWorkerCount: 0, activePreviewWorkers: 0, priorityWaiters: [], normalWaiters: [],
  effectiveConcurrency: () => 3
 });
 let peak = 0;
 const previews = Array.from({ length: 3 }, async () => {
  const release = await sdk.acquireWorkerTurn(true);
  peak = Math.max(peak, sdk.activePreviewWorkers);
  await tick();
  release();
 });
 await Promise.all(previews);
 assert.equal(peak, 1);
 assert.equal(sdk.activePreviewWorkers, 0);
});
