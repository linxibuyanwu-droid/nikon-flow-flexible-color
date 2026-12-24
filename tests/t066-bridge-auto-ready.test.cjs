'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { BridgeServer } = require('../desktop/server.cjs');

async function request(bridge, method, route, body) {
 const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
 Object.assign(req, { url: '/v1/color-bridge/' + route, method, headers: {authorization:'Bearer fixture'} });
 let status, response;
 await bridge.handle(req, {
  writeHead(code) { status = code; this.headersSent = true; },
  end(data) { response = JSON.parse(data); }
 });
 return { status, body: response };
}

test('T066 capabilities 与作业入队共享首张自动就绪门禁', async t => {
 const temp = process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp';
 const dir = fs.mkdtempSync(path.join(temp, 't066-'));
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 const filter = path.resolve(__dirname, '../../../.tmp/t065-pc-v500-p11/portable/BundledFilters/07_FUFU_Cinematic_Contrast.np3');
 fs.copyFileSync(filter, path.join(dir,'preset.NP3'));
 fs.writeFileSync(path.join(dir,'photo.NEF'), '测试素材');
 const device = {id:'phone'};
 const rows = ['photo.NEF','preset.NP3'].map((name,id)=>({
  id:String(id),name,deviceId:device.id,state:'verified',path:dir
 }));
 const jobs = [];
 const sdk = { localRawReady:false, exportReady:false, state() { return { status:this.config.status }; } };
 const bridge = new BridgeServer({
  root:dir, sdk, encodeBitmap() {}, discovery:false,
  pairing:{auth:token=>token==='fixture'?device:null},
  storage:{rows,root:dir}, log:{write() {}},
  queue:{
   list:()=>jobs,
   enqueue(input) {
    const job={...input,id:String(jobs.length),state:'queued'};
    jobs.push(job);
    return {job,created:true};
   }
  }
 });
 const cases = [
  ['随包 SDK 冷启动', false, dir, {status:'staged-unverified'}, true, true],
  ['手动暂存目录', false, null, {folder:dir,status:'staged-unverified'}, true, true],
  ['已经校验 RAW', true, null, {status:'validated'}, true, true],
  ['失败优先于其他就绪位', true, dir, {folder:dir,status:'failed'}, true, false],
  ['未配置 SDK', false, null, {status:'unverified'}, true, false],
  ['暂存状态缺目录', false, null, {status:'staged-unverified'}, true, false],
  ['缺编码器', false, dir, {status:'staged-unverified'}, false, false]
 ];
 for(const [label,localRawReady,bundledRuntime,config,encoder,ready] of cases) {
  Object.assign(sdk,{localRawReady,bundledRuntime,config});
  bridge.encodeBitmap=encoder?()=>{}:null;
  const cap=await request(bridge,'GET','capabilities');
  assert.equal(cap.status,200,label);
  assert.equal(cap.body.renderReady,ready,label);
  const before=jobs.length;
  const result=await request(bridge,'POST','jobs',{rawFileId:'0',np3FileId:'1',idempotencyKey:label});
  assert.equal(result.status,ready?201:409,label);
  assert.equal(jobs.length,before+Number(ready),label);
  if(ready)assert.equal(result.body.job.state,'queued');
 }
 assert.equal(sdk.exportReady,false);
});

test('T066 首张健康检查仅在成功后发布导出就绪', async () => {
 const source=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
 const start=source.indexOf('async function ensureSdkReadyFor(');
 const fn=source.slice(start,source.indexOf('\nfunction classifyFilterFile(',start));
 const sdk = {
  localRawReady:false, exportReady:false, config:{folder:'runtime',status:'staged-unverified'},
  async waitIdle() {},
  async healthCheck() { throw Error('校验失败'); }
 };
 let broadcasts=0;
 const ensure=vm.runInNewContext(fn+'\nensureSdkReadyFor',{
  sdk,sdkBenchmark:null,sdkValidationPromise:null,journal:{write() {}},
  async broadcast(){assert.equal(sdk.exportReady,true);broadcasts++;}
 });
 await assert.rejects(ensure('photo.NEF'),/校验失败/);
 assert.equal(sdk.exportReady,false);
 assert.equal(broadcasts,0);
 sdk.healthCheck=async ()=>({width:2,height:2});
 await ensure('photo.NEF');
 assert.equal(sdk.exportReady,true);
 assert.equal(broadcasts,1);
});
