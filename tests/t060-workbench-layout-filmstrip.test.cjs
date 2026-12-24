'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { resolvePhoneGroup } = require('../desktop/server.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');

const source = file => fs.readFileSync(path.join(__dirname, '../desktop', file), 'utf8');
test('T060 workbench combines recipe search and aligns output actions', () => {
 const html = source('ui/index.html'), css = source('ui/style.css');
 assert.doesNotMatch(html, /workflow-steps|id="recipe-search-open"|id="recipe-guide"/);
 assert.match(html, /<details id="recipe-picker">[\s\S]*id="recipe-query"[\s\S]*id="recipe-results"/);
 assert.equal((html.match(/class="recipe-section"/g) || []).length, 3);
 assert.match(html, /选择灵活色彩配方[\s\S]*输出格式与双向去向[\s\S]*最终运行/);
 assert.match(css, /\.recipe\{padding-right:20px\}/);
 assert.match(css, /\.outputs-scroll-box \.row\{align-items:center\}/);
 assert.match(css, /\.row>\.badge,\.outputs-scroll-box \.row>button\{font-size:12.5px;[^}]*height:36px/);
});

test('T060 scroll shortcuts and photograph rows use bounded whole-row offsets', () => {
 const html = source('ui/index.html'), app = source('ui/app.js'), css = source('ui/style.css');
 assert.match(html, /id="jump-top"[\s\S]*id="jump-bottom"/);
 assert.match(app, /function scrollJumpTarget[\s\S]*el.scrollHeight>el.clientHeight/);
 assert.match(css, /#scroll-jump-dock button\{[^}]*border-radius:50%/);
 assert.match(html, /id="filmstrip-layout-toggle"/);
 assert.match(css, /grid-template-columns:repeat\(auto-fill,128px\)/);
 const step = vm.runInNewContext('('+app.match(/function nextFilmstripRow\([\s\S]*?\n}/)[0]+')');
 assert.equal(step(0, 108, 120, 216),108);
 assert.equal(step(108, 108, 2, 216),216);
 assert.equal(step(216, 108, 2, 216),216);
 assert.equal(step(108, 108, -2, 216),0);
});

test('T060 phone requests reuse a group by batch ID or compatible interval', () => {
 const base={deviceId:'phone-a',phoneSettingsKey:'filter_backup/vitality/jpg/pc',defaultFolderName:'Vitality_20261203_100000',phoneOutputDir:'E:/photos'};
 const group=resolvePhoneGroup([], {...base,batchId:'request-a'},30,0);
 const jobs=[{...base,...group,created:0,state:'ready',sourceType:'android',batchId:'request-a'}];
 assert.deepEqual(resolvePhoneGroup(jobs,{...base,batchId:'request-a',phoneSettingsKey:'changed',phoneOutputDir:'E:/other'},30,31*60000),group);
 assert.deepEqual(resolvePhoneGroup(jobs,{...base,batchId:'request-b'},30,29*60000),group);
 for(const [request,gap,now] of [
  [{...base,batchId:'request-b'},30,31*60000],
  [{...base,batchId:'request-b'},10,11*60000],
  [{...base,batchId:'request-b',phoneSettingsKey:'filter changed'},30,1000],
  [{...base,batchId:'request-a',deviceId:'phone-b'},30,1000]
 ]) assert.notEqual(resolvePhoneGroup(jobs,request,gap,now).phoneGroupId,group.phoneGroupId);
});

test('T060 promoted preview runs after current photo and before normal waiters', async () => {
 const sdk=Object.assign(Object.create(SdkManager.prototype),{workerRunning:false,priorityWaiters:[],normalWaiters:[]});
 const current=await sdk.acquireWorkerTurn();
 const order=[];
 const normal=sdk.acquireWorkerTurn().then(release=>{order.push('normal');release();});
 const request={};
 const preview=sdk.acquireWorkerTurn(false,request).then(release=>{order.push('preview');release();});
 request.promote();
 assert.deepEqual(order,[]);
 current();
 await Promise.all([normal,preview]);
 assert.deepEqual(order,['preview','normal']);
});
