'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {Library,CloudArchive,archiveUrl,parseArchive,pictureType,variants}=require('../desktop/imports.cjs');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
function validStaticNp3Bytes(withUdc = false) {
 const rows = new Map([
  [0x100, Buffer.from('0310')],
  [0x200, Buffer.alloc(20)],
  [0x300, Buffer.from([0, 32])]
 ]);
 Buffer.from('T045 TEST NP3').copy(rows.get(0x200));
 const rawHex = [
  '0000', 'ff01', '7a04', '7804', 'ff04', 'ff04', 'ff04', 'ff04', 'ff00', 'ff00',
  'ff04', 'ff01', 'ff01', 'ff01', 'ff01', 'ff01', 'ff01', 'ff0a', '8404', 'ff04',
  'ff04', '8001', '8001', '7b01', '8a01', '7101', '9401'
 ];
 rawHex.forEach((hex, i) => rows.set((i + 4) * 256, Buffer.from(hex, 'hex')));
 rows.set(0x1f00, Buffer.from('71717694768f85ad8a588085947694808085717b7153767601010100', 'hex'));
 rows.set(0x2000, Buffer.from('80508f80800080a880f09480010101009e018001', 'hex'));
 if (withUdc) rows.set(0x2, Buffer.alloc(578, 1));
 const out = [Buffer.from([78, 67, 80, 0])];
 for (const [tag, value] of rows) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(tag);
  head.writeUInt32BE(value.length, 4);
  out.push(head, value);
 }
 out.push(Buffer.alloc(4));
 return Buffer.concat(out);
}
const bytes=validStaticNp3Bytes(),next=Buffer.from(bytes);
next.write('NEW',24);
function recipe(data=bytes,name='Moss.NP3'){
 return {id:'abc',name:'Moss',creator:'Artist',np3:{status:'review',fileName:name,downloadUrl:'https://raw.githubusercontent.com/shouryan01/Nikon-Recipes/main/Moss.NP3',sha256:hash(data)}};
}
const script=recipes=>'window.__NIKON_ARCHIVE__ = '+JSON.stringify({meta:{total:recipes.length},recipes})+';';
function fixture(){
 const root=fs.mkdtempSync(path.join(process.env.TEMP,'archive-'));
 const lib=new Library(path.join(root,'library'));
 const info={lib,root,rows:[recipe()],data:bytes,requests:0};
 info.get=async(url,opts)=>{
  if(url.endsWith('.js'))return info.cached?new Response(null,{status:304}):new Response(info.script||script(info.rows),{headers:{etag:'tag'}});
  info.requests++;return new Response(info.data);
 };
 info.cloud=new CloudArchive(lib,new Map(),info.get);
 return info;
}
test('T076 仅解析 JSON，拒绝脚本、重复 ID、危险地址、伪样片和超大图片',()=>{
 assert.throws(()=>parseArchive(script([recipe()])+'alert(1)'));
 assert.throws(()=>parseArchive(script([recipe(),recipe()])));
 assert.throws(()=>parseArchive(script([])));
 for(const u of ['http://127.0.0.1/x.np3','https://a@raw.githubusercontent.com/shouryan01/Nikon-Recipes/a.np3','https://raw.githubusercontent.com/other/a.np3'])assert.throws(()=>archiveUrl(u,'file'));
 assert.throws(()=>pictureType(bytes));
 const png=Buffer.alloc(24);png.write('89504e470d0a1a0a','hex');png.write('IHDR',12);png.writeUInt32BE(99999,16);png.writeUInt32BE(500,20);
 assert.throws(()=>pictureType(png));png.writeUInt32BE(500,16);assert.equal(pictureType(png),'png');
 assert.deepEqual(variants('24Look.NP3'),['24look','24look']);
});
test('T076 编号及摘要改名、大小写、回滚重启、归档锁定导出、双键防复活',async()=>{
 const f=fixture(),{lib,cloud}=f;
 const src=path.join(f.root,'01_Moss_abcdef.np3');fs.writeFileSync(src,bytes);
 await lib.import([src]);const item=lib.items[0];item.favorite=true;
 const p=await cloud.sync();assert.equal(p.renamed,1);assert.equal(f.requests,0);
 assert.equal(lib.items[0].id,item.id);assert.equal(lib.items[0].favorite,true);
 assert.ok(!fs.existsSync(item.file));assert.ok(cloud.skip(item.name,''));assert.ok(cloud.skip('other',item.sha256));
 assert.deepEqual(fs.readFileSync(src),bytes);
 f.rows=[recipe(next,'MOSS.np3')];f.data=next;
 assert.equal((await cloud.sync()).replaced,1);
 assert.deepEqual(fs.readdirSync(path.dirname(item.file)),['MOSS.np3']);
 assert.deepEqual(fs.readFileSync(lib.items[0].file),next);
 const code=fs.readFileSync(path.join(__dirname,'../desktop/main.cjs'),'utf8');
 let locked;
 vm.runInNewContext(code.slice(code.indexOf(" bind('export-locked'"),code.indexOf(" bind('set-raw-lock'")),{
  cloud,library:lib,bind:(_,fn)=>locked=fn,queue:{jobs:[]},exportResults:[],
  attachAppliedFilters:files=>[...files,{kind:'raw',id:'photo',recipeLocked:true,lockedFilter:{np3Id:item.id,np3Sha256:item.sha256}}],
  prepareDesktopExport:x=>x,submitDesktopExports:x=>x});
 const [batch]=await locked({});assert.deepEqual(fs.readFileSync(batch.phoneRecipe.file),bytes);
 f.cached=true;assert.equal((await cloud.sync()).updated,0);
 assert.equal(cloud.restore(),1);
 const restarted=new Library(lib.root);await new CloudArchive(restarted,new Map(),f.get).sync();
 assert.deepEqual(fs.readFileSync(restarted.items[0].file),bytes);
 assert.equal(restarted.items[0].name,'Moss.NP3');
});
test('T076 同名异作者、缺文件和摘要异常不覆盖',async()=>{
 const f=fixture(),src=path.join(f.root,'Moss.NP3');fs.writeFileSync(src,bytes);
 await f.lib.import([src]);f.lib.items[0].creator='Other';
 const b=Buffer.from(bytes);b[14]=48;
 f.rows=[recipe(b),{id:'missing',name:'Missing'}];f.data=b;
 const p=await f.cloud.sync();assert.equal(p.missing,1);assert.equal(p.conflicts.length,1);
 f.data=bytes;f.rows[0]=recipe(next);assert.equal((await f.cloud.sync()).failed.length,1);
 f.rows=[recipe(bytes,'../bad.np3'),f.rows[1]];assert.equal((await f.cloud.sync()).failed.length,1);
 assert.deepEqual(fs.readFileSync(f.lib.items[0].file),bytes);
});
test('T076 写盘中断回滚，连续解析失败止损，断网保留',async()=>{
 const f=fixture();await f.cloud.sync();f.rows=[recipe(next)];f.data=next;
 f.lib.save=()=>{throw Error('disk')};
 assert.match((await f.cloud.sync()).failed[0],/disk/);assert.deepEqual(fs.readFileSync(f.lib.items[0].file),bytes);
 f.script='bad';await f.cloud.sync();assert.match((await f.cloud.sync()).error,/结构变更/);
 f.cloud.request=async()=>{throw Error('offline')};assert.match((await f.cloud.sync()).error,/offline/);
 assert.equal(f.cloud.rows.length,1);
});
test('T076 请求并发最多三路并支持取消',async()=>{
 const {cloud}=fixture();let peak=0,running=0;
 cloud.request=async()=>{peak=Math.max(peak,++running);await new Promise(r=>setTimeout(r,12));running--;return new Response(bytes);};
 await Promise.all(Array.from({length:8},()=>cloud.get(recipe().np3.downloadUrl,'file')));assert.equal(peak,3);
 const work=cloud.sync();cloud.controller.abort();assert.match((await work).error,/取消/);
});

