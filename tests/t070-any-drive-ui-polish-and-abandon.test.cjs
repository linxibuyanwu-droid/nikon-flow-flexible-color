'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const vm=require('node:vm');
const {isSafeLocalOutputPath,planRouting}=require('../desktop/exporter.cjs');
const main=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
test('T070 接受普通多盘符目录，拒绝系统目录、盘根和 UNC',()=>{
 for(const dir of ['C:/BaiduNetdiskDownload','D:/Photos','F:/Output'])assert.equal(planRouting({routing:{pcOutputDir:dir}}).pcOutputDir,dir);
 for(const dir of ['C:/Windows/Temp','C:/Program Files','D:/ProgramData','E:/','foo','//host/share','C:/Downloads./test','C:/test:ads'])assert.equal(isSafeLocalOutputPath(dir),false,dir);
});
test('T070 无摘要 RAW 按 ID 或规范路径匹配最新角标',()=>{
 const code=main.slice(main.indexOf('function attachAppliedFilters('),main.indexOf('async function state()'));
 const attach=vm.runInNewContext(code+'\nattachAppliedFilters',{path});
 const files=[{id:'a',kind:'raw'},{id:'b',kind:'raw',location:'C:/Photos/B.NEF'},{id:'c',kind:'raw',sha256:'csha'}];
 const result=(lookup,name,created)=>({...lookup,created,np3:{name:name+'.NP3',sha256:name}});
 const rows=attach(files,[],[result({rawId:'a'},'first',1),result({rawId:'a'},'latest',2),
  result({sourcePath:'c:/Photos/b.nef'},'path',3),result({source:{sha256:'csha'}},'sha',4)]);
 assert.equal(rows.map(x=>x.appliedFilter.label).join(','),'latest,path,sha');
});
test('T070 放弃只删除所选设备的未完成接收缓存',async t=>{
 const root=fs.mkdtempSync(path.join(process.env.TEMP,'t070-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const make=(id,deviceId)=>{
  const folder=path.join(root,id);fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'photo.NEF.part'),'part');
  return {id,path:folder,name:'photo.NEF',state:'receiving',deviceId};
 };
 const a=make('a','phone-a'), b=make('b','phone-b');
 let handler;
 const storage={root,rows:[a,b],save(){}};
 const code=main.slice(main.indexOf(" bind('abandon-phone-batch'"),main.indexOf(" bind('delete-batch'"));
 const stopped=[];
 vm.runInNewContext(code,{fs,path,storage,queue:{jobs:[]},activeTransfers:new Map(),
  phoneBatches:()=>[{id:'x',deviceId:'phone-a',sourceEntry:null,abandonable:true,jobIds:[],uploadIds:['a','b']}],
  bind:(_key,fn)=>handler=fn,server:{async stopUpload(id){stopped.push(id);}},journal:{write(){}},async broadcast(){}});
 await assert.rejects(handler({batchId:'x',deviceId:'phone-b'}),/没有可放弃/);
 await handler({batchId:'x',deviceId:'phone-a'});
 assert.deepEqual(stopped,['a']);assert.equal(fs.existsSync(a.path),false);assert.ok(fs.existsSync(b.path));
 assert.equal(storage.rows.length,1);
});
test('T070 耗时只写文本，输出绿点和放弃入口由状态控制',()=>{
 const app=fs.readFileSync(path.join(__dirname,'../desktop/ui/app.js'),'utf8');
 const code=app.slice(app.indexOf('function updateBatchElapsed('),app.indexOf('function renderBatches('));
 assert.match(code,/node.textContent/);assert.doesNotMatch(code,/render\(|replaceChildren/);
 assert.match(app,/removeAttribute\('title'\)/);
 assert.match(app,/batch-live-dot/);assert.match(app,/flow\.abandonPhoneBatch/);
});
