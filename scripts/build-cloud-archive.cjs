'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Library,CloudArchive}=require('../desktop/imports.cjs');
const {safeName}=require('../desktop/core.cjs');
const {parseNp3}=require('../desktop/np3.cjs');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function build(){
 const root=fs.mkdtempSync(path.join(process.env.TEMP,'snapshot-'));
 const cloud=new CloudArchive(new Library(path.join(root,'library')));
 cloud.controller=new AbortController();
 const rows=await cloud.catalog(false);
 if(rows.length!==151)throw Error('上游数量变化，请复核');
 const dir=path.join(root,'bundle');
 fs.mkdirSync(path.join(dir,'np3'),{recursive:true});
 const catalog=JSON.stringify(rows);
 fs.writeFileSync(path.join(dir,'catalog.json'),catalog);
 const entries=[],pending=[...rows];
 async function download(){
  while(pending.length){
   const r=pending.shift(),n=r.np3,entry={id:r.id};
   entries.push(entry);
   if(!n){entry.reason='网站未提供 NP3';continue;}
   const {data,hash}=await cloud.get(n.downloadUrl,'file');
   if(hash!==n.sha256)throw Error('下载摘要不符 '+r.id);
   let parsed;
   try{parsed=parseNp3(data);}catch(e){entry.reason=e.message;entry.rejectedSha256=hash;continue;}
   Object.assign(entry,{file:safeName(n.fileName),sha256:hash,mode:parsed.renderMode});
   fs.writeFileSync(path.join(dir,'np3',entry.file),data,{flag:'wx'});
  }
 }
 await Promise.all([download(),download(),download()]);
 const manifest={source:'https://aaronyfdesign.github.io/nikon-colorscheme-archive/data/nikon-recipes.js',created:new Date().toISOString(),catalogSha256:hash(catalog),entries};
 if(entries.filter(x=>x.file).length!==141)throw Error('兼容数量变化，请复核');
 fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,2));
 fs.renameSync(dir,path.resolve(__dirname,'../assets/bundled-cloud-archive'));
 console.log(manifest.catalogSha256,entries.length,entries.filter(x=>x.mode==='sdk-exact').length,entries.filter(x=>!x.file));
}
build().catch(e=>{console.error(e);process.exitCode=1;});
