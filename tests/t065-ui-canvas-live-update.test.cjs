'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { SdkManager } = require('../desktop/sdk-manager.cjs');

const read = file => fs.readFileSync(path.join(__dirname, '../desktop', file), 'utf8');
const app = read('ui/app.js');

test('T065 浮卡和快捷按钮，以及配方菜单的固定布局和收纳入口', () => {
 const html = read('ui/index.html');
 const css = read('ui/style.css');
 assert.match(html, /id="jump-top"[^>]+aria-label="最上"/);
 assert.match(html, /id="jump-bottom"[^>]+aria-label="最下"/);
 assert.match(css, /#scroll-jump-dock button\{width:38px;height:38px;[^}]+backdrop-filter:blur\(10px\)/);
 assert.match(html, /id="batch-float-title"[\s\S]+id="batch-float-badge"[\s\S]+id="batch-float-name"[\s\S]+id="batch-float-detail"/);
 assert.doesNotMatch(html + app, /batch-float-logs/);
 assert.match(app, /active\.length\?'全局任务':'?/);
 assert.match(app, /replace\(\/\[\(\)（）\]\/g,' '\)|replace\(\/\[\(\)（）\]\/g,''\)/);
 assert.match(html, /class="recipe-picker-popover"[\s\S]+id="recipe-results"/);
 assert.match(css, /\.recipe-picker-popover\{position:fixed/);
 assert.match(css, /max-height:min\(460px,60vh,/);
 assert.match(app, /pointerdown[^\n]+closest\('#recipe-picker, \.recipe-picker-popover'\)/);
});

test('T065 画布滚轮切图、边缘按钮和记忆缩放手势', () => {
 const events = {};
 const props = new Map();
 const steps = [];
 const nodes = {};
 let now = 0;
 const canvas = {
  clientHeight: 200,
  addEventListener: (id, fn) => { events[id] = fn; },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200 }),
  style: {setProperty: (key, value) => props.set(key,value)},
  classList: {toggle(){},add(){},remove(){}},
  setPointerCapture(){}
 };
 const lookup = id => id === '#dropzone' ? canvas : (nodes[id] ||= {getAttribute: () => 'preview'});
 const code = app.slice(app.indexOf("const canvas=$('#dropzone');"),app.indexOf("canvas.addEventListener('dragstart'"));
 vm.runInNewContext(code,{ $:lookup, stepRaw:delta=>steps.push(delta), performance:{now:()=>now} });
 const fire = (id, extra={}) => events[id]({
  button:0,pointerId:3,clientX:130,clientY:80,deltaMode:0,
  target:{closest:()=>null},preventDefault(){},...extra
 });
 fire('wheel',{deltaY:30});
 fire('wheel',{deltaY:30});
 now=161;
 fire('wheel',{deltaY:-30});
 assert.deepEqual(steps,[1,-1]);
 nodes['#canvas-next'].onclick({stopPropagation(){}});
 assert.deepEqual(steps,[1,-1,1]);
 fire('pointerdown');
 fire('pointerup');
 assert.equal(props.get('--canvas-zoom'),2);
 fire('wheel',{ctrlKey:true,deltaY:-100});
 const remembered=props.get('--canvas-zoom');
 assert.ok(remembered>2);
 fire('pointerdown');
 fire('pointermove',{clientX:153});
 fire('pointerup',{clientX:153});
 assert.equal(props.get('--canvas-zoom'),remembered);
 fire('pointerdown');
 fire('pointerup');
 assert.equal(props.get('--canvas-zoom'),1);
 nodes['#zoom-reset'].onclick();
 fire('pointerdown');
 fire('pointerup');
 assert.equal(props.get('--canvas-zoom'),remembered);
});

test('T065 活跃任务 IPC 更新实际导出，第一张保留 RAW+JPG，第二张只写 JPG', async t => {
 assert.match(app,/await flow\.updateBatchSettings\(\{batchId:batch\.id,sourceType:batch\.sourceType,patch\}\)/);
 assert.match(read('preload.cjs'),/ipcRenderer\.invoke\('update-batch-settings', input\)/);
 const main=read('main.cjs');
 const handler=main.slice(main.indexOf(" bind('update-batch-settings'"),main.indexOf(" bind('cancel-export'"));
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'t065-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const np3Path=path.resolve(__dirname,'../../../.tmp/t063-pc-v500-p10/portable/BundledFilters/07_FUFU_Cinematic_Contrast.np3');
 const sdk=new SdkManager(path.join(dir,'sdk'));
 fs.mkdirSync(path.join(dir,'Profiles'));
 const icc=Buffer.alloc(128);
 icc.write('RGB ',16);icc.write('acsp',36);
 fs.writeFileSync(path.join(dir,'Profiles/NKsRGB.icm'),icc);
 sdk.config={folder:dir,version:'1.47.0.3000'};
 sdk.localRawReady=true;
 sdk.verifyRuntime=async()=>sdk.config;
 sdk.run=async (_exe,args)=>{
  const parameters=fs.readFileSync(args[3],'utf8').trim().split(/\s+/).slice(1).map(Number);
  fs.writeFileSync(args[2]+'.rgb',Buffer.alloc(36,25));
  fs.writeFileSync(args[2]+'.json',JSON.stringify({
   width:2,height:3,bytes_per_component:2,bytes_returned:36,orientation:1,picture_control:32,
   raw_quality:1,parameter_count:44,flags_verified:true,max_difference:0,parameters
  }));
  return {stdout:'NP3_OUTPUT_SUCCESS',stderr:''};
 };
 const rawPaths=['first','second'].map(name=>{
  const raw=path.join(dir,name+'.NEF');
  fs.writeFileSync(raw,name);
  return raw;
 });
 const batch={id:'batch',state:'running',formats:'raw_nksc_jpg',routing:{jpgTarget:'pc',rawTarget:'pc',pcOutputDir:path.join(dir,'output')}};
 const {jpegOptions}=require('../desktop/exporter.cjs');
 let update;
 vm.runInNewContext(handler,{
  bind:(_name,fn)=>{update=fn;},desktopBatches:[batch],routingFor:input=>input,jpegOptions,
  require:()=>require('../desktop/exporter.cjs'),saveBatches(){},broadcast(){}
 });
 let photos=0;
 const result=await sdk.runExportJob({...batch,rawPaths,np3Path},{
  resolvePlan:()=>batch,
  encodeBitmap:()=>Buffer.from([255,216,255,217]),
  onResult:()=>{
   if(++photos!==1)return;
   update({batchId:batch.id,sourceType:'desktop',patch:{formats:'jpg_only',jpegQualityPreset:'standard_90',jpgTarget:'pc',rawTarget:'pc'}});
  }
 });
 assert.deepEqual(result.results.map(item=>item.artifacts.map(file=>file.kind).sort()),[['jpg','nksc','raw'],['jpg']]);
 assert.equal(result.results[1].jpegQuality,90);
 const manifest=JSON.parse(fs.readFileSync(path.join(result.folder,'export-manifest.json'),'utf8'));
 assert.deepEqual(manifest.items.map(item=>item.formats),['raw_nksc_jpg','jpg_only']);
 assert.equal(fs.existsSync(path.join(result.folder,'second.NEF')),false);
});
