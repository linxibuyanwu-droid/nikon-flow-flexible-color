'use strict';
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const evidence=path.resolve(process.env.TEMP||'E:/Software/nikonapp/08-Tools/.tmp',process.env.NIKONFLOW_UI_EVIDENCE||'t040-ui-workspace');

// 与实际应用相同的隔离preload和页面；仅IPC数据使用受控夹具。
async function rendererCheck(){
 console.log('T040_UI_START');
 const {app,BrowserWindow,ipcMain,nativeImage,nativeTheme}=require('electron');
 const data=path.join(evidence,'renderer-data');fs.mkdirSync(data,{recursive:true});
 app.setPath('userData',path.join(data,'user'));app.setPath('sessionData',path.join(data,'session'));app.setPath('crashDumps',path.join(data,'crashes'));
 app.commandLine.appendSwitch('disable-crash-reporter');
 app.commandLine.appendSwitch('disable-gpu');
 app.commandLine.appendSwitch('disk-cache-dir',path.join(data,'cache'));app.disableHardwareAcceleration();
 await app.whenReady();console.log('UI_APP_READY');
 const image=nativeImage.createFromBitmap(Buffer.alloc(8*8*4,200),{width:8,height:8});
 let jpeg='data:image/jpeg;base64,'+image.toJPEG(95).toString('base64');
 if(process.env.NIKONFLOW_UI_SAMPLE){const source=path.resolve(process.env.NIKONFLOW_UI_SAMPLE);const {Library}=require('../desktop/imports.cjs');const result=await Library.prototype.preview.call({find:()=>({kind:'raw',file:source,bytes:fs.statSync(source).size})},'fixture');jpeg=result.url;}
 const fixture={name:'Nikon Flow-灵活色彩',version:'5.0.0-preview.1',sdk:{status:'unverified',message:'请选择SDK验证RAW',busy:false,localRawReady:false,renderReady:false},network:{listening:true,port:45831},files:[
  {id:'raw-a',kind:'raw',name:'人像与色彩测试.NEF',bytes:29000000,location:'E:/样片/人像与色彩测试.NEF'},
  {id:'raw-b',kind:'raw',name:'建筑.NEF',bytes:28000000,location:'E:/样片/建筑.NEF'},
  {id:'raw-c',kind:'raw',name:'无内嵌预览.NRW',bytes:27000000,location:'E:/样片/无内嵌预览.NRW'},
  {id:'filter-v',kind:'filter',name:'Vitality PMGN.NP3',bytes:30000,group:'云创',collection:'活力',location:'E:/滤镜/Vitality PMGN.NP3'},
  {id:'filter-n',kind:'filter',name:'Negative 人像.NP3',bytes:31000,group:'我的滤镜',collection:'胶片',location:'E:/滤镜/Negative 人像.NP3'}
 ],devices:[{id:'phone-a',name:'测试手机一',revoked:false}],pending:[{id:'request-a',name:'待配对手机',expires:Date.now()+60000}],jobs:[{id:'job-a',name:'人像.NEF',deviceId:'phone-a',state:'failed',error:'夹具：连接断开'},{id:'job-b',name:'建筑.NEF',deviceId:'phone-a',state:'queued'}],cache:[{bytes:1024}],logs:[{time:new Date().toISOString(),kind:'transfer',event:'file.verified',bytes:100},{time:new Date().toISOString(),kind:'render',event:'sdk.validation.failed',error:'夹具：缺少prm.bin'}],logError:null};
 let window,removed=0,revoked=0,opened=[],brokenPreview=false,sdkDelay=0,sdkGate=null;const checks=[];const addCheck=checks.push.bind(checks);checks.push=(...rows)=>{console.log('UI_CHECK',...rows);return addCheck(...rows);};
 const handlers={'raw-cached-recipes':()=>[],'set-auto-launch':(_e,value)=>{fixture.settings={...fixture.settings,autoLaunch:value};return value;},'cloud-archive':(_e,action)=>action==='list'?[{id:'moss',title:'MOSS · Nagisa'}]:action==='detail'?{name:'MOSS',creator:'Nagisa'}:action==='image'?jpeg:{auto:false,busy:false,report:{error:'测试档案格式错误'}},'raw-histogram':()=>({available:true,samplePixels:1,r:Array(256).fill(0),g:Array(256).fill(0),b:Array(256).fill(0),luma:Array(256).fill(0)}),'thumbnail':()=>null,'set-settings':()=>({}),'set-device-policy':()=>({}),'choose-folder':()=>[],'import-bundled-filters':()=>[],'remove-raws':()=>({}),'clear-raws':()=>({}),'open-batch':()=>{},'delete-batch':()=>({}),'batch-remove-filters':()=>({}),'set-filter-category':()=>({}),'push-filters-to-phone':()=>({}),'sdk-preview':async(_event,input)=>{if(sdkGate)await sdkGate;await new Promise(r=>setTimeout(r,sdkDelay));return {histogram:{available:true,r:Array(256).fill(1),g:Array(256).fill(1),b:Array(256).fill(1),luma:Array(256).fill(1)},url:jpeg,source:'官方 SDK 预览测试夹具 · '+input.rawId};},'set-theme':(_event,mode)=>{if(!['system','light','dark'].includes(mode))throw Error('主题无效');nativeTheme.themeSource=mode;return mode;},state:()=>fixture,choose:()=>[{name:'夹具.NEF',status:'imported'},{name:'重复.NP3',status:'duplicate'},{name:'无效.txt',status:'failed',error:'不支持的类型'}],import:()=>[],preview:async(_event,id)=>{await new Promise(r=>setTimeout(r,id==='raw-a'?350:5));if(id==='raw-c'&&!brokenPreview)throw Error('未发现可用内嵌JPEG');return {url:brokenPreview?'data:image/jpeg;base64,AAA=':jpeg,source:'相机内嵌JPEG · '+id+'，未套用所选滤镜'};},'remove-filter':(_event,id)=>{removed++;fixture.files=fixture.files.filter(x=>x.id!==id);},revoke:(_event,id)=>{revoked++;fixture.devices.find(x=>x.id===id).revoked=true;},approve:()=>{fixture.pending=[];},open:(_event,id)=>opened.push(id),logs:()=>{},floating:()=>{},'hide-float':()=>{},show:()=>{},'select-sdk':()=>({message:'夹具：RAW待验证'}),'pair-code':()=>({code:'123456',expires:Date.now()+120000,qr:jpeg,addresses:['192.0.2.1:45831'],fingerprint:'test fingerprint'})};
 for(const [name,handler]of Object.entries(handlers))ipcMain.handle(name,handler);
 window=new BrowserWindow({width:1280,height:900,show:true,webPreferences:{preload:path.join(root,'desktop/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 console.log('UI_WINDOW_CREATED');
 const consoleErrors=[];window.webContents.on('console-message',event=>{if(event.level==='error'){consoleErrors.push(event.message);console.error('RENDERER:',event.message);}});
 await window.loadFile(path.join(root,'desktop/ui/index.html'));window.show();window.focus();console.log('UI_PAGE_LOADED');
 const evaluate=async fn=>{const result=await window.webContents.executeJavaScript('(async()=>{const check=(value,message)=>{if(!value)throw Error(message);};const tick=ms=>new Promise(r=>setTimeout(r,ms));const waitFor=async(pred,timeoutMs=3000,stepMs=15)=>{const deadline=performance.now()+timeoutMs;while(!await pred()){if(performance.now()>=deadline)throw Error("waitFor超时: "+pred.toString());await tick(stepMs);}};try{return {ok:true,value:await ('+fn.toString()+')()};}catch(error){return {ok:false,message:String(error?.message||error),stack:error?.stack,toast:document.querySelector("#toast")?.textContent,dialog:document.querySelector("#confirm-dialog")?.returnValue,html:document.querySelector("#filters")?.textContent};}})()');if(!result.ok)throw Error(JSON.stringify(result));return result.value;};
 await evaluate(async()=>{window.check=(value,message)=>{if(!value)throw Error(message);};window.tick=ms=>new Promise(r=>setTimeout(r,ms));await waitFor(()=>document.querySelector('#raw-count').textContent==='3');check(document.querySelector('#raw-count').textContent==='3','初始原片数量');check(document.querySelector('#canvas-lock-dock #recipe-history')&&document.querySelectorAll('#canvas-compare-dock svg').length===2,'历史与图标');check(document.querySelectorAll('[data-panel]').length===7,'七面板');check(document.querySelector('#export').disabled,'未验收输出必须禁用');});checks.push('实际preload初始状态与能力边界');
 await evaluate(async()=>{
  document.querySelector('[data-nav=filters]').click();
  const search=document.querySelector('#search');search.value='vtl pmg';search.dispatchEvent(new Event('input'));check(document.querySelectorAll('#filters .file-tile').length===1,'模糊搜索');
  search.focus();const before=document.querySelector('#filters .file-tile');window.savedFilterTile=before;
 });
 window.webContents.send('state',fixture);
 await evaluate(async()=>{await waitFor(()=>document.querySelector('#raw-count').textContent==='3');check(document.activeElement.id==='search','推送保留搜索焦点');check(document.querySelector('#filters .file-tile')===window.savedFilterTile,'相同状态不重建列表');document.querySelector('#clear-filters').click();const group=document.querySelector('#filter-group');group.value='云创';group.dispatchEvent(new Event('change'));check(document.querySelector('#filter-collection').options.length===2,'二级分类联动');check(document.querySelectorAll('#filters .file-tile').length===1,'分类结果');document.querySelector('#filters [data-select]').click();await waitFor(()=>document.querySelector('#recipe').value==='filter-v');check(document.querySelector('#recipe').value==='filter-v','选择同步配方');check(document.querySelector('[data-panel=work]').hidden===false,'回工作台');check(document.querySelector('#export').disabled,'选择配方不可误开输出');});checks.push('两级分类/模糊搜索/配方同步/推送焦点');
 await evaluate(async()=>{
  document.querySelector('#raws [data-id=raw-a] [data-select]').click();check(document.querySelector('#photo').hidden,'加载前清空旧图');
  document.querySelector('#raws [data-id=raw-b] [data-select]').click();await waitFor(()=>document.querySelector('#preview-source').textContent.includes('raw-b')&&!document.querySelector('#photo').hidden);await tick(400);
  check(document.querySelector('#preview-source').textContent.includes('raw-b'),'异步旧预览不能覆盖新选择');check(!document.querySelector('#photo').hidden,'显示当前样片');await waitFor(()=>document.querySelector('#raw-histogram-status').textContent==='');check(!document.querySelector('#raw-histogram').hidden,'RAW 直方图可见');
  document.querySelector('#raws [data-id=raw-c] [data-select]').click();await waitFor(()=>document.querySelector('#preview-source').textContent.includes('不可用'));check(document.querySelector('#photo').hidden,'失败清空旧图');check(!document.querySelector('#photo').hasAttribute('src'),'失败移除旧图源');check(document.querySelector('#preview-source').textContent.includes('不可用'),'失败状态');
 });checks.push('异步预览竞态/失败清旧图');
 brokenPreview=true;
 await evaluate(async()=>{document.querySelector('#raws [data-id=raw-c] [data-select]').click();await waitFor(()=>document.querySelector('#preview-message').textContent.includes('解码'));check(document.querySelector('#photo').hidden,'损坏图像不能继续显示');check(document.querySelector('#preview-message').textContent.includes('解码'),'损坏图像说明');});brokenPreview=false;checks.push('内嵌图像解码失败反馈');
 await evaluate(async()=>{
  document.querySelector('[data-nav=filters]').click();document.querySelector('#clear-filters').click();
  document.querySelector('[data-focus-key=filter-n-remove]').click();await waitFor(()=>document.querySelector('#confirm-dialog').open);check(document.querySelector('#confirm-dialog').open,'移除确认');
  document.querySelector('#confirm-dialog button[value=cancel]').click();await waitFor(()=>!document.querySelector('[data-focus-key=filter-n-remove]').disabled);check(!document.querySelector('[data-focus-key=filter-n-remove]').disabled,'取消后恢复操作');
 });if(removed!==0)throw Error('取消确认仍移除');
 await evaluate(async()=>{document.querySelector('[data-focus-key=filter-n-remove]').click();await waitFor(()=>document.querySelector('#confirm-dialog').open);check(document.querySelector('#confirm-dialog').open,'第二次确认已打开');document.querySelector('#confirm-accept').click();await waitFor(()=>!document.querySelector('#filters [data-id=filter-n]'));check(!document.querySelector('#filters [data-id=filter-n]'),'确认后列表更新：'+JSON.stringify({dialog:document.querySelector('#confirm-dialog').returnValue,toast:document.querySelector('#toast').textContent}));});if(removed!==1)throw Error('移除次数错误');checks.push('移除取消/确认及刷新');
 await evaluate(async()=>{
  document.querySelector('[data-nav=devices]').click();await waitFor(()=>document.querySelector('#pair-code').textContent==='123 456');check(document.querySelector('#pair-code').textContent==='123 456','配对码');check(document.querySelector('#pair-expiry').textContent.includes('有效期'),'配对有效期');
  document.querySelector('[data-focus-key=phone-a-revoke]').click();await waitFor(()=>document.querySelector('#confirm-dialog').open);document.querySelector('#confirm-dialog button[value=cancel]').click();await waitFor(()=>!document.querySelector('#confirm-dialog').open);
  const select=document.querySelector('#job-filter');select.value='failed';select.dispatchEvent(new Event('change'));check(document.querySelectorAll('#jobs .row').length===1,'队列状态筛选');check(document.querySelector('#jobs').textContent.includes('连接断开'),'错误原因');
 });if(revoked)throw Error('取消确认仍撤销');checks.push('设备状态/配对有效期/队列筛选');
 await evaluate(async()=>{
  document.querySelector('[data-nav=files]').click();const kind=document.querySelector('#file-kind');kind.value='raw';kind.dispatchEvent(new Event('change'));check(document.querySelectorAll('#all-files .row').length===3,'本地RAW筛选');document.querySelector('[data-focus-key=raw-a-location]').click();await tick(20);
  document.querySelector('[data-nav=settings]').click();const kindLog=document.querySelector('#log-kind');kindLog.value='error';kindLog.dispatchEvent(new Event('change'));check(document.querySelectorAll('#logs-list .log-row').length===1,'日志错误筛选');const search=document.querySelector('#log-search');search.value='no-match';search.dispatchEvent(new Event('input'));check(document.querySelector('#log-count').textContent==='0 条','日志空结果');
  document.querySelector('#import').click();await waitFor(()=>document.querySelector('#import-summary').textContent==='新增 1 · 重复 1 · 失败 1'&&!document.querySelector('#import').disabled);check(document.querySelector('#import-summary').textContent==='新增 1 · 重复 1 · 失败 1','逐件导入反馈');check(!document.querySelector('#import').disabled,'导入结束可继续');document.querySelector('#close-import').click();check(document.querySelector('#import-status').hidden,'收起反馈');
 });if(!opened.includes('raw-a'))throw Error('打开目录接口未调用');checks.push('目录打开/文件日志筛选/逐件导入反馈');
 fixture.sdk={...fixture.sdk,localRawReady:true,message:'RAW验证通过'};window.webContents.send('state',fixture);
 await evaluate(async()=>{await waitFor(()=>document.querySelector('#sdk-chip').textContent==='RAW 验证通过');check(document.querySelector('#sdk-chip').textContent==='RAW 验证通过','能力状态更新');check(document.querySelector('#export').disabled,'RAW验证不能冒充完整输出');});
 fixture.network.listening=false;fixture.logError='夹具：磁盘写入失败';window.webContents.send('state',fixture);
 await evaluate(async()=>{await waitFor(()=>document.querySelector('#new-pair').disabled&&!document.querySelector('#log-error').hidden);check(document.querySelector('#new-pair').disabled,'服务故障禁用刷新');check(!document.querySelector('#log-error').hidden,'日志写入错误可见');});checks.push('能力/故障状态不误导');
 fixture.network.listening=true;fixture.logError=null;window.webContents.send('state',fixture);
 fixture.sdk={...fixture.sdk,autoReady:true,exportReady:true};window.webContents.send('state',fixture);
 await evaluate(async()=>{await waitFor(()=>!document.querySelector('#sdk-preview').disabled);document.querySelector('[data-nav=work]').click();document.querySelector('#direct-manage-raws').click();check(document.querySelectorAll('.raw-direct-remove').length===3,'直接管理删除入口');check(getComputedStyle(document.querySelector('.raw-thumb-img')).objectFit==='contain','竖拍缩略图完整展示');document.querySelector('#direct-manage-raws').click();check(document.querySelectorAll('.raw-direct-remove').length===0,'退出直接管理');const recipe=document.querySelector('.recipe'),runSection=recipe.querySelector('.recipe-section:last-child'),before=runSection.getBoundingClientRect().top,scroll=recipe.scrollTop;document.querySelector('#recipe-picker-toggle').click();check(getComputedStyle(document.querySelector('#recipe-picker-popover')).position==='fixed','配方浮层固定定位');check(runSection.getBoundingClientRect().top===before&&recipe.scrollTop===scroll,'浮层不挤动输出区');const q=document.querySelector('#recipe-query');q.value='vtl pmg';q.dispatchEvent(new Event('input'));check(document.querySelectorAll('#recipe-results button').length===1,'配方弹层模糊搜索');document.querySelector('#recipe-picker-toggle').click();});checks.push('直接管理/完整缩略图/配方搜索');
 let releaseSdk;sdkGate=new Promise(resolve=>releaseSdk=resolve);
 await evaluate(()=>{document.querySelector('#sdk-preview').click();check(document.querySelector('#sdk-preview').disabled,'SDK 预览开始禁用');});
 window.webContents.send('state',fixture);
 await evaluate(async()=>{await waitFor(()=>document.querySelector('#sdk-preview').textContent.includes('(1s)'));check(document.querySelector('#sdk-preview').disabled,'状态推送不能解除显影禁用态');check(document.querySelector('#preview-source').textContent.includes('已用时 1 秒'),'双位置秒表同步');});
 releaseSdk();sdkGate=null;
 await evaluate(async()=>{await waitFor(()=>!document.querySelector('#sdk-preview').disabled);check(document.querySelector('#sdk-preview').textContent==='官方 SDK 效果预览','显影结束文案复位');});
 sdkDelay=0;checks.push('SDK 秒表与状态推送禁用态');
 const screenshots=[];
 for(const theme of ['light','dark']){
  await evaluate(theme==='light'?async()=>{const t=document.querySelector('#theme');t.value='light';t.dispatchEvent(new Event('change'));document.querySelector('[data-nav=work]').click();document.querySelector('#raws [data-id=raw-a] [data-select]').click();await waitFor(()=>!document.querySelector('#photo').hidden&&document.querySelector('#preview-source').textContent.includes('raw-a'));document.querySelector('#toast').hidden=true;}:()=>{const t=document.querySelector('#theme');t.value='dark';t.dispatchEvent(new Event('change'));});
  await new Promise(r=>setTimeout(r,150));
  const size=await evaluate(()=>({theme:document.documentElement.dataset.theme,overflow:document.body.scrollWidth>innerWidth||document.querySelector('main').scrollWidth>document.querySelector('main').clientWidth}));
  if(size.theme!==theme||size.overflow)throw Error('主题/宽屏布局错误 '+JSON.stringify(size));
  try{const output=path.join(evidence,'workspace-'+theme+'.png');fs.writeFileSync(output,(await Promise.race([window.webContents.capturePage(),new Promise((_,reject)=>{const timeout=setTimeout(()=>reject(Error('capturePage 超时')),4000);timeout.unref();})])).toPNG());screenshots.push(output);}catch(error){screenshots.push({theme,error:error.message});}
 }
 window.setSize(980,720);await new Promise(r=>setTimeout(r,100));
 await evaluate(()=>{check(document.body.scrollWidth<=innerWidth,'980宽度页面不能横向溢出');check(document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth,'980宽度主区域不能横向溢出');check(getComputedStyle(document.querySelector('.canvas')).height!=='0px','预览区域可见');});checks.push('浅深主题/980与1280宽度');
 await evaluate(()=>{const t=document.querySelector('#theme');t.value='system';t.dispatchEvent(new Event('change'));check(document.documentElement.dataset.theme===(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'),'跟随系统主题');t.value='dark';t.dispatchEvent(new Event('change'));});
 const reloaded=new Promise(resolve=>window.webContents.once('did-finish-load',resolve));window.reload();await reloaded;
 await evaluate(()=>check(document.documentElement.dataset.theme==='dark','重启页面保留主题'));checks.push('主题持久化');
 await evaluate(async()=>{
  document.querySelector('#cloud-open').click();
  await waitFor(()=>document.querySelector('#cloud-rows button'));
  await waitFor(()=>document.querySelector('#cloud-info h2')?.textContent==='MOSS');
  check(document.querySelectorAll('#cloud-info [role=tab]').length===4,'云创默认详情参数标签');
  check(document.querySelectorAll('#cloud-info .exif-grid strong').length===8,'EXIF 参数网格');
  const q=document.querySelector('#cloud-query');q.value='Nagisa';q.dispatchEvent(new Event('input'));
  document.querySelector('#cloud-rows button').click();
  await waitFor(()=>document.querySelector('#cloud-info').textContent.includes('Nagisa'));
  document.querySelector('#cloud-run').click();
  await waitFor(()=>document.querySelector('#cloud-status').textContent.includes('格式错误'));
  document.querySelector('#cloud-close').click();
 });
 fixture.files.push({id:'cube',kind:'filter',presetType:'cube',name:'Sample.cube',group:'3D LUT 滤镜',collection:'导入 3D LUT',supported:true});
 window.webContents.send('state',fixture);
 window.webContents.send('navigate-panel','settings');
 await evaluate(async()=>{
  const q=s=>document.querySelector(s);
  await waitFor(()=>!q('[data-panel=settings]').hidden);
  q('#auto-launch').click();
  await waitFor(()=>q('#auto-launch').checked&&!q('#auto-launch').disabled);
 });
 if(!fixture.settings.autoLaunch)throw Error('自启动 IPC 未生效');
 window.webContents.send('navigate-panel','filters');
 await evaluate(async()=>{
  const q=s=>document.querySelector(s);
  await waitFor(()=>!q('[data-panel=filters]').hidden&&q('#filters [data-id=cube]'));
  const input=q('#search');q('#filter-search-toggle').click();
  check(input===document.activeElement,'搜索聚焦');
  input.value='Sample';input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  input.blur();q('#filters').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
  check(!input.value&&input.offsetWidth>120&&getComputedStyle(input).opacity==='1','搜索常驻');
  check(q('#category-drop-bar').textContent.includes('3D LUT 滤镜 (1)'),'独立 LUT 分类');
  check(q('#filters [data-id=cube]').textContent.includes('16-bit LUT'),'LUT 角标');
  q('#filters [data-id=cube] [data-select]').click();
  check(q('#output-format').value==='jpg_only'&&!q('#cube-notice').hidden,'LUT 不生成 NKSC');
 });
 const result={checks,screenshots,consoleErrors};fs.writeFileSync(path.join(evidence,'renderer-check.json'),JSON.stringify(result,null,2));
 if(consoleErrors.some(x=>!x.includes('Autofill')))throw Error('Renderer console error: '+consoleErrors.join('\n'));
 console.log('T040_UI_OK '+checks.length+' checks');window.destroy();app.quit();setTimeout(()=>app.exit(0),800);
}
if(process.versions.electron){rendererCheck().catch(error=>{console.error(error);require('electron').app.exit(1);});}
else{
 const test=require('node:test'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
 test('真实Electron：工作台、主题、筛选、确认、预览竞态与状态推送', {timeout:45000},async()=>{
  const runtime=process.env.NIKONFLOW_ELECTRON||'E:/Software/MistBridge/node_modules/electron/dist/electron.exe';
  assert.ok(fs.existsSync(runtime),'需要本地Electron runtime，不在线下载');fs.mkdirSync(evidence,{recursive:true});
  const env={...process.env,TEMP:path.dirname(evidence),TMP:path.dirname(evidence),NIKONFLOW_DATA:path.join(evidence,'launcher-data')};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_TEST_CONTEXT;delete env.NODE_CHANNEL_FD;delete env.NODE_CHANNEL_SERIALIZATION_MODE;
  const output=await new Promise((resolve,reject)=>{
   const child=spawn(runtime,[__filename],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
   let stdout='',stderr='',exitTimer,okTimer,settled=false;
   const finish=error=>{
    if(settled)return;
    settled=true;
    clearTimeout(deadline);clearTimeout(exitTimer);clearTimeout(okTimer);
    child.stdout.destroy();child.stderr.destroy();
    try{fs.writeFileSync(path.join(evidence,'renderer-process.log'),stdout+'\n'+stderr);}
    catch(writeError){reject(writeError);return;}
    if(error)reject(Error(error.message+'\n'+stdout+'\n'+stderr));else resolve(stdout);
   };
   const deadline=setTimeout(()=>{child.kill();finish(Error('Electron 主进程退出超时'));},40000);
   child.stdout.setEncoding('utf8').on('data',chunk=>{
    stdout+=chunk;
    if(!okTimer&&/T040_UI_OK 12 checks/.test(stdout)){
     okTimer=setTimeout(()=>{try{child.kill();}catch(_){}finish(null);},1500);
    }
   });
   child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
   child.once('error',finish);
   child.once('exit',(code,signal)=>{
    // 等待已经写入管道的数据被读取，孙进程持有句柄不影响收尾。
    exitTimer=setTimeout(()=>finish(code===0&&/T040_UI_OK 12 checks/.test(stdout)?null:
     Error('Electron 主进程退出 '+(code??signal)+'，或缺少完整检查标记')),250);
   });
  });
  assert.match(output,/T040_UI_OK/);
 });
}
