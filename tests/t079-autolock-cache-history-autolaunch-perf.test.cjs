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
test('T079 CF_HDROP 中文、成品复用与菜单禁用',async t=>{
 const file=path.join(temp(t),'照片.jpg'),bytes=Buffer.from('jpeg');fs.writeFileSync(file,bytes);
 const ref={hash:'x',rawHash:'y'},env={fs,path,Buffer,crypto,queue:{jobs:[]},exportResults:[{source:{sha256:'y'},np3:{sha256:'x'},width:5568,height:3712,jpegSubsampling:444,artifacts:[{path:file,bytes:4,sha256:sha(bytes),kind:'jpg'}]}]};
 vm.runInNewContext(slice(main,'function fileDropBuffer','let artifactMemo'),env);
 const drop=env.fileDropBuffer(file);
 assert.equal(drop.readUInt32LE(0),20);assert.equal(drop.readUInt32LE(16),1);assert.equal(drop.subarray(20).toString('utf16le'),file+'\0\0');
 env.photoRef=async()=>ref;
 assert.equal((await env.resolveFullResGradedPhoto({})).file,file);
 fs.writeFileSync(file,'abcd');assert.equal(await env.verifiedPhoto(ref,'jpg'),undefined);
 env.photoRef=async()=>({raw:{name:'raw.NEF'}});env.main={};env.Menu={buildFromTemplate:items=>({popup(){assert.equal(items.length,6);assert.equal(items[0].enabled,false);}})};
 await env.showPhotoMenu({});
});
test('T079 自启回读与进度隔离',()=>{
 const env={process:{platform:'win32',env:{},execPath:'E:/a.exe'},smoke:false,path,fs:{existsSync:()=>false},app:{isPackaged:true,getLoginItemSettings:()=>({openAtLogin:false,executableWillLaunchAtLogin:true})}};
 vm.runInNewContext(slice(main,'function loginOptions','function floatPlacement'),env);
 env.loginValue=()=>'';assert.equal(env.getAutoLaunchState(),true);
 env.app.getLoginItemSettings=()=>({openAtLogin:false});env.loginValue=k=>k==='Run'?'"E:/a.exe"':'';assert.equal(env.getAutoLaunchState(),true);
 env.loginValue=()=> '03000000';assert.equal(env.getAutoLaunchState(),false);
 assert.doesNotMatch(slice(main,'function refreshTrayMenu','function floatPlacement'),/checkbox/);
 const tick=slice(main,'onProgress: value =>','onResult: value =>');
 assert.match(tick,/send\('progress'/);assert.doesNotMatch(tick,/broadcast|managedArtifacts/);
 assert.match(main,/raw.recipeLocked=true/);assert.match(ui,/cacheOnly:true/);
});
test('T079 缓存失效不启动 Worker',async()=>{
 const manager={config:{version:'v'},renderCache:{makeKey:()=>1,makeEncodeKey:()=>2,acquireLease:()=>()=>{},getEncoded:async()=>null},inFlightPreviews:new Map(),reusableRendered:async()=>null,renderWithSharedFlight:()=>assert.fail('不允许重算')};
 const rawPath=__filename,np3Path=path.resolve(__dirname,'../assets/bundled-cloud-archive/np3/CallItLove_Faloo Mi.NP3');
 await assert.rejects(require('../desktop/sdk-manager.cjs').SdkManager.prototype.renderPreview.call(manager,{rawPath,np3Path},{cacheOnly:true}),/缓存已失效/);
});
