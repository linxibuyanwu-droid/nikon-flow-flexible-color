'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const https=require('node:https');
const vm=require('node:vm');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {BridgeServer}=require('../desktop/server.cjs');
const {Pairing}=require('../desktop/pairing.cjs');
const {Storage}=require('../desktop/storage.cjs');
const {Library,computeHistogramFromRgb16}=require('../desktop/imports.cjs');
const {digest,within}=require('../desktop/core.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const main=read('desktop/main.cjs'),ui=read('desktop/ui/app.js');
const slice=(source,start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)+1));
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const rawSample='E:/Software/nikonapp/灵活色彩对比实验/01_原始样片_10组_RAW+JPG/Z30/DSC_1979.NEF';
function temp(t){
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t075-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}

test('T075 desktop deletes only uniquely owned verified artifacts',async t=>{
 const dir=temp(t),out=path.join(dir,'batch');
 fs.mkdirSync(out);
 const names=['owned.jpg','shared.jpg','unrecorded.jpg','source.NEF','replaced.jpg'];
 for(const name of names)fs.writeFileSync(path.join(out,name),name);
 const item=name=>({path:path.join(out,name),bytes:name.length,sha256:sha(name)});
 const empty={id:'empty',state:'completed',folder:out,results:[]};
 const batch={id:'owned',state:'completed',folder:out,results:[{id:'first'}]};
 const desktopBatches=[empty,batch,{id:'other',results:[{id:'other'}]}];
 const exportResults=[{id:'first',artifacts:[item(names[0]),item(names[1]),item(names[3]),{...item(names[4]),sha256:sha('old')}]},
  {id:'other',artifacts:[item(names[1])]}];
 let handler;
 vm.runInNewContext(slice(main," bind('delete-batch'"," bind('open-export'"),{desktopBatches,exportResults,root:dir,
  library:{items:[{kind:'raw',file:path.join(out,names[3])}]},exportFolders:[dir],fs,path,digest,within,
  bind:(_event,fn)=>handler=fn,saveBatches(){},broadcast(){}});
 await handler('empty',true);
 assert.equal(fs.readdirSync(out).length,5);
 await handler('owned',true);
 assert.deepEqual(fs.readdirSync(out).sort(),names.slice(1).sort());
});

test('T075 bridge exposes stable committed offsets, rollback and cancel confirmation',async t=>{
 const dir=temp(t),pairing=new Pairing(path.join(dir,'devices.json')),storage=new Storage(path.join(dir,'cache'));
 const device=pairing.approve(pairing.challenge('127.0.0.1',pairing.code,'T075'));
 const job={id:crypto.randomUUID(),deviceId:device.deviceId,state:'rendering'};
 const bridge=new BridgeServer({root:dir,pairing,storage,log:{write(){}},discovery:false,sdk:{state:()=>({})},
  queue:{find:(id,owner)=>id===job.id&&owner===job.deviceId?job:null,cancel:()=>{job.state='canceled';}}});
 await bridge.start();
 t.after(async()=>await bridge.close());
 function open(method,route,headers={}){
  let complete;
  const promise=new Promise((resolve,reject)=>{complete={resolve,reject};});
  const request=https.request({hostname:'127.0.0.1',method,port:bridge.status.port,path:'/v1/color-bridge/'+route,
   rejectUnauthorized:false,headers:{Authorization:'Bearer '+device.token,...headers}},resp=>{
    const chunks=[];resp.on('data',chunk=>chunks.push(chunk));
    resp.on('end',()=>complete.resolve({status:resp.statusCode,...JSON.parse(Buffer.concat(chunks))}));
   });
  request.on('error',complete.reject);
  return {request,promise};
 }
 async function send(method,route,body,headers={}){
  const {request,promise}=open(method,route,body?{'Content-Length':body.length,...headers}:headers);
  request.end(body);return promise;
 }
 const payload=Buffer.from('abcdefgh');
 const declared=await send('POST','files',Buffer.from(JSON.stringify({name:'raw.NEF',bytes:8,sha256:sha(payload)})));
 const route='files/'+declared.fileId;
 assert.equal((await send('PUT',route,payload.subarray(0,4),{'X-Offset':0})).committedOffset,4);
 const upload=open('PUT',route,{'X-Offset':4,'Content-Length':4});
 const aborted=upload.promise.catch(()=>null);
 upload.request.write('x');
 for(let i=0;i<80&&!bridge.active.has(declared.fileId);i++)await new Promise(resolve=>setTimeout(resolve,5));
 const busy=await send('GET',route);
 assert.equal(busy.writing,true);
 assert.equal(busy.committedOffset,4);
 const rejected=await send('PUT',route,Buffer.from('zzzz'),{'X-Offset':4});
 assert.equal(rejected.status,409);assert.equal(rejected.busy,true);assert.equal(rejected.offset,4);
 upload.request.destroy();
 await aborted;
 for(let i=0;i<80&&bridge.active.has(declared.fileId);i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal((await send('GET',route)).committedOffset,4);
 assert.equal((await send('PUT',route,Buffer.from('zzzz'),{'X-Offset':4})).status,400);
 assert.equal((await send('GET',route)).committedOffset,0);
 const complete=await send('PUT',route,payload,{'X-Offset':0});
 assert.equal(complete.state,'verified');assert.equal(complete.committedOffset,8);
 assert.equal(new Storage(storage.root).rows[0].committedOffset,8);
 for(let i=0;i<2;i++){
  const cancel=await send('POST','jobs/'+job.id+'/cancel');
  assert.equal(cancel.confirmed,true);assert.equal(cancel.jobId,job.id);assert.equal(cancel.state,'canceled');
 }
 const effectivePolicy={formats:'jpg_only',jpgTarget:'pc',rawTarget:'pc',jpegQualityPreset:'high_95',jpegQuality:95};
 job.state='ready';job.result={effectivePolicy,policyVersion:7,artifacts:[{kind:'jpg',pcPath:'local-private',phone:false}]};
 const sealed=(await send('GET','jobs/'+job.id)).job;
 assert.deepEqual(sealed.result.effectivePolicy,effectivePolicy);
 assert.equal(sealed.result.policyVersion,7);
 assert.equal(sealed.result.effectiveArtifacts[0].pc,true);
 assert.equal(sealed.artifacts.length,0);
 assert.equal(JSON.stringify(sealed).includes('local-private'),false);
});

test('T075 phone recipe lock matches exact origin and groups locked exports',async()=>{
 const attach=vm.runInNewContext(slice(main,'function attachAppliedFilters(','async function state()')+'\nattachAppliedFilters',{path});
 const row={origin:'phone',kind:'raw',recipeLocked:true,sha256:'same',originDeviceId:'A',originBatchId:'batch',originUploadId:'upload',originJobId:'jobA'};
 const one={id:'jobA',deviceId:'A',batchId:'batch',rawFileId:'upload',sourceType:'android',state:'ready',rawSha256:'same',np3Sha256:'1',result:{np3:{name:'A.NP3'}}};
 const two={...one,id:'jobB',deviceId:'B',np3Sha256:'2',readyAt:2,result:{np3:{name:'B.NP3'}}};
 assert.equal(attach([row],[one,two],[])[0].lockedFilter.jobId,'jobA');
 assert.equal(attach([row],[two],[])[0].lockedFilter,null);
 const lockedRows=[
  {id:'a',kind:'raw',recipeLocked:true,lockedFilter:{np3Id:'p1',np3Sha256:'1'}},
  {id:'b',kind:'raw',recipeLocked:true,lockedFilter:{np3Id:'p1',np3Sha256:'1'}},
  {id:'c',kind:'raw',recipeLocked:true,lockedFilter:{np3Id:'p2',np3Sha256:'2'}},
  {id:'unlocked',kind:'raw',recipeLocked:false},
  {id:'p1',kind:'filter',sha256:'1'},{id:'p2',kind:'filter',sha256:'2'}
 ];
 let exportLocked;
 vm.runInNewContext(slice(main," bind('export-locked'"," bind('set-raw-lock'"),{
  bind:(_name,fn)=>{exportLocked=fn;}, library:{list:()=>lockedRows}, queue:{jobs:[]},exportResults:[],
  attachAppliedFilters:files=>files, prepareDesktopExport:(input,locked)=>({input,locked}),
  submitDesktopExports:batches=>batches
 });
 const batches=await exportLocked({formats:'jpg_only'});
 assert.deepEqual(JSON.parse(JSON.stringify(batches.map(batch=>[batch.input.np3Id,batch.input.rawIds,batch.locked]))),
  [['p1',['a','b'],true],['p2',['c'],true]]);
 lockedRows[0].lockedFilter=null;
 await assert.rejects(exportLocked({}),/尚未关联配方/);
 assert.match(ui,/flow\.exportLocked\(exportRoutingInput\(\)\)/);
});

test('T075 raw extraction shares an in-flight verifier and falls back to sampled RGB16',async t=>{
 const dir=temp(t),lib=new Library(dir);
 const bytes=Buffer.from([0,0,0,128,0,255]);
 const rgb=computeHistogramFromRgb16(bytes,1,1);
 assert.equal(rgb.r[0],1);assert.equal(rgb.g[128],1);assert.equal(rgb.b[255],1);
 lib.items.push({kind:'raw',id:'sample',file:rawSample,linked:true});
 let checks=0;
 const decodeVerifier=async()=>{checks++;return true;};
 const info=lib.histogramSource('sample');
 const a=lib.embeddedPreview(info.item,info.stat,decodeVerifier);
 const b=lib.embeddedPreview(info.item,info.stat,decodeVerifier);
 assert.equal(a,b);
 assert.ok((await a).buffer.length);
 assert.equal(checks,1);
 const fallback=await lib.rawHistogram('sample',{decodeVerifier:()=>false,decodeToBitmap:()=>null,sdkFallback:()=>rgb});
 assert.deepEqual(fallback,rgb);
 assert.match(main,/withRawPixels\(raw,\(rendered,pixels\)=>computeHistogramFromRgb16/);
 let ready=false,requests=0;
 const sdk={};
 const state={sdk,files:[{id:'raw',kind:'raw'}]};
 const status={};
 const context=vm.createContext({state,histogramCard:{},histogramStatus:status,
  flow:{rawHistogram:async()=>{requests++;return {available:ready};}},placeHistogram(){},drawHistogram(){}});
 const refresh=vm.runInContext(
  'let histogramSequence=0, histogramKey=null,histogramData=null,histogramLoading=false;const histogramCache=new Map();'+
   slice(ui,'function refreshHistogram(','function saveHistogramPosition(')+'\nrefreshHistogram',context);
 refresh('raw',true);await Promise.resolve();
 assert.equal(status.textContent,'不可用');
 refresh('raw',true);await Promise.resolve();
 assert.equal(requests,1);
 sdk.localRawReady=ready=true;
 refresh('raw',true);await Promise.resolve();
 assert.equal(requests,2);
 assert.equal(status.textContent,'');
});

test('T075 real Electron decodes an embedded Z30 preview into histogram bins',async t=>{
 const dir=temp(t),script=path.join(dir,'decode.cjs');
 const imports=path.join(__dirname,'../desktop/imports.cjs');
 fs.writeFileSync(script,'const {app,nativeImage}=require("electron");const {Library}=require('+JSON.stringify(imports)+');'+
  'app.setPath("userData",'+JSON.stringify(path.join(dir,'user'))+');app.setPath("sessionData",'+JSON.stringify(path.join(dir,'session'))+');'+
  'app.whenReady().then(async()=>{const lib=new Library('+JSON.stringify(dir)+');lib.items.push({id:"raw",file:'+JSON.stringify(rawSample)+',kind:"raw",linked:true});'+
  'const h=await lib.rawHistogram("raw",{decodeToBitmap:buf=>{const image=nativeImage.createFromBuffer(buf);if(image.isEmpty())return null;'+
  'const small=image.resize({width:360});return {...small.getSize(),bitmap:small.toBitmap()};}});console.log("HISTOGRAM "+h.samplePixels);app.exit(0);}).catch(e=>{console.error(e);app.exit(1)});');
 const env={...process.env};for(const name of ['ELECTRON_RUN_AS_NODE','NODE_TEST_CONTEXT','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE'])delete env[name];
 const runtime=process.env.NIKONFLOW_ELECTRON||'E:/Software/MistBridge/node_modules/electron/dist/electron.exe';
 const {stdout}=await promisify(execFile)(runtime,[script,'--disable-gpu','--disable-crash-reporter'],{env,windowsHide:true,timeout:20000});
 assert.match(stdout,/HISTOGRAM [1-9]\d+/);
});

test('T075 migration verifies fingerprints and references before any write',async t=>{
 const dir=temp(t),source=path.join(dir,'old','NikonFlowData'),current=path.join(dir,'current');
 fs.mkdirSync(path.join(source,'bridge'),{recursive:true});fs.mkdirSync(path.join(source,'library'),{recursive:true});fs.mkdirSync(current);
 const cert=await require('selfsigned').generate([{name:'commonName',value:'migration-test'}],{keySize:2048});
 fs.writeFileSync(path.join(source,'bridge','tls.json'),JSON.stringify({cert:cert.cert,private:cert.private}));
 fs.writeFileSync(path.join(source,'devices.json'),'[]');
 fs.writeFileSync(path.join(source,'settings.json'),JSON.stringify({useFastLut:true,workspaceDir:'outside'}));
 const index=path.join(source,'library','library.json');
 fs.writeFileSync(index,'[]');
 const inspect=vm.runInNewContext(slice(main,'function inspectLegacyData(','function bind(channel,')+'\ninspectLegacyData',
  {fs,path,crypto,within,settings:{useFastLut:false},require:()=>({parseNp3(){}})});
 const result=inspect(path.dirname(source),current);
 assert.equal(result.preferences.useFastLut,true);
 assert.equal(result.preferences.workspaceDir,undefined);
 assert.match(result.fingerprint,/^[A-F0-9:]+$/);
 assert.deepEqual(fs.readdirSync(current),[]);
 const outside=path.join(dir,'outside.NP3');
 fs.writeFileSync(outside,'bad');
 fs.writeFileSync(index,JSON.stringify([{kind:'filter',file:outside}]));
 assert.throws(()=>inspect(source,current),/路径或大小无效/);
 assert.throws(()=>inspect(source,source),/独立/);
 assert.match(main,/webContents.send\('transfer-progress',changes\)/);
});
