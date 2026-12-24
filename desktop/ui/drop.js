const capsule=document.querySelector('#drop'),status=document.querySelector('#status');
let press=null,didMove=false,reportTimer=null;

capsule.addEventListener('pointerdown',event=>{
 if(event.button!==0)return;
 didMove=false;
 press={id:event.pointerId,x:event.screenX,y:event.screenY};
 capsule.setPointerCapture(event.pointerId);
});
capsule.addEventListener('pointermove',event=>{
 if(press?.id!==event.pointerId)return;
 const dx=Math.round(event.screenX-press.x),dy=Math.round(event.screenY-press.y);
 if(!didMove&&Math.hypot(dx,dy)<=4)return;
 if(dx===0&&dy===0)return;
 didMove=true;press.x=event.screenX;press.y=event.screenY;
 flow.moveFloat({dx:Math.max(-400,Math.min(400,dx)),dy:Math.max(-400,Math.min(400,dy))}).catch(()=>{});
});
function release(event){
 if(press?.id!==event.pointerId)return;
 press=null;
 if(didMove)flow.moveFloat({dx:0,dy:0,snap:true}).catch(()=>{});
}
capsule.addEventListener('pointerup',release);
capsule.addEventListener('pointercancel',release);
capsule.addEventListener('lostpointercapture',release);
capsule.addEventListener('click',event=>{if(!didMove||event.detail===0)flow.show();didMove=false;});
window.addEventListener('contextmenu',event=>{event.preventDefault();flow.hideFloat();});
flow.onTheme(value=>document.documentElement.dataset.theme=value.dark?'dark':'light');

window.addEventListener('dragover',event=>{event.preventDefault();capsule.classList.add('drag');});
window.addEventListener('dragleave',event=>{if(!event.relatedTarget)capsule.classList.remove('drag');});
window.addEventListener('drop',async event=>{
 event.preventDefault();
 const files=Array.from(event.dataTransfer.files);
 capsule.classList.remove('drag','done','error');
 if(!files.length)return;
 clearTimeout(reportTimer);
 capsule.classList.add('busy');
 try{
  const rows=await flow.drop(files);
  const good=rows.filter(row=>row.status==='imported'||row.status==='duplicate').length;
  status.textContent='已处理 '+good+' / '+rows.length+' 项';
  capsule.classList.add(good===rows.length?'done':'error');
 }catch(error){status.textContent=error.message;capsule.classList.add('error');}
 finally{
  capsule.classList.remove('busy');
  reportTimer=setTimeout(()=>capsule.classList.remove('done','error'),1800);
 }
});
