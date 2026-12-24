'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {CloudArchive,Library,verifyCloudBundle,measureRecipe}=require('../desktop/imports.cjs');
const bundle=path.resolve(__dirname,'../assets/bundled-cloud-archive');
const temp=()=>fs.mkdtempSync(path.join(process.env.TEMP,'cloud077-'));
const offline=()=>{throw Error('意外网络请求');};
async function seed(){
 const lib=new Library(temp()),cloud=new CloudArchive(lib,new Map(),offline);
 await cloud.seed(bundle);
 return cloud;
}
async function electronTest(){
 const {app,BrowserWindow,ipcMain}=require('electron'),root=temp();
 for(const name of ['userData','sessionData','crashDumps'])app.setPath(name,path.join(root,name));
 app.disableHardwareAcceleration();
 await app.whenReady();
 const cloud=await seed(),files=cloud.lib.list().map(x=>({...x,supported:true}));
 const state={version:'5.0.0-preview.21',sdk:{status:'unverified'},network:{listening:false},pending:[],devices:[],jobs:[],cache:[],logs:[],files,batches:[],cloudStats:{total:151,missing:9,incompatible:1}};
 ipcMain.handle('state',()=>state);
 ipcMain.handle('set-theme',()=>{});
 ipcMain.handle('cloud-archive',(_,action,id,key)=>{
  if(action==='detail')return cloud.detail(id,key);
  if(action==='status')return {auto:false};
  if(action==='list')return cloud.rows.map(r=>({title:r.name,id:r.id,status:r.np3?.status}));
  if(action==='image')return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvtuAAAAABJRU5ErkJggg==';
 });
 const win=new BrowserWindow({show:false,width:1280,height:880,webPreferences:{preload:path.resolve(__dirname,'../desktop/preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});
 await win.loadFile(path.resolve(__dirname,'../desktop/ui/index.html'));
 const run=fn=>win.webContents.executeJavaScript('('+fn.toString()+')()');
 await run(async()=>{
  const q=s=>document.querySelector(s);
  window.until=async(selector)=>{for(let i=0;i<150;i++){if(q(selector))return q(selector);await new Promise(r=>setTimeout(r,25));}throw Error(selector);};
  await until('#recipe option[value]:not([value=""])');
  q('[data-nav=filters]').click();
  (await until('.filter-details-trigger')).click();
  await until('#recipe-info table');
  if(q('#recipe-info .exif-grid').children.length!==8)throw Error('EXIF');
  const tabs=q('#recipe-info .detail-tabs').children;
  tabs[1].click();if(q('#recipe-info .mix-grid').children.length!==36)throw Error('8 色');
  tabs[2].click();if(document.querySelectorAll('#recipe-info .grade-chip').length!==3)throw Error('分级');
  tabs[3].click();const c=q('#recipe-info canvas');
  if(c.width!==Math.round(256*devicePixelRatio)||!c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(x=>x))throw Error('曲线');
  tabs[0].click();
 });
 fs.writeFileSync(path.join(process.env.TEMP,'detail.png'),(await win.webContents.capturePage()).toPNG());
 await run(async()=>{
  const q=s=>document.querySelector(s);
  q('#recipe-info .primary').click();
  if(!q('#recipe').value||q('[data-panel=work]').hidden)throw Error('应用到工作台');
  q('[data-nav=filters]').click();q('#cloud-open').click();
  await until('#cloud-info table');
  if(q('#cloud-info h2').textContent!=='Call It Love')throw Error('默认首条');
 });
 fs.writeFileSync(path.join(process.env.TEMP,'cloud.png'),(await win.webContents.capturePage()).toPNG());
 win.destroy();app.exit(0);
}
if(process.versions.electron)electronTest().catch(e=>{console.error(e);require('electron').app.exit(1);});
else{
 const test=require('node:test');
 test('T077 快照无私人文件、无重复，逐份校验解析与曲线',()=>{
  const {entries,rows,files}=verifyCloudBundle(bundle);
  assert.equal(rows.length,151);assert.equal(rows.filter(r=>!r.np3).length,9);
  assert.equal(rows.filter(r=>/vitality/i.test(r.name)).length,1);
  assert.equal([...entries.values()].filter(e=>e.rejectedSha256).length,1);
  const all=[...entries.values()].filter(e=>e.file);assert.equal(all.length,141);
  for(const e of all){
   const p=measureRecipe(path.join(files,e.file));
   assert.equal(p.sha256,e.sha256);assert.equal(p.values.length,44);
   assert.equal(Object.keys(p.colorBlender).length,8);assert.equal(Object.keys(p.colorGrading.zones).length,3);
   if(e.mode==='sdk-plus-udc'){assert.equal(p.toneCurve.lut.length,257);assert.ok(p.toneCurve.points.length>=2);}
  }
 });
 test('T077 空库离线绑定、重启、补齐与主动移除',async()=>{
  const c=await seed(),ids=c.lib.items.map(x=>x.cloudId);
  assert.equal(new Set(ids).size,141);assert.equal(c.lib.items.length,141);
  assert.equal(c.state.report,undefined);
  const r=c.detail(ids[0]);assert.ok(r.exif.model&&r.design&&r.reason&&r.description&&r.measured);
  c.state.removedIds=[ids[0]];c.save();await c.lib.batchRemoveFilters(c.lib.items.slice(0,2).map(x=>x.id));
  const again=new CloudArchive(new Library(c.lib.root),new Map(),offline);
  assert.equal((await again.seed(bundle)).length,1);
  assert.equal(again.lib.items.length,140);assert.equal((await again.seed(bundle)).length,0);
  assert.ok(!again.lib.items.some(x=>x.cloudId===ids[0]));
 });
 test('T077 模拟新站点快照按 ID 改名、更新实体及资料且不重复',async()=>{
  const c=await seed(),rows=structuredClone(c.rows),n=rows[0].np3,item=c.lib.items.find(x=>x.cloudId===rows[0].id),data=fs.readFileSync(item.file);
  const label=Buffer.from(n.internalName);
  const start=data.indexOf(label);
  assert.ok(start>=0);data[start]=90;
  n.sha256=require('node:crypto').createHash('sha256').update(data).digest('hex');n.fileName='Revised.np3';rows[0].name='新版';
  c.request=async url=>new Response(url.endsWith('.js')?'window.__NIKON_ARCHIVE__='+JSON.stringify({meta:{total:rows.length},recipes:rows}):data);
  const result=await c.sync();assert.deepEqual(result.failed,[]);assert.equal(result.replaced,1);assert.equal(result.conflicts.length,0);
  await c.seed(bundle);assert.equal((await c.sync()).updated,0);
  assert.equal(c.lib.find(item.id).displayName,'新版');assert.equal(c.lib.find(item.id).name,n.fileName);assert.equal(c.lib.items.length,141);
 });
 test('T077 Electron 双入口、默认首项、实测四标签与工作台',{timeout:45000},async()=>{
  const env={...process.env};for(const k of ['ELECTRON_RUN_AS_NODE','NODE_TEST_CONTEXT','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE'])delete env[k];
  const result=require('node:child_process').spawnSync(env.NIKONFLOW_ELECTRON||'E:/Software/MistBridge/node_modules/electron/dist/electron.exe',[__filename],{timeout:35000,windowsHide:true,env,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr||result.error?.message);
 });
}
