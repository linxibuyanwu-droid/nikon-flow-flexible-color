'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Library}=require('../desktop/imports.cjs');
const {Pairing}=require('../desktop/pairing.cjs');

test('T068 本地 RAW 直连且移除索引后原文件不变，手机 RAW 仍为受管副本',async t=>{
 const home=fs.mkdtempSync(path.join(process.env.TEMP,'t068-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const library=new Library(path.join(home,'library'));
 const originals=Array.from({length:501},(_,i)=>path.join(home,i+'.NEF'));
 for(const file of originals)fs.writeFileSync(file,path.basename(file));
 const rows=await library.import(originals);
 assert.equal(rows.filter(row=>row.status==='imported').length,501);
 const first=library.find(rows[0].id);
 assert.equal(first.file,originals[0]);
 assert.equal(first.linked,true);
 assert.equal(first.sha256,undefined);
 assert.equal((await library.import([originals[0]]))[0].status,'duplicate');
 const [phone]=await library.import([originals[0]],undefined,{origin:'phone',deviceId:'phone'});
 const managed=library.find(phone.id);
 assert.notEqual(managed.file,originals[0]);
 assert.match(managed.sha256,/^[a-f0-9]{64}$/);
 await library.removeRaw(rows[0].id);
 await library.clearRaws();
 assert.equal(library.list().length,0);
 for(const file of originals)assert.equal(fs.readFileSync(file,'utf8'),path.basename(file));
});

test('T068 免密请求受限流保护且不能借 clientId 重置已有凭据',t=>{
 const home=fs.mkdtempSync(path.join(process.env.TEMP,'t068-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const pair=new Pairing(path.join(home,'devices.json'));
 const original=pair.approve(pair.challenge('127.0.0.1',pair.code,'旧设备','existing'));
 pair.approve(pair.challengePasswordless('127.0.0.1','新设备','existing'));
 assert.ok(pair.auth(original.token));
 for(let i=0;i<4;i++)pair.challengePasswordless('127.0.0.1','请求');
 assert.throws(()=>pair.challengePasswordless('127.0.0.1','请求'),/尝试过多/);
});

test('T068 原位 RAW 与 NKSC 保留原片，发送手机时单独生成中转副本',async t=>{
 const {exportRendered,planRouting}=require('../desktop/exporter.cjs');
 const {readNp3}=require('../desktop/np3.cjs');
 const {digest}=require('../desktop/core.cjs');
 const home=fs.mkdtempSync(path.join(process.env.TEMP,'t068-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const rawPath=path.join(home,'photo.NEF');
 fs.writeFileSync(rawPath,'摄影原片');
 const sha=await digest(rawPath);
 const np3Path=path.resolve(__dirname,'../../../.tmp/t068-pc/baseline/BundledFilters/07_FUFU_Cinematic_Contrast.np3');
 const iccPath=path.join(home,'sRGB.icm');
 const icc=Buffer.alloc(128);icc.write('RGB ',16);icc.write('acsp',36);fs.writeFileSync(iccPath,icc);
 const output=path.join(home,'output');
 const input={rawPath,np3Path,iccPath,inPlaceLinkedRaw:true,skipCacheForPcOnly:true,
  managedRoot:path.join(home,'managed'),batchPcDir:output,
  rendered:{inputSha256:sha,np3Sha256:readNp3(np3Path).sha256,width:2,height:3,orientation:1}};
 const routing={rawTarget:'pc',pcOutputDir:home,targetDeviceId:'phone'};
 const only=await exportRendered({...input,plan:planRouting({formats:'raw_nksc_only',routing})});
 assert.equal(fs.existsSync(output),false);
 assert.equal(only.artifacts.find(x=>x.kind==='raw').pcPath,rawPath);
 assert.ok(fs.existsSync(path.join(home,'NKSC_PARAM','photo.NEF.nksc')));
 const both=await exportRendered({...input,plan:planRouting({formats:'raw_nksc_only',routing:{...routing,rawTarget:'both'}})});
 const raw=both.artifacts.find(x=>x.kind==='raw');
 assert.notEqual(raw.path,rawPath);
 assert.equal(await digest(raw.path),sha);
 assert.ok(fs.existsSync(both.artifacts.find(x=>x.kind==='nksc').path));
 const pixels=path.join(home,'preview.rgb');
 fs.writeFileSync(pixels,Buffer.alloc(36,25));
 const mixed=await exportRendered({...input,
  plan:planRouting({formats:'raw_nksc_jpg',routing:{...routing,jpgTarget:'pc'}}),
  rendered:{...input.rendered,pixels,np3Applied:true,parameter_count:44},
  encodeBitmap:()=>Buffer.from([255,216,255,217])
 });
 assert.deepEqual(fs.readdirSync(output),['photo.jpg']);
 assert.deepEqual(mixed.artifacts.map(a=>a.kind).sort(),['jpg','nksc','raw']);
 assert.equal(await digest(rawPath),sha);
});

test('T068 OpenSession 短重试成功，持续失败的单张不污染同批',async t=>{
 const {SdkManager}=require('../desktop/sdk-manager.cjs');
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t068-retry-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const sdk=new SdkManager(path.join(dir,'sdk'));
 fs.mkdirSync(path.join(dir,'Profiles'));
 fs.writeFileSync(path.join(dir,'Profiles','NKsRGB.icm'),Buffer.alloc(128));
 sdk.config={folder:dir,version:'1.47.0.3000',status:'raw-validated'};
 sdk.localRawReady=true;
 sdk.verifyRuntime=async()=>sdk.config;
 const rawPaths=['retry','broken','later'].map(name=>{
  const raw=path.join(dir,name+'.NEF');
  fs.writeFileSync(raw,name);
  return raw;
 });
 const attempts=new Map();
 sdk.run=async(_exe,args)=>{
  const name=path.parse(args[1]).name;
  const count=(attempts.get(name)||0)+1;
  attempts.set(name,count);
  if(name==='broken'||(name==='retry'&&count===1))throw Error('SDK进程失败 5：ERROR OpenSession rc=42');
  const parameters=fs.readFileSync(args[3],'utf8').trim().split(/\s+/).slice(1).map(Number);
  fs.writeFileSync(args[2]+'.rgb',Buffer.alloc(36,25));
  fs.writeFileSync(args[2]+'.json',JSON.stringify({width:2,height:3,bytes_per_component:2,
   bytes_returned:36,orientation:1,picture_control:32,raw_quality:1,parameter_count:44,
   flags_verified:true,max_difference:0,parameters}));
  return {stdout:'NP3_OUTPUT_SUCCESS',stderr:''};
 };
 const np3Path=path.resolve(__dirname,'../../../.tmp/t068-pc/baseline/BundledFilters/07_FUFU_Cinematic_Contrast.np3');
 const out=await sdk.runExportJob({rawPaths,np3Path,formats:'raw_nksc_only',routing:{rawTarget:'pc',pcOutputDir:dir}});
 assert.deepEqual([...attempts],[['retry',2],['broken',2],['later',1]]);
 assert.deepEqual(out.results.map(r=>r.source.name),['retry.NEF','later.NEF']);
 assert.equal(out.failedCount,1);
 assert.equal(out.failedItems[0].fileName,'broken.NEF');
 assert.match(out.failedItems[0].error,/rc=42/);
 assert.equal(sdk.localRawReady,true);
 assert.notEqual(sdk.config.status,'failed');
 assert.equal(sdk.previewCache.size,0);
 const remaining=fs.readdirSync(path.join(sdk.root,'validation'));
 assert.equal(remaining.length,1);
 assert.ok(fs.existsSync(path.join(sdk.root,'validation',remaining[0],'failure.json')));
});

test('T068 HTTPS 免密开关、凭据领取与六位码入口',async t=>{
 const {BridgeServer}=require('../desktop/server.cjs');
 const https=require('node:https');
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t068-pair-'));
 const pairing=new Pairing(path.join(dir,'devices.json'));
 const settings={allowPasswordlessPairing:false};
 const bridge=new BridgeServer({root:path.join(dir,'bridge'),pairing,discovery:false,
  autoApprovePairing:true,getSettings:()=>settings,log:{write(){}}});
 t.after(async()=>{await bridge.close();fs.rmSync(dir,{recursive:true,force:true});});
 await bridge.start();
 const post=(route,input)=>new Promise((resolve,reject)=>{
  const body=JSON.stringify(input);
  const req=https.request({host:'127.0.0.1',port:bridge.status.port,path:'/v1/color-bridge/'+route,
   method:'POST',rejectUnauthorized:false,headers:{'Content-Length':Buffer.byteLength(body)}},res=>{
   let payload='';res.setEncoding('utf8');res.on('data',chunk=>payload+=chunk);
   res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(payload)}));
  });
  req.on('error',reject);req.end(body);
 });
 assert.equal((await post('pair/request',{passwordless:true,name:'手机'})).status,403);
 const verify=async input=>{
  const pending=await post('pair/request',input);
  assert.equal(pending.status,202);
  assert.equal(pending.data.autoApproved,true);
  const claim=await post('pair/claim',pending.data);
  assert.equal(claim.status,200);
  assert.ok(pairing.auth(claim.data.token));
 };
 await verify({code:pairing.code,name:'六位码手机'});
 settings.allowPasswordlessPairing=true;
 await verify({passwordless:true,name:'免密手机'});
});

test('T068 启动补齐尚未入库的内置滤镜，保留自定义及已移除记录',async()=>{
 const vm=require('node:vm');
 const source=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
 const start=source.indexOf(' if(bundledFilterDir){');
 const end=source.indexOf('\n  await broadcast();',start);
 const imported=[];
 const library={list:()=>[{kind:'filter',name:'custom.NP3'},{kind:'filter',name:'already.NP3'}],
  async import(files){imported.push(...files);}};
 await vm.runInNewContext('(async()=>{'+source.slice(start,end)+'})()',{
  bundledFilterDir:'bundle',settings:{removedBundledFilters:['removed.np3']},path,library,
  whitelistedBundledFiles:()=>['bundle/already.NP3','bundle/removed.NP3','bundle/missing.NP3'],
  classifyFilterFile(){}
 });
 assert.deepEqual(imported,['bundle/missing.NP3']);
});

test('T068 删除批次文件保留原位 RAW，仅删除已登记且摘要一致的成品',async t=>{
 const vm=require('node:vm');
 const source=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
 const start=source.indexOf(" bind('delete-batch'");
 const end=source.indexOf(" bind('open-export'",start);
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t068-delete-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const raw=path.join(dir,'original.NEF');
 const output=path.join(dir,'generated');
 fs.writeFileSync(raw,'original');
 fs.mkdirSync(output);
 const preview=path.join(output,'preview.jpg');
 const payload=Buffer.from('generated');
 fs.writeFileSync(preview,payload);
 const desktopBatches=[
  {id:'safe',state:'completed',folder:output,results:[{id:'preview'}]},
  {id:'unsafe',state:'completed',folder:dir,results:[{id:'photo'}]}
 ];
 const {digest,within}=require('../desktop/core.cjs');
 const exportResults=[
  {id:'photo',artifacts:[{inPlaceRaw:true,pcPath:raw,bytes:fs.statSync(raw).size,sha256:await digest(raw)}]},
  {id:'preview',artifacts:[{pcPath:preview,bytes:payload.length,sha256:await digest(preview)}]}
 ];
 let handler;
 vm.runInNewContext(source.slice(start,end),{fs,path,root:dir,desktopBatches,exportResults,
  within,digest,exportFolders:[dir],
  saveBatches(){},async broadcast(){},bind(_name,fn){handler=fn;}});
 await handler('unsafe',true);
 assert.equal(fs.readFileSync(raw,'utf8'),'original');
 assert.equal(fs.existsSync(preview),true);
 await handler('safe',true);
 assert.equal(fs.existsSync(output),false);
 assert.equal(fs.readFileSync(raw,'utf8'),'original');
 assert.deepEqual(desktopBatches,[]);
});
