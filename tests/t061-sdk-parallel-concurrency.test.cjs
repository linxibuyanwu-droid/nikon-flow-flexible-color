'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { SdkManager, recommendSdkConcurrency } = require('../desktop/sdk-manager.cjs');
const { Queue } = require('../desktop/queue.cjs');

function deferred() {
 let resolve;
 const promise = new Promise(done => { resolve = done; });
 return { promise, resolve };
}

function temp(t) {
 const folder = fs.mkdtempSync(path.join(process.env.TEMP, 't061-'));
 t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
 return folder;
}

async function waitFor(predicate) {
 const end = Date.now() + 5000;
 while (!predicate()) {
  assert.ok(Date.now() < end, '等待测试状态超时');
  await sleep(10);
 }
}

test('T061 GiB 分档和逻辑核上限', () => {
 for (const [gb, cpuCount, expected] of [[8,4,1],[11,12,1],[12,8,2],[16,8,2],[24,16,3],[32,16,3],[48,24,4],[64,24,4],[96,32,6],[128,32,6],[128,5,2],[128,1,1]]) {
  const value = recommendSdkConcurrency({ totalMemBytes:gb*1024**3, cpuCount });
  assert.equal(value.recommended,expected);
  assert.equal(value.maxAllowed,expected);
  assert.equal(value.totalMemGb,gb);
  assert.equal(value.cpuCount,cpuCount);
  assert.ok(value.reason);
 }
});

function fixture(t, maxWorkers) {
 const dir = temp(t);
 const np3Path = path.resolve(__dirname,'../../../.tmp/t060-pc-v500-p7/portable/BundledFilters/07_FUFU_Cinematic_Contrast.np3');
 const sdk = new SdkManager(path.join(dir,'sdk'), { hardware:{ totalMemBytes:64*1024**3, cpuCount:16 } });
 assert.equal(sdk.maxWorkers,1);
 assert.equal(sdk.concurrencyMode,1);
 sdk.exportBusy = true;
 assert.equal(sdk.exportBusy,true);
 sdk.exportBusy = false;
 assert.equal(sdk.setConcurrency(maxWorkers),maxWorkers);
 fs.mkdirSync(path.join(dir,'Profiles'));
 fs.writeFileSync(path.join(dir,'Profiles','NKsRGB.icm'),Buffer.alloc(128));
 sdk.config = {folder:dir,version:'1.47.0.3000'};
 sdk.localRawReady = true;
 sdk.verifyRuntime = async () => ({folder:dir,version:'1.47.0.3000'});
 const rawPaths = Array.from({length:8}, (_,i) => {
  const file = path.join(dir,'photo-'+i+'.NEF');
  fs.writeFileSync(file,'fixture-'+i);
  return file;
 });
 sdk.run = async (_exe,args) => {
  await sleep(25);
  const parameters = fs.readFileSync(args[3],'utf8').trim().split(/\s+/).slice(1).map(Number);
  fs.writeFileSync(args[2]+'.rgb',Buffer.alloc(36,25));
  fs.writeFileSync(args[2]+'.json',JSON.stringify({
   width:2,height:3,bytes_per_component:2,bytes_returned:36,orientation:1,picture_control:32,
   raw_quality:1,parameter_count:44,flags_verified:true,max_difference:0,parameters
  }));
  return {stdout:'NP3_OUTPUT_SUCCESS',stderr:''};
 };
 const request = {
  rawPaths,np3Path,formats:'raw_nksc_only',batchName:'test-batch',
  routing:{rawTarget:'pc',pcOutputDir:path.join(dir,'output')}
 };
 return {sdk,request};
}

for (const width of [2,3]) test('T061 '+width+' 路显影并行、独占锁、完整原子清单', async t => {
 const {sdk,request} = fixture(t,width);
 const run = sdk.run, entered = deferred(), release = deferred();
 let active = 0, maxActive = 0;
 const events = [];
 let idle = false;
 let idleCheck;
 sdk.run = async (...args) => {
  maxActive = Math.max(maxActive,++active);
  if (active === width) entered.resolve();
  try {
   await release.promise;
   return await run(...args);
  } finally {
   active--;
  }
 };
 const task = sdk.runExportJob(request,{onResult:item=>events.push(item.id)});
 try {
  await Promise.race([entered.promise,sleep(2500).then(()=>assert.fail('未并行启动'))]);
  idleCheck = sdk.waitIdle().then(() => { idle = true; });
  await sleep(15);
  assert.equal(idle,false);
  assert.equal(sdk.activeWorkerCount,width);
  await assert.rejects(sdk.healthCheck(request.rawPaths[0]),/正在使用/);
  await assert.rejects(sdk.stage(sdk.config.folder),/正在使用/);
 } finally {
  release.resolve();
 }
 const output = await task;
 await idleCheck;
 assert.equal(idle,true);
 assert.equal(maxActive,width);
 assert.equal(output.results.length,request.rawPaths.length);
 const manifest = JSON.parse(fs.readFileSync(path.join(output.folder,'export-manifest.json'),'utf8'));
 assert.deepEqual(manifest.items.map(item=>item.id),events);
 assert.equal(new Set(output.results.map(item=>item.id)).size,request.rawPaths.length);
});

test('T061 前台优先、动态降档与取消后续照片', async t => {
 const {sdk,request} = fixture(t,2);
 const held = [await sdk.acquireWorkerTurn(),await sdk.acquireWorkerTurn()];
 const order = [];
 const next = sdk.acquireWorkerTurn().then(release=>{order.push('background');release();});
 const preview = sdk.acquireWorkerTurn(true).then(release=>{order.push('preview');release();});
 assert.equal(sdk.setConcurrency(1),1);
 held[0]();
 assert.deepEqual(order,[]);
 held[1]();
 await Promise.all([next,preview]);
 assert.deepEqual(order,['preview','background']);
 assert.equal(sdk.setConcurrency('auto'),4);
 assert.throws(()=>sdk.setConcurrency(5),/档位/);
 sdk.setConcurrency(2);
 let finished = 0;
 const out = await sdk.runExportJob(request,{onResult:()=>{
  if (++finished === 1) sdk.cancelExport();
 }});
 assert.equal(out.canceled,true);
 assert.ok(finished >= 1 && finished <= 3);
 assert.equal(JSON.parse(fs.readFileSync(path.join(out.folder,'export-manifest.json'),'utf8')).total,finished);
});

test('T061 并行手机队列允许快任务先落盘为 ready', async t => {
 const file = path.join(temp(t),'queue.json');
 const slow = deferred(), fast = deferred();
 const queue = new Queue(file, job => job.name === 'slow' ? slow.promise : fast.promise, null, null, () => 2);
 const a = queue.add({deviceId:'a',idempotencyKey:'slow',name:'slow'});
 const b = queue.add({deviceId:'b',idempotencyKey:'fast',name:'fast'});
 const c = queue.add({deviceId:'a',idempotencyKey:'later',name:'later'});
 try {
  await waitFor(()=>a.state==='rendering'&&b.state==='rendering');
  assert.equal(queue.activeCount,2);
  assert.equal(c.state,'queued');
  fast.resolve({name:'fast'});
  await waitFor(()=>b.state==='ready');
  assert.equal(a.state,'rendering');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).find(job=>job.id===b.id).state,'ready');
 } finally {
  slow.resolve({name:'slow'});
  fast.resolve({name:'fast'});
  await waitFor(()=>[a,b,c].every(job=>job.state==='ready'));
 }
});

test('T061 设置默认自动并把数字档位即时传给 SDK', () => {
 const root = path.resolve(__dirname,'../desktop');
 const read = file => fs.readFileSync(path.join(root,file),'utf8');
 assert.match(read('main.cjs'),/sdkConcurrencyMode: 'auto'/);
 assert.match(read('main.cjs'),/sdk\.setConcurrency\(settings\.sdkConcurrencyMode\)/);
 assert.match(read('ui/index.html'),/id="sdk-concurrency-mode"[\s\S]*value="6"/);
 assert.match(read('ui/app.js'),/flow\.setSettings\(\{sdkConcurrencyMode:mode\}\)/);
});

test('T061 并发手机清单按目录合并，SDK 写盘串行，桌面取消独立', async t => {
 const {sdk,request} = fixture(t,3);
 const original = sdk.withLock.bind(sdk);
 const inside = new Map(), peaks = new Map(), counts = new Map();
 sdk.withLock = (map,key,operation) => original(map,key,async()=>{
  const count = (inside.get(map)||0)+1;
  inside.set(map,count);
  peaks.set(map,Math.max(peaks.get(map)||0,count));
  counts.set(map,(counts.get(map)||0)+1);
  try { await sleep(10); return await operation(); }
  finally { inside.set(map,count-1); }
 });
 const phoneGroupId = 'd2eb3fb9-9744-4307-a700-fcbb15984a3e';
 const phone = {
  ...request, sourceType:'android', phoneGroupId,batchName:'phone_'+phoneGroupId,
  routing:{...request.routing,targetDeviceId:'mobile'}
 };
 const exports = await Promise.all([
  sdk.runExportJob({...phone,rawPaths:[request.rawPaths[0]]}),
  sdk.runExportJob({...phone,rawPaths:[request.rawPaths[1]]}),
  sdk.runExportJob({...request,rawPaths:request.rawPaths.slice(2)}, {onResult:()=>sdk.cancelExport()})
 ]);
 assert.ok(exports.slice(0,2).every(job=>!job.canceled&&job.results.length===1));
 assert.equal(exports[2].canceled,true);
 const manifest = JSON.parse(fs.readFileSync(path.join(exports[0].folder,'export-manifest.json'),'utf8'));
 assert.equal(manifest.total,2);
 assert.deepEqual(new Set(manifest.items.map(item=>item.id)),new Set(exports.slice(0,2).flatMap(job=>job.results.map(item=>item.id))));
 assert.equal(peaks.get(sdk.configLocks),1);
 assert.ok(counts.get(sdk.configLocks)>=3);
 assert.equal(sdk.activeExportCount,0);
 assert.equal(sdk.exportBusy,false);
 assert.ok(JSON.parse(fs.readFileSync(path.join(sdk.root,'sdk.json'),'utf8')).lastValidation.pixelSha256);
});

test('T061 异步选单遭遇重入时每项只执行一次', async t => {
 const file = path.join(temp(t),'queue.json'), selecting = deferred(), release = deferred();
 const calls = [];
 const queue = new Queue(file, async job => { calls.push(job.id); return {}; }, null, async () => {
  selecting.resolve();
  await release.promise;
  return true;
 }, () => 3);
 const jobs = Array.from({length:5},(_,i)=>queue.add({idempotencyKey:String(i),deviceId:'phone'}));
 await selecting.promise;
 try {
  assert.equal(queue.selecting,true);
  await Promise.all([queue.drain(),queue.drain(),queue.drain()]);
  assert.deepEqual(calls,[]);
 } finally {
  release.resolve();
 }
 await waitFor(()=>jobs.every(job=>job.state==='ready'));
 assert.equal(calls.length,jobs.length);
 assert.equal(new Set(calls).size,jobs.length);
 assert.equal(queue.activeCount,0);
});
