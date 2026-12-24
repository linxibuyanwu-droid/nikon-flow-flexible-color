'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const vm=require('node:vm');
const read=file=>fs.readFileSync(path.join(__dirname,'../desktop',file),'utf8');

test('T069 滤镜工具条位于页内顶部，卡片角标不做实时背景模糊',()=>{
 const html=read('ui/index.html'),css=read('ui/style.css');
 const section=html.slice(html.indexOf('<section data-panel="filters"'),html.indexOf('<section data-panel="outputs"'));
 assert.ok(section.indexOf('filter-quick-bar')>=0);
 assert.ok(section.indexOf('filter-quick-bar')<section.indexOf('filter-toolbar'));
 for(const tag of ['filter-effect-tag','raw-thumb-filter-badge']){
  const rules=css.match(new RegExp('\\.'+tag+'\\{[^}]+\\}','g'));
  assert.ok(rules?.length);
  assert.ok(rules.every(rule=>!rule.includes('backdrop-filter')));
 }
});

test('T069 状态连发只刷新最新可见页面',()=>{
 const s=read('ui/app.js');
 const start=s.indexOf('let visiblePanelFrame=0;');
 const lines=s.slice(start,s.indexOf('function render(value)',start));
 const frames=[],calls=[];
 const env={panel:'files',state:{},requestAnimationFrame(fn){frames.push(fn);return frames.length;},
  files:()=>calls.push('files'),logs:()=>calls.push('logs'),renderBatches:()=>calls.push('outputs')};
 const schedule=vm.runInNewContext(lines+'\nqueueVisiblePanel',env);
 schedule();schedule();
 assert.equal(frames.length,1);
 env.panel='outputs';frames.shift()();
 assert.deepEqual(calls,['outputs']);
 env.panel='settings';schedule();frames.shift()();
 assert.deepEqual(calls,['outputs','logs']);
});

test('T069 批次按 ID 索引且启动日志不触发全量广播',()=>{
 const s=read('main.cjs');
 assert.match(s,/exportsById = new Map/);
 assert.match(s,/b.results.map\(r => exportsById.get\(r.id\)\)/);
 assert.doesNotMatch(s,/journal.write = .*broadcast\(/);
 assert.doesNotMatch(s,/logCount \+= fs.readFileSync/);
 assert.ok(s.indexOf("main = windowFor('index.html'")<s.indexOf('const initializeServices='));
});
