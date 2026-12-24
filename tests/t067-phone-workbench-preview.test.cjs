'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname,'../desktop',file),'utf8');
const main=read('main.cjs');
const extract=(source,start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)+start.length));
const attachment=extract(main,'function attachAppliedFilters(','async function state()');
const sha=data=>crypto.createHash('sha256').update(data).digest('hex');

test('T067 选择同一 RAW 最近完成的配方，同刻优先带 JPG 并忽略未完成',()=>{
 const attach=vm.runInNewContext(attachment+'\nattachAppliedFilters',{path});
 const files=[{kind:'raw',sha256:'raw'},{kind:'filter',sha256:'phone',id:'in-library'},{kind:'raw',sha256:'waiting'}];
 const completed=(id,state,created,artifacts=[])=>({
  id,sourceType:'android',state,rawSha256:'raw',np3Sha256:'phone',readyAt:created,
  result:{np3:{name:'Phone.NP3'},artifacts}
 });
 const jpg={kind:'jpg',path:'later.jpg',bytes:4,sha256:'a'.repeat(64)};
 const jobs=[
  completed('old','ready',10,[jpg]),completed('no-jpg','acknowledged',20),
  completed('with-jpg','delivering',20,[jpg]),completed('future','rendering',40,[jpg]),
  {...completed('waiting','queued',50),rawSha256:'waiting'}
 ];
 const [raw,,waiting]=attach(files,jobs,[{source:{sha256:'raw'},np3:{sha256:'desktop',name:'Desktop.NP3'},created:15}]);
 assert.equal(raw.appliedFilter.jobId,'with-jpg');
 assert.equal(raw.appliedFilter.np3Id,'in-library');
 assert.equal(raw.appliedFilter.label,'Phone');
 assert.equal(raw.appliedFilter.completedAt,20);
 assert.equal(raw.appliedFilter.hasJpgArtifact,true);
 assert.equal(waiting.appliedFilter,undefined);
 assert.equal(files[0].appliedFilter,undefined);
});

test('T067 手机未入库配方校验并复用 JPG，桌面新配方重新调用 SDK',async t=>{
 const dir=fs.mkdtempSync(path.join(process.env.TEMP||'E:/Software/nikonapp/08-Tools/.tmp','t067-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const jpg=Buffer.from([255,216,255,217]),jpgPath=path.join(dir,'result.jpg');
 fs.writeFileSync(jpgPath,jpg);
 const raw={kind:'raw',sha256:'raw',file:path.join(dir,'photo.NEF')};
 const filter={kind:'filter',sha256:'new',file:path.join(dir,'new.NP3')};
 const phoneFile=path.join(dir,'phone.NP3');
 fs.writeFileSync(phoneFile,'phone');
 const job={id:'phone-job',sourceType:'android',state:'ready',rawSha256:'raw',np3Sha256:'phone',np3Path:phoneFile,
  result:{np3:{name:'Phone.NP3'},useFastLut:true,artifacts:[{kind:'jpg',path:jpgPath,bytes:jpg.length,sha256:sha(jpg)}]}};
 const calls=[];
 let preview;
 vm.runInNewContext(attachment+extract(main,' async function findCompletedPreviewArtifact(',' bind(\u0027export-job\u0027'),{
  path,fs,crypto,storage:{root:dir},within:require('../desktop/core.cjs').within,queue:{jobs:[job]},exportResults:[],
  settings:{useFastLut:false},previewRequest:0,encodeBitmap(){},async broadcast(){},
  library:{find:id=>id==='raw-id'?raw:filter,list:()=>[raw,filter]},
  bind:(id,fn)=>{assert.equal(id,'sdk-preview');preview=fn;},
  readNp3:file=>({sha256:file===phoneFile?'phone':'new'}),
  ensureSdkReadyFor:async ()=>{},
  sdk:{renderPreview:async input=>{calls.push(input);return {source:'SDK'};}}
 });
 const phone={rawId:'raw-id',np3Sha256:'phone',jobId:'phone-job'};
 const reused=await preview(phone);
 assert.equal(reused.reusedCompleted,true);
 assert.equal(reused.url,'data:image/jpeg;base64,'+jpg.toString('base64'));
 assert.equal(calls.length,0);
 await assert.rejects(preview({...phone,np3Sha256:'wrong'}),/不符/);
 assert.equal((await preview({rawId:'raw-id',np3Id:'new-id'})).source,'SDK');
 assert.equal(calls[0].np3Path,filter.file);
 fs.writeFileSync(jpgPath,Buffer.alloc(jpg.length));
 assert.equal((await preview(phone)).source,'SDK');
 assert.equal(calls[1].np3Path,phoneFile);
});

test('T067 保留对比控件与删除位置，已套用配方角标原地刷新',()=>{
 const html=read('ui/index.html'),css=read('ui/style.css'),app=read('ui/app.js');
 for(const id of ['canvas-compare-dock','compare-original','compare-split-toggle','photo-compare-original','compare-divider']){
  assert.ok(html.includes('id="'+id+'"'));
 }
 assert.match(html,/按住显示原图/);
 assert.match(html,/左右滑动显示原图/);
 assert.match(css,/\.raw-thumb-filter-badge\{position:absolute;top:4px;right:4px/);
 assert.match(css,/\.raw-direct-remove\{position:absolute;top:6px;left:6px/);
 let attached;
 const media={querySelector:()=>attached,append:node=>{attached=node;}};
 const tile={querySelector:()=>media};
 const labels=new Map();
 const update=vm.runInNewContext(extract(app,'function updateRawFilterBadge(','function rawTile(')+'\nupdateRawFilterBadge',{
  manualRawFilterLabels:labels,element:()=>({remove:()=>{attached=null;}})
 });
 update(tile,{id:'raw',appliedFilter:{label:'Phone'}});
 const badge=attached;
 labels.set('raw','New');
 update(tile,{id:'raw',appliedFilter:{label:'Phone'}});
 assert.equal(attached,badge);
 assert.equal(badge.textContent,'New');
 assert.equal(badge.title,'New');
 assert.match(app,/updateRawFilterBadge\(tile,file\)/);
 assert.match(app,/officialPreviewFor\(id,applied,!changedPhoto\)/);
 assert.match(app,/run\(\(\)=>officialPreviewFor\(selected,applied,true\)\)/);
 assert.match(extract(app,'function chooseRecipe(','function drainThumbQueue('),/manualRecipeOverride=Boolean\(id\)[\s\S]+run\(id\?officialPreview/);
});
