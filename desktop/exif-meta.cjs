'use strict';
const fs = require('node:fs');
const path = require('node:path');

const IFD0 = new Set([271,272,274,305,306,315,33432]);
const EXIF = new Set([33434,33437,34850,34855,36867,36868,37380,37381,37383,37384,37385,37386,
 37520,37521,37522,40961,40962,40963,41495,41986,41987,41989,41990,42033,42034,42035,42036]);
const sizes = [0,1,1,2,4,8,1,1,2,4,8,4,8];
const empty = () => ({ ifd0: new Map(), exif: new Map(), gps: new Map() });

function parseTiff(read, length) {
 const result = empty(), header = read(0, 8);
 const endian = header.toString('ascii', 0, 2), le = endian === 'II';
 if (endian !== 'II' && endian !== 'MM') return result;
 const u16 = (b,i) => le ? b.readUInt16LE(i) : b.readUInt16BE(i);
 const u32 = (b,i) => le ? b.readUInt32LE(i) : b.readUInt32BE(i);
 if (u16(header,2) !== 42) return result;
 function directory(offset, allowed, target) {
  const pointers = {};
  if (offset < 8 || offset > length - 2) return pointers;
  const count = u16(read(offset,2),0);
  if (count > 1024 || offset + 2 + count*12 > length) return pointers;
  const rows = read(offset+2,count*12);
  for (let i=0; i<rows.length; i+=12) {
   const tag=u16(rows,i), type=u16(rows,i+2), n=u32(rows,i+4), size=(sizes[type]||0)*n;
   if (target === result.ifd0 && [34665,34853].includes(tag) && type===4 && n===1) pointers[tag]=u32(rows,i+8);
   if (!allowed(tag) || !size || size>65533) continue;
   const at=u32(rows,i+8);
   if(size>4 && (at<8 || at+size>length))continue;
   const data=Buffer.from(size<=4 ? rows.subarray(i+8,i+8+size) : read(at,size));
   if (!le) {
    if ([3,8].includes(type)) data.swap16();
    else if ([4,5,9,10,11].includes(type)) data.swap32();
    else if (type===12) data.swap64();
   }
   target.set(tag,{tag,type,count:n,data});
  }
  return pointers;
 }
 const pointers=directory(u32(header,4),tag=>IFD0.has(tag),result.ifd0);
 if(pointers[34665])directory(pointers[34665],tag=>EXIF.has(tag),result.exif);
 if(pointers[34853])directory(pointers[34853],tag=>tag<=31,result.gps);
 return result;
}

function readExif(fileOrBuffer) {
 let fd;
 try {
  const buffer=Buffer.isBuffer(fileOrBuffer)?fileOrBuffer:null;
  if(!buffer)fd=fs.openSync(fileOrBuffer,'r');
  const size=buffer?buffer.length:fs.fstatSync(fd).size;
  const read=(off,len)=>{
   if(off<0||len<0||off+len>size)throw Error('EXIF 越界');
   if(buffer)return buffer.subarray(off,off+len);
   const data=Buffer.alloc(len);
   if(fs.readSync(fd,data,0,len,off)!==len)throw Error('EXIF 读取不完整');
   return data;
  };
  if(size<8)return empty();
  if(read(0,2).readUInt16BE()!==0xffd8)return parseTiff(read,size);
  for(let off=2, segments=0;off<size-3&&segments<1024;segments++){
   const marker=read(off,4), code=marker[1], len=marker.readUInt16BE(2);
   if(marker[0]!==255||code===0xda||code===0xd9||len<2||off+2+len>size)break;
   if(code===0xe1&&len>=16&&read(off+4,6).equals(Buffer.from('Exif\0\0'))) {
    return parseTiff((pos,n)=>read(off+10+pos,n),len-8);
   }
   off+=2+len;
  }
 } catch (_) { /* 可选元数据损坏时仍允许显影。 */ }
 finally { if(fd!==undefined)fs.closeSync(fd); }
 return empty();
}

function readSidecarOriginalExif(rawPath, hintDirs = []) {
 const stem=path.parse(rawPath).name.toLowerCase();
 for(const dir of new Set([path.dirname(rawPath),...hintDirs.filter(x=>typeof x==='string'&&path.isAbsolute(x))])){
  try {
   const files=fs.readdirSync(dir,{withFileTypes:true});
   const match=files.find(e=>e.isFile() && /\.jpe?g$/i.test(e.name) && path.parse(e.name).name.toLowerCase()===stem);
   if(match){
    const meta=readExif(path.join(dir,match.name));
    if(meta.ifd0.size||meta.exif.size||meta.gps.size)return meta;
   }
  } catch (_) { /* 同源 JPEG 为可选项。 */ }
 }
 return empty();
}

function number(tag,type,value) {
 const data=Buffer.alloc(sizes[type]);
 if(type===3)data.writeUInt16LE(value);else data.writeUInt32LE(value);
 return {tag,type,count:1,data};
}
function ascii(tag,value) {
 const data=Buffer.from(String(value)+'\0');
 return {tag,type:2,count:data.length,data};
}

function tiffMetadata(meta, { width, height, orientation=1, raster=[], pixels=null }={}) {
 const ifd0=new Map(meta?.ifd0), exif=new Map(meta?.exif), gps=new Map(meta?.gps);
 ifd0.set(274,number(274,3,orientation));
 exif.set(40961,number(40961,3,1));
 if(width)exif.set(40962,number(40962,4,width));
 if(height)exif.set(40963,number(40963,4,height));
 for(const row of raster)ifd0.set(row.tag,row);
 const tables=[ifd0,exif,gps].filter(x=>x.size);
 ifd0.set(34665,number(34665,4,0));
 if(gps.size)ifd0.set(34853,number(34853,4,0));
 let cursor=8;
 const offsets=tables.map(t=>{const off=cursor;cursor+=6+t.size*12;return off;});
 ifd0.set(34665,number(34665,4,offsets[1]));
 if(gps.size)ifd0.set(34853,number(34853,4,offsets[2]));
 const header=Buffer.alloc(cursor), chunks=[];
 header.write('II'); header.writeUInt16LE(42,2); header.writeUInt32LE(8,4);
 let stripOffset;
 tables.forEach((table,i)=>{
  let at=offsets[i];
  header.writeUInt16LE(table.size,at);at+=2;
  for(const {tag,type,count,data} of [...table.values()].sort((a,b)=>a.tag-b.tag)){
   header.writeUInt16LE(tag,at);header.writeUInt16LE(type,at+2);header.writeUInt32LE(count,at+4);
   if(data.length<=4)data.copy(header,at+8);
   else{
    header.writeUInt32LE(cursor,at+8);chunks.push(data);cursor+=data.length;
    if(cursor%2){chunks.push(Buffer.alloc(1));cursor++;}
   }
   if(i===0&&tag===273)stripOffset=at+8;
   at+=12;
  }
 });
 if(pixels){
  if(stripOffset===undefined||cursor+pixels.length>0xffffffff)throw Error('TIFF文件超出 Classic TIFF 边界');
  header.writeUInt32LE(cursor,stripOffset);chunks.push(pixels);
 }
 return Buffer.concat([header,...chunks]);
}

function buildExifSegment(meta, dims) {
 const safe={ifd0:new Map(meta?.ifd0),exif:new Map(meta?.exif),gps:new Map(meta?.gps)};
 for(const map of Object.values(safe))for(const [tag,row] of map){
  if(row.data.length>1024){
   if(row.type===2)map.set(tag,ascii(tag,row.data.subarray(0,255).toString('utf8').replace(/\0.*$/s,'')));
   else map.delete(tag);
  }
 }
 let tiff=tiffMetadata(safe,dims);
 if(tiff.length>65527){
  const largest=Object.values(safe).flatMap(map=>[...map].filter(([,row])=>row.data.length>64).map(([tag,row])=>({map,tag,size:row.data.length}))).sort((a,b)=>b.size-a.size);
  for(const row of largest){row.map.delete(row.tag);tiff=tiffMetadata(safe,dims);if(tiff.length<=65527)break;}
 }
 const payload=Buffer.concat([Buffer.from('Exif\0\0'),tiff]);
 if(payload.length>65533)throw Error('EXIF APP1 过大');
 const head=Buffer.from([255,225,0,0]);head.writeUInt16BE(payload.length+2,2);
 return Buffer.concat([head,payload]);
}

module.exports={readExif,readSidecarOriginalExif,buildExifSegment,tiffMetadata,number,ascii};
