'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {parseCubeLut,readCubeLut,applyCubeLut16,cubeFormats}=require('../desktop/np3.cjs');
const {Library,CloudArchive}=require('../desktop/imports.cjs');
const source=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
const table='TITLE "Identity #1"\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\nLUT_3D_SIZE 2 # test\n'+Array.from({length:8},(_,i)=>[i&1,(i>>1)&1,i>>2].join(' ')).join('\n');
function pixels(...samples){
 const buf=Buffer.alloc(samples.length*2);
 samples.forEach((v,i)=>buf.writeUInt16LE(v,i*2));return buf;
}
test('T078 单位 LUT 全 65536 级无损且输入不变',()=>{
 const input=Buffer.alloc(65536*6);
 for(let i=0;i<=65535;i++){input.writeUInt16LE(i,i*6);input.writeUInt16LE(65535-i,i*6+2);input.writeUInt16LE((i*97)&65535,i*6+4);}
 const copy=Buffer.from(input),lut=parseCubeLut(table);
 assert.equal(lut.title,'Identity #1');assert.deepEqual(applyCubeLut16(input,lut),copy);assert.deepEqual(input,copy);
});
test('T078 非线性三通道四面体，六种排列、边界及半强度',()=>{
 const lut=parseCubeLut(table);
 for(let i=0;i<8;i++)lut.data.set([i===7?1:0,i===0?0:1,i===3||i===7?1:0],3*i);
 for(const r of [1,13333,65535])for(const g of [0,22000,64000])for(const b of [256,32000,65535]){
  const p=pixels(r,g,b),q=pixels(Math.min(r,g,b),Math.max(r,g,b),Math.min(r,g));
  assert.deepEqual(applyCubeLut16(p,lut),q);
  assert.deepEqual(applyCubeLut16(p,lut,0),p);
  assert.equal(applyCubeLut16(p,lut,.5).readUInt16LE(),Math.round((r+Math.min(r,g,b))/2));
 }
 const limited=parseCubeLut(table.replace('MIN 0 0 0','MIN .2 .2 .2').replace('MAX 1 1 1','MAX .8 .8 .8'));
 assert.deepEqual(applyCubeLut16(pixels(2,65535,13107),limited),pixels(0,65535,0));
});
test('T078 拒绝非法格式、点数、非有限数、输入域和超限',()=>{
 for(const invalid of [table.replace('_3D','_1D'),table.replace('SIZE 2','SIZE 66'),table.replace('SIZE 2','SIZE 1'),table.replace('0 0 1','NaN 0 1'),table.replace('0 0 1','1.001 0 1'),table.replace('MAX 1','MAX 0'),table+'\n0 0 0',table.slice(0,-6),'X'.repeat(16777217)])assert.throws(()=>parseCubeLut(invalid));
 assert.throws(()=>applyCubeLut16(Buffer.alloc(6),parseCubeLut(table),1.1));
 assert.throws(()=>cubeFormats('raw_nksc_only'),/NKSC/);
 assert.equal(cubeFormats('raw_nksc_jpg'),'jpg_only');assert.equal(cubeFormats('raw_nksc_tiff16'),'tiff16_only');
});
test('T078 fuscs.cube 实测及独立分类、云创隔离与锁定归档',async()=>{
 const root=fs.mkdtempSync(path.join(process.env.TEMP,'cube-')),file=path.join(root,'Moss.cube');
 const real='F:/Users/April/Desktop/fuscs.cube';
 if(fs.existsSync(real)){
  fs.copyFileSync(real,file);
  const lut=readCubeLut(file);assert.equal(lut.size,64);assert.equal(lut.data.length,64**3*3);
 }else fs.writeFileSync(file,table);
 const lib=new Library(path.join(root,'lib')),c=new CloudArchive(lib);
 const [row]=await lib.import([file]);assert.equal(row.status,'imported');
 const item=lib.find(row.id);assert.equal(item.kind,'filter');assert.equal(item.presetType,'cube');
 assert.equal(item.group,'3D LUT 滤镜');assert.equal(item.collection,'导入 3D LUT');
 assert.equal(c.detail(null,item.id).cube.sha256,item.sha256);
 assert.equal(c.candidates({name:'Moss',id:'site',np3:{sha256:item.sha256}},{}).method,'added');
 assert.throws(()=>c.commit(item,{...item,name:'Moss.np3'},fs.readFileSync(file)),/归属/);
 assert.equal(readCubeLut(c.pin(item)).sha256,item.sha256);
 assert.equal((await lib.import([file]))[0].status,'duplicate');
 assert.deepEqual(fs.readFileSync(item.file),fs.readFileSync(file));
});
test('T078 默认主屏靠右、负坐标屏及越界位置钳位',()=>{
 const screen={getPrimaryDisplay:()=>({workArea:{x:0,y:40,width:1920,height:1040}}),getDisplayMatching:()=>({workArea:{x:-1280,y:0,width:1280,height:720}})};
 const place=vm.runInNewContext(source.slice(source.indexOf('function snapBoundsToWorkArea'),source.indexOf('function registerPhoneRaw'))+source.slice(source.indexOf('function floatPlacement'),source.indexOf('function float()'))+';floatPlacement',{screen});
 assert.deepEqual({...place()},{width:64,height:104,x:1848,y:508});
 assert.equal(place({x:-333,y:42}).x,-333);assert.equal(place({x:-1900,y:1000}).y,616);
});
test('T078 登录注册仅模拟，托盘勾选及六路导航双向联动',()=>{
 let menu,panels=[],saved=0,login=false;
 const ctx={settings:{},screen:{},smoke:true,process:{platform:'win32',env:{},execPath:'E:/app/runtime/NikonFlowApp.exe'},path,fs:{existsSync:()=>true},
  app:{isPackaged:true,setLoginItemSettings:o=>{login=o.openAtLogin;assert.match(o.path,/NikonFlow-FlexibleColor.exe$/);},getLoginItemSettings:()=>({openAtLogin:login})},
  main:{show(){},focus(){},isMinimized:()=>false,webContents:{isLoadingMainFrame:()=>false,send:(k,v)=>{assert.equal(k,'navigate-panel');panels.push(v);}}},
  tray:{setContextMenu:m=>menu=m},Menu:{buildFromTemplate:m=>m},saveSettings:()=>saved++,broadcast(){}};
 vm.runInNewContext(source.slice(source.indexOf('function loginOptions'),source.indexOf('function floatPlacement')),ctx);
 ctx.setAutoLaunch(true);assert.equal(login,false);assert.equal(ctx.getAutoLaunchState(),true);assert.equal(saved,1);
 const toggle=menu.find(x=>x.label?.includes('已开启'));assert.ok(toggle);toggle.click();assert.equal(ctx.settings.autoLaunch,false);
 ctx.smoke=false;ctx.setAutoLaunch(true);assert.ok(login);ctx.setAutoLaunch(false);assert.ok(!login);
 for(const row of menu.slice(0,6))row.click();
 assert.deepEqual(panels,['work','devices','outputs','filters','files','settings']);
 const css=fs.readFileSync(path.join(__dirname,'../desktop/ui/style.css'),'utf8');
 assert.match(css,/\.filter-search-popover #search\{[^}]*opacity:1[^}]*pointer-events:auto/);
});
