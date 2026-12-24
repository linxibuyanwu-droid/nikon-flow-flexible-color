'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { RenderCache } = require('../desktop/render-cache.cjs');
const { encodeRendered } = require('../desktop/exporter.cjs');
const { Library } = require('../desktop/imports.cjs');
const { Storage } = require('../desktop/storage.cjs');
const { BridgeServer } = require('../desktop/server.cjs');
const { Pairing } = require('../desktop/pairing.cjs');
function temp(t){
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t073-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');

test('T073 RGB16 retains validation metadata and legacy entries still encode',async t=>{
 const dir=temp(t), cache=new RenderCache(path.join(dir,'cache'));
 const pixels=Buffer.alloc(24,33), rgb=path.join(dir,'pixels'), raw=path.join(dir,'photo.NEF'), icc=path.join(dir,'sRGB.icc');
 fs.writeFileSync(rgb,pixels);fs.writeFileSync(raw,Buffer.alloc(8));const profile=Buffer.alloc(160);profile.write('RGB ',16);profile.write('acsp',36);fs.writeFileSync(icc,profile);
 const key=cache.makeKey('raw','np3','1');
 await cache.putRgb16(key,{width:2,height:2,bytes_per_component:2,bytes_returned:24,
  orientation:1,np3Applied:true,np3Sha256:'np3',parameterSha256:'param',inputSha256:'raw',
  pixelSha256:sha(pixels),parameter_count:44,picture_control:'test',raw_quality:'test'},rgb);
 const index=path.join(dir,'cache','index.json');
 const disk=fs.readFileSync(index,'utf8');
 assert.match(disk,/"parameter_count":\s*44/);
 const stored=await cache.getRgb16(key);
 assert.equal(stored.picture_control,'test');
 assert.equal(stored.raw_quality,'test');
 fs.writeFileSync(index,disk.replace(/\s*"parameter_count":\s*44,/, ''));
 const legacy=await new RenderCache(path.join(dir,'cache')).getRgb16(key);
 assert.equal(legacy.parameter_count,44);
 await encodeRendered(legacy,{rawPath:raw,iccPath:icc,wicPath:null,
  encodeBitmap:()=>Buffer.from([255,216,255,217])});
});

test('T073 authenticated bridge verifies a single 9 MiB PUT',async t=>{
 const dir=temp(t), pairing=new Pairing(path.join(dir,'devices.json'));
 const storage=new Storage(path.join(dir,'storage'));
 const bridge=new BridgeServer({root:dir,storage,pairing,discovery:false,
  log:{write(){}},sdk:{state:()=>({})}});
 await bridge.start();
 t.after(async()=>await bridge.close());
 const device=pairing.approve(pairing.challenge('127.0.0.1',pairing.code,'T073'));
 const call=(method,route,body,headers={})=>new Promise((resolve,reject)=>{
  const req=https.request({method,hostname:'127.0.0.1',port:bridge.status.port,
   path:'/v1/color-bridge/'+route,rejectUnauthorized:false,
   headers:{Authorization:'Bearer '+device.token,...(body?{'Content-Length':body.length}:{}),...headers}},res=>{
    const chunks=[];res.on('data',buf=>chunks.push(buf));res.on('end',()=>{
     try{resolve({status:res.statusCode,...JSON.parse(Buffer.concat(chunks))});}catch(error){reject(error);}
    });
   });
  req.on('error',reject);req.end(body);
 });
 const caps=await call('GET','capabilities');
 assert.equal(caps.maxChunkBytes,128*1024*1024);
 assert.equal(caps.supportsStreamingUpload,true);
 const body=Buffer.alloc(9*1024*1024,73);
 const row=await call('POST','files',Buffer.from(JSON.stringify({name:'test.NEF',bytes:body.length,sha256:sha(body)})));
 assert.equal(row.status,201);
 const result=await call('PUT','files/'+row.fileId,body,{'X-Offset':0});
 assert.equal(result.status,200);
 assert.equal(result.state,'verified');
});

test('T073 RAW lock defaults and IPC persistence protect the renderer and export',async t=>{
 const dir=temp(t), lib=new Library(path.join(dir,'library'));
 const local=path.join(dir,'local.NEF'),phone=path.join(dir,'phone.NEF');
 fs.writeFileSync(local,Buffer.alloc(100,1));fs.writeFileSync(phone,Buffer.alloc(100,2));
 await lib.import([local]);await lib.import([phone],undefined,{origin:'phone'});
 const [a,b]=lib.list();
 assert.equal(a.recipeLocked,false);
 assert.equal(b.recipeLocked,true);
 const main=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
 let handler;
 vm.runInNewContext(main.slice(main.indexOf(" bind('set-raw-lock'"),main.indexOf(" bind('update-batch-settings'")),
  {library:lib,bind:(_channel,fn)=>handler=fn,broadcast(){}});
 handler({rawId:a.id,locked:true,filter:{np3Id:'np3',label:'Recipe'}});
 handler({rawId:b.id,locked:false});
 const rows=new Library(lib.root).list();
 assert.equal(rows[0].lockedFilter.np3Id,'np3');
 assert.equal(rows[1].recipeLocked,false);
 const ui=fs.readFileSync(path.join(__dirname,'../desktop/ui/app.js'),'utf8');
 assert.match(ui,/!locked&&recipeId&&sdkAvailableForUser/);
 assert.match(ui,/const unlockedRaws=rawList\(\)\.filter\(x=>!x\.recipeLocked\)/);
});

