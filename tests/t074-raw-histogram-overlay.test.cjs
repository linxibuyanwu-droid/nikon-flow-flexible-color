'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const vm=require('node:vm');
const {Library,computeHistogramFromBgra}=require('../desktop/imports.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');

test('T074 BGRA bins, Rec.709 luma and clipping percentages',()=>{
 const h=computeHistogramFromBgra(Buffer.from([0,0,0,255,255,255,255,255,0,0,255,255]),3,1);
 assert.equal(h.r[255],2);assert.equal(h.g[255],1);assert.equal(h.b[255],1);
 assert.equal(h.luma[54],1);assert.equal(h.samplePixels,3);
 assert.equal(h.shadowClipPct,100/3);assert.equal(h.highlightClipPct,100/3);
 assert.throws(()=>computeHistogramFromBgra(Buffer.alloc(3),1,1));
});

test('T074 reads embedded Z30 JPEG without changing the original',async t=>{
 const raw='E:/Software/nikonapp/灵活色彩对比实验/01_原始样片_10组_RAW+JPG/Z30/DSC_1979.NEF';
 const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(raw)).digest('hex');
 const before=digest();
 const root=fs.mkdtempSync(path.join(process.env.TEMP,'histogram-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const lib=new Library(root);
 lib.items.push({id:'raw',kind:'raw',linked:true,file:raw});
 const h=await lib.rawHistogram('raw',{decodeToBitmap:jpeg=>{
  assert.equal(jpeg.readUInt16BE(0),0xffd8);
  return {width:1,height:1,bitmap:Buffer.from([12,34,56,255])};
 },sdkFallback:()=>assert.fail('embedded preview should be used')});
 assert.equal(h.r[56],1);
 assert.equal(digest(),before);
});

test('T074 IPC coalesces reads, reuses LRU entries and invalidates changed files',async()=>{
 const main=read('desktop/main.cjs');
 const source=main.slice(main.indexOf(' const histogramCache ='),main.indexOf(" bind('thumbnail'"));
 let ipc,reads=0,mtime=1;
 vm.runInNewContext(source,{bind:(channel,fn)=>{assert.equal(channel,'raw-histogram');ipc=fn;},
  library:{histogramSource:id=>({item:{id},stat:{size:100,mtimeMs:mtime}}),
   rawHistogram:async()=>{reads++;return {samplePixels:1};}}});
 await Promise.all([ipc('first'),ipc('first')]);
 assert.equal(reads,1);
 for(let i=0;i<127;i++)await ipc('raw-'+i);
 await ipc('first');
 await ipc('new');
 await ipc('raw-0');
 assert.equal(reads,130);
 mtime++;
 await ipc('first');
 assert.equal(reads,131);
 assert.match(read('desktop/preload.cjs'),/rawHistogram: id => ipcRenderer.invoke\('raw-histogram', id\)/);
});

test('T074 overlay clamps a held drag, resets and ignores stale photo results',async()=>{
 const app=read('desktop/ui/app.js'),html=read('desktop/ui/index.html'),css=read('desktop/ui/style.css');
 assert.match(html,/<aside id="raw-histogram" hidden/);
 assert.match(css,/#raw-histogram\{position:absolute;left:12px;top:12px;width:212px;height:92px/);
 assert.match(app,/closest\('button,#compare-divider,.canvas-compare-dock,#raw-histogram'\)/);
 assert.match(app,/async function preview\(id\)\{\s*refreshHistogram\(id\)/);
 assert.match(app,/async function officialPreviewFor[^\n]+\n refreshHistogram\(rawId\)/);
 const listeners={},events={},pending={},storage={};
 const card={hidden:true,offsetWidth:212,offsetHeight:92,style:{},classList:{add(){},remove(){}},
  addEventListener:(type,fn)=>listeners[type]=fn,setPointerCapture(){}};
 const status={},host={clientWidth:400,clientHeight:200};
 let timer,delay;
 const context=vm.createContext({
  $:id=>({'#raw-histogram':card,'#raw-histogram-canvas':{getBoundingClientRect:()=>({width:0,height:0})},
   '#raw-histogram-status':status,'#dropzone':host})[id],
  window:{addEventListener:(type,fn)=>events[type]=fn},
  localStorage:{getItem:()=>null,setItem:(k,v)=>storage[k]=JSON.parse(v)},
  ResizeObserver:class{observe(){}},
  state:{files:['a','b'].map(id=>({id,kind:'raw'}))},
  flow:{rawHistogram:id=>new Promise(resolve=>pending[id]=resolve)},
  setTimeout:(fn,ms)=>{timer=fn;delay=ms;return 1;},clearTimeout:()=>{timer=null;},
  requestAnimationFrame:()=>1,cancelAnimationFrame(){},errorText:String
 });
 vm.runInContext(app.slice(app.indexOf("const histogramCard =")),context);
 const pointer={pointerId:1,isPrimary:true,button:0,clientX:12,clientY:12,preventDefault(){},stopPropagation(){}};
 listeners.pointerdown(pointer);assert.equal(delay,220);
 events.pointermove({...pointer,clientX:25});assert.equal(timer,null);
 listeners.pointerdown(pointer);timer();
 events.pointermove({...pointer,clientX:800,clientY:800});events.pointerup(pointer);
 assert.deepEqual(storage['nikonflow.rawHistogramPos'],{x:180,y:100});
 listeners.dblclick(pointer);
 assert.deepEqual(storage['nikonflow.rawHistogramPos'],{x:12,y:12});
 vm.runInContext("refreshHistogram('a');refreshHistogram('b');",context);
 pending.b({available:false,reason:'current'});await Promise.resolve();
 pending.a({available:false,reason:'stale'});await Promise.resolve();
 assert.equal(status.title,'current');
 vm.runInContext('refreshHistogram(null)',context);
 assert.equal(card.hidden,true);
});

