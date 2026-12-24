const fs=require('node:fs');const path=require('node:path');const {atomic,read,id,digest,within,safeName}=require('./core.cjs');
class Storage{
 constructor(root){this.root=root;fs.mkdirSync(root,{recursive:true});this.file=path.join(root,'entries.json');this.rows=read(this.file,[]);this.limits=new Map();}
 save(){atomic(this.file,this.rows);}limit(device){return this.limits.get(device)||1*1024**3;}usage(device){return this.rows.filter(x=>x.deviceId===device&&!x.permanent).reduce((s,x)=>s+x.bytes,0);}
 reserve(device,bytes){if(!Number.isSafeInteger(bytes)||bytes<=0||bytes>this.limit(device))throw Error('任务超出设备缓存容量');let needed=this.usage(device)+bytes-this.limit(device);const eligible=this.rows.filter(x=>x.deviceId===device&&!x.permanent&&!x.leased&&x.acknowledged).sort((a,b)=>a.time-b.time);const chosen=[];for(const row of eligible){if(needed<=0)break;chosen.push(row);needed-=row.bytes;}if(needed>0)throw Error('缓存已满，待返图任务受保护，请增大容量或选择永久保存');for(const row of chosen){if(!within(this.root,row.path))throw Error('缓存路径越界');fs.rmSync(row.path,{recursive:true,force:true});this.rows=this.rows.filter(x=>x.id!==row.id);}this.save();}
 isExpired(row, now = Date.now()) {
  return !row.permanent && !row.leased && row.acknowledged === true && now - row.time >= 24 * 60 * 60 * 1000;
 }
 removeExpired(id) {
  const row = this.rows.find(item => item.id === id);
  if (!row || !this.isExpired(row)) return false;
  const root = fs.realpathSync(this.root), folder = path.resolve(root, id);
  if (path.dirname(folder) !== root || path.resolve(row.path) !== folder) throw Error('缓存路径越界');
  if (fs.existsSync(folder)) {
   if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder) throw Error('缓存目录无效');
   const entries=fs.readdirSync(folder,{withFileTypes:true});
   const name=safeName(row.name);
   if(entries.some(entry=>!entry.isFile()||![name,name+'.part'].includes(entry.name)))throw Error('缓存目录含未知文件');
   for(const entry of entries)fs.unlinkSync(path.join(folder,entry.name));
   fs.rmdirSync(folder);
  }
  this.rows=this.rows.filter(item=>item!==row);
  this.save();
  return true;
 }
 async promote(entryId,target){const row=this.rows.find(x=>x.id===entryId);if(!row)throw Error('缓存条目不存在');fs.mkdirSync(target,{recursive:true});const real=fs.realpathSync(target);if(within(this.root,real)||within(real,this.root))throw Error('永久目录不能与缓存重叠');const folder=path.join(real,row.id);fs.mkdirSync(folder,{recursive:false});try{for(const name of fs.readdirSync(row.path)){safeName(name);const from=path.join(row.path,name);if(!fs.lstatSync(from).isFile())throw Error('不支持子目录或链接');const to=path.join(folder,name);await fs.promises.copyFile(from,to,fs.constants.COPYFILE_EXCL);if(await digest(from)!==await digest(to))throw Error('永久保存校验失败');}row.permanent=true;row.permanentPath=folder;this.save();return folder;}catch(e){fs.rmSync(folder,{recursive:true,force:true});throw e;}}
}
module.exports={Storage};
