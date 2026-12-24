'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const https=require('node:https');
const dgram=require('node:dgram');
const vm=require('node:vm');
const {readExif,tiffMetadata,buildExifSegment,ascii,number}=require('../desktop/exif-meta.cjs');
const {readCamera,makeBatchFolderName}=require('../desktop/exporter.cjs');
const {Library}=require('../desktop/imports.cjs');
const {Pairing}=require('../desktop/pairing.cjs');
const {Storage}=require('../desktop/storage.cjs');
const {RenderCache}=require('../desktop/render-cache.cjs');
const {BridgeServer}=require('../desktop/server.cjs');
const {digest}=require('../desktop/core.cjs');

const read=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
const main=read('desktop/main.cjs');
function temp(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'t058-case-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}
function rational(tag,a,b){
 const data=Buffer.alloc(8);
 data.writeUInt32LE(a);data.writeUInt32LE(b,4);
 return {tag,type:5,count:1,data};
}
function table(...rows){return new Map(rows.map(row=>[row.tag,row]));}

test('T058 EXIF 子目录往返、源 RAW 优先、同名 JPEG 补全和 APP1 顺序',t=>{
 const root=temp(t),source=path.join(root,'originals'),raw=path.join(root,'Test.NEF');
 fs.mkdirSync(source);
 const gps={tag:1,type:2,count:2,data:Buffer.from([78,0])};
 const rawExif={ifd0:table(ascii(272,'NIKON Z 30')),exif:table(number(34855,3,400),rational(33437,28,10)),gps:table(gps)};
 fs.writeFileSync(raw,tiffMetadata(rawExif,{orientation:6}));
 const extra={ifd0:table(ascii(272,'Other'),ascii(315,'Author')),exif:table(number(34855,3,100),ascii(36867,'2026:12:02 10:20:30')),gps:table()};
 const jpg=Buffer.concat([Buffer.from([255,216]),buildExifSegment(extra,{width:20,height:10}),Buffer.from([255,217])]);
 fs.writeFileSync(path.join(source,'test.JPG'),jpg);
 assert.deepEqual(readExif(raw).exif.get(33437),rawExif.exif.get(33437));
 const camera=readCamera(raw,{hintDirs:[source]});
 assert.equal(camera.model,'NIKON Z 30');
 assert.equal(camera.orientation,6);
 assert.equal(camera.sidecarApplied,true);
 assert.deepEqual(camera.exif.exif.get(34855),rawExif.exif.get(34855));
 assert.deepEqual(camera.exif.exif.get(36867),extra.exif.get(36867));
 assert.deepEqual(camera.exif.ifd0.get(315),extra.ifd0.get(315));
 const segment=buildExifSegment(camera.exif,{width:100,height:200,orientation:1});
 const parsed=readExif(Buffer.concat([Buffer.from([255,216]),segment,Buffer.from([255,217])]));
 assert.deepEqual(parsed.gps.get(1),gps);
 assert.equal(parsed.ifd0.get(274).data.readUInt16LE(),1);
 assert.equal(parsed.exif.get(40962).data.readUInt32LE(),100);
 assert.equal(parsed.exif.get(40961).data.readUInt16LE(),1);
 const tiff=segment.subarray(10);
 function checkIFD(at){
  let last=-1;
  for(let i=0;i<tiff.readUInt16LE(at);i++){
   const row=at+2+i*12,tag=tiff.readUInt16LE(row);
   assert.ok(tag>last);last=tag;
   if([34665,34853].includes(tag))checkIFD(tiff.readUInt32LE(row+8));
  }
 }
 checkIFD(tiff.readUInt32LE(4));
 const be=Buffer.from('4d4d002a00000008000101120003000000010006000000000000','hex');
 assert.equal(readExif(be).ifd0.get(274).data.readUInt16LE(),6);
});

test('T058 输出目录名包含滤镜和秒，无滤镜保留旧格式',t=>{
 const root=temp(t),time=new Date(2026,11,2,14,48,54);
 assert.equal(makeBatchFolderName(root,time),'20261202_1448');
 assert.equal(makeBatchFolderName(root,time,'vitality.NP3'),'vitality_20261202_144854');
 fs.mkdirSync(path.join(root,'vitality_20261202_144854'));
 assert.equal(makeBatchFolderName(root,time,'vitality.NP3'),'vitality_20261202_144854_02');
});

test('T058 并发导入只登记唯一摘要，保留源目录和原片',async t=>{
 const root=temp(t),source=path.join(root,'source'),managed=path.join(root,'managed');
 fs.mkdirSync(source);
 const paths=Array.from({length:6},(_,i)=>{
  const raw=path.join(source,'photo-'+i+'.NEF');
  fs.writeFileSync(raw,Buffer.alloc(262144,i%4+1));
  return raw;
 });
 const sha=await Promise.all(paths.map(digest)),library=new Library(managed);
 const results=(await Promise.all([library.import(paths.slice(0,3),undefined,{origin:'phone'}),library.import(paths.slice(3),undefined,{origin:'phone'})])).flat();
 assert.equal(results.filter(row=>row.status==='imported').length,4);
 assert.equal(results.filter(row=>row.status==='duplicate').length,2);
 assert.equal(library.importActive,0);
 const reopened=new Library(managed);
 assert.equal(reopened.items.length,4);
 assert.ok(reopened.items.every(item=>item.sourceDir===source));
 assert.deepEqual(await Promise.all(paths.map(digest)),sha);
 assert.equal(fs.readdirSync(managed).filter(name=>name!=='library.json').length,4);
 assert.match(read('desktop/imports.cjs'),/pipeline\(handle\.createReadStream/);
});

function getCaps(server,token){
 return new Promise((resolve,reject)=>{
  https.get({hostname:'127.0.0.1',port:server.status.port,path:'/v1/color-bridge/capabilities',
   rejectUnauthorized:false,headers:{Authorization:'Bearer '+token}},res=>{
   assert.equal(res.socket.getPeerCertificate().fingerprint256,server.fingerprint);
   const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(parts))}));
  }).on('error',reject);
 });
}

test('T058 策略版本校验、鉴权在线状态、并发能力与待取件 UDP',async t=>{
 const root=temp(t),policyFile=path.join(root,'devices.json'),pairing=new Pairing(policyFile);
 const {token,deviceId}=pairing.approve(pairing.challenge('127.0.0.1',pairing.code,'手机'));
 const initial=pairing.getPolicy(deviceId);
 assert.deepEqual([initial.keepCameraJpgLocally,initial.keepPhoneLocalRaw,initial.keepPhoneLocalJpg,initial.keepPolicyForConnection],[false,true,true,false]);
 const next=pairing.updatePolicy(deviceId,{policyVersion:initial.policyVersion,keepCameraJpgLocally:true,keepPhoneLocalRaw:false});
 assert.equal(next.policyVersion,initial.policyVersion+1);
 assert.throws(()=>pairing.updatePolicy(deviceId,{policyVersion:initial.policyVersion,keepPolicyForConnection:true}),/版本/);
 assert.throws(()=>pairing.updatePolicy(deviceId,{keepPhoneLocalJpg:'true'}),/布尔/);
 assert.equal(new Pairing(policyFile).getPolicy(deviceId).keepCameraJpgLocally,true);
 const server=new BridgeServer({root:path.join(root,'tls'),pairing,discoveryPort:0,log:{write(){}},
  sdk:{state:()=>({status:'np3-validated'})},
  queue:{list:()=>[{state:'ready',result:{artifacts:[{phone:true,acknowledged:false}]}}]}});
 await server.start();t.after(()=>server.close());
 assert.equal((await getCaps(server,'bad')).status,401);
 assert.equal(pairing.auth(token).lastSeenAt,undefined);
 const {status,body}=await getCaps(server,token);
 assert.equal(status,200);
 assert.deepEqual([body.supportsPipelineConcurrency,body.maxConcurrentUploads,body.maxConcurrentDownloads,body.supportsSourceEntries,body.supportsExifPreservation],[true,4,3,true,true]);
 assert.ok(Date.parse(pairing.auth(token).lastSeenAt)>0);
 const packet=await new Promise((resolve,reject)=>{
  const socket=dgram.createSocket('udp4');
  const timer=setTimeout(()=>{socket.close();reject(Error('UDP 发现超时'));},1200);
  socket.once('message',bytes=>{clearTimeout(timer);socket.close();resolve(JSON.parse(bytes));});
  socket.bind(0,'127.0.0.1',()=>socket.send(JSON.stringify({role:'color-bridge-discovery',apiVersion:1}),server.status.discoveryPort,'127.0.0.1'));
 });
 assert.equal(packet.pendingJobsCount,1);
 assert.doesNotMatch(JSON.stringify(packet),/token|deviceId|code/i);
});

test('T058 过期缓存清理保护租约、未 ACK 及用户源目录',t=>{
 const root=temp(t),storage=new Storage(path.join(root,'uploads'));
 const now=Date.now(),old=now-48*60*60*1000;
 for(const [id,leased,acknowledged] of [['busy',true,true],['pending',false,false],['old',false,true]]){
  const folder=path.join(storage.root,id);fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'x.NEF'),'RAW');
  storage.rows.push({id,path:folder,name:'x.NEF',time:old,leased,acknowledged});
 }
 assert.equal(storage.removeExpired('busy'),false);
 assert.equal(storage.removeExpired('pending'),false);
 assert.equal(storage.removeExpired('old'),true);
 fs.writeFileSync(path.join(root,'x.NEF'),'source');
 storage.rows.push({id:'escape',path:root,name:'x.NEF',time:old,acknowledged:true});
 assert.throws(()=>storage.removeExpired('escape'),/越界/);
 assert.equal(fs.readFileSync(path.join(root,'x.NEF'),'utf8'),'source');
 const cache=new RenderCache(path.join(root,'render'));
 cache.ensureEntry('case',{rawSha256:'raw'}).lastUsedAt=old;
 const lease=cache.acquireLease('case');
 assert.equal(cache.removeExpired('case',new Set(),new Set()),false);
 lease();
 assert.equal(cache.removeExpired('case',new Set(),new Set(['raw'])),false);
 assert.equal(cache.removeExpired('case',new Set(),new Set()),true);
 assert.match(main,/managedArtifacts: managedArtifacts\(files\)/);
 assert.match(main,/item\.phone&&!item\.acknowledged/);
});

test('T058 来图加入同一批次，四入口及去向差异拆分归类',()=>{
 const job=(entry,state='ready',routing={jpgTarget:'phone',rawTarget:'pc'})=>({
  id:entry+routing.jpgTarget,deviceId:'phone',batchId:'batch',sourceType:'android',sourceEntry:entry,
  np3Path:'E:/Vitality.NP3',formats:'raw_nksc_jpg',routing,created:Date.now(),
  state,rawFileId:entry+routing.jpgTarget
 });
 const jobs=[job('filter_backup','acknowledged'),job('instant_backup'),job('live_flexible'),job('local_filter'),
  job('filter_backup','ready',{jpgTarget:'pc',rawTarget:'pc'})];
 const start=main.indexOf('const ACTIVE_PHONE_JOBS'),end=main.indexOf('async function drainBatches');
 const batchFn=vm.runInNewContext(main.slice(start,end)+'\nphoneBatches',{
  path,root:'E:/data',pairing:{list:()=>[{id:'phone',name:'手机'}]},queue:{list:()=>jobs},
  storage:{rows:[{id:'new',name:'again.NEF',state:'receiving',deviceId:'phone',sourceEntry:'instant_backup',batchId:'batch'}]}
 });
 const batches=batchFn([]);
 assert.equal(batches.length,5);
 const instant=batches.find(row=>row.sourceEntry==='instant_backup');
 assert.deepEqual([instant.uploadedCount,instant.completedCount,instant.receivingCount,instant.returnedCount,instant.total],[1,1,1,0,2]);
 const done=batches.find(row=>row.sourceEntry==='filter_backup'&&row.routing.jpgTarget==='phone');
 assert.equal(done.returnedCount,1);
 for(const label of ['相机界面的滤镜备份','即拍即备滤镜备份','即时提醒滤镜备份','相机本地滤镜备份'])assert.ok(batches.some(row=>row.sourceLabel===label));
});

test('T058 标签排序持久化、画布、窗口标题栏、未读红点与胶囊浮窗入口',()=>{
 const html=read('desktop/ui/index.html'),ui=read('desktop/ui/app.js'),css=read('desktop/ui/style.css');
 const drop=read('desktop/ui/drop.html'),dropJs=read('desktop/ui/drop.js');
 assert.match(main,/op==='reorder'[\s\S]+settings\[isGroup\?'groupOrder':'collectionOrder'\][\s\S]+saveSettings\(\)/);
 assert.match(ui,/function orderedTags/);
 assert.match(ui,/tag-drag-handle/);
 for(const id of ['zoom-reset','batch-detail-dialog','outputs-unread-dot','clear-expired'])assert.ok(html.includes('id="'+id+'"'));
 assert.match(ui,/canvas\.addEventListener\('wheel'/);
 assert.match(ui,/function bindHorizontalWheel/);
 assert.match(css,/fullscreen-hover-zone[^}]+height:6px/);
 assert.match(main,/titleBarStyle: 'hidden'/);
 assert.match(main,/transparent: true/);
 assert.match(main,/check.floatingTitle = await floating/);
 assert.match(drop,/<title>悬浮导入<\/title>/);
 assert.match(dropJs,/contextmenu[^\n]+flow\.hideFloat\(\)/);
 assert.match(dropJs,/\bflow\.show\(\)/);
 assert.doesNotMatch(drop,/<header>|<footer>|拖拽上传|拖拽至此导入/);
 assert.doesNotMatch(html,/与 Nikon 官方产品无隶属关系/);
 assert.doesNotMatch([html,ui,main,read('desktop/server.cjs')].join(''),/收妥/);
});
