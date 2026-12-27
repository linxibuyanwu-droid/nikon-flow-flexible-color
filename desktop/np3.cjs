const fs=require('node:fs');
const crypto=require('node:crypto');
const {TextDecoder}=require('node:util');

// 对已核验的静态 Flexible Color 契约作精确映射，并支持已验证的 578 字节 UDC 预计算曲线块与 0x1400=8001 中性零。
const fieldNames=['sharpness','middleRangeSharpness','clarity','contrast','highlight','shadow','whiteLevel','blackLevel','saturation'];
for(const color of ['red','orange','yellow','green','cyan','blue','purple','magenta'])for(const part of ['hue','saturation','lightness'])fieldNames.push(`blender.${color}.${part}`);
for(const wheel of ['shadow','midtone','highlight'])for(const part of ['hue','saturation','lightness'])fieldNames.push(`grading.${wheel}.${part}`);
fieldNames.push('blending','balance');
Object.freeze(fieldNames);
function fail(message){throw Error('NP3：'+message);}
function range(value,min,max,label){if(!Number.isFinite(value)||value<min||value>max)fail(label+'超出已验证范围');return value;}
function validateValues(values){
 if(!Array.isArray(values)||values.length!==44)fail('必须有44个参数');
 values.forEach((v,i)=>{
  const limits=i===0?[-3,9]:i<3?[-5,5]:i>=33&&i<42?(i%3===0?[0,359]:i%3===1?[0,100]:[-100,100]):i===42?[0,100]:[-100,100];
  range(v,...limits,fieldNames[i]);
  if(!Number.isInteger(v*(i<3?4:1)))fail(fieldNames[i]+'步长无效');
 });
 return values;
}
function parseUdcBlock(buf){
 if(!Buffer.isBuffer(buf)||buf.length!==578)fail('自定义曲线UDC长度无效');
 if(buf.subarray(0,2).toString('ascii')!=='I0')fail('自定义曲线UDC魔数无效');
 const pointCount=buf[8];
 if(pointCount<2||pointCount>20)fail('自定义曲线UDC控制点数无效');
 for(let i=49;i<64;i++)if(buf[i]!==0)fail('自定义曲线UDC保留位无效');
 const lut257=new Array(257);
 for(let i=0;i<257;i++){
  const v=buf.readUInt16BE(64+i*2);
  if(v<0||v>32767)fail('自定义曲线UDC查表值越界');
  lut257[i]=v;
 }
 const preview33=[];
 for(let i=0;i<=256;i+=8)preview33.push(Math.round((lut257[i]/32767)*255));
 return {
  blackIn:buf[2],
  whiteIn:buf[3],
  blackOut:buf[4],
  whiteOut:buf[5],
  gamma:buf.readUInt16BE(6),
  pointCount,
  lut257,
  preview33,
  sha256:crypto.createHash('sha256').update(buf).digest('hex')
 };
}
function buildUdcLut16(lut257){
 if(!Array.isArray(lut257)||lut257.length!==257)fail('自定义曲线UDC LUT长度须为257');
 for(let i=0;i<257;i++){
  const v=lut257[i];
  if(!Number.isInteger(v)||v<0||v>32767)fail('自定义曲线UDC LUT项超出0..32767');
 }
 const out=new Uint16Array(65536);
 for(let v=0;v<65536;v++){
  const pos=(v*256)/65535;
  const lo=Math.floor(pos);
  const hi=lo<256?lo+1:256;
  const frac=pos-lo;
  const raw15=lut257[lo]+(lut257[hi]-lut257[lo])*frac;
  out[v]=Math.max(0,Math.min(65535,Math.round((raw15/32767)*65535)));
 }
 return out;
}
function applyUdcLut16(rgb16,lut16){
 if(!Buffer.isBuffer(rgb16)||rgb16.length<6||rgb16.length%6!==0)fail('RGB16像素缓冲区无效');
 if(!(lut16 instanceof Uint16Array)||lut16.length!==65536)fail('16-bit曲线LUT表无效');
 const out=Buffer.allocUnsafe(rgb16.length);
 for(let i=0;i<rgb16.length;i+=2){
  const mapped=lut16[rgb16[i]|(rgb16[i+1]<<8)];
  out[i]=mapped&0xff;
  out[i+1]=(mapped>>8)&0xff;
 }
 return out;
}
// Nikon 978 B UDC 曲线作用于 BT.601 YCbCr 亮度分量 Y（保持 Cb/Cr 不变）。
// 经 NX Studio 1.11.0 04_japanesque_aras × 10 张 Z30 实拍标定：ΔE2000 3.6783 → 0.5075（降幅 86.2%）。
function applyUdcLuma601Lut16(rgb16,lut16){
 if(!Buffer.isBuffer(rgb16)||rgb16.length<6||rgb16.length%6!==0)fail('RGB16像素缓冲区无效');
 if(!(lut16 instanceof Uint16Array)||lut16.length!==65536)fail('16-bit曲线LUT表无效');
 const out=Buffer.allocUnsafe(rgb16.length);
 for(let i=0;i<rgb16.length;i+=6){
  const r=rgb16[i]|(rgb16[i+1]<<8);
  const g=rgb16[i+2]|(rgb16[i+3]<<8);
  const b=rgb16[i+4]|(rgb16[i+5]<<8);
  const y=0.299*r+0.587*g+0.114*b;
  const yi=y<=0?0:y>=65535?65535:((y+0.5)|0);
  const d=lut16[yi]-y;
  let nr=(r+d+0.5)|0;
  let ng=(g+d+0.5)|0;
  let nb=(b+d+0.5)|0;
  if(nr<0)nr=0;else if(nr>65535)nr=65535;
  if(ng<0)ng=0;else if(ng>65535)ng=65535;
  if(nb<0)nb=0;else if(nb>65535)nb=65535;
  out[i]=nr&0xff;out[i+1]=nr>>8;
  out[i+2]=ng&0xff;out[i+3]=ng>>8;
  out[i+4]=nb&0xff;out[i+5]=nb>>8;
 }
 return out;
}
function parseNp3(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<32||bytes.length>4*1024*1024)fail('文件大小异常');
 if(!bytes.subarray(0,4).equals(Buffer.from([78,67,80,0])))fail('文件头无效');
 const blocks=new Map();let pos=4,ended=false;
 while(pos+4<=bytes.length){
  const tag=bytes.readUInt32BE(pos);pos+=4;
  if(!tag){ended=true;break;}
  if(pos+4>bytes.length)fail('TLV长度截断');
  const length=bytes.readUInt32BE(pos);pos+=4;
  if(length>bytes.length-pos)fail('TLV越界');
  if(blocks.has(tag))fail('重复字段0x'+tag.toString(16));
  blocks.set(tag,bytes.subarray(pos,pos+length));pos+=length;
 }
 if(!ended||pos!==bytes.length)fail('结束标记或尾部无效');
 const required=(tag,length)=>{const b=blocks.get(tag);if(!b||b.length!==length)fail('字段缺失或长度错误0x'+tag.toString(16));return b;};
 const schema=required(0x100,4).toString('ascii');
 if(!['0300','0310'].includes(schema))fail('不支持的Schema '+schema);
 if(required(0x300,2).readUInt16BE(0)!==0x20)fail('当前仅支持Flexible Color基底');
 const name=required(0x200,20);let label;
 try{label=new TextDecoder(name[0]===0&&name[1]!==0||name.some(b=>b>127)?'utf-16be':'utf-8',{fatal:true}).decode(name).split('\0')[0].trim();}catch(_){fail('名称编码无效');}
 const known=new Set([2,0x100,0x200,0x300,0x1f00,0x2000,0x10100]);
 for(let tag=0x400;tag<=0x1e00;tag+=0x100){known.add(tag);required(tag,2);}
 for(const tag of blocks.keys()){
  if(!known.has(tag))fail('未知字段0x'+tag.toString(16));
 }
 const udc=blocks.has(2)?parseUdcBlock(blocks.get(2)):null;
 // 未参与44字段映射的传统参数必须保持已核验的禁用编码（0x1400 为 Nikon Quick Sharp，允许 ff01 禁用或 [-2..+7] 整数档位 7e..87 步长 01）。
 const disabled={0x400:'0000',0x500:'ff01',0x800:'ff04',0x900:'ff04',0xa00:'ff04',0xb00:'ff04',0xc00:'ff00',0xd00:'ff00',0xe00:'ff04',0xf00:'ff01',0x1000:'ff01',0x1100:'ff01',0x1200:'ff01',0x1300:'ff01',0x1500:'ff0a',0x1700:'ff04',0x1800:'ff04'};
 for(const [tag,hex]of Object.entries(disabled))if(blocks.get(Number(tag)).toString('hex')!==hex)fail('未映射的自动/传统控制字段0x'+Number(tag).toString(16));
 const b1400=blocks.get(0x1400);
 let control1400,quickSharp=null;
 if(b1400.toString('hex')==='ff01'){
  control1400='disabled';
 }else if(b1400[1]===1&&b1400[0]>=126&&b1400[0]<=135){
  control1400='quick-sharp';
  quickSharp=b1400[0]-128;
 }else{
  fail('未映射的自动/传统控制字段0x1400');
 }
 const sharp=tag=>{const b=required(tag,2);if([0,1,255].includes(b[0])||b[1]!==4)fail('锐度/清晰度自动项或步长未支持');return (b[0]-128)/4;};
 const values=[sharp(0x600),sharp(0x1600),sharp(0x700)];
 for(let tag=0x1900;tag<=0x1e00;tag+=0x100){
  const b=required(tag,2);
  if(udc&&tag<=0x1d00){
   if(b.toString('hex')!=='0101')fail('自定义曲线UDC影调占位不符');
   values.push(0);
  }else{
   if([0,1,255].includes(b[0])||b[1]!==1)fail('亮度/色彩自动项或曲线占位未支持');
   values.push(b[0]-128);
  }
 }
 const blender=required(0x1f00,28);
 if(!blender.subarray(24).equals(Buffer.from([1,1,1,0])))fail('Color Blender扩展标志未支持');
 for(let i=0;i<24;i++)values.push(blender[i]-128);
 const grading=required(0x2000,20);
 if(!grading.subarray(12,16).equals(Buffer.from([1,1,1,0]))||grading[17]!==1||grading[19]!==1)fail('Color Grading扩展标志未支持');
 for(let i=0;i<3;i++){
  if((grading[i*4]&0xf0)!==0x80)fail('Color Grading色相标志未支持');
  values.push(((grading[i*4]&15)<<8)|grading[i*4+1],grading[i*4+2]-128,grading[i*4+3]-128);
 }
 values.push(grading[16]-128,grading[18]-128);validateValues(values);
 if(blocks.has(0x10100)){const b=blocks.get(0x10100);try{const s=new TextDecoder('utf-8',{fatal:true}).decode(b);if(s.replace(/\0+$/,'').length>256||/\0[^\0]/.test(s))fail('注释长度或填充无效');}catch(e){fail('注释编码或长度无效');}}
 const hasUdc=Boolean(udc);
 const renderMode=hasUdc?'sdk-plus-udc':'sdk-exact';
 const contract=hasUdc?'flexible-static-44-udc-v1':'flexible-static-44-v1';
 return {schema,label,base:32,values,fields:Object.fromEntries(fieldNames.map((name,i)=>[name,values[i]])),sha256:crypto.createHash('sha256').update(bytes).digest('hex'),contract,hasUdc,renderMode,control1400,quickSharp,udc};
}
function readNp3(file){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size<32||stat.size>4*1024*1024)fail('须为4MiB以内普通NP3文件');return parseNp3(fs.readFileSync(file));}
function encodeParameters(profile){validateValues(profile.values);return 'NIKONFLOW_FLEXIBLE_44_V1\n'+profile.values.join(' ')+'\n';}
module.exports={parseNp3,readNp3,encodeParameters,validateValues,fieldNames,parseUdcBlock,buildUdcLut16,applyUdcLut16,applyUdcLuma601Lut16};

// Adobe/Iridas 三维表以红通道为最快变化的轴。计算全过程保持浮点，最后一次量化为 RGB16。
const cubeLimit=24*1024*1024;
function parseCubeLut(input){
 if(typeof input!=='string'&&!Buffer.isBuffer(input))throw Error('需要文本或 Buffer');
 if(Buffer.byteLength(input)>cubeLimit)throw Error('LUT 超过 24 MiB');
 const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(input));
 let title='',size=0,data,count=0;
 const seen=new Set(),domain={DOMAIN_MIN:[0,0,0],DOMAIN_MAX:[1,1,1]};
 const number=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/;
 function triple(parts){
  if(parts.length!==3||parts.some(v=>!number.test(v)||!Number.isFinite(Number(v))))throw Error('LUT 数值无效');
  return parts.map(Number);
 }
 for(const row of text.matchAll(/[^\r\n]+/g)){
  if(row[0].length>4096)throw Error('LUT 行过长');
  const line=row[0].trim();
  if(!line||line.startsWith('#'))continue;
  const header=line.match(/^TITLE\s+"([^"]{0,256})"\s*(?:#.*)?$/);
  const parts=line.split('#',1)[0].trim().split(/\s+/);
  const key=parts[0];
  if(['TITLE','LUT_3D_SIZE','DOMAIN_MIN','DOMAIN_MAX'].includes(key)){
   if(seen.has(key)||count)throw Error('LUT 头重复或位置错误');
   seen.add(key);
   if(key==='TITLE'){
    if(!header)throw Error('LUT 标题格式错误');
    title=header[1];
   }else if(key==='LUT_3D_SIZE'){
    if(parts.length!==2||!/^\d+$/.test(parts[1])||+parts[1]<2||+parts[1]>65)throw Error('LUT 阶数须为 2–65');
    size=+parts[1];data=new Float64Array(size**3*3);
   }else domain[key]=triple(parts.slice(1));
   continue;
  }
  if(!size||key==='LUT_1D_SIZE')throw Error('仅支持标准 LUT_3D_SIZE 三维表');
  const values=triple(parts);
  if(count>=data.length||values.some(x=>x<0||x>1))throw Error('LUT 输出值或点数越界');
  data.set(values,count);count+=3;
 }
 const {DOMAIN_MIN:domainMin,DOMAIN_MAX:domainMax}=domain;
 if(!data||count!==data.length)throw Error('LUT 点数不匹配');
 if(domainMin.some((a,i)=>!(domainMax[i]>a)||!Number.isFinite(domainMax[i]-a)))throw Error('LUT 输入域无效');
 return {presetType:'cube',renderMode:'sdk-cube16',contract:'cube-tetrahedral-rgb16-v1',hasUdc:false,
  title,label:title||'3D LUT',size,domainMin,domainMax,data,sha256:crypto.createHash('sha256').update(input).digest('hex')};
}
function readCubeLut(file){
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.isSymbolicLink()||!st.size||st.size>cubeLimit)throw Error('须为 24 MiB 以内普通 .cube 文件');
 return parseCubeLut(fs.readFileSync(file));
}
const cubeProfiles=new Map();
function readPreset(file){
 if(!/\.cube$/i.test(file))return readNp3(file);
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.isSymbolicLink()||!st.size||st.size>cubeLimit)throw Error('LUT 文件无效');
 const bytes=fs.readFileSync(file),hash=crypto.createHash('sha256').update(bytes).digest('hex');
 if(!cubeProfiles.has(hash)){
  if(cubeProfiles.size>=3)cubeProfiles.delete(cubeProfiles.keys().next().value);
  cubeProfiles.set(hash,parseCubeLut(bytes));
 }
 return cubeProfiles.get(hash);
}
function cubeFormats(formats='raw_nksc_jpg'){
 if(formats==='raw_nksc_only')throw Error('3D LUT 不能生成 NKSC，请改选 JPEG 或 TIFF');
 if(['raw_nksc_jpg','jpg_only'].includes(formats))return 'jpg_only';
 if(['raw_nksc_tiff16','tiff16_only'].includes(formats))return 'tiff16_only';
 if(['raw_nksc_jpg_tiff16','jpg_tiff16'].includes(formats))return 'jpg_tiff16';
 throw Error('不支持的 LUT 输出格式');
}
function applyCubeLut16(rgb16,lut,strength=1){
 if(!Buffer.isBuffer(rgb16)||rgb16.length%6||!Number.isFinite(strength)||strength<0||strength>1)throw Error('RGB16 或 LUT 强度无效');
 const {size:n,data:t,domainMin:lo,domainMax:hi}=lut;
 if(!Number.isInteger(n)||n<2||n>65||t?.length!==n**3*3)throw Error('无效 LUT 表');
 const out=Buffer.allocUnsafe(rgb16.length);
 const pos=(v,k)=>Math.max(0,Math.min(1,(v/65535-lo[k])/(hi[k]-lo[k])))*(n-1);
 for(let offset=0;offset<rgb16.length;offset+=6){
  const r=pos(rgb16.readUInt16LE(offset),0),g=pos(rgb16.readUInt16LE(offset+2),1),b=pos(rgb16.readUInt16LE(offset+4),2);
  const i=Math.min(n-2,Math.floor(r)),j=Math.min(n-2,Math.floor(g)),k=Math.min(n-2,Math.floor(b));
  const a=3*(i+n*(j+n*k)),d=a+3*(1+n+n*n);
  let x=r-i,y=g-j,z=b-k,u=3,v=3*n,w=3*n*n,q;
  // 以三个小数坐标降序选取四面体的两条中间棱。
  if(x<y){q=x;x=y;y=q;q=u;u=v;v=q;}
  if(y<z){q=y;y=z;z=q;q=v;v=w;w=q;}
  if(x<y){q=x;x=y;y=q;q=u;u=v;v=q;}
  for(let c=0;c<3;c++){
   const f=t[a+c]*(1-x)+t[a+u+c]*(x-y)+t[a+u+v+c]*(y-z)+t[d+c]*z;
   const raw=rgb16.readUInt16LE(offset+2*c);
   out.writeUInt16LE(Math.max(0,Math.min(65535,Math.round(raw+(65535*f-raw)*strength))),offset+2*c);
  }
 }
 return out;
}
Object.assign(module.exports,{parseCubeLut,readCubeLut,readPreset,applyCubeLut16,cubeFormats});
