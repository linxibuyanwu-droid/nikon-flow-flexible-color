'use strict';
const $=selector=>document.querySelector(selector);
let manualRecipeOverride=false, lastAppliedPreview=null, lockedManualOverride=null;
const manualRawFilterLabels=new Map();
function activeLockedManualId(rawId){
 if(!rawId||lockedManualOverride?.rawId!==rawId||!lockedManualOverride.np3Id)return '';
 return state?.files.some(x=>x.kind==='filter'&&x.id===lockedManualOverride.np3Id)?lockedManualOverride.np3Id:'';
}
let state=null,selected=null,recipeId='',previewSequence=0,importing=false,pairValue=null,pairRequest=null,knownRawIds=null,lastAutoPairAt=0;
let panel='work',outputFolder='',filterManageMode=false,directRawManage=false;
let sdkPreviewActive=false,sdkPreviewStartedAt=0,rawDragSuppressUntil=0,compareOriginalMode=false,sdkPreviewState=null;
let compareHoldToken=0,comparePointerId=null,draggingFilterId='',activeFilterDetailId='',rawDragRaf=null;
let splitCompareActive=false,splitComparePct=50,splitCompareToken=0,splitDragging=false,splitDragRaf=null;
const jpegPresets={max_444:100,high_95:95,standard_90:90};
const rendered=new Map(),scrolls=new Map(),thumbCache=new Map(),selectedFilters=new Set(),seenRunningBatches=new Set(),originalPreviewCache=new Map();
const thumbQueue=[],thumbQueuedIds=new Set(),MAX_THUMB_CONCURRENCY = 2;
let thumbInFlight=0;
const rawThumbObserver=new IntersectionObserver(entries=>{
 for(const entry of entries){
  const card=entry.target,fid=card?.dataset?.id;
  if(!fid)continue;
  card.dataset.visible=entry.isIntersecting?'1':'0';
  if(entry.isIntersecting)enqueueRawThumb(fid);
 }
},{rootMargin:'0px 280px'});

const LOCK_ICON_CLOSED='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const LOCK_ICON_OPEN='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.6"/></svg>';
let previewEngineChoice=null,lastSettingsRenderEngine=null,lastSettingsZ30Cam2nx=null,lastSdkLutSignature='';
let z30CatalogKey='',z30CatalogRows=[];
const z30ThumbQueue=[],z30ThumbQueued=new Set();
let z30ThumbInFlight=0;
const effectCache=new Map(),effectBaseCache=new Map();
const effectObserver=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting){effectObserver.unobserve(entry.target);const {rawId,file}=entry.target.effectInput;renderFilterPhoto(entry.target,rawId,file).catch(()=>{});}},{rootMargin:'120px'});
function effectCacheKey(rawId,file,cam2nx=state?.settings?.z30Cam2nx!==false){
 return [rawId,file.id,file.sha256||'',cam2nx?'c1':'c0'].join(':');
}
function applyEffectImage(box,url,official=false,label='白盒 65³',isUdc=false,previewTier='whitebox'){
 let img=box.querySelector('img');if(!img){img=document.createElement('img');img.alt='当前 RAW 的滤镜效果预览';img.draggable=false;box.prepend(img);}img.src=url;
 const isSdkLut=!official&&previewTier==='sdk-lut';
 let badge=box.querySelector('.photo-effect-tag');if(!badge){badge=element('span',null,'photo-effect-tag');box.append(badge);}badge.classList.toggle('is-udc',Boolean(isUdc));badge.classList.toggle('is-sdklut',isSdkLut);badge.textContent=official?(isUdc?'SDK 参数 + 本地曲线':'官方 SDK 实显'):label;
 const corner=box.querySelector('.filter-effect-tag');if(corner)corner.classList.toggle('is-udc',Boolean(isUdc));
}
function observeFilterPhoto(box,rawId,file){box.effectInput={rawId,file};effectObserver.observe(box);}
async function effectBase(rawId){
 if(!effectBaseCache.has(rawId))effectBaseCache.set(rawId,(async()=>{const result=await flow.thumbnail?.(rawId);if(!result?.url)return null;const image=new Image();image.src=result.url;await image.decode();return image;})());
 return effectBaseCache.get(rawId);
}
async function renderRawCardFallback(box,rawId,label,reason=''){
 const image=await effectBase(rawId);if(!image||!box.isConnected)return;
 const canvas=document.createElement('canvas');canvas.width=288;canvas.height=192;
 const ctx=canvas.getContext('2d');ctx.fillStyle='#252525';ctx.fillRect(0,0,288,192);
 const scale=Math.min(288/image.naturalWidth,192/image.naturalHeight),w=image.naturalWidth*scale,h=image.naturalHeight*scale;
 ctx.drawImage(image,(288-w)/2,(192-h)/2,w,h);
 const url=canvas.toDataURL('image/jpeg',.85);
 applyEffectImage(box,url,false,label,false);
 if(reason){const badge=box.querySelector('.photo-effect-tag');if(badge)badge.title=reason;}
}
function drainZ30ThumbQueue(){
 while(z30ThumbInFlight<2&&z30ThumbQueue.length){
  const task=z30ThumbQueue.shift();
  z30ThumbQueued.delete(task.key);
  if(!task.box.isConnected)continue;
  const cached=effectCache.get(task.key);
  if(cached){applyEffectImage(task.box,cached.url,cached.official,cached.label,cached.isUdc,cached.previewTier);continue;}
  z30ThumbInFlight++;
  flow.z30FilterThumb({rawId:task.rawId,np3Id:task.file.id,np3Sha256:task.file.sha256,applyCam2nx:task.cam2nx}).then(res=>{
   if(!state?.files.some(x=>x.id===task.rawId))return;
   if(res?.supported&&res.url){
    const previewTier=res.previewTier||'whitebox';
    const isUdc=Boolean(res.hasCurve),label=res.label||(previewTier==='sdk-lut'?`即刻 ${res.lutSize||65}³`:(isUdc?'白盒 65³ 含曲线':'白盒 65³'));
    if(effectCache.size>400)effectCache.delete(effectCache.keys().next().value);
    effectCache.set(task.key,{url:res.url,official:false,label,isUdc,previewTier});
    if(task.box.isConnected)applyEffectImage(task.box,res.url,false,label,isUdc,previewTier);
   }else{
    renderRawCardFallback(task.box,task.rawId,'素材原图 · Z30 暂不支持',res?.reason||'').catch(()=>{});
   }
  }).catch(err=>{
   renderRawCardFallback(task.box,task.rawId,'素材原图 · Z30 暂不支持',errorText(err)).catch(()=>{});
  }).finally(()=>{z30ThumbInFlight--;drainZ30ThumbQueue();});
 }
}
async function renderFilterPhoto(box,rawId,file){
 const cam2nx=state?.settings?.z30Cam2nx!==false;
 const key=effectCacheKey(rawId,file,cam2nx),cached=effectCache.get(key);
 if(cached){applyEffectImage(box,cached.url,cached.official,cached.label,cached.isUdc,cached.previewTier);return;}
 if(file.presetType==='cube'||file.supported===false){
  const label=file.presetType==='cube'?'原图 · 点击 SDK 实显预览':'素材原图 · 暂不支持';
  await renderRawCardFallback(box,rawId,label,file.supportReason||'');
  return;
 }
 if(!flow.z30FilterThumb){
  await renderRawCardFallback(box,rawId,'素材原图 · Z30 SDK 未就绪');
  return;
 }
 if(z30ThumbQueued.has(key))return;
 z30ThumbQueued.add(key);
 z30ThumbQueue.push({key,box,rawId,file,cam2nx});
 drainZ30ThumbQueue();
}

const pages={
 work:['显影工作台','拖入或导入 RAW 照片，右侧选配方即可即时预览与多批次输出。'],
 filters:['我的滤镜库','按分类查找或管理配方，点击“选择配方”即自动返回工作台。'],
 outputs:['输出结果','查看多批次显影进度与统一时间戳文件夹，支持直接打开或推发手机。'],
 devices:['设备与队列','在同一局域网自动发现与配对手机，双向配置输出保存位置。'],
 np3lut:['NP3 → LUT (.cube)','基于本机官方 Nikon SDK 同源拟合将 .NP3 预设转为通用 3D LUT（.cube），支持批量检测、断点续跑与一键入库。'],
 files:['本地文件','统一查看已导入的原片、滤镜与手机交互缓存目录。'],
 settings:['日志与设置','管理官方 SDK 文件夹、画质优先策略与运行传输日志。']
};

const formatNames={
 raw_nksc_jpg:'RAW + JPG（RAW 自动含 NKSC）',
 jpg_only:'仅 JPG',
 raw_nksc_only:'仅 RAW（自动含 NKSC）',
 tiff16_only:'仅 16-bit TIFF',
 raw_nksc_tiff16:'RAW + 16-bit TIFF（含 NKSC）',
 jpg_tiff16:'JPG + 16-bit TIFF',
 raw_nksc_jpg_tiff16:'RAW + JPG + 16-bit TIFF（含 NKSC）'
};

function formatParts(fmt){
 return {
  jpg:['raw_nksc_jpg','jpg_only','jpg_tiff16','raw_nksc_jpg_tiff16'].includes(fmt),
  tiff:['tiff16_only','raw_nksc_tiff16','jpg_tiff16','raw_nksc_jpg_tiff16'].includes(fmt),
  raw:['raw_nksc_jpg','raw_nksc_only','raw_nksc_tiff16','raw_nksc_jpg_tiff16'].includes(fmt)
 };
}

function ensureWorkbenchFormatControls(){
 const format=$('#output-format');
 if(format){
  for(const [val,label] of Object.entries(formatNames)){
   if(![...format.options].some(option=>option.value===val)){
    const option=element('option',label);option.value=val;format.append(option);
   }
  }
 }
 let tiff=$('#tiff-target');
 if(!tiff&&$('#jpg-target')){
  const wrap=element('label','16-bit TIFF 去向','field');
  tiff=document.createElement('select');
  tiff.id='tiff-target';
  for(const [val,label] of [['pc','存电脑'],['phone','发手机'],['both','两端保留']]){
   const option=element('option',label);option.value=val;tiff.append(option);
  }
  tiff.value=$('#jpg-target').value||'pc';
  wrap.append(tiff);
  $('#jpg-target').closest('label')?.after(wrap);
 }
 return {format,tiff};
}

const batchStateNames={
 queued:'排队等待中',
 running:'官方 SDK 显影中',
 receiving:'正在接收手机照片',
 waiting:'等待剩余照片',
 partial_ended:'部分结束',
 rendering:'官方 SDK 显影中',
 completed:'已完成',
 canceled:'已取消',
 failed:'失败'
};

function toast(text){
 $('#toast').textContent=text;
 $('#toast').hidden=false;
 clearTimeout(window.toastTimer);
 window.toastTimer=setTimeout(()=>{$('#toast').hidden=true;},5000);
}

function errorText(error){
 return String(error?.message||error).replace(/^Error invoking remote method '[^']+': Error: /,'');
}

async function run(fn,button){
 if(button?.disabled)return;
 const label=button?.textContent;
 if(button){button.disabled=true;button.setAttribute('aria-busy','true');}
 try{return await fn();}catch(error){toast(errorText(error));}
 finally{if(button&&!(button.id==='sdk-preview'&&sdkPreviewActive)){button.disabled=false;button.removeAttribute('aria-busy');if(label)button.textContent=label;syncSelection();}}
}

function element(tag,text,cls){
 const node=document.createElement(tag);
 if(text!=null)node.textContent=String(text);
 if(cls)node.className=cls;
 return node;
}

function action(text,fn,key){
 const button=element('button',text);
 if(key)button.dataset.focusKey=key;
 button.onclick=()=>run(()=>fn(button),button);
 return button;
}

function empty(text){return element('div',text,'empty-box');}

function updateBlock(selector,key,build){
 const host=$(selector);
 if(!host)return;
 const encoded=JSON.stringify(key);
 if(rendered.get(selector)===encoded)return;
 const active=document.activeElement;
 const focusKey=host.contains(active)?active.dataset.focusKey:null;
 const top=host.scrollTop,left=host.scrollLeft;
 host.replaceChildren(...build());
 rendered.set(selector,encoded);
 if(focusKey){
  const target=[...host.querySelectorAll('[data-focus-key]')].find(x=>x.dataset.focusKey===focusKey);
  target?.focus({preventScroll:true});
 }
 host.scrollTop=top;
 host.scrollLeft=left;
}

function navigate(name){
 if(!pages[name])return;
 closeFilterDetailPopover();
 scrolls.set(panel,$('main').scrollTop);
 panel=name;
 $('main').classList.toggle('work-mode',name==='work');
 if($('#back-to-work'))$('#back-to-work').hidden=name==='work';
 document.querySelectorAll('[data-panel]').forEach(node=>node.hidden=node.dataset.panel!==name);
 document.querySelectorAll('[data-nav]').forEach(node=>{
  const current=node.dataset.nav===name;
  node.classList.toggle('active',current);
  if(current)node.setAttribute('aria-current','page');
  else node.removeAttribute('aria-current');
 });
 $('#page-title').textContent=pages[name][0];
 $('#page-description').textContent=pages[name][1];
 $('main').scrollTop=scrolls.get(name)||0;
 $('#page-title').focus({preventScroll:true});
 if(name==='devices')run(pair);
 if(name==='np3lut')window.np3LutUi?.onEnter?.();
 queueVisiblePanel();
}

function formatBytes(value){
 const n=Number(value)||0;
 return n>=1024**3?(n/1024**3).toFixed(2)+' GiB':n>=1024**2?(n/1024**2).toFixed(1)+' MiB':n>=1024?(n/1024).toFixed(1)+' KiB':n+' B';
}

function fuzzy(text,query){
 const normalize=value=>String(value||'').normalize('NFKC').toLocaleLowerCase();
 const source=normalize(text);
 return normalize(query).trim().split(/\s+/).filter(Boolean).every(token=>{
  let index=0;
  for(const char of source)if(char===token[index])index++;
  return index===token.length;
 });
}

function ask(title,description,accept){
 const dialog=$('#confirm-dialog');
 if(dialog.open)return Promise.resolve(false);
 $('#confirm-title').textContent=title;
 $('#confirm-description').textContent=description;
 $('#confirm-accept').textContent=accept;
 dialog.returnValue='cancel';
 return new Promise(resolve=>{
  const form=dialog.querySelector('form');
  const finish=accepted=>{
   form.removeEventListener('submit',submit);
   dialog.removeEventListener('cancel',cancel);
   dialog.removeEventListener('close',close);
   resolve(accepted);
  };
  const submit=event=>finish(event.submitter?.value==='accept');
  const cancel=()=>finish(false);
  const close=()=>finish(dialog.returnValue==='accept');
  form.addEventListener('submit',submit);
  dialog.addEventListener('cancel',cancel);
  dialog.addEventListener('close',close);
  dialog.showModal();
 });
}

function rawList(){
 return state?state.files.filter(x=>x.kind==='raw').slice().reverse():[];
}

function syncPager(){
 const raws=rawList();
 const idx=raws.findIndex(x=>x.id===selected);
 if($('#photo-index'))$('#photo-index').textContent=raws.length?(idx>=0?idx+1:0)+' / '+raws.length:'0 / 0';
 for(const id of ['prev-raw','canvas-prev'])$('#'+id).disabled=raws.length<=1||idx<=0;
 for(const id of ['next-raw','canvas-next'])$('#'+id).disabled=raws.length<=1||(idx>=0&&idx>=raws.length-1);
}

function stepRaw(delta){
 const raws=rawList();
 if(!raws.length)return;
 const idx=raws.findIndex(x=>x.id===selected);
 const nextIdx=idx<0?0:Math.max(0,Math.min(raws.length-1,idx+delta));
 if(raws[nextIdx]&&raws[nextIdx].id!==selected)preview(raws[nextIdx].id);
 else if(idx<0&&raws[0])preview(raws[0].id);
}

function sdkAvailableForUser(){
 return Boolean(state?.sdk?.localRawReady||state?.sdk?.autoReady);
}

function batchStateLabel(batch){
 if(batch?.sourceType==='desktop'&&batch.completedCount>0&&['completed','failed'].includes(batch.state)&&(batch.failedCount>0||batch.state==='failed'))return batch.failedCount>0?'部分失败（'+batch.failedCount+' 张）':'部分结束（异常）';
 if(batch?.state==='waiting')return '等待剩余 '+Math.max(0,batch.total-batch.uploadedCount)+' 张';
 if(batch?.renderEngine==='z30'&&(batch.state==='running'||batch.state==='rendering'))return '即刻 LUT 显影中';
 return batchStateNames[batch?.state]||batch?.state||'';
}

function exportGapHint(canRender){
 const raws=rawList();
 if(!raws.length)return '提示：请先导入至少 1 张 RAW（NEF / NRW）照片';
 if(raws.every(file=>file.recipeLocked))return '全部照片已锁定配方，请先解锁至少 1 张后再批量输出';
 if(!recipeId)return '提示：请在上方“灵活色彩配方”中选择一套 NP3 / LUT 滤镜';
 if(!canRender){
  return currentPreviewEngine()==='z30'
   ?'提示：即刻引擎未就绪，请先在滤镜库导入同源 .cube 或切回「官方」'
   :'提示：请先在「日志与设置」导入官方 SDK 文件夹，或切至「即刻」配合同源 .cube 使用';
 }
 const fmt=$('#output-format')?.value||'raw_nksc_jpg';
 const parts=formatParts(fmt);
 const jpgT=$('#jpg-target')?.value||'pc',tiffT=$('#tiff-target')?.value||jpgT,rawT=$('#raw-target')?.value||'pc';
 const needPc=(parts.jpg&&jpgT!=='phone')||(parts.tiff&&tiffT!=='phone')||(parts.raw&&rawT!=='phone');
 const needPhone=(parts.jpg&&jpgT!=='pc')||(parts.tiff&&tiffT!=='pc')||(parts.raw&&rawT!=='pc');
 if(needPc&&!outputFolder)return '提示：需先点击“选择电脑目录”指定本地保存位置';
 if(needPhone&&!$('#output-device')?.value)return '提示：需先选择“目标手机”接收返图';
 return '';
}

function syncSelection(){
 const file=state?.files.find(item=>item.id===selected);
 const locked=Boolean(file?.recipeLocked);
 const applied=locked?(file.lockedFilter||file.appliedFilter):manualRecipeOverride?null:file?.appliedFilter;
 const cube=state?.files.find(x=>x.id===recipeId)?.presetType==='cube'||(!recipeId&&/\.cube$/i.test(applied?.np3Name||''));
 const {format,tiff}=ensureWorkbenchFormatControls();
 if(cube&&format.value.startsWith('raw_')){
  format.dataset.beforeCube=format.value;
  format.value=format.value==='raw_nksc_jpg_tiff16'?'jpg_tiff16':format.value.endsWith('tiff16')?'tiff16_only':'jpg_only';
 }else if(!cube&&format.dataset.beforeCube){
  format.value=format.dataset.beforeCube;delete format.dataset.beforeCube;
 }
 for(const option of format.options)if(option.value.startsWith('raw_'))option.disabled=cube;
 $('#cube-notice').hidden=!cube;
 const parts=formatParts(format.value||'raw_nksc_jpg');
 if($('#jpg-target'))$('#jpg-target').disabled=!parts.jpg;
 if(tiff)tiff.disabled=!parts.tiff;
 if($('#raw-target'))$('#raw-target').disabled=cube||!parts.raw;
 if($('#jpeg-quality'))$('#jpeg-quality').disabled=!parts.jpg;
 const lockButton=$('#toggle-raw-lock');
 lockButton.hidden=!file;
 lockButton.innerHTML=locked?LOCK_ICON_CLOSED:LOCK_ICON_OPEN;
 lockButton.setAttribute('aria-pressed',String(locked));
 lockButton.setAttribute('aria-label',locked?'已锁定当前配方，点击解锁':'未锁定当前配方，点击锁定');
 lockButton.title=locked?'已锁定配方（点击解锁）':'未锁定配方（点击锁定）';
 $('#canvas-compare-dock').hidden=!file;
 $('#canvas-lock-dock').hidden=!file;
 if(file)loadRecipeHistory(file.id);
 if(currentPreviewEngine()==='z30')syncRecipeHistoryTrigger();
 $('#recipe-picker-label').textContent=state?.files.find(file=>file.id===recipeId)?.name||applied?.np3Name||'请选择 NP3 / LUT 滤镜';
 for(const node of document.querySelectorAll('.file-tile[data-id]')){
  const chosen=node.dataset.kind==='raw'?node.dataset.id===selected:node.dataset.id===recipeId;
  node.classList.toggle('selected',chosen);
  const button=node.querySelector('[data-select]');
  if(button)button.setAttribute('aria-pressed',String(chosen));
 }
 $('#recipe').value=recipeId;
 const previewEngine=currentPreviewEngine();
 const isZ30=previewEngine==='z30';
 const canRenderOfficial=Boolean(state?.sdk?.exportReady||state?.sdk?.autoReady);
 const canRenderInstant=Boolean(state?.z30Sdk?.available);
 const canRender=isZ30?(canRenderInstant||cube):canRenderOfficial;
 const raws=rawList();
 const unlockedRaws=raws.filter(file=>!file.recipeLocked);
 const lockedCount=raws.length-unlockedRaws.length;
 if(raws.some(x=>x.recipeLocked&&/\.cube$/i.test(x.lockedFilter?.np3Name||'')))$('#cube-notice').hidden=false;
 const hasTargetRaw=unlockedRaws.length>0;
 $('#export').disabled=!hasTargetRaw||!recipeId||!canRender;
 $('#export-locked').disabled=!(isZ30?canRenderInstant:canRenderOfficial)||!raws.some(file=>file.recipeLocked&&file.lockedFilter);
 const exportPrefix=isZ30?'开始即刻显影输出':'开始官方 SDK 显影输出';
 $('#export').textContent=raws.length?`${exportPrefix} (${raws.length} 张)`:exportPrefix;
 if(lockedCount)$('#export').textContent=`${exportPrefix} (仅未锁 ${unlockedRaws.length} 张 · 跳过 ${lockedCount} 张已锁)`;
 if($('#export-locked'))$('#export-locked').textContent=isZ30?'按已锁配方导出（即刻）':'按已锁配方导出';
 if(!sdkPreviewActive){
  $('#sdk-preview').textContent=isZ30?'Z30 即刻效果预览':'官方 SDK 效果预览';
 }
 $('#sdk-preview').disabled=sdkPreviewActive||!selected||(locked?(!applied&&!activeLockedManualId(selected)):(!recipeId&&!applied))||(isZ30?(!flow.z30Preview||!canRenderInstant):(!sdkAvailableForUser()&&!applied?.hasJpgArtifact));
 $('#sdk-preview').title=isZ30?'当前为「即刻」模式：优先使用已导入的同源 3D LUT（65³→33³）+ 白盒兜底进行即时预览与快速导出（TIFF16 基于内嵌 8-bit 图源插值输出）':'使用官方 Nikon Image SDK 14/16-bit 精渲预览与导出';
 if($('#raw-capability')&&state){
  if(isZ30){
   const lutCnt=state.z30Sdk?.sdkLutCount||0;
   const tiffNote=format.value.includes('tiff16')?' · TIFF16 为内嵌图源插值':'';
   $('#raw-capability').textContent=canRenderInstant?`即刻模式就绪 · 同源 LUT ${lutCnt} 款${state.z30Sdk?.whiteboxAvailable?' + 白盒兜底':''}${tiffNote}`:'即刻引擎未就绪，请导入同源 .cube 或切回官方 SDK';
  }else if(state.sdk?.busy){
   $('#raw-capability').textContent='正在初始化官方 SDK…';
  }else if(state.sdk?.localRawReady){
   $('#raw-capability').textContent='官方 SDK 已就绪';
  }else if(state.sdk?.autoReady){
   $('#raw-capability').textContent=state.sdk?.bundledRuntime?'随包 SDK 默认就绪':'官方 SDK 目录已就绪';
  }else{
   $('#raw-capability').textContent='请先在「日志与设置」导入官方 SDK 文件夹';
  }
 }
 if($('#open-output'))$('#open-output').disabled=!outputFolder;
 $('.recipe')?.classList.toggle('recipe-chosen',!!recipeId);
 if($('#export-hint')){
  $('#export-hint').textContent=exportGapHint(canRender);
  $('#export-hint').hidden=!$('#export-hint').textContent;
 }
 syncPager();
}

function chooseRecipe(id){
 manualRecipeOverride=Boolean(id);
 recipeId=id;
 const rawFile=state?.files.find(file=>file.id===selected);
 const isLocked=Boolean(rawFile?.recipeLocked);
 if(isLocked){
  if(id){
   lockedManualOverride={rawId:selected,np3Id:id};
   const nextLabel=state?.files.find(x=>x.id===id)?.name?.replace(/\.np3$/i,'')||'';
   const lockLabel=(rawFile.lockedFilter?.label||rawFile.lockedFilter?.np3Name||'无').replace(/\.np3$/i,'');
   if(nextLabel)manualRawFilterLabels.set(selected,nextLabel);
   renderRawTiles(rawList());
   syncSelection();
   navigate('work');
   toast(`已切换临时预览为「${nextLabel||id}」（已锁配方仍为「${lockLabel}」，如需变更导出配方请解锁后重锁）`);
   if(currentPreviewEngine()==='z30')run(()=>z30PreviewFor(selected,id,null,true,true));
   else run(()=>officialPreviewFor(selected,null,true,true));
   return;
  }
  lockedManualOverride=null;
  manualRawFilterLabels.delete(selected);
  renderRawTiles(rawList());
  syncSelection();
  navigate('work');
  if(selected)run(()=>preview(selected));
  return;
 }
 if(selected&&!id)manualRawFilterLabels.delete(selected);
 if(!selected||!id)renderRawTiles(rawList());
 syncSelection();
 navigate('work');
 if(selected)run(id?officialPreview:()=>preview(selected));
 else if(id)toast('已选定滤镜，请再选择一张 RAW 照片或直接提交批处理');
}

function drainThumbQueue(){
 if(!flow.thumbnail)return;
 while(thumbInFlight<MAX_THUMB_CONCURRENCY&&thumbQueue.length){
  const fileId=thumbQueue.shift();
  thumbQueuedIds.delete(fileId);
  const tile=document.querySelector(`#raws [data-id="${CSS.escape(fileId)}"]`);
  if(!tile||!tile.isConnected||tile.dataset.visible==='0')continue;
  const cached=thumbCache.get(fileId);
  if(cached)continue;
  thumbInFlight++;
  thumbCache.set(fileId,{pending:true});
  flow.thumbnail(fileId).then(res=>{
   thumbCache.set(fileId,{url:res?.url||null});
   if(res?.url){
    const targetImg=document.querySelector(`#raws [data-id="${CSS.escape(fileId)}"] .raw-thumb-img`);
    const targetPh=document.querySelector(`#raws [data-id="${CSS.escape(fileId)}"] .raw-thumb-ph`);
    if(targetImg){targetImg.src=res.url;targetImg.hidden=false;}
    if(targetPh)targetPh.hidden=true;
   }
  }).catch(()=>{thumbCache.set(fileId,{url:null});}).finally(()=>{thumbInFlight--;drainThumbQueue();});
 }
}

function enqueueRawThumb(fileId){
 const img=document.querySelector(`#raws [data-id="${CSS.escape(fileId)}"] .raw-thumb-img`);
 const ph=document.querySelector(`#raws [data-id="${CSS.escape(fileId)}"] .raw-thumb-ph`);
 if(!img)return;
 const cached=thumbCache.get(fileId);
 if(cached){
  if(cached.url){img.src=cached.url;img.hidden=false;if(ph)ph.hidden=true;}
  return;
 }
 if(!flow.thumbnail||thumbQueuedIds.has(fileId))return;
 thumbQueuedIds.add(fileId);
 thumbQueue.push(fileId);
 drainThumbQueue();
}

function updateRawFilterBadge(tile,file){
 const frozen=file.lockedFilter||file.appliedFilter;
 const label=file.recipeLocked?(frozen?.label||frozen?.np3Name||''):(manualRawFilterLabels.get(file.id)||file.appliedFilter?.label||'');
 const media=tile.querySelector('.raw-thumb-media');
 const lock=media.querySelector('.raw-thumb-lock-badge');
 if(file.recipeLocked&&!lock)media.append(element('span','🔒','raw-thumb-lock-badge'));
 if(!file.recipeLocked&&lock?.classList?.contains('raw-thumb-lock-badge'))lock.remove();
 let badge=media.querySelector('.raw-thumb-filter-badge');
 if(!label){badge?.remove();return;}
 if(!badge){badge=element('span',null,'raw-thumb-filter-badge');media.append(badge);}
 if(badge.title!==label){badge.title=label;badge.textContent=label;}
}

function rawTile(file){
 const node=element('article',null,'file-tile raw-thumb-card');
 node.dataset.id=file.id;
 node.dataset.kind='raw';
 node.dataset.visible='1';
 const btn=element('button',null,'raw-thumb-btn');
 btn.type='button';
 btn.dataset.select='true';
 btn.dataset.focusKey=file.id+'-select';
 btn.title=file.name;
 btn.onclick=()=>{if(Date.now()>=rawDragSuppressUntil)run(()=>preview(file.id));};
 const media=element('div',null,'raw-thumb-media');
 const img=document.createElement('img');
 img.className='raw-thumb-img';
 img.alt=file.name;
 img.hidden=true;
 const ph=element('span','RAW','raw-thumb-ph');
 const cached=thumbCache.get(file.id);
 if(cached?.url){img.src=cached.url;img.hidden=false;ph.hidden=true;}
 media.append(img,ph);
 const name=element('span',file.name,'raw-thumb-name');
 btn.append(media,name);
 node.append(btn);
 updateRawFilterBadge(node,file);
 if(directRawManage){
  const remove=action('',async()=>{await flow.removeRaws([file.id]);render(await flow.state());},file.id+'-direct-remove');
  remove.className='raw-direct-remove';
  remove.setAttribute('aria-label','移除 '+file.name);
  remove.innerHTML='<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.2 2.2L9.8 9.8M9.8 2.2L2.2 9.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  node.append(remove);
 }
 if(!cached&&flow.thumbnail)rawThumbObserver.observe(node);
 return node;
}

function filterVisualStyle(file){
 const vals=Array.isArray(file.values)?file.values:[];
 const contrast=Number(vals[3]||0),sat=Number(vals[8]||0),hi=Number(vals[4]||0),sh=Number(vals[5]||0);
 if(sat<=-80)return 'linear-gradient(135deg,#2a2a2a 0%,#777 52%,#dcdcdc 100%)';
 let hash=0;
 for(const ch of String(file.name||''))hash=(hash*31+ch.charCodeAt(0))%360;
 const lower=String(file.name||'').toLowerCase();
 let h1=hash,h2=(hash+48)%360;
 if(/teal|cyan|cy|aqua|film|kodak|fuji/.test(lower)){h1=192;h2=36;}
 else if(/warm|amber|gold|sunset|golden|nostal|retro/.test(lower)){h1=28;h2=48;}
 else if(/portrait|skin|pink|soft/.test(lower)){h1=18;h2=345;}
 else if(/bw|mono|noir|black/.test(lower))return 'linear-gradient(135deg,#181818 0%,#636363 55%,#cfcfcf 100%)';
 const s=Math.max(25,Math.min(88,58+sat*0.35));
 const l1=Math.max(20,Math.min(52,35+sh*0.1-contrast*0.08));
 const l2=Math.max(42,Math.min(78,56+hi*0.08));
 return `linear-gradient(135deg,hsl(${h1} ${s}% ${l1}%) 0%,hsl(${h2} ${Math.max(20,s-10)}% ${l2}%) 100%)`;
}

function closeFilterDetailPopover(){
 activeFilterDetailId='';
 $('#filter-detail-popover').close();
}
async function openFilterDetailPopover(file){
 const pop=$('#filter-detail-popover'),box=$('#recipe-info');
 activeFilterDetailId=file.id;
 box.textContent='正在读取配方…';
 pop.showModal();
 try{
  const row=await flow.recipeDetail(file.cloudId,file.id);
  if(pop.open&&activeFilterDetailId===file.id)renderRecipeDetailView(box,row);
 }catch(e){box.textContent=e.message;}
}
const missingValue=v=>v==null||v===''||v==='-'?'—':String(v);
function infoCell(title,value){
 const cell=element('div',null,'detail-cell');
 cell.append(element('small',title),element('strong',missingValue(value)));
 return cell;
}
function curveChart(container,curve){
 const canvas=element('canvas'),scale=window.devicePixelRatio||1;
 canvas.width=canvas.height=Math.round(256*scale);
 canvas.setAttribute('aria-label','亮度输入与输出曲线');
 const c=canvas.getContext('2d');
 c.scale(canvas.width/256,canvas.height/256);
 c.strokeStyle='#8391a155';
 for(let i=0;i<=256;i+=64){c.beginPath();c.moveTo(i,0);c.lineTo(i,256);c.moveTo(0,i);c.lineTo(256,i);c.stroke();}
 c.strokeStyle='#8993a2';c.setLineDash([4,4]);c.beginPath();c.moveTo(0,255);c.lineTo(255,0);c.stroke();
 c.setLineDash([]);c.strokeStyle='#519ae9';c.lineWidth=2;c.beginPath();
 const pts=curve?.points||[];
 if(curve?.lut)curve.lut.forEach((y,i)=>c.lineTo(i*255/256,255-y));
 else if(pts.length)pts.forEach(p=>c.lineTo(p.x,255-p.y));
 else{c.moveTo(0,255);c.lineTo(255,0);}
 c.stroke();
 c.fillStyle='#e99731';
 for(const p of pts){c.beginPath();c.arc(p.x,255-p.y,3,0,2*Math.PI);c.fill();}
 container.append(canvas,element('p',curve?.lut?'本机 UDC 实测曲线 · '+pts.length+' 个控制点':pts.length?'档案控制点连线':'默认线性曲线'));
}
function parameterTabs(box,r){
 const m=r.measured,n=r.np3,web=r.publicParams||{},actual=m||n;
 const nav=element('div',null,'detail-tabs'),body=element('div',null,'detail-values');
 nav.setAttribute('role','tablist');
 const parts=[
 ['基础参数对照',()=>{
  const table=element('table');
  const header=table.createTHead().insertRow();
  for(const label of ['参数名','网页公开值',m?'NP3 实测值':'档案解析值','状态'])header.append(element('th',label));
  const rows=table.createTBody();
  for(const [key,label,local] of [['quickSharp','快速锐化'],['sharpening','锐化','sharpness'],['middleRangeSharp','中等锐化','middleRangeSharpness'],['clarity','清晰度'],['contrast','对比度'],['highlight','高光'],['shadow','阴影'],['whiteLevel','白色级别'],['blackLevel','黑色级别'],['saturation','饱和度'],['brightness','亮度'],['hue','色相'],['effectLevel','效果级别'],['grainAmount','颗粒量'],['grainSize','颗粒大小']]){
   const a=web[key],b=actual?.basic?.[m&&local?local:key];
   if(a==null&&b==null)continue;
   const udc=actual?.toneCurve&&['contrast','highlight','shadow','whiteLevel','blackLevel'].includes(key);
   const compare=missingValue(a)!=='—'&&b!=null&&!udc;
   const diff=(n?.differences||[]).some(d=>d.field===key)||(compare&&Number(a)!==Number(b));
   const tr=rows.insertRow();
   if(diff)tr.className='param-difference';
   for(const v of [label,a,udc?'UDC 曲线':b,diff?'差异':compare?'✓':udc?'曲线':'—'])tr.insertCell().textContent=missingValue(v);
  }
  body.append(table);
 }],
 ['颜色混合器',()=>{
  const grid=element('div',null,'mix-grid');
  for(const k of ['颜色','色相','饱和度','亮度'])grid.append(element('small',k));
  for(const [key,label,hue] of [['red','红',0],['orange','橙',30],['yellow','黄',50],['green','绿',132],['cyan','青',180],['blue','蓝',220],['purple','紫',270],['magenta','品红',320]]){
   const channel=actual?.colorBlender?.[key];
   grid.append(element('strong',label));
   for(const field of ['hue','saturation','lightness']){
    const v=channel?.[field]??channel?.[{saturation:'chroma',lightness:'brightness'}[field]];
    const cell=element('div',null,'mix-value'),track=element('div',null,'mix-track'),bar=element('i');
    const size=Math.min(50,Math.abs(Number(v)||0)/2);
    bar.style.background='hsl('+hue+' 72% 53%)';bar.style.width=size+'%';bar.style.left=(v<0?50-size:50)+'%';
    track.append(bar);cell.append(track,element('span',missingValue(v)));grid.append(cell);
   }
  }
  body.append(grid);
 }],
 ['颜色分级',()=>{
  const grading=actual?.colorGrading,zones=grading?.zones,grid=element('div',null,'detail-three');
  for(const [key,remote,label] of [['highlight','highlights','高光'],['midtone','midTone','中间调'],['shadow','shadows','阴影']]){
   const z=zones?.[key]||zones?.[remote],sat=z?.saturation??z?.chroma,light=z?.lightness??z?.brightness;
   const swatch=element('div',null,'grade-chip'),cell=infoCell(label,'色相 '+(z?z.hue+'°':'—')+' · 饱和度 '+missingValue(sat)+' · 明度 '+missingValue(light));
   if(z)swatch.style.background='hsl('+Number(z.hue)+' '+Number(sat)+'% '+(50+Number(light)/2)+'%)';
   cell.prepend(swatch);grid.append(cell);
  }
  body.append(grid,element('p','混合 '+missingValue(grading?.blending)+'　平衡 '+missingValue(grading?.balance)));
 }],
 ['色调曲线',()=>{
   if(actual)curveChart(body,actual.toneCurve);
   else body.textContent='未提供曲线数据';
 }]
 ];
 for(const [title,draw] of parts){
  const tab=element('button',title);tab.setAttribute('role','tab');
  tab.onclick=()=>{for(const t of nav.children)t.setAttribute('aria-selected',String(t===tab));body.replaceChildren();draw();};
  nav.append(tab);
 }
 box.append(nav,body);nav.firstChild.click();
}
function renderRecipeDetailView(box,r){
 box.replaceChildren();box.scrollTop=0;
 if(!r){box.textContent='当前档案不可用';return;}
 if(r.cube){
  const c=r.cube,grid=element('div',null,'detail-three');
  const button=element('button','应用到工作台','primary');
  button.onclick=()=>{box.closest('dialog').close();chooseRecipe(r.filterId);};
  grid.append(infoCell('网格阶数',[c.size,c.size,c.size].join(' × ')),infoCell('输入域下限 · RGB',c.domainMin.join(' / ')),infoCell('输入域上限 · RGB',c.domainMax.join(' / ')));
  box.append(element('span','3D LUT 滤镜','detail-badge'),element('h2',c.title||r.name),element('p',r.name),grid,
   infoCell('SHA-256',c.sha256),element('p','官方 SDK 默认解码 RAW 为 16-bit RGB，经过浮点四面体插值后输出 JPEG 或 16-bit TIFF。原片只读，不生成 NKSC。'),button);
  return;
 }
 const n=r.np3,m=r.measured,e=r.exif||{},web=r.publicParams||{};
 const hero=element('div',null,'detail-hero'),copy=element('div'),tools=element('div',null,'actions');
 const badge=r.problem?'不兼容':!n?(m?'本地配方':'仅资料'):n.status==='review'||n.sha256&&m&&n.sha256!==m.sha256?'参数差异':'完全一致';
 copy.append(element('span',badge,'detail-badge'),element('h2',r.name),element('strong','by '+missingValue(r.creator)),element('p',missingValue(r.creatorPosition)),element('small',missingValue(r.publicDate)));
 if(r.problem)copy.append(element('p',r.problem,'param-difference'));
 const apply=element('button','应用到工作台','primary');apply.disabled=!m||!r.filterId;
 apply.onclick=()=>{box.closest('dialog').close();chooseRecipe(r.filterId);};
 tools.append(apply);
 for(const [act,title,url] of [['source','尼康原文',r.sourceUrl],['file','下载 NP3',n?.downloadUrl]]){
  if(!url)continue;
  const b=element('button',title);b.onclick=()=>archiveCall(act,r.id).catch(err=>toast(err.message));tools.append(b);
 }
 if(m&&!n){const open=element('button','打开 NP3 位置');open.onclick=()=>flow.open(r.filterId);tools.append(open);}
 copy.append(tools);hero.append(copy);
 if(r.image&&r.id){
  const figure=element('figure'),img=element('img');img.alt='正在加载云创样片…';
  figure.append(img,element('figcaption','云创档案样片 · 非当前 RAW 显影'));hero.append(figure);
  archiveCall('image',r.id).then(url=>{if(img.isConnected)img.src=url;}).catch(()=>img.alt='离线或样片暂不可用');
 }
 const camera=element('div',null,'camera-row'),exif=element('div',null,'exif-grid');
 camera.append(infoCell('机身',e.model),infoCell('镜头',e.lensModel));
 for(const [key,label] of [['exposureTime','快门速度'],['fNumber','光圈'],['focalLength','焦距'],['iso','ISO'],['exposureBiasValue','曝光补偿'],['whiteBalance','白平衡'],['focusMode','对焦模式'],['activeDLighting','动态 D-Lighting']]){
  exif.append(infoCell(label,key==='fNumber'&&e[key]?'f/'+e[key]:e[key]));
 }
 const cards=element('div',null,'detail-three'),tags=element('div',null,'detail-tags');
 cards.append(infoCell('设计意图',r.design),infoCell('适合使用',[r.selectionHint,r.boundary].filter(Boolean).join(' · ')),infoCell('我们为什么推荐',r.reason));
 for(const label of new Set([r.categoryName,...r.sceneTags||[],...r.subTags||[],...r.searchAliases||[]].filter(Boolean)))tags.append(element('span',label));
 const meta=element('div',null,'detail-three');
 meta.append(infoCell('优化校准名',m?.label||web.settingName),infoCell('基础优化校准',web.baseName||(m?.base===32?'Flexible Color':null)),infoCell('NP3 文件名',r.localName||n?.fileName));
 box.append(hero,camera,exif,element('h3','创作者说明'),element('p',missingValue(r.description)),cards,tags,element('h3','色彩方案内容'),meta);
 if(m)box.append(element('small','本机读取 · '+m.schema+' · '+m.values.length+' 项参数'));
 parameterTabs(box,r);
}
function filterSearchText(file){
 return [...(file.cloudTags||[]),...(file.replaced||[]).map(x=>x.name),file.name,file.displayName,file.label,file.creator,file.author,file.originTag,file.sourceTag,file.group,file.originGroup,file.collection,file.usage,file.description,...(file.sourcePaths||[])].filter(Boolean).join(' ');
}

function sdkPreviewFromFilterCard(np3Id){
 const raws=rawList();
 const targetRaw=raws.some(x=>x.id===selected)?selected:(raws[0]?.id||'');
 manualRecipeOverride=true;
 recipeId=np3Id;
 if(targetRaw&&targetRaw!==selected){resetCanvasZoom();resetCompareControl();selected=targetRaw;}
 syncSelection();
 navigate('work');
 if(!targetRaw){toast('请先在显影工作台导入至少 1 张 RAW 照片');return;}
 if(!sdkAvailableForUser()){toast('请先在“日志与设置”确认官方 SDK 就绪');return;}
 if(currentPreviewEngine()==='z30')toast('当前为「即刻」模式：本次强制使用官方 SDK 实显预览（批量导出将按左下角引擎执行）');
 run(()=>officialPreview({forceOfficial:true}));
}

function filterTile(file){
 const node=element('article',null,'file-tile filter-tile');
 node.dataset.id=file.id;
 node.dataset.kind='filter';
 node.draggable=true;
 node.addEventListener('dragstart',event=>{
  draggingFilterId=file.id;
  event.dataTransfer?.setData('application/x-nikonflow-filter-id',file.id);
 });
 node.addEventListener('dragend',()=>{draggingFilterId='';});

 if(filterManageMode){
  const cb=document.createElement('input');
  cb.type='checkbox';
  cb.className='filter-select-check';
  cb.checked=selectedFilters.has(file.id);
  cb.onclick=event=>event.stopPropagation();
  cb.onchange=()=>{
   if(cb.checked)selectedFilters.add(file.id);else selectedFilters.delete(file.id);
   updateFilterManageBar();
  };
  node.append(cb);
 }

 const box=element('div',null,'filter-effect-box');
 box.style.background=filterVisualStyle(file);
 const compatTag=file.presetType==='cube'?'官方 SDK + 16-bit LUT':file.supported===false?'暂不支持(可存库推手机)':(file.hasUdc?'SDK 参数 + 本地曲线':'官方 SDK 直显');
 box.append(element('span',compatTag,'filter-effect-tag'+(file.hasUdc?' is-udc':'')));
 node.append(box);
 const rawId=selected||rawList()[0]?.id;
 if(rawId){
  observeFilterPhoto(box,rawId,file);
  const displayLabel=filterDisplayLabel(file);
  box.classList.add('is-zoomable');
  box.tabIndex=0;
  box.setAttribute('role','button');
  box.setAttribute('aria-label','全屏查看 '+displayLabel+' 渲染详情');
  box.title='点击全屏查看单图渲染详情（即刻）';
  box.onclick=event=>{
   event.stopPropagation();
   if(draggingFilterId)return;
   openFilterPhotoViewer(rawId,file,box);
  };
  box.onkeydown=event=>{
   if(event.key==='Enter'||event.key===' '){
    event.preventDefault();
    event.stopPropagation();
    openFilterPhotoViewer(rawId,file,box);
   }
  };
 }

 const name=element('h3',file.cloudId?[file.displayName,file.creator,file.cloudStatus==='review'?'参数差异':file.cloudStatus==='matched'?'':file.cloudStatus].filter(Boolean).join(' · '):file.name);
 name.title=file.name;
 node.append(name);

 const detailTrigger=element('button',null,'filter-details-trigger');
 detailTrigger.type='button';
 detailTrigger.dataset.focusKey=file.id+'-details';
 detailTrigger.title='点击查看滤镜完整名称、作者与来源';
 detailTrigger.append(element('span',(file.group||'我的滤镜')+' / '+(file.collection||'未分类')),element('small','详情 ↗'));
 detailTrigger.onclick=event=>{event.stopPropagation();openFilterDetailPopover(file,detailTrigger);};
 if(file.cloudId){
  const tags=element('div',null,'tile-scenes');
  for(const tag of (file.cloudScenes||[]).slice(0,3))tags.append(element('span',tag));
  node.append(tags);
 }
 node.append(detailTrigger);

 const actions=element('div',null,'actions');
 const selectBtn=action('选择配方',()=>chooseRecipe(file.id),file.id+'-select');
 selectBtn.dataset.select='true';
 selectBtn.classList.add('filter-select-primary');
 actions.append(selectBtn);
 if(file.supported!==false){
  const previewBtn=action('SDK 实显预览',()=>sdkPreviewFromFilterCard(file.id),file.id+'-sdk');
  previewBtn.classList.add('filter-sdk-preview-btn');
  actions.append(previewBtn);
 }
 actions.append(action('位置 ↗',()=>flow.open(file.id),file.id+'-open'));
 const remove=action('移除',async()=>{
  if(!await ask('移除这份滤镜？',file.name+'：仅移除文件库中的受管副本，不会删除源文件。','移除受管副本'))return;
  await flow.remove(file.id);
  if(recipeId===file.id){recipeId='';manualRecipeOverride=false;}
  if(activeFilterDetailId===file.id)closeFilterDetailPopover();
  selectedFilters.delete(file.id);
  toast('已移除滤镜库副本，源文件保留');
  render(await flow.state());
 },file.id+'-remove');
 remove.classList.add('danger');
 actions.append(remove);
 node.append(actions);
 return node;
}

function setSplitPct(pct){
 const clamped=Math.max(5,Math.min(95,Math.round(pct*10)/10));
 splitComparePct=clamped;
 $('#dropzone')?.style.setProperty('--split-pct',clamped+'%');
 $('#compare-divider')?.setAttribute('aria-valuenow',String(Math.round(clamped)));
}

function disableSplitCompare(){
 splitCompareToken++;
 splitCompareActive=false;
 splitDragging=false;
 if(splitDragRaf){cancelAnimationFrame(splitDragRaf);splitDragRaf=null;}
 $('#dropzone')?.classList.remove('split-dragging');
 const origImg=$('#photo-compare-original'),div=$('#compare-divider'),splitBtn=$('#compare-split-toggle');
 if(origImg){origImg.hidden=true;origImg.removeAttribute('src');}
 if(div)div.hidden=true;
 if(splitBtn){splitBtn.setAttribute('aria-pressed','false');splitBtn.title='左右滑动显示原图';}
}

async function toggleSplitCompare(){
 if(splitCompareActive){disableSplitCompare();return;}
 if(!sdkPreviewState||sdkPreviewState.rawId!==selected)return;
 const snapshot=sdkPreviewState;
 const token=++splitCompareToken;
 const splitBtn=$('#compare-split-toggle');
 if(splitBtn){splitBtn.disabled=true;splitBtn.title='读取原片…';}
 try{
  let origUrl=originalPreviewCache.get(snapshot.rawId);
  if(!origUrl){
   const orig=await flow.preview(snapshot.rawId);
   if(!String(orig?.url||'').startsWith('data:image/jpeg;base64,'))throw Error('无法读取原始 NEF 内嵌预览');
   origUrl=orig.url;
   originalPreviewCache.set(snapshot.rawId,origUrl);
  }
  if(token!==splitCompareToken||!sdkPreviewState||sdkPreviewState.rawId!==snapshot.rawId||sdkPreviewState.np3Id!==snapshot.np3Id)return;
  splitCompareActive=true;
  setSplitPct(splitComparePct||50);
  const origImg=$('#photo-compare-original'),div=$('#compare-divider');
  if(origImg){origImg.src=origUrl;origImg.hidden=false;}
  if(div)div.hidden=false;
  if(splitBtn){splitBtn.setAttribute('aria-pressed','true');splitBtn.title='退出左右滑动';}
 }catch(e){
  if(token===splitCompareToken)toast(errorText(e));
 }finally{
  if(splitBtn){
   splitBtn.disabled=!sdkPreviewState;
   if(!splitCompareActive)splitBtn.title='左右滑动显示原图';
  }
 }
}

function resetCompareControl(){
 gradedHistogramData=null;syncHistogramDisplay();
 compareHoldToken++;
 compareOriginalMode=false;
 comparePointerId=null;
 disableSplitCompare();
 sdkPreviewState=null;
 const dock=$('#canvas-compare-dock'),btn=$('#compare-original'),splitBtn=$('#compare-split-toggle');
 if(dock)dock.hidden=false;
 if(btn){btn.hidden=true;btn.disabled=true;btn.setAttribute('aria-pressed','false');btn.title='按住显示原图';}
 if(splitBtn){splitBtn.hidden=true;splitBtn.disabled=true;splitBtn.setAttribute('aria-pressed','false');splitBtn.title='左右滑动显示原图';}
}

function enableCompareControl(rawId,np3Id,url,source){
 compareHoldToken++;
 compareOriginalMode=false;
 comparePointerId=null;
 disableSplitCompare();
 sdkPreviewState={rawId,np3Id,url,source};
 const dock=$('#canvas-compare-dock'),btn=$('#compare-original'),splitBtn=$('#compare-split-toggle');
 if(dock)dock.hidden=false;
 if(btn){btn.hidden=false;btn.disabled=false;btn.setAttribute('aria-pressed','false');btn.title='按住显示原图';}
 if(splitBtn){splitBtn.hidden=false;splitBtn.disabled=false;splitBtn.setAttribute('aria-pressed','false');splitBtn.title='左右滑动显示原图';}
}

function endCompareHold(){
 if(!compareOriginalMode&&comparePointerId===null)return;
 compareHoldToken++;
 compareOriginalMode=false;syncHistogramDisplay();
 comparePointerId=null;
 const btn=$('#compare-original');
 if(btn){
  btn.setAttribute('aria-pressed','false');
  btn.title='按住显示原图';
 }
 if(sdkPreviewState&&sdkPreviewState.rawId===selected){
  $('#photo').src=sdkPreviewState.url;
  $('#preview-source').textContent=sdkPreviewState.source;
  $('#preview-source').title=sdkPreviewState.source;
  if(splitCompareActive&&$('#photo-compare-original')?.getAttribute('src')){
   $('#photo-compare-original').hidden=false;
   if($('#compare-divider'))$('#compare-divider').hidden=false;
  }
 }
}

async function beginCompareHold(pointerId=null){
 if(!sdkPreviewState||sdkPreviewState.rawId!==selected)return;
 const snapshot=sdkPreviewState;
 const token=++compareHoldToken;
 compareOriginalMode=true;syncHistogramDisplay();
 comparePointerId=pointerId;
 if(splitCompareActive){
  if($('#photo-compare-original'))$('#photo-compare-original').hidden=true;
  if($('#compare-divider'))$('#compare-divider').hidden=true;
 }
 const btn=$('#compare-original');
 if(btn){
  btn.setAttribute('aria-pressed','true');
  btn.title='正在看原片…';
  if(pointerId!==null&&btn.setPointerCapture){try{btn.setPointerCapture(pointerId);}catch(_){}}
 }
 const cachedOrig=originalPreviewCache.get(snapshot.rawId);
 if(cachedOrig){
  $('#photo').src=cachedOrig;
  $('#preview-source').textContent='原片对照 · 原始 NEF（松开返回）';
  $('#preview-source').title='按住查看原始 NEF 内嵌预览，松开返回';
  return;
 }
 $('#preview-source').textContent='读取原片预览中（松开取消）…';
 try{
  const orig=await flow.preview(snapshot.rawId);
  if(!String(orig?.url||'').startsWith('data:image/jpeg;base64,'))throw Error('无法读取原始 NEF 内嵌预览');
  originalPreviewCache.set(snapshot.rawId,orig.url);
  if(!compareOriginalMode||token!==compareHoldToken||!sdkPreviewState||sdkPreviewState.rawId!==selected)return;
  $('#photo').src=orig.url;
  $('#preview-source').textContent='原片对照 · 原始 NEF（松开返回）';
  $('#preview-source').title='按住查看原始 NEF 内嵌预览，松开返回';
 }catch(e){
  if(token===compareHoldToken){
   toast(errorText(e));
   endCompareHold();
  }
 }
}

async function swapPhotoSmoothly(url,preserveExisting){
 if(preserveExisting&&!$('#photo').hidden&&$('#photo').getAttribute('src')){
  const loader=new Image();
  loader.src=url;
  await loader.decode().catch(()=>{});
 }
 $('#photo').src=url;
 $('#photo').hidden=false;
 $('#empty-preview').hidden=true;
}

function previewEmpty(title,message){
 resetCompareControl();
 $('#enlarge-preview').hidden=true;
 $('#photo').hidden=true;
 $('#photo').removeAttribute('src');
 $('#empty-preview').hidden=false;
 $('#preview-heading').textContent=title;
 $('#preview-message').textContent=message;
}

async function preview(id){
 refreshHistogram(id);
 const changedPhoto=selected!==id;
 if(changedPhoto){resetCanvasZoom();lockedManualOverride=null;}
 resetCompareControl();
 if(changedPhoto)previewEmpty('正在读取这张原片…','读取相机内嵌预览，保留原始 RAW。');
 const file=state?.files.find(item=>item.id===id);
 const locked=Boolean(file?.recipeLocked);
 const applied=locked?(file.lockedFilter||file.appliedFilter):!manualRecipeOverride&&file?.appliedFilter;
 if(!locked&&!manualRecipeOverride)recipeId=applied?.np3Id||'';
 const engine=currentPreviewEngine();
 if(engine==='z30'&&(applied||(!locked&&recipeId))){
  selected=id;
  navigate('work');
  syncSelection();
  $('#photo-name').textContent=file?.name||'所选原片';
  $('#raws [data-id="'+CSS.escape(id)+'"]')?.scrollIntoView({inline:'nearest',block:'nearest'});
  return await z30PreviewFor(id,applied?.np3Id||recipeId,applied||null,!changedPhoto);
 }
 if(engine==='official'&&flow.sdkPreview&&((applied&&(applied.hasJpgArtifact||sdkAvailableForUser()))||(!locked&&recipeId&&sdkAvailableForUser()))){
  selected=id;
  navigate('work');
  syncSelection();
  $('#photo-name').textContent=file?.name||'所选原片';
  $('#raws [data-id="'+CSS.escape(id)+'"]')?.scrollIntoView({inline:'nearest',block:'nearest'});
  if(applied){
   try{return await officialPreviewFor(id,applied,!changedPhoto);}
   catch(error){if(selected!==id||(!locked&&manualRecipeOverride))return;toast(errorText(error));}
  }else return officialPreview();
 }
 sdkPreviewActive=false;
 $('#sdk-preview').textContent=engine==='z30'?'Z30 即刻效果预览':'官方 SDK 效果预览';
 const seq=++previewSequence;
 selected=id;
 navigate('work');
 syncSelection();
 const card=$('#raws [data-id="'+CSS.escape(id)+'"]');
 card?.scrollIntoView({inline:'nearest',block:'nearest'});
 $('#photo-name').textContent=state.files.find(x=>x.id===id)?.name||'所选原片';
 $('#dropzone').setAttribute('aria-busy','true');
 $('#preview-source').textContent='正在读取预览…';
 try{
  const result=await flow.preview(id);
  if(seq!==previewSequence)return;
  if(!String(result.url).startsWith('data:image/jpeg;base64,'))throw Error('预览数据格式无效');
  $('#photo').onerror=()=>{
   if(seq===previewSequence){
    previewEmpty('内嵌预览无法显示','预览图像无法解码，原始 RAW 仍保留。');
    $('#preview-source').textContent='预览不可用 · 原片保留';
   }
  };
  await swapPhotoSmoothly(result.url,!changedPhoto);
  if(seq!==previewSequence)return;
  const source=locked?'🔒 已锁定 · '+(applied?.label||applied?.np3Name||'相机内嵌预览'):result.source;
  $('#preview-source').textContent=source;
  $('#preview-source').title=source;
  originalPreviewCache.set(id,result.url);
 }catch(error){
  if(seq===previewSequence){
   previewEmpty('这张 RAW 暂无可用内嵌预览',errorText(error));
   $('#preview-source').textContent='预览不可用 · 原片保留';
   toast(errorText(error));
  }
 }finally{
  if(seq===previewSequence)$('#dropzone').setAttribute('aria-busy','false');
 }
}

function options(selector,values,label){
 const select=$(selector),previous=select.value;
 select.replaceChildren();
 const first=element('option',label);
 first.value='';
 select.append(first);
 for(const value of values){
  const option=element('option',value);
  option.value=value;
  select.append(option);
 }
 select.value=values.includes(previous)?previous:'';
}

function groupDisplayLabel(group){
 return {'精选 10 款日常':'灵活色彩 · 精选 10 款','官方创作':'尼康官方 / 云创','尼康RED云创':'RED 云创','更新与季节合集':'更新与季节合集'}[group]||group;
}

function orderedTags(values,order=[]){
 const positions=new Map(order.map((name,index)=>[name,index]));
 return [...new Set(values)].sort((a,b)=>(positions.get(a)??Infinity)-(positions.get(b)??Infinity)||a.localeCompare(b));
}

function tagSets(){
 const all=state?state.files.filter(x=>x.kind==='filter'):[];
 const hiddenGroups=new Set(state?.tagConfig?.hiddenGroups||[]);
 const hiddenCollections=new Set(state?.tagConfig?.hiddenCollections||[]);
 const customGroups=Array.isArray(state?.tagConfig?.customGroups)?state.tagConfig.customGroups:[];
 const customCollections=Array.isArray(state?.tagConfig?.customCollections)?state.tagConfig.customCollections:[];
 const groups=orderedTags([...all.map(x=>x.group||'我的滤镜'),...customGroups],state?.tagConfig?.groupOrder).filter(g=>!hiddenGroups.has(g)||$('#filter-group')?.value===g);
 const lutIndex=groups.indexOf('3D LUT 滤镜');
 if(lutIndex>=0){groups.splice(lutIndex,1);groups.splice(groups.indexOf('云创档案')+1,0,'3D LUT 滤镜');}
 const selectedGroup=$('#filter-group')?.value||'';
 const colSource=all.filter(x=>!selectedGroup||(x.group||'我的滤镜')===selectedGroup);
 const colBase=selectedGroup?colSource.map(x=>x.collection||'未分类'):[...all.map(x=>x.collection||'未分类'),...customCollections];
 const cols=orderedTags(colBase,state?.tagConfig?.collectionOrder).filter(c=>!hiddenCollections.has(c)||$('#filter-collection')?.value===c);
 return {all,groups,cols,colSource,hiddenGroups,hiddenCollections,customGroups,customCollections};
}

function categories(){
 const {groups}=tagSets();
 options('#filter-group',groups,'全部分类');
 renderCategoryPills(groups);
 collections();
}

function renderCategoryPills(groups){
 const bar=$('#category-drop-bar');
 if(!bar)return;
 const {all,cols}=tagSets();
 const currentGroup=$('#filter-group').value;
 const currentCol=$('#filter-collection').value;
 const nodes=[];
 const allPill=element('button','全部 ('+all.length+')','cat-pill'+(!currentGroup&&!currentCol?' active':''));
 allPill.onclick=()=>{$('#filter-group').value='';collections();$('#filter-collection').value='';filters();renderCategoryPills(groups);};
 nodes.push(allPill);
 for(const group of groups){
  const count=all.filter(x=>(x.group||'我的滤镜')===group).length;
  const pill=element('button',`${groupDisplayLabel(group)} (${count})`,'cat-pill'+(currentGroup===group?' active':''));
  pill.onclick=()=>{$('#filter-group').value=group;collections();$('#filter-collection').value='';filters();renderCategoryPills(groups);};
  pill.addEventListener('dragover',event=>{event.preventDefault();pill.classList.add('drop-hover');});
  pill.addEventListener('dragleave',()=>pill.classList.remove('drop-hover'));
  pill.addEventListener('drop',event=>{
   event.preventDefault();
   pill.classList.remove('drop-hover');
   const filterId=event.dataTransfer?.getData('application/x-nikonflow-filter-id')||draggingFilterId;
   if(filterId&&flow.setFilterCategory){
    event.stopPropagation();
    run(async()=>{
     await flow.setFilterCategory([filterId],group,'自定义分类');
     toast(`已将滤镜归入「${group}」`);
     render(await flow.state());
    });
   }
  });
  nodes.push(pill);
 }
 for(const name of cols){
  const count=all.filter(x=>(!currentGroup||(x.group||'我的滤镜')===currentGroup)&&(x.collection||'未分类')===name).length;
  const pill=element('button',`${name} (${count})`,'cat-pill'+(currentCol===name?' active':''));
  pill.onclick=()=>{
   $('#filter-collection').value=name;
   filters();
   renderCategoryPills(groups);
  };
  nodes.push(pill);
 }
 bar.replaceChildren(...nodes);
}

function collections(){
 const {cols}=tagSets();
 options('#filter-collection',cols,'全部子分类');
}

function filteredFilterRows(){
 if(!state)return[];
 const group=$('#filter-group').value,collection=$('#filter-collection').value,query=$('#search').value;
 return state.files.filter(x=>x.kind==='filter'&&(!group||(x.group||'我的滤镜')===group)&&(!collection||(x.collection||'未分类')===collection)&&fuzzy(filterSearchText(x),query));
}

function updateFilterManageBar(){
 if($('#filter-manage-bar'))$('#filter-manage-bar').hidden=!filterManageMode;
 if($('#filter-selected-count'))$('#filter-selected-count').textContent=`已选 ${selectedFilters.size} 项`;
}

function syncFilterCheckboxesInPlace(){
 for(const tile of document.querySelectorAll('#filters .file-tile[data-id]')){
  const cb=tile.querySelector('.filter-select-check');
  if(cb)cb.checked=selectedFilters.has(tile.dataset.id);
 }
 updateFilterManageBar();
}

function filters(){
 if(!state)return;
 const rows=filteredFilterRows();
 if(activeFilterDetailId&&!rows.some(x=>x.id===activeFilterDetailId))closeFilterDetailPopover();
 const grid=$('#filters'),mode=String(filterManageMode)+':'+(selected||rawList()[0]?.id);
 const old=new Map([...grid.children].map(node=>[node.dataset.id,node]));
 let pos=0;
 for(const file of rows){
  const key=JSON.stringify([mode,file.cloudToken,file.name,file.group,file.collection,file.supported,file.cloudStatus]);
  let tile=old.get(file.id);
  if(tile?.dataset.renderKey!==key){
   const fresh=filterTile(file);fresh.dataset.renderKey=key;
   if(tile)tile.replaceWith(fresh);
   tile=fresh;
  }
  old.delete(file.id);
  if(grid.children[pos]!==tile)grid.insertBefore(tile,grid.children[pos]||null);
  pos++;
 }
 for(const tile of old.values())tile.remove();
 const total=state.files.filter(x=>x.kind==='filter').length;
 $('#filter-count').textContent=rows.length===total?String(total):`${rows.length} / ${total}`;
 $('#filters-empty').hidden=rows.length>0;
 $('#filters-empty').textContent=total?'没有匹配的配方，试试更短的关键词或重置分类。':'还没有滤镜，点击“同步补充内置包”或拖入 NP3 / LUT。';
 updateFilterManageBar();
 syncSelection();
}

function files(){
 if(!state)return;
 const kind=$('#file-kind').value,query=$('#file-search').value,all=state.managedArtifacts||state.files;
 const rows=all.filter(x=>(!kind||(kind==='expired'?x.expired:x.kind===kind))&&fuzzy(x.name+' '+(x.location||''),query));
 $('#file-count').textContent=rows.length+' / '+all.length;
 $('#clear-expired').disabled=!all.some(x=>x.expired);
 updateBlock('#all-files',rows,()=>rows.length?rows.map(file=>{
  const row=element('div',null,'row'),detail=element('div',null,'grow'),name=element('b',file.name);
  name.title=file.name;
  const source=file.origin==='phone'?'手机来图':file.kind==='raw'?'电脑导入':file.location||'';
  const device=state.devices.find(item=>item.id===file.deviceId);
  const date=file.time?new Date(file.time).toLocaleString():'';
  detail.append(name,element('small',[formatBytes(file.bytes),source,device?.name,date,jobNames[file.status]||batchStateNames[file.status]].filter(Boolean).join(' · ')));
  row.append(element('span',({filter:file.presetType==='cube'?'LUT':'NP3',raw:'RAW',transfer:'传输',render:'显影'})[file.kind],'file-symbol'),detail);
  if(file.kind==='raw'&&file.appliedFilter?.label){const badge=element('span',file.appliedFilter.label,'badge');badge.title=file.appliedFilter.label;detail.append(badge);}
  if(file.kind==='raw')row.append(action('预览',()=>preview(file.id),file.id+'-preview'));
  if(['raw','filter'].includes(file.kind))row.append(action('打开位置 ↗',()=>flow.open(file.id),file.id+'-location'));
  if(file.expired)row.append(element('span','已过期','badge expired-cache'),
   action('删除',async()=>{await flow.removeExpiredCache(file.id);render(await flow.state());},file.id+'-remove'));
  return row;
 }):[empty(all.length?'没有匹配的本地文件。':'暂无文件，点击“导入文件”开始。')]);
}

const devicePolicyFlags=[
 ['autoDeletePhoneRawOnAck','手机收到后清理中转 RAW',true],
 ['deleteCameraRawAfterDone','删除校验完成后的相机原 RAW',false],
 ['deleteCameraJpgAfterDone','删除校验完成后的相机原 JPG',false],
 ['keepCameraJpgLocally','保留相机 JPEG 到手机',false],
 ['keepPhoneLocalRaw','保留手机本地 RAW',true],
 ['keepPhoneLocalJpg','保留手机本地 JPEG',true],
 ['keepPolicyForConnection','本次连接持续使用本策略',false]
];
const jobNames={declared:'等待上传',receiving:'接收中',verified:'校验完成',queued:'排队中',rendering:'显影中',packaging:'打包中',ready:'已生成 · 待手机取件',delivering:'手机读取中',acknowledged:'已校验收到',failed:'失败',canceled:'已取消'};
const activeJobs=['declared','receiving','verified','queued','rendering','packaging','delivering'];

function transferStatus(transfer) {
 return (transfer.direction === 'receiving' ? '接收中' : '返图中') + ' · ' + transfer.rateText + ' · ' + transfer.percent + '%';
}

function transferProgressLine(transfer) {
 const line = element('div', null, 'transfer-progress');
 const meter = element('progress');
 meter.max = 100;
 meter.value = transfer.percent;
 meter.setAttribute('aria-label', transfer.name + ' 字节进度');
 line.dataset.transferKey=transfer.key;
 line.append(element('small', transferStatus(transfer)), meter);
 return line;
}

function jobs(){
 if(!state)return;
 const filter=$('#job-filter').value;
 const rows=state.jobs.filter(x=>!filter||(filter==='active'?activeJobs.includes(x.state):x.state===filter));
 updateBlock('#jobs',rows,()=>rows.length?rows.map(job=>{
  const row=element('div',null,'row'+(job.state==='failed'?' error':'')),detail=element('div',null,'grow');
  const ackNote=job.totalPhoneArtifacts?` · 已收到 ${job.acknowledgedCount||0}/${job.totalPhoneArtifacts}`:'';
  detail.append(element('b',job.name||job.id),element('small',(job.error?'错误：'+job.error:'设备：'+(state.devices.find(x=>x.id===job.deviceId)?.name||job.deviceId||'本机'))+ackNote));
  row.append(detail,element('span',jobNames[job.state]||job.state,'badge'));
  for(const transfer of job.transfers||[]) detail.append(transferProgressLine(transfer));
  if(!job.uploadOnly&&!job.transfers?.length&&(activeJobs.includes(job.state)||['ready','delivering'].includes(job.state))&&flow.cancelJob)row.append(action('取消',async()=>{await flow.cancelJob(job.id);toast('已取消该手机协作任务');render(await flow.state());},job.id+'-cancel'));
  return row;
 }):[empty(state.jobs.length?'这个状态下没有任务。':'暂无任务。电脑导出推手机或手机提交显影后会显示在这里。')]);
}

function logs(){
 if(!state)return;
 const query=$('#log-search').value,kind=$('#log-kind').value;
 const rows=state.logs.filter(x=>(!kind||(kind==='error'?!!x.error:x.kind===kind))&&fuzzy(JSON.stringify(x),query));
 $('#log-count').textContent=rows.length+' 条';
 updateBlock('#logs-list',rows,()=>rows.length?rows.map(log=>{
  const row=element('div',null,'log-row'+(log.error?' error':''));
  const date=new Date(log.time);
  const time=Number.isNaN(date.getTime())?String(log.time):date.toLocaleString('zh-CN',{hour12:false});
  row.append(element('small',time+' · '+({general:'运行',transfer:'传输',render:'显影'}[log.kind]||log.kind)),element('br'),element('b',log.event));
  const details=['name','bytes','width','height','elapsedMs','jobId','sdkVersion'].filter(key=>log[key]!=null).map(key=>key+': '+log[key]).join(' · ');
  if(details)row.append(element('p',details));
  if(log.error)row.append(element('p',log.error));
  return row;
 }):[empty(state.logs.length?'没有匹配的日志。':'当前会话尚无运行记录。')]);
}

function pending(){
 if(!state)return;
 const rows=state.pending.filter(x=>x.expires>Date.now());
 $('#pending-count').hidden=!rows.length;
 $('#pending-count').textContent=rows.length;
 updateBlock('#pending',rows,()=>rows.length?rows.map(request=>{
  const row=element('div',null,'request-row'),btns=element('div',null,'actions');
  btns.append(action('允许配对',async()=>{await flow.approve(request.id);toast('已批准这台设备');render(await flow.state());},request.id+'-approve'));
  if(flow.reject)btns.append(action('拒绝',async()=>{await flow.reject(request.id);toast('已拒绝该配对请求');render(await flow.state());},request.id+'-reject'));
  row.append(element('b',request.name),btns);
  return row;
 }):[empty('当前开启配对码自动配对；若关闭自动配对，手机发起请求后会显示在这里。')]);
}

function buildDeviceCard(device){
 const card=element('article',null,'file-tile');
 card.append(element('span','已配对设备','file-type'),element('h3',device.name),element('small',device.revoked?'授权已撤销':'已授权 · 双向文件传输已就绪'));
 if(!device.revoked){
  const policy=device.policy||{formats:'raw_nksc_jpg',jpgTarget:'phone',tiffTarget:'phone',rawTarget:'pc'};
  const grid=element('div',null,'device-policy-grid');
  const controls=new Map();
  const syncPolicyDisabled=()=>{
   const parts=formatParts(controls.get('formats')?.value||policy.formats||'raw_nksc_jpg');
   if(controls.get('jpegQualityPreset'))controls.get('jpegQualityPreset').disabled=!parts.jpg;
   if(controls.get('jpgTarget'))controls.get('jpgTarget').disabled=!parts.jpg;
   if(controls.get('tiffTarget'))controls.get('tiffTarget').disabled=!parts.tiff;
   if(controls.get('rawTarget'))controls.get('rawTarget').disabled=!parts.raw;
  };
  const makeSelect=(labelText,values,current,fieldKey,full=false)=>{
   const wrap=element('label',labelText,'field'+(full?' field-full':''));
   const sel=document.createElement('select');
   for(const [val,lbl] of values){const op=element('option',lbl);op.value=val;sel.append(op);}
   sel.value=current;
   controls.set(fieldKey,sel);
   sel.onchange=()=>run(async()=>{
    if(fieldKey==='formats')syncPolicyDisabled();
    await flow.setDevicePolicy?.(device.id,{[fieldKey]:sel.value});
    toast(`已更新「${device.name}」的${labelText}`);
   });
   wrap.append(sel);
   return wrap;
  };
  grid.append(
   makeSelect('默认输出格式',Object.entries(formatNames),policy.formats||'raw_nksc_jpg','formats',true),
   makeSelect('JPEG 导出画质',[['max_444','最高画质 · 4:4:4 (100)'],['high_95','均衡画质 · 4:2:2 (95)'],['standard_90','轻量画质 · 4:2:0 (90)']],policy.jpegQualityPreset||'max_444','jpegQualityPreset',true),
   makeSelect('JPG 去向',[['phone','发手机'],['pc','存电脑'],['both','两端保留']],policy.jpgTarget||'phone','jpgTarget'),
   makeSelect('16-bit TIFF 去向',[['phone','发手机'],['pc','存电脑'],['both','两端保留']],policy.tiffTarget||policy.jpgTarget||'phone','tiffTarget'),
   makeSelect('RAW（含 NKSC）去向',[['pc','存电脑'],['phone','发手机'],['both','两端保留']],policy.rawTarget||'pc','rawTarget')
  );
  syncPolicyDisabled();
  for(const [key,label,defaultValue] of devicePolicyFlags){const row=element('label',null,'toggle-row field-full');const cb=document.createElement('input');cb.type='checkbox';cb.checked=policy[key]??defaultValue;cb.onchange=()=>run(()=>flow.setDevicePolicy(device.id,{[key]:cb.checked}));row.append(cb,document.createTextNode(label));grid.append(row);}
  const phoneSaveDir=state?.settings?.phonePcOutputDir||'默认应用旁 (phone-backups)';
  const lastSeen=element('small','','device-last-seen');
  lastSeen.dataset.deviceId=device.id;
  card.append(lastSeen);
  const diagnostic=element('small','','device-poll-warning');
  diagnostic.dataset.deviceId=device.id;
  diagnostic.hidden=true;
  card.append(diagnostic);
  grid.append(element('small','手机来图备份目录：'+phoneSaveDir,'field-full muted device-save-hint'));
  card.append(grid);
  const actions=element('div',null,'actions');
  actions.append(action('撤销授权',async()=>{
   if(!await ask('撤销设备授权？',device.name+' 将不能继续访问本机服务。已保存的本地文件会保留。','撤销授权'))return;
   await flow.revoke(device.id);
   toast('设备授权已撤销');
   render(await flow.state());
  },device.id+'-revoke'));
  card.append(actions);
 }
 return card;
}

function showBatchDetails(batch){
 const dialog=$('#batch-detail-dialog'),fields=$('#batch-detail-fields');
 const device=state.devices.find(x=>x.id===batch.deviceId&&!x.revoked);
 const original={...device?.policy,...batch.policySnapshot,targetDeviceId:batch.deviceId};
 original.tiffTarget=original.tiffTarget||original.jpgTarget||'phone';
 const controls=new Map();
 const select=(key,label,options)=>{
  const wrap=element('label',label,'field'),input=document.createElement('select');
  for(const [value,name] of options){const option=element('option',name);option.value=value;input.append(option);}
  if(original[key])input.value=original[key];
  controls.set(key,input);wrap.append(input);fields.append(wrap);
 };
 fields.replaceChildren();
 $('#batch-detail-source').textContent=batch.batchFolderName+' · '+batch.sourceLabel+(device?' · '+device.name:'');
 select('formats','输出格式',Object.entries(formatNames));
 select('jpegQualityPreset','JPEG 画质',[['max_444','最高画质 · 4:4:4 (100)'],['high_95','均衡画质 · 4:2:2 (95)'],['standard_90','轻量画质 · 4:2:0 (90)']]);
 const targets=[['pc','存电脑'],['phone','发手机'],['both','两端保留']];
 select('jpgTarget','JPG 去向',targets);
 select('tiffTarget','16-bit TIFF 去向',targets);
 select('rawTarget','RAW（含 NKSC）去向',targets);
 const syncBatchDisabled=()=>{
  const parts=formatParts(controls.get('formats')?.value||'raw_nksc_jpg');
  if(controls.get('jpegQualityPreset'))controls.get('jpegQualityPreset').disabled=!parts.jpg;
  if(controls.get('jpgTarget'))controls.get('jpgTarget').disabled=!parts.jpg;
  if(controls.get('tiffTarget'))controls.get('tiffTarget').disabled=!parts.tiff;
  if(controls.get('rawTarget'))controls.get('rawTarget').disabled=!parts.raw;
 };
 if(controls.get('formats'))controls.get('formats').onchange=syncBatchDisabled;
 syncBatchDisabled();
 if(batch.sourceType==='desktop')select('targetDeviceId','目标手机',[['','请选择'],...state.devices.filter(x=>!x.revoked).map(x=>[x.id,x.name])]);
 for(const [key,name,defaultValue] of devicePolicyFlags){
  const wrap=element('label',null,'toggle-row'),input=document.createElement('input');
  input.type='checkbox';input.checked=original[key]??defaultValue;
  controls.set(key,input);wrap.append(input,document.createTextNode(name));fields.append(wrap);
 }
 const settings=()=>Object.fromEntries([...controls].map(([key,input])=>[key,input.type==='checkbox'?input.checked:input.value]));
 const save=$('#batch-detail-save');
 save.disabled=!device;
 save.onclick=()=>run(async()=>{
  await flow.setDevicePolicy(device.id,{...settings(),policyVersion:device.policy?.policyVersion});
  dialog.close();toast('已同步为设备默认策略');
 });
 const use=$('#batch-detail-use');
 const active=['queued','running','rendering','receiving'].includes(batch.state);
 use.textContent=active?'更新任务':'回填工作台';
 use.classList.toggle('primary',active);
 use.onclick=()=>{
  const patch=settings();
  if(active)return run(async()=>{
   await flow.updateBatchSettings({batchId:batch.id,sourceType:batch.sourceType,patch});
   dialog.close();
   toast('已更新任务设置，后续未处理文件将按新设置输出');
   render(await flow.state());
  });
  const {format,tiff}=ensureWorkbenchFormatControls();
  format.value=patch.formats;
  $('#jpeg-quality').value=patch.jpegQualityPreset;
  $('#jpg-target').value=patch.jpgTarget;
  if(tiff)tiff.value=patch.tiffTarget||patch.jpgTarget;
  $('#raw-target').value=patch.rawTarget;
  if(device)$('#output-device').value=device.id;
  dialog.close();navigate('work');syncSelection();
 };
 dialog.showModal();
}

const OUTPUT_READ_KEY='nikonflow.output.read.v1';
let readOutputIds;
function updateOutputUnread(batches){
 const completed=batches.filter(batch=>batch.state==='completed'||(batch.sourceType==='desktop'&&batch.state==='failed'&&batch.completedCount>0));
 if(!readOutputIds){
  try{
   const saved=localStorage.getItem(OUTPUT_READ_KEY);
   readOutputIds=new Set(saved?JSON.parse(saved):completed.map(batch=>batch.id));
  }catch{readOutputIds=new Set(completed.map(batch=>batch.id));}
 }
 if(panel==='outputs')for(const batch of completed)readOutputIds.add(batch.id);
 const unread=completed.filter(batch=>!readOutputIds.has(batch.id)).length;
 const dot=$('#outputs-unread-dot');
 dot.hidden=unread===0;
 dot.title=unread+' 个新完成批次';
 dot.setAttribute('aria-label',dot.title);
 try{localStorage.setItem(OUTPUT_READ_KEY,JSON.stringify([...readOutputIds]));}catch{}
 return unread;
}

const liveBatchStates=new Set(['queued','running','rendering','packaging','receiving']);
const timedBatchStates=new Set(['running','rendering','packaging','receiving']);
function batchStateText(batch){
 return batchStateLabel(batch);
}
function formatBatchElapsed(seconds){
 const pad=value=>String(value).padStart(2,'0');
 const hours=Math.floor(seconds/3600);
 return (hours?pad(hours)+':':'')+pad(Math.floor(seconds/60)%60)+':'+pad(seconds%60);
}
let elapsedTimer=null;
function updateBatchElapsed(){
 const nodes=[...document.querySelectorAll('[data-batch-start]')].filter(node=>!node.closest('[hidden]'));
 for(const node of nodes){
  const seconds=Math.max(0,Math.floor((Date.now()-Number(node.dataset.batchStart))/1000));
  const output='已用时 '+formatBatchElapsed(seconds);
  if(node.textContent!==output)node.textContent=output;
 }
 if(nodes.length&&!elapsedTimer)elapsedTimer=setInterval(updateBatchElapsed,1000);
 else if(!nodes.length&&elapsedTimer){clearInterval(elapsedTimer);elapsedTimer=null;}
}
function renderBatches(value, listOnly=false){
 const batches=Array.isArray(value.batches)?value.batches:[];
 if(!listOnly){
 if($('#batch-nav-count')){
  const activeCount=batches.filter(x=>liveBatchStates.has(x.state)).length;
  $('#batch-nav-count').hidden=batches.length===0;
  const unread=updateOutputUnread(batches);
  $('#batch-nav-count').textContent=unread?String(unread):activeCount?`${activeCount}/${batches.length}`:String(batches.length);
 }
 if($('#outputs-count'))$('#outputs-count').textContent=String(batches.length);

 // 检查刚完成的本地批次，提示是否保留或一键清理已导入 RAW
 for(const b of batches){
  if(['queued','running','rendering','receiving'].includes(b.state)){
   seenRunningBatches.add(b.id);
  }else if(b.state==='completed'&&!b.failedCount&&seenRunningBatches.has(b.id)){
   seenRunningBatches.delete(b.id);
   const parts=formatParts(b.formats||'raw_nksc_jpg');
   const onlyPc=b.sourceType!=='android'&&(!parts.jpg||b.routing?.jpgTarget!=='phone')&&(!parts.tiff||(b.routing?.tiffTarget??b.routing?.jpgTarget)!=='phone')&&(!parts.raw||b.routing?.rawTarget!=='phone');
   if(onlyPc&&rawList().length>0&&$('#batch-prompt-dialog')&&!$('#batch-prompt-dialog').open){
    const dlg=$('#batch-prompt-dialog');
    $('#batch-prompt-desc').textContent=`批次「${b.batchFolderName}」已输出至 ${b.folder}。底部照片栏的 ${rawList().length} 张 RAW 原片副本仍保留，可继续套用其他滤镜，或一键清空。`;
    dlg.returnValue='keep';
    dlg.onclose=async()=>{
     if(dlg.returnValue==='clear'&&flow.clearRaws){
      await flow.clearRaws();
      selected=null;
      toast('已清空工作台 RAW 列表（源文件保留）');
      render(await flow.state());
     }
    };
    dlg.showModal();
   }
  }else if(!liveBatchStates.has(b.state)){
   seenRunningBatches.delete(b.id);
  }
 }

 // 左侧悬浮后台多批次卡片
 const wrap=$('#batch-float-wrap');
 const transfers=value.activeTransfers||[];
 const latest=transfers.at(-1);
 const detail=$('#batch-float-detail');
 $('#batch-float-card').removeAttribute('title');
 const elapsed=$('#batch-float-elapsed');

 detail.classList.toggle('transfer-active',Boolean(latest));
 detail.removeAttribute('title');
 if(wrap){
  if(!batches.length&&!latest){
   wrap.hidden=true;
   if($('#batch-float-popover'))$('#batch-float-popover').hidden=true;
  }else{
   wrap.hidden=false;
   const active=batches.filter(x=>['queued','running','rendering','receiving'].includes(x.state)||x.phonePending);
   const targets=active.length?active:batches.slice(0,1),total=targets.reduce((n,x)=>n+(x.total||0),0),done=targets.reduce((n,x)=>n+(x.completedCount||0),0);
   const titleText=active.length?'全局任务':targets.length?'最近批次':'手机协作传输';
   const name=targets[0]?.batchFolderName||'';
   const stamped=name.match(/^(\d{8}_\d{4,6})_(.+)$/);
   const phoneAckText=targets[0]?.phoneTotalCount?(targets[0].phoneAcked?' · 已校验收到': ' · 待手机取件 '+(targets[0].phoneAckedCount||0)+'/'+targets[0].phoneTotalCount+' 件'):'';
   const detailText=batchStateText(targets[0])+phoneAckText;
   const live=targets[0];
   const liveStart=timedBatchStates.has(live?.state)?Number(live.startedAt||live.created):0;
   if(elapsed){
    elapsed.hidden=!(liveStart>0);
    if(liveStart>0)elapsed.dataset.batchStart=liveStart;else delete elapsed.dataset.batchStart;
   }
   $('#batch-float-title').textContent=titleText;
   $('#batch-float-name').textContent=(stamped?stamped[2]+'_'+stamped[1]:name).replace(/[()（）]/g,'');
   $('#batch-float-name').hidden=!name;
   $('#batch-float-badge').textContent=done+' / '+total+' 张';
   detail.textContent=detailText;
   $('#batch-float-track').hidden=false;
   $('#batch-float-bar').style.width=(total?Math.round(done/total*100):0)+'%';
   $('#batch-float-bar').classList.toggle('running',active.length>0);
   if($('#batch-float-popover')){
    const summaryLines=targets.slice(0,3).map(t=>`${t.batchFolderName} · ${t.np3Name||'NP3'} · ${t.completedCount}/${t.total} 张 · ${batchStateLabel(t)}`+(t.folder?`\n目录：${t.folder}`:''));
    $('#batch-float-popover').textContent=(summaryLines.join('\n\n')||'当前无活跃传输');
   }
   if(latest){
    const device=value.devices.find(x=>x.id===latest.deviceId)?.name||'手机';
    detail.textContent=transferStatus(latest)+' · '+device+(transfers.length>1?' · 共 '+transfers.length+' 路':'');
    $('#batch-float-badge').textContent=latest.percent+'%';
    $('#batch-float-bar').style.width=latest.percent+'%';
    $('#batch-float-bar').classList.add('running');
   }
  }
 }

 updateBatchElapsed();

 // 右侧紧凑状态提示
 if($('#export-progress')){
  const running=batches.find(x=>['running','rendering'].includes(x.state));
  const p=value.exportProgress;
  if(running&&p)$('#export-progress').textContent=`后台显影 ${p.batchFolderName||''} (${p.completedCount??p.index}/${p.total})`;
  else if(running)$('#export-progress').textContent=`后台显影 ${running.batchFolderName} (${running.completedCount}/${running.total})`;
  else if(batches[0])$('#export-progress').textContent=`最近：${batches[0].batchFolderName}（${batchStateLabel(batches[0])}）`;
  else $('#export-progress').textContent='等待提交任务';
 }

 return;
 }
 // 「输出结果」主列表
 const authorizedDevices=(value.devices||[]).filter(x=>!x.revoked);
 $('#batches-list')?.classList.toggle('spacious',batches.length>0&&batches.length<=4&&window.innerHeight>=640);
 updateBlock('#batches-list',{batches:batches.map(({transfers,...row})=>row),deviceCount:authorizedDevices.length},()=>batches.length?batches.map(b=>{
  const row=element('div',null,'row'+(b.state==='failed'||(b.sourceType==='desktop'&&b.failedCount>0)?' error':'')),detail=element('div',null,'grow');
  const sec=b.elapsedMs?` · ${(b.elapsedMs/1000).toFixed(1)} 秒`:'';
  const cur=['running','rendering'].includes(b.state)&&b.currentFileName?` · 正在处理：${b.currentFileName}`:'';
  const active=liveBatchStates.has(b.state),start=Number(b.startedAt||b.created);
  const title=element('b',b.batchFolderName);
  if(b.sourceType!=='android'){
   const engBadge=element('span',b.renderEngine==='z30'?'即刻':'官方','engine-badge'+(b.renderEngine==='z30'?' is-instant':''));
   title.prepend(engBadge);
  }
  if(b.sourceType==='android'&&b.sourceLabel)title.append(document.createTextNode(' · '),element('strong',b.sourceLabel,'source-entry-badge'));
  title.append(document.createTextNode(' · '+(b.np3Name||'NP3')+' · '+b.completedCount+'/'+b.total+' 张'+sec));
  if(active){
   const dot=element('span',null,'batch-live-dot');
   dot.setAttribute('role','img');dot.setAttribute('aria-label','进行中');row.append(dot);
  }
  const folder=b.pcFolder?'输出目录：'+b.pcFolder:b.cacheFolder?'仅发手机（本机中转缓存）':'尚未写入';
  const summary=element('small',null,'batch-summary');
  summary.append(element('span',(formatNames[b.formats]||b.formats||'待接收')+cur+' · '+folder,'batch-summary-route'));
  if(timedBatchStates.has(b.state)&&start>0){
   const clock=element('span',null,'batch-live-elapsed');
   clock.dataset.batchStart=start;
   summary.append(clock);
  }
  if(b.error)summary.append(element('span','错误：'+b.error,'batch-summary-error'));
  if(b.sourceType==='desktop'&&b.failedCount>0)summary.append(element('span','失败 '+b.failedCount+' 张，已成功 '+(b.completedCount||0)+' 张（不自动重试）','batch-summary-error'));
  detail.append(title,summary);
  if(b.sourceType==='android')detail.append(element('small','已上传 '+(b.uploadedCount||0)+'/'+b.total+' · 已显影 '+b.completedCount+'/'+b.total+' · 已回传 '+(b.returnedCount||0)+'/'+b.total+' 张'));
  const badge=element('span',batchStateText(b),'badge'+(b.state==='completed'&&!b.failedCount?' good':''));
  if(b.phoneTotalCount){
   const ackStateText=b.phoneAcked?'已校验收到 (ACK)':(b.state==='delivering'?`手机读取中 · ${b.phoneAckedCount||0}/${b.phoneTotalCount} 件`:`已生成 · 待手机取件 · ${b.phoneAckedCount||0}/${b.phoneTotalCount} 件`);
   detail.append(element('small',ackStateText,'phone-ack-state'));
  }
  row.append(detail);
  if(!active)row.append(badge);
  row.append(action('⚙ 详情/设置',()=>showBatchDetails(b),b.id+'-detail'));
  if(b.sourceType==='android'&&b.abandonable&&flow.abandonPhoneBatch){
   const label=b.state==='waiting'?'结束接收':b.state==='receiving'?'放弃':'取消';
   const abandon=action(label,async()=>{
    if(!await ask(label+'手机批次？','将停止此批次的后续接收和显影，清理未完成的接收暂存。已生成的成品会保留。','确认'+label))return;
    await flow.abandonPhoneBatch({batchId:b.id,deviceId:b.deviceId,entry:b.sourceEntry||null});
    render(await flow.state());
   },b.id+'-abandon');
   abandon.classList.add('danger');row.append(abandon);
  }
  if((b.pcFolder||b.cacheFolder)&&flow.openBatch)row.append(action(b.pcFolder?'打开文件夹 ↗':'查看缓存 ↗',()=>flow.openBatch(b.id),b.id+'-open'));
  if(b.results?.length&&flow.sendExport){
   row.append(action('发到手机',async()=>{
    const devId=$('#output-device')?.value||authorizedDevices[0]?.id;
    if(!devId)throw Error('请先在“设备与队列”配对手机');
    for(const resItem of b.results)await flow.sendExport(resItem.id,devId);
    toast(`已将本批 ${b.results.length} 张结果推送到手机接收队列`);
   },b.id+'-send'));
  }
  if(b.sourceType!=='android'&&active&&flow.cancelExport){
   row.append(action('取消',async()=>{
    if(!await ask('取消电脑批次？','已生成的成品会保留。','确认取消'))return;
    await flow.cancelExport(b.id);
    render(await flow.state());
   },b.id+'-cancel'));
  }
  if(b.phonePending&&flow.cancelPhoneSend){
   const cancelSend=action('取消发送',async()=>{
    if(!await ask('取消发送到手机？','取消后手机端将不再拉取未收到文件；已保存到电脑的成品文件夹与原片均保留。','确认取消发送'))return;
    await flow.cancelPhoneSend(b.id);
    toast('已取消向手机发送未收到文件');
    render(await flow.state());
   },b.id+'-cancelsend');
   row.append(cancelSend);
  }
  if(!active&&(b.state!=='waiting'||!b.phonePending)&&flow.deleteBatch){
   row.append(action('删记录',async()=>{
    await flow.deleteBatch(b.id,false);
    render(await flow.state());
   },b.id+'-delrec'));
   const delFiles=action('删记录与文件',async()=>{
    if(!await ask('删除整个输出文件夹？',`将删除记录与文件夹 ${b.folder||'（尚无输出文件）'}（不会动原始 RAW）。`,'永久删除'))return;
    await flow.deleteBatch(b.id,true);
    toast('已删除输出批次及文件');
    render(await flow.state());
   },b.id+'-delfile');
   delFiles.classList.add('danger');
   row.append(delFiles);
  }
  return row;
 }):[empty('还没有显影输出记录。在工作台选择照片与滤镜后，可随时提交多个批次并发/排队处理。')]);
 updateBatchElapsed();
}

let rawTileGeneration=0,rawTileMode=null,rawTileFiles=new Map();
function renderRawTiles(raw){
 const host=$('#raws'),key=JSON.stringify([directRawManage,raw.map(item=>item.id)]);
 rawTileFiles=new Map(raw.map(file=>[file.id,file]));
 if(rendered.get('#raws')===key){
  for(const tile of host.children){
   const file=rawTileFiles.get(tile.dataset.id);
   if(file)updateRawFilterBadge(tile,file);
  }
  return;
 }
 rendered.set('#raws',key);
 const generation=++rawTileGeneration;
 if(!raw.length){rawThumbObserver?.disconnect();host.replaceChildren(empty('还没有 RAW 照片。请拖入原片、点击“导入文件夹”或“＋ 导入 RAW”。'));return;}
 if(rawTileMode!==directRawManage){rawThumbObserver?.disconnect();host.replaceChildren();}
 rawTileMode=directRawManage;
 const desired=new Set(raw.map(item=>item.id)),old=new Map();
 for(const child of [...host.children]){
  if(!desired.has(child.dataset.id)){rawThumbObserver?.unobserve(child);child.remove();}
  else old.set(child.dataset.id,child);
 }
 let index=0;
 function frame(){
  if(generation!==rawTileGeneration)return;
  const end=Math.min(raw.length,index+24);
  while(index<end){
   const item=raw[index],tile=old.get(item.id)||rawTile(item);
   updateRawFilterBadge(tile,rawTileFiles.get(item.id)||item);
   if(host.children[index]!==tile)host.insertBefore(tile,host.children[index]||null);
   index++;
  }
  syncPager();
  if(index<raw.length)requestAnimationFrame(frame);
 }
 frame();
}

function syncDeviceDiagnostics(){
 if(!state)return;
 const now=Date.now(),devices=new Map(state.devices.map(device=>[device.id,device]));
 for(const label of document.querySelectorAll('.device-last-seen')){
  const device=devices.get(label.dataset.deviceId);
  label.textContent='最近在线 · '+(device?.lastSeenAt?new Date(device.lastSeenAt).toLocaleString():'尚未通信');
 }
 for(const warning of document.querySelectorAll('.device-poll-warning')){
  const device=devices.get(warning.dataset.deviceId);
  const pending=(state.jobs||[]).some(job=>job.deviceId===device?.id&&['ready','delivering'].includes(job.state)
   &&job.totalPhoneArtifacts>job.acknowledgedCount&&now-Math.max(Date.parse(device.lastJobPollAt)||0,Date.parse(job.readyAt)||job.created||now)>15000);
  warning.hidden=!pending;
  if(pending)warning.textContent='待手机取件已超过 15 秒。请打开手机端 Nikon Flow，确认保持同一局域网并刷新协作队列。';
 }
}

let visiblePanelFrame=0;
function queueVisiblePanel(){
 if(visiblePanelFrame)return;
 visiblePanelFrame=requestAnimationFrame(()=>{
  visiblePanelFrame=0;
  if(!state)return;
  if(panel==='work')renderRawTiles(rawList());
  else if(panel==='filters')filters();
  else if(panel==='files')files();
  else if(panel==='outputs')renderBatches(state,true);
  else if(panel==='settings')logs();
  else if(panel==='devices'){
   pending();
   const devices=state.devices;
   updateBlock('#devices',{devices:devices.map(({lastSeenAt,lastJobPollAt,...device})=>device),phonePcOutputDir:state.settings?.phonePcOutputDir},
    ()=>devices.length?devices.map(buildDeviceCard):[empty('尚未配对设备。在手机上扫码或输入配对码即可快速配对。')]);
   syncDeviceDiagnostics();
   jobs();
  }
 });
}

function render(value){
 requestAnimationFrame(updateScrollJump);
 const prior=new Map((state?.files||[]).filter(x=>x.kind==='filter').map(x=>[x.id,x.sha256]));
 for(const x of value.files)if(prior.has(x.id)&&prior.get(x.id)!==x.sha256){
  for(const key of effectCache.keys())if(key.split(':')[1]===x.id)effectCache.delete(key);
  z30CatalogKey='';
  if(recipeId===x.id){previewSequence++;resetCompareControl();previewEmpty('云创配方已更新','请重新预览');}
 }
 state=value;
 if(value.settings)$('#auto-launch').checked=!!value.settings.autoLaunch;
 if(value.settings){outputFolder=value.settings.lastOutputDir||value.settings.defaultPcOutputDir||value.settings.workspaceDir||'';$('#output-folder').textContent=outputFolder||'尚未选择';}
 const sdk=value.sdk,online=!!value.network.listening,authorized=value.devices.filter(x=>!x.revoked).length;
 $('#network-short').textContent=online?'已监听 · 端口 '+value.network.port:'服务不可用，请检查日志';
 $('#network-dot').classList.toggle('good',online);
 if($('#connection-summary'))$('#connection-summary').textContent=(online?'HTTPS 已启动':'局域网服务不可用')+' · '+authorized+' 台已授权设备';
 $('#sdk-chip').textContent=sdk.busy?'SDK 处理中':sdk.localRawReady?'RAW 验证通过':sdk.autoReady?'官方 SDK 已就绪':'SDK 待选择';
 $('#sdk-chip').classList.toggle('good',!!(sdk.localRawReady||sdk.autoReady));
 $('#sdk-notice').hidden=!(sdk.status==='failed'||(!sdk.localRawReady&&!sdk.autoReady));
 if(sdk.status==='failed'){
  $('#sdk-notice').textContent=sdk.message;
 }else if(!sdk.localRawReady&&!sdk.autoReady){
  const btn=element('button','导入 SDK 文件夹','sdk-missing-btn');
  btn.type='button';
  btn.onclick=()=>navigate('settings');
  $('#sdk-notice').replaceChildren(document.createTextNode('当前未配置官方 Nikon SDK（开源纯净版需手动导入）。可导入 SDK 启用 14/16-bit 精渲，或切至左下角「即刻」配合同源 .cube 预览与导出。'),btn);
 }else{
  $('#sdk-notice').textContent='';
 }
 $('#sdk-status').textContent=sdk.message;
 if($('#sdk-dir-hint')){
  $('#sdk-dir-hint').textContent=sdk.bundledRuntime
   ?'软件已内置随包 SDK，默认自动调用并校验完整性；仅在需要更新或替换官方 SDK 版本时，选择新的 SDK 文件夹即可。'
   :'当前为纯净版（未内置商业 SDK）：请选择本机官方 Nikon Image SDK 文件夹（含 Bin/x64/Release 与 Profiles）即可启用官方精渲。';
 }
 $('#sdk').disabled=!!sdk.busy;
 $('#raw-capability').textContent=sdk.busy?'正在初始化官方 SDK…':sdk.localRawReady?'官方 SDK 已就绪':sdk.autoReady?(sdk.bundledRuntime?'随包 SDK 默认就绪（首次显影自动调用）':'官方 SDK 目录已就绪'):'请先在设置中选择 SDK 文件夹';
 if($('#np3lut-load-library')){
  const np3Count=(value.files||[]).filter(x=>x.kind==='filter'&&x.presetType!=='cube'&&/\.np3$/i.test(x.name||'')).length;
  $('#np3lut-load-library').textContent=np3Count?`载入滤镜库 ${np3Count} 款 .NP3`:'载入滤镜库 .NP3';
 }
 if($('#bridge-capability'))$('#bridge-capability').textContent=value.network.renderReady?'HTTPS/UDP 发现、原片分块上传、官方 SDK 显影与逐件返图 ACK 均已就绪，手机可直接提交显影任务。':sdk.autoReady?'配对与分块上传已就绪；选定 RAW 与配方后即可预览并开放手机显影任务。':'配对、授权与分块上传已就绪；请先在「日志与设置」选择 SDK 文件夹。';

 if($('#allow-passwordless-pair'))$('#allow-passwordless-pair').checked=value.settings?.allowPasswordlessPairing===true;
 if($('#auto-approve')){
  const auto=value.settings?.autoApprovePairing!==false;
  $('#auto-approve').checked=auto;
  if($('#pairing-mode-badge'))$('#pairing-mode-badge').textContent=auto?'输入配对码自动配对':'首次连接需审批';
 }
 updateSdkConcurrency(sdk,value.settings?.sdkConcurrencyMode);
 updateBenchmark(value);
 if($('#fast-lut'))$('#fast-lut').checked=Boolean(value.settings?.useFastLut);
 const nextRenderEngine=value.settings?.renderEngine==='z30'?'z30':'official';
 const nextCam2nx=value.settings?.z30Cam2nx!==false;
 if($('#render-engine'))$('#render-engine').value=nextRenderEngine;
 if($('#z30-cam2nx'))$('#z30-cam2nx').checked=nextCam2nx;
 if($('#z30-sdk-status')){
  const zs=value.z30Sdk;
  $('#z30-sdk-status').textContent=zs?.available?(zs.message||'Z30 渲染 SDK 已就绪（MIT-NC 非商用许可）'):(zs?.message||'Z30 渲染 SDK 未检测到独立运行包');
 }
 if(lastSettingsRenderEngine===null||lastSettingsRenderEngine!==nextRenderEngine){
  lastSettingsRenderEngine=nextRenderEngine;
  previewEngineChoice=nextRenderEngine;
  if($('#preview-engine-select'))$('#preview-engine-select').value=previewEngineChoice;
  syncPreviewEngineSwitch();
  historyKey='';
 }
 const nextLutSig=value.z30Sdk?`${value.z30Sdk.sdkLutBuiltIn||0}:${value.z30Sdk.sdkLutUser||0}:${value.z30Sdk.sdkLutRevision||0}`:'';
 if(lastSdkLutSignature&&nextLutSig&&lastSdkLutSignature!==nextLutSig){
  effectCache.clear();
  rendered.delete('#filters');
 }
 lastSdkLutSignature=nextLutSig;
 if(lastSettingsZ30Cam2nx!==null&&lastSettingsZ30Cam2nx!==nextCam2nx){
  effectCache.clear();
  rendered.delete('#filters');
 }
 lastSettingsZ30Cam2nx=nextCam2nx;
 if($('#auto-new-backup'))$('#auto-new-backup').checked=value.settings?.autoStartNewBackupFolder!==false;
 if($('#live-gap-minutes')&&document.activeElement!==$('#live-gap-minutes'))$('#live-gap-minutes').value=String(value.settings?.liveShootGapMinutes||30);
 if($('#filter-sync-mode')&&value.settings?.filterSyncMode)$('#filter-sync-mode').value=value.settings.filterSyncMode;
 if($('#phone-output-path')){
  const p=value.settings?.phonePcOutputDir;
  $('#phone-output-path').textContent=p||'未指定（默认存于应用旁 phone-backups）';
 }
 if($('#workspace-dir-path')){
  const ws=value.settings?.workspaceDir||value.settings?.defaultPcOutputDir;
  $('#workspace-dir-path').textContent=ws||'尚未设置（点击右侧选择本地普通目录作为默认工作目录）';
 }
 const activeDevices=value.devices.filter(x=>!x.revoked);
 const outDev=$('#output-device'),prevDev=outDev.value;
 options('#output-device',[], '请选择手机');
 for(const d of activeDevices){const op=element('option',d.name);op.value=d.id;$('#output-device').append(op);}
 outDev.value=activeDevices.some(x=>x.id===prevDev)?prevDev:'';
 if($('#filter-sync-device')){
  const sd=$('#filter-sync-device'),prevSync=sd.value;
  options('#filter-sync-device',[], '请选择已授权手机');
  for(const d of activeDevices){const op=element('option',d.name);op.value=d.id;sd.append(op);}
  sd.value=activeDevices.some(x=>x.id===prevSync)?prevSync:(activeDevices[0]?.id||'');
 }
 if($('#filter-sync-status')&&Array.isArray(value.lastFilterSync)&&value.lastFilterSync.length){
  const latestSync=value.lastFilterSync.at(-1);
  $('#filter-sync-status').textContent=`最近同步 (${latestSync.mode})：电脑 ${latestSync.pcTotal??0} 套 · 已推送 ${latestSync.pushedCount??latestSync.pushToPhoneCount??0} 套 · 待手机拉取/差异 ${latestSync.phoneOnlyCount??0} 套`;
 }

 renderBatches(value);
 $('#version').textContent=value.version;

 const raw=rawList();
 $('#raw-count').textContent=raw.length;
 const currentRawIds=new Set(raw.map(x=>x.id));
 for(const key of effectCache.keys())if(!currentRawIds.has(key.split(':')[0]))effectCache.delete(key);
 for(const key of effectBaseCache.keys())if(!currentRawIds.has(key))effectBaseCache.delete(key);
 let addedRawId=null;
 if(knownRawIds!==null){const added=raw.find(x=>!knownRawIds.has(x.id)&&(x.origin!=='phone'||!selected));if(added)addedRawId=added.id;}
 knownRawIds=currentRawIds;
 if(selected&&!value.files.some(x=>x.id===selected)){
  selected=null;
  ++previewSequence;
  previewEmpty('已清空或已移除工作台照片','重新导入或选择一张 RAW 继续。');
  $('#dropzone').setAttribute('aria-busy','false');
  $('#preview-source').textContent='尚未选择样片';
  $('#photo-name').textContent='尚未选择原片';
 }
 refreshHistogram(selected,true);
 if(recipeId&&!value.files.some(x=>x.id===recipeId)){recipeId='';manualRecipeOverride=false;}
 if(!manualRecipeOverride)recipeId=raw.find(file=>file.id===selected)?.appliedFilter?.np3Id||'';
 for(const id of manualRawFilterLabels.keys())if(!currentRawIds.has(id))manualRawFilterLabels.delete(id);

 const recipes=value.files.filter(x=>x.kind==='filter');
 $('#filter-nav-count').textContent=recipes.length;
 const usable=recipes.filter(x=>x.supported),cubeCount=usable.filter(x=>x.presetType==='cube').length,curves=usable.filter(x=>x.hasUdc).length,stats=value.cloudStats||{};
 const note=$('#filter-compat-note');
 note.title=note.textContent='共 '+usable.length+' 套可用 · 云创档案 '+(stats.total||0)+' 项 · '+(usable.length-curves-cubeCount)+' 纯 SDK / '+curves+' SDK+曲线 / '+cubeCount+' 3D LUT · '+(stats.missing||0)+' 项仅资料 · '+(stats.incompatible||0)+' 项不兼容';
 const recipeKey=JSON.stringify({recipes,tagConfig:value.tagConfig||null});
 if(rendered.get('recipes')!==recipeKey){
  options('#recipe',[], '请选择 NP3 / LUT 滤镜');
  for(const file of recipes){const op=element('option',file.cloudId?file.displayName:file.name);op.value=file.id;$('#recipe').append(op);}
  categories();
  rendered.set('recipes',recipeKey);
 }
 $('#device-count').textContent=authorized+' 台已授权';
 queueVisiblePanel();
 const cache=value.cache||[],bytes=cache.reduce((sum,x)=>sum+(Number(x.bytes)||0),0);
 $('#cache-summary').textContent=formatBytes(bytes)+' · '+cache.length+' 个记录';
 if(value.renderCache&&$('#render-cache-badge')){
  const rc=value.renderCache;
  $('#render-cache-badge').textContent=formatBytes(rc.totalBytes||0);
  $('#render-cache-path').textContent=rc.dir||'';
  $('#render-cache-detail').textContent=`共 ${rc.entryCount||0} 组显影（全分辨率 RGB16：${formatBytes(rc.rgb16Bytes||0)} · 预览 JPEG 编码：${formatBytes(rc.encodedBytes||0)}）`;
  if($('#cache-high-mib')&&document.activeElement!==$('#cache-high-mib'))$('#cache-high-mib').value=String(rc.highWaterMiB||2048);
  if($('#cache-low-mib')&&document.activeElement!==$('#cache-low-mib'))$('#cache-low-mib').value=String(rc.lowWaterMiB||1536);
 }
 $('#log-error').hidden=!value.logError;
 $('#log-error').textContent=value.logError||'';
 $('#new-pair').disabled=!online;
 $('#copy-code').disabled=!online||!pairValue||pairValue.expires<=Date.now();
 syncSelection();
 if(lockedManualOverride&&!state?.files.some(x=>x.kind==='filter'&&x.id===lockedManualOverride.np3Id))lockedManualOverride=null;
 const selectedRaw=raw.find(file=>file.id===selected);
 const applied=selectedRaw?.recipeLocked?(selectedRaw.lockedFilter||selectedRaw.appliedFilter):selectedRaw?.appliedFilter;
 const engine=currentPreviewEngine();
 if(applied&&(selectedRaw?.recipeLocked||!manualRecipeOverride)&&!activeLockedManualId(selected)&&!sdkPreviewActive&&sdkPreviewState?.rawId!==selected&&lastAppliedPreview!==appliedPreviewKey(selected,applied)){
  if(engine==='z30'&&flow.z30Preview){
   run(()=>z30PreviewFor(selected,applied.np3Id||'',applied,true));
  }else if(engine==='official'&&flow.sdkPreview&&(applied.hasJpgArtifact||sdkAvailableForUser())){
   run(()=>officialPreviewFor(selected,applied,true));
  }
 }
 if(addedRawId&&!importing)setTimeout(()=>{if(state?.files.some(x=>x.id===addedRawId))preview(addedRawId);},0);
}

function expiry(){
 if(!pairValue)return;
 const seconds=Math.max(0,Math.ceil((pairValue.expires-Date.now())/1000));
 if(seconds>1){
  $('#pair-expiry').textContent='有效期剩余 '+seconds+' 秒（到期自动刷新）';
  return;
 }
 if(state?.network?.listening){
  $('#pair-expiry').textContent='正在自动刷新配对码…';
  if(!pairRequest&&Date.now()-lastAutoPairAt>=3000){
   lastAutoPairAt=Date.now();
   pair({forceRotate:true,host:$('#pair-host')?.value||undefined}).catch(()=>{});
  }
  return;
 }
 $('#pair-expiry').textContent='服务未启动，恢复后将自动生成配对码';
 $('#copy-code').disabled=true;
}

async function pair(opts){
 if(pairRequest)return pairRequest;
 pairRequest=(async()=>{
  $('#qr-placeholder').textContent='正在获取配对信息…';
  try{
   pairValue=await flow.pair(opts);
   $('#pair-code').textContent=pairValue.code.slice(0,3)+' '+pairValue.code.slice(3);
   $('#qr').src=pairValue.qr;$('#qr').hidden=false;$('#qr-placeholder').hidden=true;
   if($('#pair-host-wrap')&&$('#pair-host')){
    const ifaces=Array.isArray(pairValue.interfaces)?pairValue.interfaces:[];
    $('#pair-host-wrap').hidden=!ifaces.length;
    if(ifaces.length){
     const prev=pairValue.selectedHost||$('#pair-host').value;
     $('#pair-host').replaceChildren(...ifaces.map(item=>{const op=element('option',item.label);op.value=item.address;return op;}));
     if(ifaces.some(x=>x.address===prev))$('#pair-host').value=prev;
    }
   }
   $('#addresses').textContent=pairValue.addresses.join(' / ')||'未发现局域网地址';
   if($('#discovery-hint'))$('#discovery-hint').textContent=pairValue.discovery?`同局域网自动发现已开启（UDP ${pairValue.discoveryPort||49271} · 已过滤虚拟网卡）`:'自动发现未开启，请使用扫码或手动输入地址与配对码';
   $('#fingerprint').textContent=pairValue.fingerprint||'服务未启动';
   $('#copy-code').disabled=false;
   expiry();
  }catch(error){
   pairValue=null;$('#qr').hidden=true;$('#qr').removeAttribute('src');$('#qr-placeholder').hidden=false;$('#qr-placeholder').textContent='配对信息不可用，请检查服务后刷新';
   $('#pair-code').textContent='••• •••';$('#pair-expiry').textContent='获取失败';$('#addresses').textContent='';
   if($('#discovery-hint'))$('#discovery-hint').textContent='';$('#fingerprint').textContent='尚未获取';$('#copy-code').disabled=true;
   throw error;
  }
 })();
 try{return await pairRequest;}finally{pairRequest=null;}
}

function importResults(rows){
 const counts={imported:0,duplicate:0,failed:0};
 for(const row of rows)if(row.status in counts)counts[row.status]++;
 $('#import-summary').textContent='新增 '+counts.imported+' · 重复 '+counts.duplicate+' · 失败 '+counts.failed;
 $('#import-results').replaceChildren(...rows.map(row=>{
  const node=element('div',row.name,'import-item '+row.status);
  node.append(element('small',({imported:'已导入受管副本',duplicate:'文件已存在，跳过',failed:'导入失败'}[row.status]||row.status)+(row.error?'：'+row.error:'')));
  return node;
 }));
 $('#import-status').hidden=false;
 clearTimeout(window.importStatusTimer);
 if(counts.failed===0)window.importStatusTimer=setTimeout(()=>{$('#import-status').hidden=true;},2600);
 toast(rows.length?'导入完成：'+counts.imported+' 个新文件'+(counts.duplicate?'，跳过 '+counts.duplicate+' 个重复':'')+(counts.failed?'，'+counts.failed+' 个失败':''):'未选择文件');
}

async function doImport(invoke){
 if(importing){toast('正在导入，请等待这批文件完成');return;}
 let previewId;
 importing=true;
 $('#import').disabled=true;
 $('#import').textContent='正在校验并导入…';
 $('#import').setAttribute('aria-busy','true');
 document.querySelectorAll('[data-import],#import-folder,#import-filter-folder,#import-bundled-filters').forEach(x=>x.disabled=true);
 try{
  const rows=await invoke();
  if(rows?.length){
   importResults(rows);
   const nextState=await flow.state();
   render(nextState);
   const rawMap=new Map(nextState.files.filter(f=>f.kind==='raw').map(f=>[f.id,f]));
   const hit=rows.find(x=>x.status==='imported'&&rawMap.has(x.id))||rows.find(x=>rawMap.has(x.id));
   previewId=hit?.id;
  }
 }catch(error){toast(errorText(error));}
 finally{
  importing=false;
  $('#import').disabled=false;
  $('#import').textContent='＋ 导入文件';
  $('#import').removeAttribute('aria-busy');
  document.querySelectorAll('[data-import],#import-folder,#import-filter-folder,#import-bundled-filters').forEach(x=>x.disabled=false);
 }
 // 文件入库与官方显影各自结束，预览阶段仍可继续导入。
 if(previewId)void run(()=>preview(previewId));
}

async function importFiles(files){
 return doImport(()=>files?flow.drop(files):flow.choose());
}

function openRawManageDialog(){
 const dlg=$('#raw-manage-dialog');
 if(!dlg)return;
 const renderList=()=>{
  const raws=rawList();
  const checked=new Set();
  const list=$('#raw-manage-list');
  if(!raws.length){list.replaceChildren(empty('当前没有已导入的 RAW 照片'));return;}
  list.replaceChildren(...raws.map(item=>{
   const row=element('div',null,'dialog-row');
   const cb=document.createElement('input');
   cb.type='checkbox';
   cb.dataset.rawId=item.id;
   cb.onchange=()=>{if(cb.checked)checked.add(item.id);else checked.delete(item.id);};
   const name=element('span',`${item.name} (${formatBytes(item.bytes)})`);
   const rm=action('移除',async()=>{
    await flow.removeRaws?.([item.id]);
    render(await flow.state());
    renderList();
   });
   rm.classList.add('danger');
   row.append(cb,name,rm);
   return row;
  }));
 };
 renderList();
 $('#raw-manage-remove-selected').onclick=()=>run(async()=>{
  const ids=[...$('#raw-manage-list').querySelectorAll('input[type=checkbox]:checked')].map(x=>x.dataset.rawId).filter(Boolean);
  if(!ids.length)throw Error('请先勾选要移除的照片');
  await flow.removeRaws?.(ids);
  render(await flow.state());
  renderList();
  toast(`已移除 ${ids.length} 张 RAW 受管副本`);
 });
 $('#raw-manage-clear-all').onclick=()=>run(async()=>{
  if(!await ask('一键清空全部已导入 RAW？','将从工作台移除全部已导入 RAW 副本（绝不会删除原始照片）。','一键清空'))return;
  await flow.clearRaws?.();
  selected=null;
  render(await flow.state());
  dlg.close();
  toast('已清空全部工作台 RAW');
 });
 $('#close-raw-manage').onclick=()=>dlg.close();
 $('#raw-manage-done').onclick=()=>dlg.close();
 dlg.showModal();
}

let theme='system';
try{theme=localStorage.getItem('nikonflow.theme')||'system';}catch(_){}
const dark=matchMedia('(prefers-color-scheme: dark)');
function applyTheme(){
 if(!['system','dark','light'].includes(theme))theme='system';
 document.documentElement.dataset.theme=theme==='system'?(dark.matches?'dark':'light'):theme;
 $('#theme').value=theme;
 flow.setTheme(theme).catch(error=>toast(errorText(error)));
}
$('#theme').onchange=()=>{
 theme=$('#theme').value;
 try{localStorage.setItem('nikonflow.theme',theme);}catch(_){}
 applyTheme();
};
dark.addEventListener('change',applyTheme);
applyTheme();

document.querySelectorAll('[data-nav],[data-go]').forEach(button=>button.onclick=()=>navigate(button.dataset.nav||button.dataset.go));
if($('#back-to-work'))$('#back-to-work').onclick=()=>navigate('work');
if($('#prev-raw'))$('#prev-raw').onclick=()=>stepRaw(-1);
if($('#next-raw'))$('#next-raw').onclick=()=>stepRaw(1);
window.addEventListener('keydown',event=>{
 if(document.querySelector('dialog[open]'))return;
 const inField=['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName);
 if((event.ctrlKey||event.metaKey)&&!event.shiftKey&&!event.altKey){
  const k=event.key.toLowerCase();
  if(k==='o'){event.preventDefault();importFiles();return;}
  if(k==='f'){
   event.preventDefault();
   if(panel!=='filters')navigate('filters');
   setTimeout(()=>$('#search')?.focus(),0);
   return;
  }
  if(k==='enter'&&panel==='work'){
   event.preventDefault();
   if(!$('#export').disabled)$('#export').click();
   else if(!$('#sdk-preview').disabled)$('#sdk-preview').click();
   return;
  }
 }
 if(inField)return;
 if(event.key==='Escape'){
  const more=$('#filter-more-menu');
  if(more?.open)more.open=false;
  return;
 }
 if(panel!=='work')return;
 if(event.key==='ArrowLeft')stepRaw(-1);
 else if(event.key==='ArrowRight')stepRaw(1);
 else if(event.key==='\\'){
  if(!$('#compare-split-toggle')?.hidden&&!$('#compare-split-toggle')?.disabled){event.preventDefault();$('#compare-split-toggle').click();}
 }else if((event.key==='1'||event.key==='2')&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
  const sel=$('#preview-engine-select');
  const next=event.key==='1'?'official':'z30';
  if(sel&&sel.value!==next){sel.value=next;sel.dispatchEvent(new Event('change'));}
 }
});

let photoViewerSequence=0,photoViewerRawId=null,photoViewerFilterId='',photoViewerScale=1,photoViewerX=0,photoViewerY=0,photoViewerPan=null,rememberedPhotoViewerZoom=2;
function filterDisplayLabel(file){
 return file?.cloudId?[file.displayName,file.creator].filter(Boolean).join(' · '):(file?.name||'');
}
function isInsideContainedImage(img,clientX,clientY){
 if(!img||!img.naturalWidth||!img.naturalHeight)return false;
 const rect=img.getBoundingClientRect();
 if(rect.width<=0||rect.height<=0)return false;
 const natRatio=img.naturalWidth/img.naturalHeight;
 const boxRatio=rect.width/rect.height;
 let drawW=rect.width,drawH=rect.height;
 if(boxRatio>natRatio)drawW=rect.height*natRatio;
 else drawH=rect.width/natRatio;
 const left=rect.left+(rect.width-drawW)/2;
 const top=rect.top+(rect.height-drawH)/2;
 return clientX>=left&&clientX<=left+drawW&&clientY>=top&&clientY<=top+drawH;
}
function paintPhotoViewerZoom(){
 const stage=$('#photo-viewer-stage'),button=$('#photo-viewer-zoom');
 if(!stage)return;
 const bounds=stage.getBoundingClientRect();
 const limitX=bounds.width*(photoViewerScale-1)/2,limitY=bounds.height*(photoViewerScale-1)/2;
 photoViewerX=Math.max(-limitX,Math.min(limitX,photoViewerX));
 photoViewerY=Math.max(-limitY,Math.min(limitY,photoViewerY));
 stage.style.setProperty('--pv-zoom',photoViewerScale);
 stage.style.setProperty('--pv-x',photoViewerX+'px');
 stage.style.setProperty('--pv-y',photoViewerY+'px');
 stage.classList.toggle('zoomed',photoViewerScale>1);
 if(button&&!stage.classList.contains('pixel-view')){
  button.textContent=Math.round(photoViewerScale*100)+'%';
  button.setAttribute('aria-pressed',String(photoViewerScale>1));
 }
}
function resetPhotoViewerZoom(){
 const stage=$('#photo-viewer-stage'),button=$('#photo-viewer-zoom');
 photoViewerScale=1;photoViewerX=0;photoViewerY=0;photoViewerPan=null;
 stage.classList.remove('pixel-view','zoomed','panning');
 button.textContent='100%';
 button.setAttribute('aria-pressed','false');
 $('#photo-viewer-image').style.cursor='';
 paintPhotoViewerZoom();
}
function zoomPhotoViewerAt(next,event){
 const stage=$('#photo-viewer-stage');
 const bounds=stage.getBoundingClientRect();
 const x=event.clientX-bounds.left-bounds.width/2,y=event.clientY-bounds.top-bounds.height/2;
 photoViewerX=x-(x-photoViewerX)*next/photoViewerScale;
 photoViewerY=y-(y-photoViewerY)*next/photoViewerScale;
 photoViewerScale=next;
 paintPhotoViewerZoom();
}
function drawPhotoViewerHistogram(data){
 const box=$('#photo-viewer-histogram'),canvasEl=$('#photo-viewer-histogram-canvas');
 if(!box||!canvasEl)return;
 if(!data?.available){box.hidden=true;return;}
 box.hidden=false;
 drawHistogramOn(canvasEl,data);
}
function renderPhotoViewerFilterList(){
 const list=$('#photo-viewer-filter-list');
 if(!list)return;
 const keyword=String($('#photo-viewer-filter-search')?.value||'').trim().toLowerCase();
 const filters=(state?.files||[]).filter(x=>x.kind==='filter').filter(x=>{
  if(!keyword)return true;
  const hay=[filterDisplayLabel(x),x.name,x.displayName,x.creator,x.group,x.collection].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(keyword);
 });
 if(!filters.length){
  const empty=element('p','未找到匹配滤镜','muted');
  empty.style.cssText='font-size:12px;padding:12px 8px;margin:0;text-align:center';
  list.replaceChildren(empty);
  return;
 }
 list.replaceChildren(...filters.map(item=>{
  const btn=document.createElement('button');
  btn.type='button';
  btn.className='pv-filter-item'+(item.id===photoViewerFilterId?' active':'');
  btn.setAttribute('role','option');
  btn.setAttribute('aria-selected',String(item.id===photoViewerFilterId));
  btn.dataset.filterId=item.id;
  const title=document.createElement('span');
  title.textContent=filterDisplayLabel(item).replace(/\.np3$/i,'');
  const sub=document.createElement('small');
  sub.textContent=item.presetType==='cube'?'3D LUT (.cube)':'NP3'+(item.hasUdc?' · 含曲线':'');
  btn.append(title,sub);
  btn.onclick=event=>{
   event.stopPropagation();
   if(!photoViewerRawId)return;
   openFilterPhotoViewer(photoViewerRawId,item,null,{preserveZoom:true});
  };
  return btn;
 }));
}
function openPhotoViewer(){
 const photo=$('#photo'),viewer=$('#photo-viewer');
 if(photo.hidden||!photo.complete||!photo.naturalWidth||viewer.open)return;
 photoViewerSequence++;
 photoViewerRawId=null;photoViewerFilterId='';
 viewer.classList.remove('is-fullscreen-filter');
 if($('#photo-viewer-filters'))$('#photo-viewer-filters').hidden=true;
 if($('#photo-viewer-histogram'))$('#photo-viewer-histogram').hidden=true;
 $('#photo-viewer-title').textContent=$('#photo-name').textContent;
 $('#photo-viewer-size').textContent=photo.naturalWidth+' × '+photo.naturalHeight+' · 点击照片放大 / Ctrl+滚轮缩放 / 点击空白处或 Esc 返回';
 $('#photo-viewer-image').alt='放大的照片预览';
 $('#photo-viewer-image').src=photo.src;
 resetPhotoViewerZoom();
 viewer.showModal();
}
async function openFilterPhotoViewer(rawId,file,box,opts={}){
 if(!rawId||!file)return;
 const viewer=$('#photo-viewer'),img=$('#photo-viewer-image');
 const seq=++photoViewerSequence;
 const rawItem=state?.files.find(x=>x.id===rawId);
 const cam2nx=state?.settings?.z30Cam2nx!==false;
 const label=filterDisplayLabel(file);
 const wasOpen=viewer.open&&viewer.classList.contains('is-fullscreen-filter');
 photoViewerRawId=rawId;
 photoViewerFilterId=file.id;
 const cachedUrl=effectCache.get(effectCacheKey(rawId,file,cam2nx))?.url||box?.querySelector('img')?.getAttribute('src')||'';
 viewer.classList.add('is-fullscreen-filter');
 if($('#photo-viewer-filters'))$('#photo-viewer-filters').hidden=false;
 if(!opts.preserveZoom||!wasOpen)resetPhotoViewerZoom();
 renderPhotoViewerFilterList();
 if($('#photo-viewer-filter-list')){
  const activeBtn=$('#photo-viewer-filter-list').querySelector('.pv-filter-item.active');
  activeBtn?.scrollIntoView({block:'nearest'});
 }
 img.alt=label+' 渲染详情';
 if(cachedUrl)img.src=cachedUrl;else img.removeAttribute('src');
 if(!viewer.open)viewer.showModal();

 const setMeta=(title,parts)=>{
  $('#photo-viewer-title').textContent=title;
  $('#photo-viewer-size').textContent=parts.filter(Boolean).join(' · ');
 };
 const fallbackToRaw=async(title,reason)=>{
  setMeta(title,[rawItem?.name,reason,'点击空白处或 Esc 返回']);
  if(!flow.preview)return;
  try{
   const orig=await flow.preview(rawId);
   if(seq!==photoViewerSequence||!viewer.open)return;
   if(orig?.url)img.src=orig.url;
  }catch(_err){
   // 保留已有缩略图或提示文本，绝不回退触发官方 sdk-worker.exe
  }
 };

 if(file.presetType==='cube'||file.supported===false||!flow.z30Preview){
  const reason=file.presetType==='cube'?'3D LUT (.cube) 需官方 SDK 实显，当前仅显示原图':(file.supportReason||'Z30 暂不支持此配方，当前仅显示原图');
  drawPhotoViewerHistogram(null);
  await fallbackToRaw(label+' · 原图预览',reason);
  return;
 }

 setMeta(label+' · 即刻预览'+(file.hasUdc?' · 含曲线':''),[rawItem?.name,'正在渲染即刻预览大图…','点击空白处或 Esc 返回']);
 try{
  const res=await flow.z30Preview({rawId,np3Id:file.id,np3Sha256:file.sha256,maxEdge:1920,applyCam2nx:cam2nx});
  if(seq!==photoViewerSequence||!viewer.open||res?.skipped)return;
  if(!res?.url)throw Error('未生成预览图像');
  img.src=res.url;
  drawPhotoViewerHistogram(res.histogram||null);
  const dim=(res.width&&res.height)?(res.width+' × '+res.height):'';
  const timing=res.fromCache?'已命中缓存':(typeof res.elapsedMs==='number'?res.elapsedMs.toFixed(1)+' ms':'');
  const tierLabel=res.previewTier==='sdk-lut'?'即刻 '+(res.lutSize||65)+'³':'白盒 65³'+(res.hasCurve?' 含曲线':'');
  setMeta(res.source||(tierLabel+' · '+label),[rawItem?.name,dim,timing,'点击照片放大 / Ctrl+滚轮缩放','点击空白处或 Esc 返回']);
 }catch(err){
  if(seq!==photoViewerSequence||!viewer.open)return;
  drawPhotoViewerHistogram(null);
  await fallbackToRaw(label+' · 原图预览（Z30 暂不支持）',errorText(err));
 }
}
$('#photo').addEventListener('load',()=>{$('#enlarge-preview').hidden=$('#photo').hidden;});
const canvas=$('#dropzone');
let rememberedCanvasZoom=2;
let lastCanvasStep=-Infinity;
let canvasScale=1,canvasX=0,canvasY=0,canvasPan=null;
function paintCanvasZoom(){
 const bounds=canvas.getBoundingClientRect();
 const limitX=bounds.width*(canvasScale-1)/2,limitY=bounds.height*(canvasScale-1)/2;
 canvasX=Math.max(-limitX,Math.min(limitX,canvasX));
 canvasY=Math.max(-limitY,Math.min(limitY,canvasY));
 canvas.style.setProperty('--canvas-zoom',canvasScale);
 canvas.style.setProperty('--canvas-x',canvasX+'px');
 canvas.style.setProperty('--canvas-y',canvasY+'px');
 canvas.classList.toggle('zoomed',canvasScale>1);
 $('#zoom-reset').textContent=Math.round(canvasScale*100)+'%';
}
function resetCanvasZoom(){
 canvasScale=1;canvasX=0;canvasY=0;canvasPan=null;
 canvas.classList.remove('panning');
 paintCanvasZoom();
}
$('#zoom-reset').onclick=resetCanvasZoom;
for(const [id,delta] of [['canvas-prev',-1],['canvas-next',1]]){
 $('#'+id).onclick=event=>{event.stopPropagation();stepRaw(delta);};
}
function zoomCanvasAt(next,event){
 const bounds=canvas.getBoundingClientRect();
 const x=event.clientX-bounds.left-bounds.width/2,y=event.clientY-bounds.top-bounds.height/2;
 canvasX=x-(x-canvasX)*next/canvasScale;
 canvasY=y-(y-canvasY)*next/canvasScale;
 canvasScale=next;
 paintCanvasZoom();
}
canvas.addEventListener('wheel',event=>{
 if(!event.deltaY)return;
 if(!event.ctrlKey){
  event.preventDefault();
  const now=performance.now();
  if(now-lastCanvasStep>=160){lastCanvasStep=now;stepRaw(Math.sign(event.deltaY));}
  return;
 }
 if(!$('#photo').getAttribute('src'))return;
 event.preventDefault();
 const delta=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?canvas.clientHeight:1);
 const next=Math.min(8,Math.max(1,canvasScale*Math.exp(-delta/400)));
 if(next<=1.01){resetCanvasZoom();return;}
 rememberedCanvasZoom=next;
 zoomCanvasAt(next,event);
},{passive:false});
canvas.addEventListener('pointerdown',event=>{
 if(event.target.closest('#canvas-lock-dock'))return;
 if(event.button!==0||!$('#photo').getAttribute('src')||event.target.closest('button,#compare-divider,.canvas-compare-dock,#raw-histogram'))return;
 canvasPan={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};
 canvas.setPointerCapture(event.pointerId);
 event.preventDefault();
});
canvas.addEventListener('pointermove',event=>{
 if(canvasPan?.id!==event.pointerId)return;
 const dx=event.clientX-canvasPan.x,dy=event.clientY-canvasPan.y;
 if(!canvasPan.moved&&Math.hypot(dx,dy)<=4)return;
 canvasPan.moved=true;
 if(canvasScale<=1.01)return;
 canvas.classList.add('panning');
 canvasX+=dx;canvasY+=dy;
 canvasPan.x=event.clientX;canvasPan.y=event.clientY;paintCanvasZoom();
});
for(const type of ['pointerup','pointercancel','lostpointercapture']){
 canvas.addEventListener(type,event=>{
  if(canvasPan?.id!==event.pointerId)return;
  const click=type==='pointerup'&&!canvasPan.moved&&Math.hypot(event.clientX-canvasPan.x,event.clientY-canvasPan.y)<=4;
  canvasPan=null;canvas.classList.remove('panning');
  if(!click)return;
  if(canvasScale>1.01)resetCanvasZoom();
  else zoomCanvasAt(rememberedCanvasZoom,event);
 });
}
canvas.addEventListener('dragstart',event=>{if(event.target instanceof HTMLImageElement)event.preventDefault();});
$('#enlarge-preview').onclick=openPhotoViewer;
if($('#compare-original')){
 const btn=$('#compare-original');
 btn.addEventListener('pointerdown',event=>{if(event.button===0){event.preventDefault();event.stopPropagation();beginCompareHold(event.pointerId);}});
 btn.addEventListener('pointerup',endCompareHold);
 btn.addEventListener('pointercancel',endCompareHold);
 btn.addEventListener('lostpointercapture',endCompareHold);
 btn.addEventListener('blur',endCompareHold);
 btn.addEventListener('keydown',event=>{if((event.key===' '||event.key==='Enter')&&!event.repeat){event.preventDefault();event.stopPropagation();beginCompareHold(null);}});
 btn.addEventListener('keyup',event=>{if(event.key===' '||event.key==='Enter'){event.preventDefault();event.stopPropagation();endCompareHold();}});
 btn.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();});
}
if($('#compare-split-toggle')){
 $('#compare-split-toggle').addEventListener('pointerdown',event=>event.stopPropagation());
 $('#compare-split-toggle').addEventListener('keydown',event=>event.stopPropagation());
 $('#compare-split-toggle').onclick=event=>{event.stopPropagation();run(toggleSplitCompare,$('#compare-split-toggle'));};
}
if($('#compare-divider')&&$('#dropzone')){
 const dz=$('#dropzone'),div=$('#compare-divider');
 const updateFromClientX=clientX=>{
  const rect=dz.getBoundingClientRect();
  if(!rect.width)return;
  const pct=((clientX-rect.left)/rect.width)*100;
  if(splitDragRaf)cancelAnimationFrame(splitDragRaf);
  splitDragRaf=requestAnimationFrame(()=>{splitDragRaf=null;setSplitPct(pct);});
 };
 const startSplitDrag=event=>{
  if(!splitCompareActive||event.button!==0||event.target.closest('.canvas-compare-dock'))return;
  event.preventDefault();
  event.stopPropagation();
  splitDragging=true;
  dz.classList.add('split-dragging');
  try{div.setPointerCapture?.(event.pointerId);}catch(_){}
  updateFromClientX(event.clientX);
 };
 div.addEventListener('pointerdown',startSplitDrag);
 window.addEventListener('pointermove',event=>{if(splitDragging)updateFromClientX(event.clientX);});
 const stopSplitDrag=()=>{if(!splitDragging)return;splitDragging=false;dz.classList.remove('split-dragging');};
 window.addEventListener('pointerup',stopSplitDrag);
 window.addEventListener('pointercancel',stopSplitDrag);
 div.addEventListener('keydown',event=>{
  if(!splitCompareActive)return;
  if(event.key==='ArrowLeft'){event.preventDefault();event.stopPropagation();setSplitPct(splitComparePct-5);}
  else if(event.key==='ArrowRight'){event.preventDefault();event.stopPropagation();setSplitPct(splitComparePct+5);}
  else if(event.key===' '||event.key==='Enter'){event.stopPropagation();}
 });
}
window.addEventListener('blur',endCompareHold);
document.addEventListener('pointerdown',event=>{
 if(activeFilterDetailId&&!event.target.closest('#filter-detail-popover,.filter-details-trigger'))closeFilterDetailPopover();

});
$('main')?.addEventListener('scroll',()=>{
 closeFilterDetailPopover();
 const qb=$('.filter-quick-bar');
 if(qb)qb.classList.toggle('scrolled',$('main').scrollTop>8);
});
window.addEventListener('resize',()=>{
 closeFilterDetailPopover();
 const bList=$('#batches-list');
 if(bList)bList.classList.toggle('spacious',bList.children.length>0&&bList.children.length<=4&&window.innerHeight>=640&&!bList.querySelector('.empty'));
});
window.addEventListener('keydown',event=>{
 if(event.key==='Escape'){
  closeFilterDetailPopover();

 }
});
if($('#batch-float-card')&&$('#batch-float-popover')){
 const showPop=()=>{if($('#batch-float-popover').textContent)$('#batch-float-popover').hidden=false;};
 const hidePop=()=>{$('#batch-float-popover').hidden=true;};
 $('#batch-float-card').addEventListener('mouseenter',showPop);
 $('#batch-float-card').addEventListener('mouseleave',hidePop);
 $('#batch-float-card').addEventListener('focus',showPop);
 $('#batch-float-card').addEventListener('blur',hidePop);
}
if($('#open-donation')&&$('#donation-dialog')){
 const showQr=kind=>{
  const isWechat=kind!=='alipay';
  $('#donation-tab-wechat').classList.toggle('active',isWechat);
  $('#donation-tab-wechat').setAttribute('aria-selected',String(isWechat));
  $('#donation-tab-alipay').classList.toggle('active',!isWechat);
  $('#donation-tab-alipay').setAttribute('aria-selected',String(!isWechat));
  $('#donation-qr').src=isWechat?'../../assets/donation/donation_wechat.png':'../../assets/donation/donation_alipay.jpg';
  $('#donation-qr').alt=isWechat?'微信赞赏二维码':'支付宝赞赏二维码';
 };
 $('#open-donation').onclick=()=>{showQr('wechat');$('#donation-dialog').showModal();};
 $('#donation-tab-wechat').onclick=()=>showQr('wechat');
 $('#donation-tab-alipay').onclick=()=>showQr('alipay');
 $('#donation-close').onclick=()=>$('#donation-dialog').close();
}
$('#photo-viewer-zoom').onclick=()=>{
 const stage=$('#photo-viewer-stage'),button=$('#photo-viewer-zoom');
 if(photoViewerScale>1.01){resetPhotoViewerZoom();return;}
 const actual=stage.classList.toggle('pixel-view');
 button.textContent=actual?'适合窗口':'100%';
 button.setAttribute('aria-pressed',String(actual));
 if(actual){
  $('#photo-viewer-image').style.cursor='default';
  stage.scrollTo((stage.scrollWidth-stage.clientWidth)/2,(stage.scrollHeight-stage.clientHeight)/2);
 }
};
if($('#photo-viewer-filter-search')){
 $('#photo-viewer-filter-search').addEventListener('input',renderPhotoViewerFilterList);
 $('#photo-viewer-filter-search').addEventListener('click',event=>event.stopPropagation());
}
function cleanupPhotoViewer(){
 photoViewerSequence++;
 photoViewerRawId=null;photoViewerFilterId='';
 resetPhotoViewerZoom();
 const viewer=$('#photo-viewer'),img=$('#photo-viewer-image');
 viewer?.classList.remove('is-fullscreen-filter');
 if($('#photo-viewer-filters'))$('#photo-viewer-filters').hidden=true;
 if($('#photo-viewer-histogram'))$('#photo-viewer-histogram').hidden=true;
 img?.removeAttribute('src');
 if(img)img.style.cursor='';
}
function closePhotoViewer(){
 const viewer=$('#photo-viewer');
 cleanupPhotoViewer();
 if(viewer?.open)viewer.close();
}
if($('#photo-viewer-stage')){
 const pvStage=$('#photo-viewer-stage'),pvImg=$('#photo-viewer-image');
 pvStage.addEventListener('wheel',event=>{
  if(!event.deltaY||!$('#photo-viewer').open||!pvImg.getAttribute('src'))return;
  if(!event.ctrlKey)return;
  event.preventDefault();
  if(pvStage.classList.contains('pixel-view')){pvStage.classList.remove('pixel-view');}
  const delta=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?pvStage.clientHeight:1);
  const next=Math.min(8,Math.max(1,photoViewerScale*Math.exp(-delta/400)));
  if(next<=1.01){resetPhotoViewerZoom();return;}
  rememberedPhotoViewerZoom=next;
  zoomPhotoViewerAt(next,event);
 },{passive:false});
 pvStage.addEventListener('pointerdown',event=>{
  if(event.button!==0||!pvImg.getAttribute('src')||pvStage.classList.contains('pixel-view')||event.target.closest('button,.pv-histogram'))return;
  photoViewerPan={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};
  try{pvStage.setPointerCapture(event.pointerId);}catch(_){}
 });
 pvStage.addEventListener('pointermove',event=>{
  if(photoViewerPan?.id!==event.pointerId)return;
  const dx=event.clientX-photoViewerPan.x,dy=event.clientY-photoViewerPan.y;
  if(!photoViewerPan.moved&&Math.hypot(dx,dy)<=4)return;
  photoViewerPan.moved=true;
  if(photoViewerScale<=1.01)return;
  pvStage.classList.add('panning');
  photoViewerX+=dx;photoViewerY+=dy;
  photoViewerPan.x=event.clientX;photoViewerPan.y=event.clientY;
  paintPhotoViewerZoom();
 });
 for(const type of ['pointerup','pointercancel','lostpointercapture']){
  pvStage.addEventListener(type,event=>{
   if(photoViewerPan?.id!==event.pointerId)return;
   const isClick=type==='pointerup'&&!photoViewerPan.moved&&Math.hypot(event.clientX-photoViewerPan.x,event.clientY-photoViewerPan.y)<=4;
   photoViewerPan=null;pvStage.classList.remove('panning');
   if(!isClick)return;
   if(photoViewerScale>1.01){resetPhotoViewerZoom();return;}
   if(isInsideContainedImage(pvImg,event.clientX,event.clientY)){
    zoomPhotoViewerAt(rememberedPhotoViewerZoom,event);
   }else{
    closePhotoViewer();
   }
  });
 }
}
$('#photo-viewer').addEventListener('click',event=>{
 const viewer=$('#photo-viewer'),stage=$('#photo-viewer-stage'),body=$('#photo-viewer-body'),img=$('#photo-viewer-image');
 if(!viewer.open)return;
 if(event.target===viewer||event.target===body){closePhotoViewer();return;}
 if(event.target===stage&&photoViewerScale<=1.01&&!stage.classList.contains('pixel-view')){closePhotoViewer();return;}
 if(event.target===img&&photoViewerScale<=1.01&&!stage.classList.contains('pixel-view')&&!isInsideContainedImage(img,event.clientX,event.clientY))closePhotoViewer();
});
$('#photo-viewer-image').addEventListener('mousemove',event=>{
 const stage=$('#photo-viewer-stage'),img=$('#photo-viewer-image');
 if(stage.classList.contains('pixel-view')){img.style.cursor='default';return;}
 if(photoViewerScale>1.01){img.style.cursor='grab';return;}
 img.style.cursor=isInsideContainedImage(img,event.clientX,event.clientY)?'zoom-in':'zoom-out';
});
$('#photo-viewer').addEventListener('close',cleanupPhotoViewer);

function bindHorizontalWheel(el){
 if(!el)return;
 el.addEventListener('wheel',event=>{
  if(el.classList.contains('filmstrip-grid')||Math.abs(event.deltaX)>=Math.abs(event.deltaY)||event.ctrlKey)return;
  const max=el.scrollWidth-el.clientWidth;
  const delta=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?el.clientWidth:1);
  if(max<=0||(delta<0&&el.scrollLeft<=0)||(delta>0&&el.scrollLeft>=max-1))return;
  event.preventDefault();
  el.scrollLeft+=delta;
 },{passive:false});
}
for(const el of document.querySelectorAll('#raws,.filter-pills-scroller,.filmstrip-row,.horizontal-scroll,.filter-toolbar'))bindHorizontalWheel(el);

const titlebar=$('.window-titlebar'),hoverZone=$('.fullscreen-hover-zone');
let titlebarTimer=null;
function showTitlebar(){
 clearTimeout(titlebarTimer);
 titlebar.classList.add('revealed');
}
function hideTitlebar(){
 clearTimeout(titlebarTimer);
 titlebarTimer=setTimeout(()=>{
  if(!titlebar.matches(':hover,:focus-within')&&!hoverZone.matches(':hover'))titlebar.classList.remove('revealed');
 },400);
}
function setWindowMode(value){
 document.body.classList.toggle('fullscreen',!!value.isFullScreen);
 titlebar.classList.remove('revealed');
 $('#win-fullscreen').title=value.isFullScreen?'退出全屏':'进入全屏';
 $('#win-fullscreen').setAttribute('aria-label',$('#win-fullscreen').title);
}
for(const node of [titlebar,hoverZone]){
 node.addEventListener('pointerenter',showTitlebar);
 node.addEventListener('pointerleave',hideTitlebar);
 node.addEventListener('focusin',showTitlebar);
 node.addEventListener('focusout',hideTitlebar);
}
for(const [id,fn] of [['win-minimize','minimize'],['win-maximize','maximize'],['win-fullscreen','fullscreen'],['win-close','closeWindow']]){
 $('#'+id).onclick=()=>{document.activeElement.blur();run(()=>flow[fn]());};
}
flow.onWindowMode?.(setWindowMode);

$('#import').onclick=()=>importFiles();
document.querySelectorAll('[data-import]').forEach(button=>button.onclick=()=>importFiles());
if($('#import-folder'))$('#import-folder').onclick=()=>doImport(()=>flow.chooseFolder());
if($('#import-filter-folder'))$('#import-filter-folder').onclick=()=>doImport(()=>flow.chooseFolder({group:'自定义导入',collection:'批量文件夹'}));
async function runDirectCubeImportUi(loader,btn){
 return run(async()=>{
  const res=await loader();
  if(!res||res.canceled)return;
  const parts=[];
  if(res.totalBound)parts.push(`已识别绑定 ${res.totalBound} 款（65³ ${res.size65Count} · 33³ ${res.size33Count}）`);
  if(res.skippedExistingHigher)parts.push(`保留已有 65³ ${res.skippedExistingHigher} 款`);
  if(res.unmatched)parts.push(`未匹配 NP3 ${res.unmatched} 个`);
  if(res.invalid)parts.push(`无效跳过 ${res.invalid} 个`);
  const summary=parts.length?`即刻 LUT 导入完成：${parts.join(' · ')}`:`扫描 ${res.scanned||0} 个 .cube，未匹配到滤镜库中的 .NP3`;
  toast(summary);
  const rows=[];
  for(const m of (res.matchedItems||[]).slice(0,20)){
   rows.push(element('div',`✓ ${m.cubeFile} → ${m.np3Name}（${m.size}³ · ${m.matchedBy}）`,'import-item imported'));
  }
  for(const u of (res.unmatchedFiles||[])){
   rows.push(element('div',`未匹配：${u}（滤镜库中未找到同名或同指纹 .NP3）`,'import-item duplicate'));
  }
  for(const err of (res.errors||[])){
   rows.push(element('div',`无效：${err}`,'import-item failed'));
  }
  if(rows.length&&$('#import-status')&&$('#import-results')&&$('#import-summary')){
   $('#import-summary').textContent=summary;
   $('#import-results').replaceChildren(...rows);
   $('#import-status').hidden=false;
   clearTimeout(window.importStatusTimer);
   if(!res.unmatched&&!res.invalid)window.importStatusTimer=setTimeout(()=>{$('#import-status').hidden=true;},4000);
  }
  effectCache.clear();
  rendered.delete('#filters');
  render(await flow.state());
 },btn);
}
document.addEventListener('pointerdown',event=>{
 const more=$('#filter-more-menu');
 if(more?.open&&!event.target.closest('#filter-more-menu'))more.open=false;
});
if($('#import-sdklut-cubes'))$('#import-sdklut-cubes').onclick=()=>{if($('#filter-more-menu'))$('#filter-more-menu').open=false;return runDirectCubeImportUi(()=>flow.sdkLutImportCubes?.(),$('#import-sdklut-cubes'));};
if($('#import-sdklut-dir'))$('#import-sdklut-dir').onclick=()=>{if($('#filter-more-menu'))$('#filter-more-menu').open=false;return runDirectCubeImportUi(()=>flow.sdkLutImportCubeDir?.(),$('#import-sdklut-dir'));};
if($('#import-bundled-filters'))$('#import-bundled-filters').onclick=()=>doImport(()=>flow.importBundledFilters());
if($('#manage-raws'))$('#manage-raws').onclick=openRawManageDialog;
if($('#clear-raws'))$('#clear-raws').onclick=()=>run(async()=>{
 if(!rawList().length)throw Error('工作台当前没有可清空的 RAW 照片');
 if(!await ask('一键清空工作台照片？','仅清空软件内的受管副本列表，绝不会影响你的源文件。','一键清空'))return;
 await flow.clearRaws?.();
 selected=null;
 toast('已清空工作台照片，源文件保留');
 render(await flow.state());
},$('#clear-raws'));

if($('#toggle-filter-manage'))$('#toggle-filter-manage').onclick=()=>{
 filterManageMode=!filterManageMode;
 $('#toggle-filter-manage').textContent=filterManageMode?'退出管理':'批量管理';
 if(!filterManageMode)selectedFilters.clear();
 filters();
};
if($('#select-all-filters'))$('#select-all-filters').onclick=()=>{for(const x of filteredFilterRows())selectedFilters.add(x.id);syncFilterCheckboxesInPlace();};
if($('#unselect-all-filters'))$('#unselect-all-filters').onclick=()=>{selectedFilters.clear();syncFilterCheckboxesInPlace();};
if($('#apply-filter-category'))$('#apply-filter-category').onclick=()=>run(async()=>{
 const group=($('#custom-category-name')?.value||'').trim();
 if(!group)throw Error('请先输入自定义分类名称');
 if(!selectedFilters.size)throw Error('请先勾选至少一套滤镜');
 await flow.setFilterCategory?.([...selectedFilters],group,'自定义分类');
 toast(`已将 ${selectedFilters.size} 套滤镜归入「${group}」`);
 render(await flow.state());
},$('#apply-filter-category'));
if($('#batch-delete-filters'))$('#batch-delete-filters').onclick=()=>run(async()=>{
 if(!selectedFilters.size)throw Error('请先勾选要移除的滤镜');
 if(!await ask('批量移除选中滤镜？',`将移除 ${selectedFilters.size} 套受管滤镜副本（不删除源文件）。`,'批量移除'))return;
 const res=await flow.batchRemoveFilters?.([...selectedFilters]);
 if(selectedFilters.has(recipeId)){recipeId='';manualRecipeOverride=false;}
 selectedFilters.clear();
 toast(`已移除 ${typeof res==='number'?res:res?.removed||0} 套滤镜副本`);
 render(await flow.state());
},$('#batch-delete-filters'));
if($('#push-filters-phone'))$('#push-filters-phone').onclick=()=>run(async()=>{
 if(!selectedFilters.size)throw Error('请先勾选要发送到手机的滤镜');
 const activeDevices=(state?.devices||[]).filter(x=>!x.revoked);
 const devId=$('#output-device')?.value||activeDevices[0]?.id;
 if(!devId)throw Error('请先配对至少一台手机设备');
 const res=await flow.pushFiltersToPhone?.(devId,[...selectedFilters]);
 toast(`已把 ${res?.queued??res?.pushed?.length??0} 套滤镜加入手机同步队列`);
},$('#push-filters-phone'));

$('#allow-passwordless-pair').onchange=()=>run(()=>flow.setSettings({allowPasswordlessPairing:$('#allow-passwordless-pair').checked}));
if($('#auto-approve'))$('#auto-approve').onchange=()=>run(async()=>{
 const next=$('#auto-approve').checked;
 await flow.setSettings?.({autoApprovePairing:next});
 toast(next?'已开启输入动态配对码自动配对':'已关闭自动配对，将采用手动审批');
 render(await flow.state());
});
let benchmarkIds=[], benchmarkPromptShown=false;
const benchmarkDialog=$('#sdk-benchmark-dialog');
function updateBenchmark(value){
 const data=value.sdkBenchmark;
 if(!data)return;
 if(data.prompt&&!benchmarkPromptShown){
  benchmarkPromptShown=true;
  if(!benchmarkDialog.open)benchmarkDialog.showModal();
 }
 const {running,progress,result}=data;
 $('#sdk-benchmark-choose').disabled=running;
 const sampleCount=new Set(benchmarkIds).size;
 $('#sdk-benchmark-start').disabled=running||sampleCount<3;
 $('#sdk-benchmark-start').title=running?'正在测速':sampleCount<3?'请先选择至少 3 张不同的 RAW 样片':'';
 $('#sdk-benchmark-cancel').hidden=!running;
 $('#sdk-benchmark-apply').hidden=running||!result?.recommended;
 $('#sdk-benchmark-close').disabled=running;
 renderBenchmarkReport(running,progress,result,sampleCount);
 if(data.stale)$('#sdk-concurrency-info').textContent+=' 硬件、SDK 或画质有变化，请重新测速。';
}
function renderBenchmarkReport(running,progress,result,sampleCount){
 const report=$('#sdk-benchmark-report');
 const summary=$('#sdk-benchmark-summary');
 const rows=running?(progress?[{mode:progress.mode,detail:'测速中 · '+progress.completed+'/'+progress.total}]:[]):[...(result?.rows||[])].sort((a,b)=>a.mode-b.mode);
 const recommended=running?null:result?.recommended;
 report.replaceChildren();
 for(const row of rows){
  const element=document.createElement('div');
  element.className='sdk-benchmark-row';
  const isRecommended=row.mode===recommended;
  if(isRecommended)element.classList.add('is-recommended');
  const detail=row.detail||(row.error?'失败 · '+row.error:'');
  const columns=detail?[row.mode+' 路',detail]:[
   row.mode+' 路','整批 '+(row.ms/1000).toFixed(2)+' 秒','首张 '+(row.firstMs/1000).toFixed(2)+' 秒',isRecommended?'推荐':''
  ];
  for(const [index,label] of columns.entries()){
   const cell=document.createElement('span');
   cell.textContent=label;
   if(detail&&index===1)cell.className='benchmark-detail';
   element.append(cell);
  }
  report.append(element);
 }
 if(!rows.length)report.textContent=running?'正在准备测速…':'已选择 '+sampleCount+' 张样片。';
 const notes=[];
 if(recommended)notes.push('推荐 '+recommended+' 路');
 if(!running&&result?.limited)notes.push('样片数量限制了测试上限');
 if(!running&&result?.canceled)notes.push('测速已取消');
 summary.textContent=notes.join(' · ');
 summary.hidden=!notes.length;
}
$('#sdk-benchmark-open').onclick=()=>benchmarkDialog.showModal();
$('#sdk-benchmark-close').onclick=()=>run(async()=>{await flow.dismissBenchmark();benchmarkDialog.close();});
benchmarkDialog.addEventListener('cancel',event=>{event.preventDefault();if(!$('#sdk-benchmark-close').disabled)$('#sdk-benchmark-close').click();});
$('#sdk-benchmark-choose').onclick=()=>run(async()=>{
 const ids=await flow.chooseBenchmark();
 if(ids.length)benchmarkIds=ids;
 render(await flow.state());
});
$('#sdk-benchmark-start').onclick=()=>run(async()=>{try{await flow.startBenchmark(benchmarkIds);}finally{render(await flow.state());}});
$('#sdk-benchmark-cancel').onclick=()=>run(()=>flow.cancelBenchmark());
$('#sdk-benchmark-apply').onclick=()=>run(async()=>{await flow.applyBenchmark();render(await flow.state());benchmarkDialog.close();toast('已应用实测推荐');});

function updateSdkConcurrency(sdk, savedMode = 'auto'){
 const select = $('#sdk-concurrency-mode'), info = $('#sdk-concurrency-info');
 const limit = Number.isInteger(sdk.maxAllowed) ? sdk.maxAllowed : 1;
 for (const option of select.options) {
  option.disabled = option.value !== 'auto' && Number(option.value) > limit;
  option.hidden = option.disabled;
 }
 const available = [...select.options].some(option => option.value === String(savedMode) && !option.disabled);
 select.value = available ? String(savedMode) : 'auto';
 if (!Number.isFinite(sdk.totalMemGb)) return;
 select.options[0].textContent = '自动推荐（硬件上限 '+sdk.recommendedConcurrency+' 路 · '+sdk.totalMemGb+' GB / '+sdk.cpuCount+' 核）';
 const current = '本机 '+sdk.totalMemGb+' GB / '+sdk.cpuCount+' 个逻辑核 · 生效 '+sdk.effectiveConcurrency+' 路 · '+sdk.reason;
 const previous = available ? '' : '。原设定 '+savedMode+' 路超过本机上限，可重新选择';
 info.textContent = current + previous + '。忙时降档会让在途照片完成，后续按新上限派发。';
}

$('#sdk-concurrency-mode').onchange=()=>run(async()=>{
 const select=$('#sdk-concurrency-mode'), mode=select.value==='auto'?'auto':Number(select.value);
 try {
  await flow.setSettings({sdkConcurrencyMode:mode});
  toast('已保存 SDK 并行档位');
 } finally {
  render(await flow.state());
 }
});
if($('#fast-lut'))$('#fast-lut').onchange=()=>run(async()=>{
 const next=$('#fast-lut').checked;
 await flow.setSettings?.({useFastLut:next});
 toast(next?'已开启降位提速 LUT':'已恢复画质优先模式（严格无降级）');
 render(await flow.state());
});
if($('#render-engine'))$('#render-engine').onchange=()=>run(async()=>{
 const next=$('#render-engine').value==='z30'?'z30':'official';
 await flow.setSettings?.({renderEngine:next});
 previewEngineChoice=next;
 lastSettingsRenderEngine=next;
 if($('#preview-engine-select'))$('#preview-engine-select').value=next;
 syncPreviewEngineSwitch();
 historyKey='';
 toast(next==='z30'?'默认渲染引擎已切换为「即刻」（同源 LUT 优先 + 白盒兜底，支持即时预览与快速导出）':'默认渲染引擎已恢复为官方 Nikon SDK');
 render(await flow.state());
});
if($('#z30-cam2nx'))$('#z30-cam2nx').onchange=()=>run(async()=>{
 const next=$('#z30-cam2nx').checked;
 await flow.setSettings?.({z30Cam2nx:next});
 effectCache.clear();
 rendered.delete('#filters');
 toast(next?'已开启 NX 亮度曲线对齐 (cam2nx)':'已关闭 NX 亮度曲线对齐');
 render(await flow.state());
});
if($('#auto-new-backup'))$('#auto-new-backup').onchange=()=>run(async()=>{
 const next=$('#auto-new-backup').checked;
 await flow.setSettings?.({autoStartNewBackupFolder:next});
 toast(next?'已开启断连超时自动新建备份文件夹':'已关闭断连自动分文件夹，保持同会话追加');
 render(await flow.state());
});
if($('#live-gap-minutes'))$('#live-gap-minutes').onchange=()=>run(async()=>{
 const val=Math.max(1,Math.min(240,Math.round(Number($('#live-gap-minutes').value)||30)));
 $('#live-gap-minutes').value=String(val);
 await flow.setSettings?.({liveShootGapMinutes:val});
 toast(`即拍即传断连新建间隔已设为 ${val} 分钟`);
 render(await flow.state());
});
if($('#filter-sync-mode'))$('#filter-sync-mode').onchange=()=>run(async()=>{
 await flow.setSettings?.({filterSyncMode:$('#filter-sync-mode').value});
 toast('已更新双端滤镜同步原则');
});
if($('#sync-filters-now'))$('#sync-filters-now').onclick=()=>run(async()=>{
 const devId=$('#filter-sync-device')?.value||state?.devices?.find(x=>!x.revoked)?.id;
 if(!devId)throw Error('请先在“设备与队列”配对手机');
 const res=await flow.triggerFilterSync?.(devId,$('#filter-sync-mode')?.value||'latest');
 toast(`已生成双端滤镜同步清单（推送 ${res?.pushedCount??0} 套到手机队列）`);
 render(await flow.state());
},$('#sync-filters-now'));
if($('#choose-workspace-dir'))$('#choose-workspace-dir').onclick=()=>run(async()=>{
 const folder=await flow.chooseWorkspaceDir?.();
 if(folder){outputFolder=folder;$('#output-folder').textContent=folder;toast('已更新软件工作目录：'+folder);render(await flow.state());}
},$('#choose-workspace-dir'));
if($('#open-workspace-dir'))$('#open-workspace-dir').onclick=()=>run(()=>flow.openWorkspaceDir?.(),$('#open-workspace-dir'));
if($('#choose-phone-output'))$('#choose-phone-output').onclick=()=>run(async()=>{
 const folder=await flow.choosePhoneOutput?.();
 if(folder){toast('已更新手机文件备份目录');render(await flow.state());}
},$('#choose-phone-output'));
if($('#open-phone-output'))$('#open-phone-output').onclick=()=>run(()=>flow.openPhoneOutput?.(),$('#open-phone-output'));
if($('#open-output'))$('#open-output').onclick=()=>run(()=>flow.openOutput?.(),$('#open-output'));
if($('#choose-render-cache'))$('#choose-render-cache').onclick=()=>run(async()=>{const res=await flow.chooseRenderCacheDir?.();if(res){toast('已切换渲染磁盘缓存目录：'+res.dir);render(await flow.state());}},$('#choose-render-cache'));
if($('#open-render-cache'))$('#open-render-cache').onclick=()=>run(()=>flow.openRenderCacheDir?.(),$('#open-render-cache'));
if($('#clear-render-cache'))$('#clear-render-cache').onclick=()=>run(async()=>{
 const res=await flow.clearRenderCache?.();
 toast(`已清理 ${res?.cleared??0} 组可回收缓存，释放 ${formatBytes(res?.freedBytes||0)}`);
 render(await flow.state());
},$('#clear-render-cache'));
if($('#save-cache-water'))$('#save-cache-water').onclick=()=>run(async()=>{
 const high=Number($('#cache-high-mib')?.value||2048),low=Number($('#cache-low-mib')?.value||1536);
 await flow.setRenderCacheWater?.({highWaterMiB:high,lowWaterMiB:low});
 toast('已更新缓存容量上下限');
 render(await flow.state());
},$('#save-cache-water'));

let draggingTag=null;
function tagDragHandle(row,scope,name,names){
 const handle=element('button','≡','tag-drag-handle');
 handle.type='button';
 handle.draggable=true;
 handle.title='拖动排序，或使用上下方向键';
 handle.setAttribute('aria-label',name+' 排序');
 const move=offset=>run(async()=>{
  const from=names.indexOf(name),to=from+offset;
  if(to<0||to>=names.length||to===from)return;
  const order=[...names];
  order.splice(from,1);order.splice(to,0,name);
  await flow.manageFilterTags({op:'reorder',scope,order});
  render(await flow.state());
  renderTagManageList();
  for(const button of document.querySelectorAll('.tag-drag-handle'))if(button.getAttribute('aria-label')===handle.getAttribute('aria-label')&&button.dataset.scope===scope){button.focus();break;}
 });
 handle.dataset.scope=scope;
 handle.onkeydown=event=>{
  if(!['ArrowUp','ArrowDown'].includes(event.key))return;
  event.preventDefault();move(event.key==='ArrowUp'?-1:1);
 };
 handle.ondragstart=event=>{
  draggingTag={scope,name,move};event.dataTransfer.setData('text/plain',name);event.dataTransfer.effectAllowed='move';
 };
 handle.ondragend=()=>{draggingTag=null;};
 row.ondragover=event=>{if(draggingTag?.scope===scope){event.preventDefault();event.dataTransfer.dropEffect='move';}};
 row.ondrop=event=>{
  if(draggingTag?.scope!==scope)return;
  event.preventDefault();
  draggingTag.move(names.indexOf(name)-names.indexOf(draggingTag.name));
 };
 row.append(handle);
}
function renderTagManageList(){
 const list=$('#tag-manage-list');
 if(!list||!state)return;
 const all=state.files.filter(x=>x.kind==='filter');
 const customG=new Set(state.tagConfig?.customGroups||[]);
 const customC=new Set(state.tagConfig?.customCollections||[]);
 const hiddenG=new Set(state.tagConfig?.hiddenGroups||[]);
 const hiddenC=new Set(state.tagConfig?.hiddenCollections||[]);
 const allG=orderedTags([...all.map(x=>x.group||'我的滤镜'),...customG],state.tagConfig?.groupOrder);
 const allC=orderedTags([...all.map(x=>x.collection||'未分类'),...customC],state.tagConfig?.collectionOrder);
 const rows=[];
 for(const g of allG){
  const count=all.filter(x=>(x.group||'我的滤镜')===g).length;
  const isCustom=customG.has(g),isHidden=hiddenG.has(g);
  const row=element('div',null,'dialog-row');
  row.append(element('span',`[分类] ${groupDisplayLabel(g)} (${count} 套)`));
  if(isCustom){
   const del=action('删除分类',async()=>{
    if(count>0&&!await ask('删除自定义分类？',`分类「${g}」包含 ${count} 套滤镜，删除后将退回“我的滤镜”，绝不删除 .NP3 原文件。`,'确认删除'))return;
    await flow.manageFilterTags?.({op:'delete',scope:'group',name:g});
    render(await flow.state());
    renderTagManageList();
   });
   del.classList.add('danger');
   row.append(del);
  }else if(g!=='我的滤镜'){
   row.append(action(isHidden?'恢复显示':'本地隐藏',async()=>{
    await flow.manageFilterTags?.({op:isHidden?'unhide':'hide',scope:'group',name:g});
    render(await flow.state());
    renderTagManageList();
   }));
  }
  tagDragHandle(row,'group',g,allG);
  rows.push(row);
 }
 for(const c of allC){
  const count=all.filter(x=>(x.collection||'未分类')===c).length;
  const isCustom=customC.has(c),isHidden=hiddenC.has(c);
  const row=element('div',null,'dialog-row');
  row.append(element('span',`[风格] ${c} (${count} 套)`));
  if(isCustom){
   const del=action('删除风格',async()=>{
    if(count>0&&!await ask('删除自定义风格？',`风格「${c}」包含 ${count} 套滤镜，删除后将退回“未分类”，绝不删除 .NP3 原文件。`,'确认删除'))return;
    await flow.manageFilterTags?.({op:'delete',scope:'collection',name:c});
    render(await flow.state());
    renderTagManageList();
   });
   del.classList.add('danger');
   row.append(del);
  }else if(c!=='未分类'){
   row.append(action(isHidden?'恢复显示':'本地隐藏',async()=>{
    await flow.manageFilterTags?.({op:isHidden?'unhide':'hide',scope:'collection',name:c});
    render(await flow.state());
    renderTagManageList();
   }));
  }
  tagDragHandle(row,'collection',c,allC);
  rows.push(row);
 }
 list.replaceChildren(...(rows.length?rows:[empty('暂无可管理标签')]));
}
if($('#open-tag-manage')&&$('#tag-manage-dialog')){
 $('#open-tag-manage').onclick=()=>{renderTagManageList();$('#tag-manage-dialog').showModal();};
 $('#tag-manage-close').onclick=()=>$('#tag-manage-dialog').close();
 $('#tag-manage-done').onclick=()=>$('#tag-manage-dialog').close();
 $('#tag-create-submit').onclick=()=>run(async()=>{
  const scope=$('#tag-create-scope').value,name=($('#tag-create-name').value||'').trim();
  await flow.manageFilterTags?.({op:'create',scope,name});
  $('#tag-create-name').value='';
  render(await flow.state());
  renderTagManageList();
  toast(`已创建空标签「${name}」`);
 },$('#tag-create-submit'));
}
$('#filter-search-toggle').onclick=()=>$('#search').focus();
$('#search').addEventListener('keydown',event=>{
 if(event.key==='Escape'){event.preventDefault();$('#clear-filters').click();}
});
$('#auto-launch').onchange=async event=>{
 const input=event.target;input.disabled=true;
 try{input.checked=await flow.setAutoLaunch(input.checked);}
 catch(e){input.checked=!!state?.settings?.autoLaunch;toast(e.message);}
 finally{input.disabled=false;}
};
function currentPreviewEngine(){
 const dom=$('#preview-engine-select')?.value;
 const choice=dom==='z30'||dom==='official'?dom:(previewEngineChoice||state?.settings?.renderEngine||'official');
 return choice==='z30'?'z30':'official';
}
let historyKey='',historyToken=0;
function syncPreviewEngineSwitch(){
 const engine=currentPreviewEngine();
 for(const btn of document.querySelectorAll('#preview-engine-switch button[data-engine]')){
  btn.setAttribute('aria-pressed',String(btn.dataset.engine===engine));
 }
}
function closeRecipeHistoryPopover(){
 const pop=$('#recipe-history-popover'),btn=$('#recipe-history-trigger');
 if(pop)pop.hidden=true;
 if(btn)btn.setAttribute('aria-expanded','false');
}
function currentZ30DisplayLabel(){
 const rawFile=state?.files.find(item=>item.id===selected);
 const locked=Boolean(rawFile?.recipeLocked);
 const manualId=locked?activeLockedManualId(selected):'';
 if(manualId){
  const mItem=state?.files.find(x=>x.id===manualId);
  return (mItem?.displayName||mItem?.name||'').replace(/\.np3$/i,'').trim();
 }
 const applied=locked?(rawFile.lockedFilter||rawFile.appliedFilter):(!manualRecipeOverride&&rawFile?.appliedFilter);
 const activeId=applied?.np3Id||(!locked?recipeId:'');
 const item=activeId?state?.files.find(x=>x.id===activeId):null;
 const rawLabel=applied?.label||applied?.np3Name||item?.displayName||item?.name||'';
 return rawLabel?rawLabel.replace(/\.np3$/i,'').trim():'';
}
function syncRecipeHistoryTrigger(){
 const select=$('#recipe-history'),btn=$('#recipe-history-trigger'),pop=$('#recipe-history-popover');
 if(!select||!btn)return;
 syncPreviewEngineSwitch();
 const engine=currentPreviewEngine();
 if(engine==='z30'){
  closeRecipeHistoryPopover();
  if(pop)pop.replaceChildren();
  btn.removeAttribute('aria-haspopup');
  btn.setAttribute('aria-expanded','false');
  btn.disabled=!selected;
  const activeLabel=currentZ30DisplayLabel();
  btn.textContent=activeLabel||'无滤镜';
  btn.title=activeLabel
   ?('当前即刻配方：'+activeLabel+'（点击在右侧「选择灵活色彩配方」切换或输出）')
   :'当前为即刻预览（无滤镜），点击在右侧「选择灵活色彩配方」选择';
  return;
 }
 btn.setAttribute('aria-haspopup','listbox');
 const opts=[...select.options];
 const activeOpt=select.selectedOptions[0]||opts[0];
 const usable=opts.filter(o=>!o.disabled);
 if(!usable.length){
  const emptyText=activeOpt?.textContent||'暂无配方';
  btn.textContent=emptyText==='暂无已缓存官方配方'?'暂无配方':emptyText;
  btn.title='当前原片暂无已缓存的官方 SDK 配方';
  btn.disabled=true;
  closeRecipeHistoryPopover();
  if(pop)pop.replaceChildren();
  return;
 }
 btn.disabled=false;
 const chosen=activeOpt&&activeOpt.value!==''?activeOpt.textContent:'';
 btn.textContent=chosen?chosen.replace(/\.np3$/i,'').trim():'历史配方';
 btn.title=chosen?('官方缓存配方：'+chosen):'点击选择当前原片已缓存的官方 SDK 配方';
 if(pop){
  pop.replaceChildren(...opts.map((opt,idx)=>{
   const item=element('button',opt.textContent);
   item.type='button';
   item.setAttribute('role','option');
   item.dataset.value=opt.value;
   item.disabled=Boolean(opt.disabled);
   item.setAttribute('aria-selected',String(select.selectedIndex===idx));
   item.onclick=()=>{
    if(opt.disabled)return;
    select.selectedIndex=idx;
    closeRecipeHistoryPopover();
    syncRecipeHistoryTrigger();
    select.onchange?.();
   };
   return item;
  }));
 }
}
async function loadRecipeHistory(id,force=false){
 const engine=currentPreviewEngine();
 syncPreviewEngineSwitch();
 const activeLabel=engine==='z30'?currentZ30DisplayLabel():'';
 const filterSig=engine==='z30'?activeLabel:String(state?.exportResults?.length||0);
 const key=engine+':'+id+':'+filterSig;
 if(!force&&historyKey===key)return;
 historyKey=key;
 closeRecipeHistoryPopover();
 const token=++historyToken,select=$('#recipe-history');
 if(engine==='z30'){
  select.replaceChildren();
  const statusOpt=element('option',activeLabel||'无滤镜');
  statusOpt.value=activeLabel?recipeId:'';
  statusOpt.dataset.engine='z30';
  statusOpt.disabled=true;
  statusOpt.selected=true;
  select.append(statusOpt);
  select.selectedIndex=0;
  syncRecipeHistoryTrigger();
  return;
 }
 select.replaceChildren();
 try{
  const rows=await flow.rawCachedRecipes(id);
  if(token!==historyToken||selected!==id||($('#preview-engine-select')?.value||'official')!=='official')return;
  if(!rows.length){
   const none=element('option','暂无配方');
   none.value='';none.disabled=true;none.selected=true;select.append(none);select.selectedIndex=0;
   syncRecipeHistoryTrigger();
   return;
  }
  const placeholder=element('option','历史配方');
  placeholder.value='';select.append(placeholder);
  for(const row of rows){
   const opt=element('option',row.label);
   opt.dataset.engine='official';
   opt.recipe=row;
   select.append(opt);
  }
  syncRecipeHistoryTrigger();
 }catch{historyKey='';syncRecipeHistoryTrigger();}
}
if($('#preview-engine-select'))$('#preview-engine-select').onchange=()=>{
 const next=$('#preview-engine-select').value==='z30'?'z30':'official';
 previewEngineChoice=next;
 const wasOfficialRunning=sdkPreviewActive;
 if(next==='z30'&&wasOfficialRunning){
  previewSequence++;
  sdkPreviewActive=false;
  sdkPreviewStartedAt=0;
  $('#dropzone').setAttribute('aria-busy','false');
 }
 syncPreviewEngineSwitch();
 historyKey='';
 syncSelection();
 if(selected){
  loadRecipeHistory(selected,true);
  const rawFile=state?.files.find(item=>item.id===selected);
  const locked=Boolean(rawFile?.recipeLocked);
  const manualId=locked?activeLockedManualId(selected):'';
  const applied=locked?(rawFile.lockedFilter||rawFile.appliedFilter):(!manualRecipeOverride&&rawFile?.appliedFilter);
  const targetId=manualId||recipeId||applied?.np3Id||'';
  if(next==='z30'){
   if(targetId)run(()=>z30PreviewFor(selected,targetId,manualId?null:(applied||null),true,Boolean(manualId)));
   else run(()=>preview(selected));
  }else if(next==='official'&&targetId&&flow.sdkPreview&&sdkAvailableForUser()){
   // 步骤①即刻 → ②选滤镜 → ③切回官方：直接沿用步骤②的滤镜渲染或复用缓存，不被 🔒 打回旧配方
   const useManualOverride=Boolean(locked&&(manualId||(recipeId&&recipeId!==applied?.np3Id)));
   if(locked&&useManualOverride&&!manualId)lockedManualOverride={rawId:selected,np3Id:targetId};
   run(()=>officialPreviewFor(selected,useManualOverride?null:(applied||null),true,useManualOverride));
  }
 }
};
for(const btn of document.querySelectorAll('#preview-engine-switch button[data-engine]')){
 btn.onclick=()=>{
  const next=btn.dataset.engine==='z30'?'z30':'official';
  const sel=$('#preview-engine-select');
  if(!sel||sel.value===next)return;
  sel.value=next;
  sel.dispatchEvent(new Event('change'));
 };
}
if($('#recipe-history-trigger'))$('#recipe-history-trigger').onclick=event=>{
 event.stopPropagation();
 const pop=$('#recipe-history-popover'),btn=$('#recipe-history-trigger');
 if(!btn||btn.disabled)return;
 if(currentPreviewEngine()==='z30'){
  closeRecipeHistoryPopover();
  const picker=$('#recipe-picker'),toggle=$('#recipe-picker-toggle');
  $('.recipe')?.scrollIntoView({block:'nearest'});
  if(picker&&!picker.open){
   picker.open=true;
   positionRecipePicker();
   recipeSearch();
   $('#recipe-query')?.focus();
  }else{
   toggle?.focus();
  }
  return;
 }
 if(!pop)return;
 const nextOpen=pop.hidden;
 pop.hidden=!nextOpen;
 btn.setAttribute('aria-expanded',String(nextOpen));
 if(nextOpen)syncRecipeHistoryTrigger();
};
document.addEventListener('pointerdown',event=>{
 if(!event.target.closest('#canvas-lock-dock'))closeRecipeHistoryPopover();
});
document.addEventListener('keydown',event=>{
 if(event.key==='Escape')closeRecipeHistoryPopover();
});
$('#recipe-history').onchange=()=>{
 syncRecipeHistoryTrigger();
 return run(async()=>{
 const rawId=selected,opt=$('#recipe-history').selectedOptions[0];
 if(!rawId||!opt)return;
 if(opt.dataset?.engine==='z30'){
  const seq=++previewSequence;
  if(opt.z30Reset){
   const result=flow.z30Preview?await flow.z30Preview({rawId}):await flow.preview(rawId);
   if(selected!==rawId||seq!==previewSequence||result?.skipped||!result?.url)return;
   resetCompareControl();
   $('#photo').src=result.url;$('#photo').hidden=false;$('#empty-preview').hidden=true;
   $('#preview-source').textContent=result.source||'原始预览（无滤镜）';
   $('#preview-source').title='原始未套滤镜预览';
   rawHistogramData=result.histogram||rawHistogramData;gradedHistogramData=null;syncHistogramDisplay();
   const rawFile=state?.files.find(x=>x.id===rawId);
   if(!rawFile?.recipeLocked){
    recipeId='';
    manualRecipeOverride=false;
    manualRawFilterLabels.delete(rawId);
    renderRawTiles(rawList());
    syncSelection();
   }
   return;
  }
  const filter=opt.recipe;
  if(!filter||!flow.z30Preview)return;
  const applyCam2nx=state?.settings?.z30Cam2nx!==false;
  const result=await flow.z30Preview({rawId,np3Id:filter.np3Id,np3Sha256:filter.np3Sha256,applyCam2nx});
  if(selected!==rawId||seq!==previewSequence||result?.skipped||!result?.url)return;
  resetCompareControl();
  $('#photo').src=result.url;$('#photo').hidden=false;$('#empty-preview').hidden=true;
  const sourceLabel=result.source||('白盒 65³ · '+filter.label);
  $('#preview-source').textContent=sourceLabel;
  $('#preview-source').title=sourceLabel+(result.previewTier==='sdk-lut'?'（官方 Nikon SDK 同源拟合 LUT 快速预览，零 MIT-NC 白盒代码；耗时 '+(result.elapsedMs??0)+' ms'+(result.fromCache?' · 缓存命中':'')+'；正式导出仍走官方 14/16-bit SDK）':'（开源白盒 65³ 兜底快速预览，非官方 Nikon SDK 实显；耗时 '+(result.elapsedMs??0)+' ms'+(result.fromCache?' · 缓存命中':'')+'；正式导出仍走官方 14/16-bit SDK）');
  enableCompareControl(rawId,filter.np3Id,result.url,sourceLabel);
  sdkPreviewState.engine='z30';
  sdkPreviewState.filter=null;
  gradedHistogramData=result.histogram;syncHistogramDisplay();
  const rawFile=state?.files.find(x=>x.id===rawId);
  if(rawFile?.recipeLocked){
   if(filter.np3Id)lockedManualOverride={rawId,np3Id:filter.np3Id};
   recipeId=filter.np3Id||'';
   manualRecipeOverride=Boolean(recipeId);
   manualRawFilterLabels.set(rawId,filter.label||filter.np3Name||'');
   renderRawTiles(rawList());
   syncSelection();
  }else{
   recipeId=filter.np3Id||'';
   manualRecipeOverride=Boolean(recipeId);
   manualRawFilterLabels.set(rawId,filter.label||filter.np3Name||'');
   renderRawTiles(rawList());
   syncSelection();
  }
  return;
 }
 const filter=opt.recipe;
 if(!filter)return;
 const seq=++previewSequence;
 const result=await flow.sdkPreview({...filter,rawId,cacheOnly:true});
 if(selected!==rawId||seq!==previewSequence||!result.url)return;
 lockedManualOverride=null;
 lastAppliedPreview=appliedPreviewKey(rawId,filter);
 await flow.setRawLock({rawId,locked:true,filter});
 if(selected!==rawId||seq!==previewSequence)return;
 resetCompareControl();recipeId=filter.np3Id||'';
 $('#photo').src=result.url;$('#photo').hidden=false;$('#empty-preview').hidden=true;
 $('#preview-source').textContent=result.source;
 enableCompareControl(rawId,recipeId,result.url,result.source);sdkPreviewState.filter=filter;
 gradedHistogramData=result.histogram;syncHistogramDisplay();
});
};
flow.onProgress?.(p=>{
 const batch=state?.batches?.find(b=>b.id===p.batchId);
 if(batch)Object.assign(batch,{completedCount:p.completedCount,currentFileName:p.fileName});
 $('#batch-float-badge').textContent=p.completedCount+' / '+p.total+' 张';
 $('#batch-float-detail').textContent=p.fileName||'';
 $('#batch-float-bar').style.width=(100*p.completedCount/Math.max(1,p.total))+'%';
 $('#export-progress').textContent='后台显影 '+p.fileName+' '+p.completedCount+'/'+p.total;
});
flow.onPhotoNotice?.(toast);
document.addEventListener('contextmenu',e=>{
 if(e.target.closest('button,#raw-histogram,#canvas-lock-dock,#canvas-compare-dock,#compare-divider'))return;
 const tile=e.target.closest('.file-tile[data-kind="raw"]');
 if(!tile&&(!e.target.closest('#dropzone')||$('#photo').hidden))return;
 const rawId=tile?.dataset.id||selected,file=state?.files.find(x=>x.id===rawId);
 if(!file)return;
 e.preventDefault();
 const filter=(sdkPreviewState?.rawId===rawId&&sdkPreviewState.filter)||file.lockedFilter||recipeSnapshot(recipeId)||file.appliedFilter;
 run(()=>flow.showPhotoContextMenu({...filter,rawId,surface:tile?'filmstrip':'canvas'}));
});
flow.onNavigate?.(panel=>{if(Object.hasOwn(pages,panel))navigate(panel);});
$('#float').onclick=()=>run(()=>flow.floating(),$('#float'));
$('#search').oninput=()=>{if(!$('#search').value)$('#clear-filters').click();else filters();};
$('#filter-group').onchange=()=>{collections();filters();renderCategoryPills(tagSets().groups);};
$('#filter-collection').onchange=()=>{filters();renderCategoryPills(tagSets().groups);};
$('#clear-filters').onclick=()=>{$('#search').value='';$('#filter-group').value='';collections();$('#filter-collection').value='';filters();renderCategoryPills(tagSets().groups);$('#search').focus();};
$('#recipe').onchange=()=>{chooseRecipe($('#recipe').value);};
$('#clear-expired').onclick=()=>run(async()=>{
  const result=await flow.removeExpiredCache(null);
  toast('已清理 '+result.cleared+' 项过期缓存');
  render(await flow.state());
 });
$('#file-search').oninput=files;$('#file-kind').onchange=files;$('#job-filter').onchange=jobs;
$('#log-search').oninput=logs;$('#log-kind').onchange=logs;
$('#sdk').onclick=()=>run(async()=>{const result=await flow.selectSdk();if(result){toast(result.message);render(await flow.state());}},$('#sdk'));
ensureWorkbenchFormatControls();
['#output-format','#jpg-target','#tiff-target','#raw-target','#output-device'].forEach(sel=>{if($(sel))$(sel).onchange=()=>{if(sel==='#output-format')delete $(sel).dataset.beforeCube;syncSelection();};});
$('#open-library').onclick=()=>run(()=>flow.open('library'),$('#open-library'));
$('#open-cache').onclick=()=>run(()=>flow.open('cache'),$('#open-cache'));
$('#logs').onclick=()=>run(()=>flow.logs(),$('#logs'));
$('#new-pair').onclick=()=>run(()=>pair({forceRotate:true,host:$('#pair-host')?.value||undefined}),$('#new-pair'));
if($('#pair-host'))$('#pair-host').onchange=()=>run(()=>pair({host:$('#pair-host').value}));
$('#copy-code').onclick=()=>run(async()=>{if(!pairValue||pairValue.expires<=Date.now())throw Error('配对码已过期，请刷新');await navigator.clipboard.writeText(pairValue.code);toast('配对码已复制');},$('#copy-code'));
$('#close-import').onclick=()=>$('#import-status').hidden=true;
$('#dropzone').onkeydown=event=>{if(event.target!==$('#dropzone'))return;if(event.key==='Enter'||event.key===' '){event.preventDefault();importFiles();}};
window.addEventListener('dragover',event=>{if(draggingFilterId||!event.dataTransfer?.types.includes('Files'))return;event.preventDefault();if(panel!=='np3lut')$('#dropzone').classList.add('drag');});
window.addEventListener('dragleave',event=>{if(!event.relatedTarget)$('#dropzone').classList.remove('drag');});
window.addEventListener('drop',event=>{if(draggingFilterId||event.dataTransfer?.types?.includes('application/x-nikonflow-filter-id'))return;event.preventDefault();$('#dropzone').classList.remove('drag');const incoming=Array.from(event.dataTransfer?.files||[]);if(!incoming.length)return;if(panel==='np3lut'){window.np3LutUi?.handleDrop?.(incoming);return;}importFiles(incoming);});
flow.onState(value=>run(()=>render(value)));
flow.onTransferProgress?.(changes=>{
 if(!state)return;
 const byKey=new Map((state.activeTransfers||[]).map(transfer=>[transfer.key,transfer]));
 for(const [key,transfer] of changes){
  if(transfer){byKey.delete(key);byKey.set(key,transfer);}
  else byKey.delete(key);
 }
 state.activeTransfers=[...byKey.values()];
 const last=state.activeTransfers.at(-1);
 if(!last){renderBatches(state);return;}
 const detail=$('#batch-float-detail');
 $('#batch-float-wrap').hidden=false;
 detail.classList.add('transfer-active');
 const device=state.devices.find(item=>item.id===last.deviceId)?.name||'手机';
 detail.textContent=transferStatus(last)+' · '+device;
 $('#batch-float-badge').textContent=last.percent+'%';
 $('#batch-float-track').hidden=false;
 $('#batch-float-bar').style.width=last.percent+'%';
 $('#batch-float-bar').classList.add('running');
 if(panel==='devices'){
  for(const node of document.querySelectorAll('[data-transfer-key]')){
   const transfer=byKey.get(node.dataset.transferKey);
   if(transfer)node.replaceWith(transferProgressLine(transfer));
   else node.remove();
  }
 }
});
run(async()=>render(await flow.state()));
setInterval(()=>{expiry();pending();syncDeviceDiagnostics();},1000);

function appliedPreviewKey(rawId,applied){
 return JSON.stringify([rawId,applied.np3Sha256,applied.jobId,applied.completedAt]);
}

async function z30PreviewFor(rawId,np3Id,applied,preserveExisting=true,manualOverride=false){
 refreshHistogram(rawId);
 const file=state?.files.find(item=>item.id===rawId);
 const locked=Boolean(file?.recipeLocked);
 const isTempOverride=Boolean(locked&&(manualOverride||(!applied&&activeLockedManualId(rawId)&&np3Id===activeLockedManualId(rawId))));
 const effectiveApplied=isTempOverride?null:(locked?(file.lockedFilter||file.appliedFilter):applied);
 const targetNp3Id=effectiveApplied?effectiveApplied.np3Id:(isTempOverride?(np3Id||activeLockedManualId(rawId)):np3Id);
 const targetSha=effectiveApplied?.np3Sha256||state?.files.find(x=>x.id===targetNp3Id)?.sha256;
 const filterItem=targetNp3Id?state?.files.find(x=>x.id===targetNp3Id):null;
 const isCube=filterItem?.presetType==='cube'||/\.cube$/i.test(effectiveApplied?.np3Name||filterItem?.name||'');
 if(effectiveApplied&&!isTempOverride)lastAppliedPreview=appliedPreviewKey(rawId,effectiveApplied);
 const label=!effectiveApplied&&filterItem?.name?.replace(/\.np3$/i,'');
 if(label){manualRawFilterLabels.set(rawId,label);renderRawTiles(rawList());}
 endCompareHold();
 const samePhotoDisplayed=preserveExisting&&!$('#photo').hidden&&Boolean($('#photo').getAttribute('src'));
 resetCompareControl();
 const seq=++previewSequence;
 sdkPreviewActive=false;sdkPreviewStartedAt=0;
 $('#dropzone').setAttribute('aria-busy','true');
 syncSelection();
 const fallbackEmbedded=async(note)=>{
  const orig=await flow.preview(rawId);
  if(seq!==previewSequence||selected!==rawId)return;
  if(String(orig?.url||'').startsWith('data:image/jpeg;base64,')){
   await swapPhotoSmoothly(orig.url,samePhotoDisplayed);
   if(seq!==previewSequence)return;
   $('#preview-source').textContent=note;
   $('#preview-source').title=note;
  }
 };
 try{
  if(!flow.z30Preview){
   await fallbackEmbedded('相机内嵌预览 · Z30 渲染 SDK 不可用');
   return;
  }
  if(isCube||filterItem?.supported===false){
   const reason=isCube?'3D LUT (.cube) 暂不支持即刻预览（但可直接「开始即刻显影输出」；如需预览请切回「官方」）':'此配方暂不支持 Z30 即刻预览，已显示原图；如需官方精渲请切回「官方」';
   await fallbackEmbedded(reason);
   toast(reason);
   return;
  }
  const applyCam2nx=state?.settings?.z30Cam2nx!==false;
  const result=await flow.z30Preview(targetNp3Id||targetSha?{rawId,np3Id:targetNp3Id||undefined,np3Sha256:targetSha||undefined,applyCam2nx}:{rawId});
  if(seq!==previewSequence||selected!==rawId||result?.skipped)return;
  if(!String(result?.url||'').startsWith('data:image/jpeg;base64,'))throw Error('Z30 预览数据格式无效');
  $('#photo').onerror=()=>{if(seq===previewSequence){previewEmpty('即刻预览无法解码','原始 RAW 仍保留。');$('#preview-source').textContent='预览不可用';}};
  await swapPhotoSmoothly(result.url,samePhotoDisplayed);
  if(seq!==previewSequence)return;
  if(result.noFilter){
   $('#preview-source').textContent=result.source||'原始预览（无滤镜）';
   $('#preview-source').title='原始未套滤镜预览';
   rawHistogramData=result.histogram||rawHistogramData;gradedHistogramData=null;syncHistogramDisplay();
  }else{
   const lockedName=(file?.lockedFilter?.label||file?.lockedFilter?.np3Name||'').replace(/\.np3$/i,'');
   const engineSource=result.source||('白盒 65³ · '+(effectiveApplied?.label||label||''));
   const sourceLabel=isTempOverride
    ?('临时预览 · '+engineSource+(lockedName?'（已锁：'+lockedName+'）':''))
    :((locked?'🔒 已锁定 · ':'')+engineSource);
   $('#preview-source').textContent=sourceLabel;
   $('#preview-source').title=sourceLabel+(result.previewTier==='sdk-lut'?'（官方 Nikon SDK 同源拟合 LUT 快速预览，零 MIT-NC 白盒代码；耗时 '+(result.elapsedMs??0)+' ms'+(result.fromCache?' · 缓存命中':'')+'；正式导出仍走官方 14/16-bit SDK）':'（开源白盒 65³ 兜底快速预览，非官方 Nikon SDK 实显；耗时 '+(result.elapsedMs??0)+' ms'+(result.fromCache?' · 缓存命中':'')+'；正式导出仍走官方 14/16-bit SDK）');
   enableCompareControl(rawId,targetNp3Id||result.np3Id||'',result.url,sourceLabel);
   sdkPreviewState.engine='z30';
   sdkPreviewState.filter=effectiveApplied||(targetNp3Id?recipeSnapshot(targetNp3Id):null);
   gradedHistogramData=result.histogram;syncHistogramDisplay();
  }
  if($('#recipe-history')&&currentPreviewEngine()==='z30'){
   const targetVal=result.noFilter?'__none__':(targetNp3Id||result.np3Id||'');
   if(targetVal&&[...$('#recipe-history').options].some(o=>o.value===targetVal)){
    $('#recipe-history').value=targetVal;
    syncRecipeHistoryTrigger();
   }
  }
 }catch(e){
  if(seq!==previewSequence)return;
  const note='已显示原图（Z30 即刻预览暂不支持：'+errorText(e)+'；如需官方精渲请切回「官方」）';
  await fallbackEmbedded(note).catch(()=>{if(!samePhotoDisplayed)previewEmpty('即刻效果预览不可用',errorText(e));});
  toast(errorText(e));
 }finally{
  if(seq===previewSequence){$('#dropzone').setAttribute('aria-busy','false');syncSelection();}
 }
}

async function officialPreview(opts){
 const file=state?.files.find(item=>item.id===selected);
 const manualId=file?.recipeLocked?activeLockedManualId(selected):'';
 if(file?.recipeLocked&&manualId){
  if(!opts?.forceOfficial&&currentPreviewEngine()==='z30')return z30PreviewFor(selected,manualId,null,true,true);
  return officialPreviewFor(selected,null,true,true);
 }
 const applied=file?.recipeLocked?(file.lockedFilter||file.appliedFilter):!manualRecipeOverride&&file?.appliedFilter;
 if(file?.recipeLocked&&!applied)return preview(selected);
 if(!opts?.forceOfficial&&currentPreviewEngine()==='z30'){
  if(!selected||(!recipeId&&!applied))throw Error('请先选择 RAW 照片与 NP3 / LUT 配方');
  return z30PreviewFor(selected,applied?.np3Id||recipeId,applied||null,true);
 }
 if(!selected||(!recipeId&&!applied))throw Error('请先选择 RAW 照片与 NP3 / LUT 配方');
 return officialPreviewFor(selected,applied||null,true);
}

async function officialPreviewFor(rawId,applied,preserveExisting,manualOverride=false){
 refreshHistogram(rawId);
 const file=state?.files.find(item=>item.id===rawId);
 const manualId=file?.recipeLocked?(manualOverride?(recipeId||activeLockedManualId(rawId)):activeLockedManualId(rawId)):'';
 const isTempOverride=Boolean(file?.recipeLocked&&(manualOverride||(!applied&&manualId)));
 if(isTempOverride){
  applied=null;
 }else if(file?.recipeLocked){
  applied=file.lockedFilter||file.appliedFilter;
  if(!applied)return;
 }
 if(applied&&!isTempOverride)lastAppliedPreview=appliedPreviewKey(rawId,applied);
 const np3Id=applied?applied.np3Id:(isTempOverride?(manualId||recipeId):recipeId);
 const label=!applied&&state?.files.find(file=>file.id===np3Id)?.name?.replace(/\.np3$/i,'');
 if(label){manualRawFilterLabels.set(rawId,label);renderRawTiles(rawList());}
 endCompareHold();
 const samePhotoDisplayed=preserveExisting&&!$('#photo').hidden&&Boolean($('#photo').getAttribute('src'));
 resetCompareControl();
 const seq=++previewSequence;
 sdkPreviewActive=true;sdkPreviewStartedAt=Date.now();
 const updateClock=()=>{if(seq!==previewSequence)return;const seconds=Math.floor((Date.now()-sdkPreviewStartedAt)/1000);$('#preview-source').textContent='官方 SDK 正在显影 · 已用时 '+seconds+' 秒';$('#sdk-preview').textContent='显影预览中 ('+seconds+'s)…';$('#sdk-preview').disabled=true;};
 if(!samePhotoDisplayed)previewEmpty('正在生成官方 SDK 预览…','正在读取当前原片与配方。');
 updateClock();syncSelection();const timer=setInterval(updateClock,1000);
 $('#dropzone').setAttribute('aria-busy','true');
 try{
  const result=await flow.sdkPreview(applied
   ? {rawId,np3Id:np3Id||undefined,np3Sha256:applied.np3Sha256,jobId:applied.jobId||undefined}
   : {rawId,np3Id});
  clearInterval(timer);
  if(seq!==previewSequence||result?.skipped)return;
  if(!String(result.url).startsWith('data:image/jpeg;base64,'))throw Error('官方预览数据格式无效');
  $('#photo').onerror=()=>{if(seq===previewSequence){previewEmpty('官方预览无法解码','原始 RAW 仍保留。');$('#preview-source').textContent='预览不可用';}};
  await swapPhotoSmoothly(result.url,samePhotoDisplayed);
  if(seq!==previewSequence)return;
  const lockedName=(file?.lockedFilter?.label||file?.lockedFilter?.np3Name||'').replace(/\.np3$/i,'');
  const sourceLabel=isTempOverride
   ?('临时预览 · '+result.source+(result.fromCache&&!result.reusedCompleted?' · 缓存命中':'')+(lockedName?'（已锁：'+lockedName+'）':''))
   :file?.recipeLocked?'🔒 已锁定 · '+(applied.label||applied.np3Name)
   :applied?.sourceType==='android'?'已套用手机滤镜 · '+applied.label+(result.reusedCompleted?'（已完成成品复用）':'（官方 SDK 预览）')
   :result.source+(result.fromCache&&!result.reusedCompleted?' · 缓存命中':'');
  $('#preview-source').textContent=sourceLabel;$('#preview-source').title=sourceLabel;
  enableCompareControl(rawId,np3Id,result.url,sourceLabel);
  gradedHistogramData=result.histogram;syncHistogramDisplay();
  sdkPreviewState.filter=applied||recipeSnapshot(np3Id);
  loadRecipeHistory(rawId,true);
  if(np3Id){
   const item=state?.files.find(x=>x.id===np3Id);
   effectCache.set(effectCacheKey(rawId,item||{id:np3Id}),{url:result.url,official:true,isUdc:Boolean(result.hasUdc)});
  }
  render(await flow.state());
 }catch(e){if(seq===previewSequence){if(!samePhotoDisplayed)previewEmpty('官方效果预览不可用',errorText(e));$('#preview-source').textContent='未生成官方预览';}throw e;}
 finally{clearInterval(timer);if(seq===previewSequence){sdkPreviewActive=false;sdkPreviewStartedAt=0;$('#dropzone').setAttribute('aria-busy','false');$('#sdk-preview').textContent=currentPreviewEngine()==='z30'?'Z30 即刻效果预览':'官方 SDK 效果预览';syncSelection();}}
}

function recipeSnapshot(id){
 const item=state?.files.find(file=>file.kind==='filter'&&file.id===id);
 return item?{np3Id:item.id,np3Name:item.name,label:item.name.replace(/\.np3$/i,''),np3Sha256:item.sha256,sourceType:'desktop'}:null;
}

$('#toggle-raw-lock').onclick=()=>run(async()=>{
 const rawId=selected;
 const file=state?.files.find(item=>item.id===rawId);
 if(!file)return;
 const locked=!file.recipeLocked;
 const filter=locked?((sdkPreviewState?.rawId===rawId?sdkPreviewState.filter:null)||recipeSnapshot(recipeId)||file.appliedFilter):undefined;
 lockedManualOverride=null;
 await flow.setRawLock({rawId,locked,filter});
 render(await flow.state());
 if(selected===rawId)await preview(rawId);
},$('#toggle-raw-lock'));

$('#sdk-preview').onclick=()=>run(()=>{
 const file=state?.files.find(item=>item.id===selected);
 const locked=Boolean(file?.recipeLocked);
 const manualId=locked?activeLockedManualId(selected):'';
 if(currentPreviewEngine()==='z30'){
  if(manualId)return z30PreviewFor(selected,manualId,null,true,true);
  const applied=locked?(file.lockedFilter||file.appliedFilter):(!manualRecipeOverride&&file?.appliedFilter);
  return z30PreviewFor(selected,applied?.np3Id||recipeId,applied||null,true);
 }
 if(manualId)return officialPreviewFor(selected,null,true,true);
 return officialPreview();
},$('#sdk-preview'));
$('#choose-output').onclick=()=>run(async()=>{const folder=await flow.chooseOutput();if(folder){outputFolder=folder;$('#output-folder').textContent=folder;syncSelection();}},$('#choose-output'));
$('#cancel-export').onclick=()=>run(async()=>toast((await flow.cancelExport()).message));
function exportRoutingInput(){
 const jpgTarget=$('#jpg-target').value;
 return {
  renderEngine:currentPreviewEngine(),
  formats:$('#output-format').value,jpegQualityPreset:$('#jpeg-quality').value,
  jpegQuality:jpegPresets[$('#jpeg-quality').value],
  routing:{jpgTarget,tiffTarget:$('#tiff-target')?.value||jpgTarget,rawTarget:$('#raw-target').value,
   targetDeviceId:$('#output-device').value||undefined,pcOutputDir:outputFolder||undefined}
 };
}
$('#export-locked').onclick=()=>run(async()=>{
 const engine=currentPreviewEngine();
 const result=await flow.exportLocked(exportRoutingInput());
 toast(`已提交 ${result.batches.length} 批锁定配方（${engine==='z30'?'即刻引擎':'官方 SDK'}）`);
 render(await flow.state());
},$('#export-locked'));
if($('#export-legacy-data'))$('#export-legacy-data').onclick=()=>run(async()=>{
 const res=await flow.exportLegacyData?.();
 if(res?.exported)toast(`已导出 ${res.fileCount} 项配置/滤镜/LUT（不含缓存）至 ${res.destDir}`);
},$('#export-legacy-data'));
$('#migrate-legacy-data').onclick=()=>run(()=>flow.migrateLegacyData(),$('#migrate-legacy-data'));
$('#export').onclick=()=>run(async()=>{
 const unlockedRaws=rawList().filter(x=>!x.recipeLocked);
 if(!unlockedRaws.length)return;
 const rawIds=unlockedRaws.map(x=>x.id);
 const engine=currentPreviewEngine();
 const res=await flow.exportJob({rawIds,np3Id:recipeId,...exportRoutingInput()});
 if(res?.batch){
  toast(`已提交后台批次 ${res.batch.batchFolderName}（${res.batch.total} 张 · ${engine==='z30'?'即刻引擎':'官方 SDK'}），可继续导入或提交下一批`);
 }
 render(await flow.state());
},$('#export'));

$('#direct-manage-raws').onclick=()=>{directRawManage=!directRawManage;$('#direct-manage-raws').setAttribute('aria-pressed',String(directRawManage));$('#direct-manage-raws').textContent=directRawManage?'退出直接管理':'直接管理';renderRawTiles(rawList());syncSelection();};
let rawDrag=null;
$('#raws').addEventListener('mousedown',event=>{if(event.button===0&&!$('#raws').classList.contains('filmstrip-grid')&&!event.target.closest('.raw-direct-remove'))rawDrag={x:event.clientX,left:$('#raws').scrollLeft,moved:false};});
window.addEventListener('mousemove',event=>{if(!rawDrag)return;const dx=event.clientX-rawDrag.x;if(Math.abs(dx)>5){rawDrag.moved=true;$('#raws').classList.add('drag-scroll');rawDrag.nextLeft=rawDrag.left-dx;if(!rawDragRaf)rawDragRaf=requestAnimationFrame(()=>{rawDragRaf=null;if(rawDrag&&typeof rawDrag.nextLeft==='number')$('#raws').scrollLeft=rawDrag.nextLeft;});event.preventDefault();rawDragSuppressUntil=Date.now()+250;}});
window.addEventListener('mouseup',()=>{if(rawDragRaf){cancelAnimationFrame(rawDragRaf);rawDragRaf=null;}if(rawDrag?.moved)rawDragSuppressUntil=Date.now()+250;rawDrag=null;$('#raws').classList.remove('drag-scroll');});
$('#raws').addEventListener('dragstart',event=>event.preventDefault());
function recipeSearch(){
 const q=$('#recipe-query').value;
 const rows=(state?.files||[]).filter(x=>x.kind==='filter'&&fuzzy(filterSearchText(x),q));
 $('#recipe-results').replaceChildren(...(rows.length?rows.map(file=>action(
  (file.displayName||file.name)+(file.creator?' · '+file.creator:'')+' · '+(file.collection||'未分类'),
  ()=>{$('#recipe-picker').open=false;$('#recipe-picker-toggle').focus();chooseRecipe(file.id);},'recipe-search-'+file.id
 )):[empty('没有匹配的配方')]));
}
const recipePicker=$('#recipe-picker');
recipePicker.addEventListener('toggle',()=>{
 if(recipePicker.open){positionRecipePicker();recipeSearch();$('#recipe-query').focus();}
});
function positionRecipePicker(){
 if(!recipePicker.open)return;
 const anchor=$('#recipe-picker-toggle').getBoundingClientRect(),popover=$('#recipe-picker-popover');
 const width=Math.min(440,window.innerWidth-16);
 const availableBelow=window.innerHeight-anchor.bottom-12;
 const availableAbove=anchor.top-12;
 const below=availableBelow>=320||availableBelow>=availableAbove;
 popover.style.left=Math.max(8,Math.min(anchor.right-width,window.innerWidth-width-8))+'px';
 popover.style.setProperty('--recipe-available',Math.max(0,(below?availableBelow:availableAbove)-60)+'px');
 popover.style.top=below?(anchor.bottom+4)+'px':'auto';
 popover.style.bottom=below?'auto':(window.innerHeight-anchor.top+4)+'px';
}
window.addEventListener('resize',positionRecipePicker);
document.addEventListener('scroll',event=>{if(!$('#recipe-picker-popover').contains(event.target))positionRecipePicker();},true);
$('#recipe-picker-toggle').addEventListener('click',()=>{if(!recipePicker.open)recipeSearch();});
recipePicker.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&recipePicker.open){event.stopPropagation();recipePicker.open=false;$('#recipe-picker-toggle').focus();}
});
$('#recipe-query').oninput=recipeSearch;
document.addEventListener('pointerdown',event=>{if(!event.target.closest('#recipe-picker, .recipe-picker-popover'))recipePicker.open=false;});
flow.onWorkflow?.(value=>{navigate('work');if(value.rawId)run(()=>preview(value.rawId));$('#recipe-picker-toggle').focus();});
flow.onReceive?.(value=>toast((value.event==='job.queued'?'手机显影任务已入队：':'正在接收手机照片：')+(value.deviceName?value.deviceName+' · ':'')+(value.name||'新任务')));

const filmstrip=$('#raws'),filmstripToggle=$('#filmstrip-layout-toggle');
let lastFilmWheel=-Infinity;
function filmstripLayout(grid){
 filmstrip.classList.remove('filmstrip-grid');
 const tile=filmstrip.querySelector('.raw-thumb-card');
 const horizontalScrollbar=Math.max(0,filmstrip.offsetHeight-filmstrip.clientHeight);
 if(grid){
  const height=tile?.getBoundingClientRect().height||Math.max(1,filmstrip.clientHeight-6);
  filmstrip.style.setProperty('--film-row-height',height+'px');
  filmstrip.style.setProperty('--film-tail-padding',(horizontalScrollbar+4)+'px');
 }
 filmstrip.classList.toggle('filmstrip-grid',grid);
 filmstripToggle.setAttribute('aria-pressed',String(grid));
 filmstripToggle.textContent=grid?'多行网格 ▾':'单行滚动 ▾';
 filmstrip.scrollTo(0,0);
}
filmstripToggle.onclick=()=>filmstripLayout(!filmstrip.classList.contains('filmstrip-grid'));
filmstrip.addEventListener('wheel',event=>{
 if(!filmstrip.classList.contains('filmstrip-grid')||event.ctrlKey||!event.deltaY)return;
 event.preventDefault();
 if(performance.now()-lastFilmWheel<160)return;
 const tile=filmstrip.querySelector('.raw-thumb-card');
 if(!tile)return;
 const step=tile.offsetHeight+parseFloat(getComputedStyle(filmstrip).rowGap);
 filmstrip.scrollTop=nextFilmstripRow(filmstrip.scrollTop,step,event.deltaY,filmstrip.scrollHeight-filmstrip.clientHeight);
 lastFilmWheel=performance.now();
},{passive:false});
function nextFilmstripRow(top,step,delta,max){
 return Math.max(0,Math.min(max,(Math.round(top/step)+Math.sign(delta))*step));
}
window.addEventListener('resize',()=>{if(filmstrip.classList.contains('filmstrip-grid'))filmstripLayout(true);});
function scrollJumpTarget(){
 if(panel==='work')return null;
 const current=document.querySelector('[data-panel="'+panel+'"]');
 const nested=current?.querySelector('.outputs-scroll-box,.log-list');
 const main=$('main');
 return [nested,main].find(el=>el&&el.clientHeight&&el.scrollHeight>el.clientHeight+1)||null;
}
function updateScrollJump(){ $('#scroll-jump-dock').hidden=!scrollJumpTarget(); }
for(const [id,bottom] of [['jump-top',false],['jump-bottom',true]]){
 $('#'+id).onclick=()=>{
  const el=scrollJumpTarget();
  el?.scrollTo({top:bottom?el.scrollHeight:0,behavior:'smooth'});
 };
}
const jumpObserver=new ResizeObserver(updateScrollJump);
for(const el of document.querySelectorAll('main,[data-panel],.outputs-scroll-box,.log-list'))jumpObserver.observe(el);

let cloudTimer,cloudRows=[],cloudSelected='',cloudBusy=false;
const archiveCall=(...args)=>flow.cloudArchive(...args);
function cloudButtons(){
 const q=$('#cloud-query').value;
 $('#cloud-rows').replaceChildren(...cloudRows.filter(r=>fuzzy(r.title,q)).map(r=>{
  const b=element('button',r.title.split(' · ').slice(0,2).join(' · ')+(!r.status?' · 仅资料':r.status==='review'?' · 参数差异':''));
  b.dataset.recipe=r.id;b.title=r.title;b.classList.toggle('current',cloudSelected===r.id);b.onclick=()=>cloudDetail(r.id);
  return b;
 }));
}
async function cloudDetail(id){
 cloudSelected=id;
 const box=$('#cloud-info');
 box.textContent='正在读取配方…';
 for(const b of $('#cloud-rows').children)b.classList.toggle('current',b.dataset.recipe===id);
 try{
  const r=await flow.recipeDetail(id);
  if(id===cloudSelected)renderRecipeDetailView(box,r);
 }catch(e){if(id===cloudSelected)box.textContent=e.message;}
}
async function cloudStatus(action='status',recipe,filter){
 clearTimeout(cloudTimer);
 try{
  const s=await archiveCall(action,recipe,filter);
  $('#cloud-auto').checked=s.auto;
  const p=s.report||{};
  $('#cloud-notice').textContent=p.error||'';
  $('#cloud-open').textContent=p.error?'同步云创 · 异常':'同步云创';
  $('#cloud-run').disabled=$('#cloud-restore').disabled=s.busy;
  $('#cloud-cancel').disabled=!s.busy;
  const info=$('#cloud-status');
  if(s.busy){
   cloudBusy=true;info.textContent='同步中 '+p.done+' / '+p.total;
   if($('#cloud-dialog').open)cloudTimer=setTimeout(()=>cloudStatus(),500);
   return;
  }
  info.textContent=[p.error,s.success?'上次检查 '+new Date(s.success).toLocaleString():'尚未同步',
   p.total?'新增 '+p.added+' · 覆盖 '+p.replaced+' · 改名 '+p.renamed+' · 缺文件 '+p.missing+' · 待核对 '+p.conflicts.length+' · 失败 '+p.failed.length:''].filter(Boolean).join('　');
  if(!$('#cloud-dialog').open)return;
  const report=$('#cloud-report');
  report.replaceChildren(...[...p.failed||[],...p.changes||[],...(p.removed||[]).map(n=>'撤下 '+n)].map(x=>element('div',x)));
  for(const row of p.conflicts||[]){
   report.append(element('h4','待核对 · '+row.name));
   for(const opt of row.options){
    const b=element('button','绑定并覆盖 '+opt.name);
    b.onclick=async()=>{if(await ask('确认绑定 '+row.name+'？','将替换 '+opt.name,'绑定并覆盖'))cloudStatus('bind',row.recipe,opt.id);};
    report.append(b);
   }
  }
  cloudRows=await archiveCall('list');cloudButtons();
  if(cloudRows.length&&(cloudBusy||!$('#cloud-info').childNodes.length))await cloudDetail(cloudRows.find(r=>r.id===cloudSelected)?.id||cloudRows[0].id);
  cloudBusy=false;
 }catch(e){$('#cloud-status').textContent=e.message;}
}
async function openCloud(id){
 closeFilterDetailPopover();cloudSelected=id||state?.files.find(x=>x.id===recipeId)?.cloudId||'';
 $('#cloud-info').replaceChildren();$('#cloud-query').value='';
 $('#cloud-dialog').showModal();await cloudStatus();
}
$('#cloud-open').onclick=$('#cloud-settings').onclick=()=>openCloud();
$('#cloud-close').onclick=()=>$('#cloud-dialog').close();
$('#cloud-query').oninput=()=>{
 cloudButtons();
 const first=$('#cloud-rows').firstElementChild;
 if(first)cloudDetail(first.dataset.recipe);
 else{cloudSelected='';$('#cloud-info').textContent='未找到匹配的配方';}
};
$('#cloud-run').onclick=()=>cloudStatus('check');
$('#cloud-cancel').onclick=()=>cloudStatus('cancel');
$('#cloud-restore').onclick=async()=>{
 if(!await ask('恢复上次覆盖？','恢复上次替换的名称和内容，保留新增配方。','恢复'))return;
 try{const count=await archiveCall('restore');$('#cloud-status').textContent='已恢复 '+count+' 项';}catch(e){$('#cloud-status').textContent=e.message;}
};
$('#cloud-auto').onchange=async e=>{
 const input=e.target;
 if(input.checked&&!await ask('开启自动同步？',$('#cloud-warning').textContent,'开启并同步')){input.checked=false;return;}
 await cloudStatus(input.checked?'enable':'disable');
 if(input.checked)openCloud();
};
$('[data-nav="settings"]').addEventListener('click',()=>cloudStatus());

const histogramCard = $('#raw-histogram');
const histogramCanvas = $('#raw-histogram-canvas');
const histogramHost = $('#dropzone');
const histogramStatus = $('#raw-histogram-status');
const histogramPositionKey = 'nikonflow.rawHistogramPos';
const histogramCache = new Map();
let rawHistogramData=null,gradedHistogramData=null;
function syncHistogramDisplay(){
 const graded=gradedHistogramData?.available&&typeof compareOriginalMode!=='undefined'&&!compareOriginalMode;
 histogramData=graded?gradedHistogramData:rawHistogramData;
 const label=$('#raw-histogram-label');
 if(label)label.textContent=graded?'显影效果直方图':'原片预览直方图';
 if(histogramData?.available)histogramStatus.textContent='';
 drawHistogram();
}
let histogramSequence = 0, histogramKey = null, histogramData = null, histogramLoading = false;
let histogramPosition = {x:12,y:12}, histogramDrag = null, histogramFrame = 0;
try {
 const saved = JSON.parse(localStorage.getItem(histogramPositionKey));
 if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) histogramPosition = saved;
} catch {}

function placeHistogram(position = histogramPosition) {
 const clamp = (value, extent, size) => Math.min(Math.max(8, extent-size-8), Math.max(8,value));
 const x = clamp(position.x,histogramHost.clientWidth,histogramCard.offsetWidth);
 const y = clamp(position.y,histogramHost.clientHeight,histogramCard.offsetHeight);
 histogramCard.style.left = x+'px';
 histogramCard.style.top = y+'px';
 return {x,y};
}

function drawHistogramOn(canvasEl, data) {
 if (!canvasEl) return;
 const {width,height} = canvasEl.getBoundingClientRect();
 if (!width || !height) return;
 const ratio = window.devicePixelRatio || 1;
 canvasEl.width = Math.round(width*ratio);
 canvasEl.height = Math.round(height*ratio);
 const ctx = canvasEl.getContext('2d');
 ctx.scale(ratio,ratio);
 ctx.strokeStyle = 'rgba(255,255,255,.17)';
 ctx.beginPath();
 for(let i=1;i<=3;i++){
  ctx.moveTo(width*i/4,0);ctx.lineTo(width*i/4,height);
  ctx.moveTo(0,height*i/4);ctx.lineTo(width,height*i/4);
 }
 ctx.stroke();
 if (!data?.available) return;
 const channels = [['r','#fa5959'],['g','#69d879'],['b','#6699ff'],['luma','#fff']];
 const peak = Math.max(1,...channels.flatMap(([key])=>data[key].slice(1,-1)));
 for(const [key,color] of channels){
  ctx.globalAlpha = key==='luma' ? .9 : .65;
  ctx.strokeStyle=color;
  ctx.beginPath();
  data[key].forEach((n,i)=>{
   const x=i*(width-1)/255, y=height-1-Math.min(1,n/peak)*(height-2);
   if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
  });
  ctx.stroke();
 }
}

function drawHistogram() {
 if (histogramCard.hidden) return;
 drawHistogramOn(histogramCanvas, histogramData);
}

function refreshHistogram(id,fromState=false) {
 const file = id && state?.files.find(item=>item.id===id&&item.kind==='raw');
 const key = file && flow.rawHistogram ? [id,file.bytes,file.mtimeMs,!!state?.sdk?.localRawReady].join(':') : null;
 if (histogramKey===key && (fromState||histogramLoading||!key)) return;
 if(key!==histogramKey){gradedHistogramData=rawHistogramData=null;}
 histogramKey=key;
 histogramLoading=Boolean(key);
 const request=++histogramSequence;
 histogramCard.hidden=!key;
 histogramData=null;
 if(!key)return;
 placeHistogram();
 const cached=histogramCache.get(key);
 const show=result=>{
  if(request!==histogramSequence)return;
  rawHistogramData=result;
  histogramLoading=false;
  histogramStatus.textContent=result.available?'':'不可用';
  histogramStatus.title=result.reason||'';
  if(typeof syncHistogramDisplay==='function')syncHistogramDisplay();else{histogramData=result;drawHistogram();}
 };
 if(cached){
  histogramCache.delete(key);
  histogramCache.set(key,cached);
  show(cached);
  histogramLoading=true;
 }else{
  histogramStatus.textContent='读取中';
  histogramStatus.title='';
  drawHistogram();
 }
 // The main process rechecks file size and mtime before reusing its numeric cache.
 flow.rawHistogram(id).then(result=>{
  if(result.available){
   histogramCache.set(key,result);
   if(histogramCache.size>64)histogramCache.delete(histogramCache.keys().next().value);
  }else histogramCache.delete(key);
  show(result);
 }).catch(error=>{
  histogramCache.delete(key);
  show({available:false,reason:errorText(error)});
 });
}

function saveHistogramPosition() {
 try {localStorage.setItem(histogramPositionKey,JSON.stringify(histogramPosition));} catch {}
}

function finishHistogramDrag(event) {
 const drag=histogramDrag;
 if(!drag||drag.id!==event.pointerId)return;
 histogramDrag=null;
 clearTimeout(drag.timer);
 cancelAnimationFrame(histogramFrame);
 histogramFrame=0;
 if(!drag.active)return;
 histogramPosition=placeHistogram(drag.next||drag.position);
 histogramCard.classList.remove('dragging');
 saveHistogramPosition();
}

histogramCard.addEventListener('pointerdown',event=>{
 event.stopPropagation();
 if(event.button!==0||!event.isPrimary||histogramDrag)return;
 const drag={id:event.pointerId,x:event.clientX,y:event.clientY,position:placeHistogram()};
 histogramDrag=drag;
 drag.timer=setTimeout(()=>{
  drag.active=true;
  histogramCard.classList.add('dragging');
  histogramCard.setPointerCapture(drag.id);
 },220);
});
window.addEventListener('pointermove',event=>{
 const drag=histogramDrag;
 if(!drag||drag.id!==event.pointerId)return;
 const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
 if(!drag.active){
  if(Math.hypot(dx,dy)>6)finishHistogramDrag(event);
  return;
 }
 drag.next={x:drag.position.x+dx,y:drag.position.y+dy};
 if(!histogramFrame)histogramFrame=requestAnimationFrame(()=>{
  histogramFrame=0;
  if(histogramDrag===drag)placeHistogram(drag.next);
 });
},true);
for(const type of ['pointerup','pointercancel','lostpointercapture'])window.addEventListener(type,finishHistogramDrag,true);
for(const type of ['click','dblclick','wheel','dragstart','dragover','drop','contextmenu']){
 histogramCard.addEventListener(type,event=>{
  event.preventDefault();event.stopPropagation();
  if(type==='dblclick'){
   histogramPosition={x:12,y:12};
   placeHistogram();saveHistogramPosition();
  }
 },{passive:false});
}
const histogramResize=()=>{
 if(!histogramCard.hidden){placeHistogram(histogramDrag?.next||histogramPosition);drawHistogram();}
};
new ResizeObserver(histogramResize).observe(histogramHost);
window.addEventListener('resize',histogramResize);

// --- 多端静态清单更新检查（静默启动 3s 后检查 + 红点 + 单次弹窗 + 设置页卡片） ---
(function initMultiPlatformUpdateCheck(){
 if(!flow.updateGetState||!flow.updateCheckNow)return;
 const dot=$('#settings-update-dot');
 const badge=$('#update-status-badge');
 const summary=$('#update-check-summary');
 const list=$('#update-platform-list');
 const checkBtn=$('#update-check-now');
 const centerBtn=$('#update-open-center');
 const dlg=$('#update-prompt-dialog');
 let lastState=null;

 const fmtTime=isoOrMs=>{
  if(!isoOrMs)return '未知';
  const d=new Date(isoOrMs);
  return Number.isNaN(d.getTime())?'未知':d.toLocaleString('zh-CN',{hour12:false});
 };
 const openSafe=url=>{
  if(!url||!flow.updateOpenUrl)return;
  flow.updateOpenUrl(url).catch(err=>toast(errorText(err)));
 };

 function renderUpdateState(st){
  if(!st)return;
  lastState=st;
  if(dot)dot.hidden=!st.hasUpdate;
  if(badge){
   if(st.hasUpdate)badge.textContent='发现新版本 '+st.primary.tag;
   else if(st.updateAvailable&&st.ignoredTag===st.primary?.tag)badge.textContent='已忽略 '+st.primary.tag;
   else if(st.lastCheckedMs>0&&!st.lastError)badge.textContent='已检查';
   else if(st.lastError)badge.textContent='离线 / 暂不可用';
   else badge.textContent='未检查';
  }
  if(summary){
   const cur='当前版本：v'+String(st.currentVersion||'');
   const last=st.lastCheckedMs>0?'最近检查：'+fmtTime(st.lastCheckedMs):'尚未完成在线检查';
   const note=st.lastError?'（最近失败：'+st.lastError+'）':'（仅打开下载中心，不自动覆盖安装或修改用户数据）';
   summary.textContent=[cur,last,note].join(' · ');
  }
  if(list){
   const platforms=Array.isArray(st.platforms)&&st.platforms.length?st.platforms:[
    {name:'nikon-flow-flexible-color',label:'Windows V5 桌面端',hasRelease:false,pushedAt:null,repoUrl:st.repoUrl},
    {name:'nikon-flow-linux-arm64',label:'Linux ARM64 服务端',hasRelease:false,pushedAt:null,repoUrl:'https://github.com/linxibuyanwu-droid/nikon-flow-linux-arm64'},
    {name:'nikon-flow-android',label:'Android 客户端',hasRelease:false,pushedAt:null,repoUrl:'https://github.com/linxibuyanwu-droid/nikon-flow-android'}
   ];
   list.replaceChildren(...platforms.map(p=>{
    const row=document.createElement('div');
    row.className='update-platform-row';
    const info=document.createElement('div');
    const title=document.createElement('strong');
    title.textContent=p.label||p.name;
    const meta=document.createElement('small');
    if(p.hasRelease&&p.tag){
     const tagText=p.isNewer?'发现新版本 '+p.tag:'最新 Release：'+p.tag;
     const pub=p.publishedAt?' · 发布于 '+fmtTime(p.publishedAt):'';
     meta.textContent=tagText+pub;
    }else{
     const pushed=p.pushedAt?'最近推送：'+fmtTime(p.pushedAt):'暂无已发布信息';
     meta.textContent='暂无 Release（仅源码） · '+pushed;
    }
    info.append(title,meta);
    const actions=document.createElement('div');
    actions.className='actions';
    const btn=document.createElement('button');
    btn.type='button';
    btn.textContent=p.hasRelease?'查看 Release ↗':'查看仓库 ↗';
    btn.onclick=()=>openSafe(p.releaseUrl||p.repoUrl);
    actions.append(btn);
    row.append(info,actions);
    return row;
   }));
  }
 }

 function showPromptIfNeeded(st){
  if(!st?.promptNow||!st?.primary?.tag||!dlg||dlg.open)return;
  if($('#update-prompt-title'))$('#update-prompt-title').textContent='发现新版本：'+st.primary.tag;
  if($('#update-prompt-version'))$('#update-prompt-version').textContent='当前 v'+st.currentVersion+' → 最新 '+st.primary.tag+(st.primary.releaseTitle?' · '+st.primary.releaseTitle:'');
  if($('#update-prompt-notes'))$('#update-prompt-notes').textContent=st.primary.releaseNotes||'暂无详细更新说明，可前往下载中心或仓库查看。';
  if($('#update-prompt-sha'))$('#update-prompt-sha').textContent=st.primary.sha256||'请以发布页 SHA256SUMS.txt 为准';
  try{dlg.showModal();}catch(_){}
 }

 if(checkBtn){
  checkBtn.onclick=async()=>{
   checkBtn.disabled=true;
   const prevText=checkBtn.textContent;
   checkBtn.textContent='检查中…';
   try{
    const st=await flow.updateCheckNow({silent:false});
    renderUpdateState(st);
    if(st?.ok===false)toast('检查更新失败：'+(st.lastError||'网络不可用'));
    else if(st?.hasUpdate)toast('发现新版本 '+st.primary.tag);
    else toast('当前已是最新状态（或暂无新 Release）');
   }catch(_err){
    toast('检查更新暂不可用');
   }finally{
    checkBtn.disabled=false;
    checkBtn.textContent=prevText;
   }
  };
 }
 if(centerBtn)centerBtn.onclick=()=>openSafe(lastState?.downloadCenterUrl||'https://linxibuyanwu-droid.github.io/');
 if($('#update-prompt-close'))$('#update-prompt-close').onclick=()=>dlg?.close();
 if($('#update-prompt-later'))$('#update-prompt-later').onclick=()=>dlg?.close();
 if($('#update-prompt-download'))$('#update-prompt-download').onclick=()=>{openSafe(lastState?.downloadCenterUrl||'https://linxibuyanwu-droid.github.io/');dlg?.close();};
 if($('#update-prompt-repo'))$('#update-prompt-repo').onclick=()=>{openSafe(lastState?.primary?.releaseUrl||lastState?.repoUrl||'https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color');dlg?.close();};
 if($('#update-prompt-ignore'))$('#update-prompt-ignore').onclick=async()=>{
  const tag=lastState?.primary?.tag;
  if(tag&&flow.updateIgnoreTag){
   try{renderUpdateState(await flow.updateIgnoreTag(tag));}catch(_){}
  }
  dlg?.close();
 };

 flow.updateGetState().then(renderUpdateState).catch(()=>{});
 setTimeout(()=>{
  flow.updateCheckNow({silent:true}).then(st=>{
   renderUpdateState(st);
   showPromptIfNeeded(st);
  }).catch(()=>{});
 },3000);
})();

