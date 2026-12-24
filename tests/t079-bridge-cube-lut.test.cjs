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
test('T079 HTTPS 手机上传 CUBE、分流及 NP3 隔离',async t=>{
 const dir=temp(t),pairing=new Pairing(path.join(dir,'devices.json')),storage=new Storage(path.join(dir,'cache'));
 const device=pairing.approve(pairing.challenge('127.0.0.1',pairing.code,'T075'));
 let submitted;
 const bridge=new BridgeServer({root:dir,pairing,storage,discovery:false,log:{write(){}},sdk:{state:()=>({})},library:{items:[{kind:'filter',name:'x.cube',presetType:'cube'}]},queue:{list:()=>[],enqueue:job=>{submitted=job;return {created:true,job:{...job,id:crypto.randomUUID(),state:'queued'}};}}});
 bridge.canRender=()=>true;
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
 const post=(path,body)=>send('POST',path,Buffer.from(JSON.stringify(body)));
 const cap=await send('GET','capabilities');assert.ok(cap.supportsCubeLut&&cap.uploadTypes.includes('CUBE'));
 assert.equal((await send('GET','filters')).filters.length,0);
 async function upload(name,buf){
  const r=await post('files',{name,bytes:buf.length,sha256:sha(buf)});
  assert.ok(r.fileId,r.error);
  assert.equal((await send('PUT','files/'+r.fileId,buf,{'X-Offset':0})).state,'verified');return r.fileId;
 }
 const cube=Buffer.from('LUT_3D_SIZE 2\n'+'0 0 0\n'.repeat(8));
 const data={rawFileId:await upload('x.NEF',Buffer.from('raw')),np3FileId:await upload('x.cube',cube),idempotencyKey:'cube'};
 assert.ok((await post('jobs',{...data,formats:'raw_nksc_only'})).status>=400);
 const queued=await post('jobs',{...data,formats:'raw_nksc_jpg'});
 assert.equal(queued.status,201,queued.error);assert.equal(submitted.formats,'jpg_only');assert.equal(submitted.policySnapshot.formats,'jpg_only');
 assert.ok(submitted.phoneSettingsKey.includes('jpg_only'));
});
