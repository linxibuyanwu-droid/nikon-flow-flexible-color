const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {parseNp3,encodeParameters,validateValues,fieldNames}=require('../desktop/np3.cjs');
const {SdkManager}=require('../desktop/sdk-manager.cjs');
const golden=[-1.5,1,-2,0,0,-5,10,-15,20,-15,-15,-10,20,-10,15,5,45,10,-40,0,5,20,-10,20,0,0,5,-15,-5,-15,-45,-10,-10,80,15,0,0,0,40,240,20,0,30,0];
function blocks(){
 const rows=new Map([[0x100,Buffer.from('0310')],[0x200,Buffer.alloc(20)],[0x300,Buffer.from([0,32])]]);
 Buffer.from('NEGATIVE CY BU').copy(rows.get(0x200));
 const raw=['0000','ff01','7a04','7804','ff04','ff04','ff04','ff04','ff00','ff00','ff04','ff01','ff01','ff01','ff01','ff01','ff01','ff0a','8404','ff04','ff04','8001','8001','7b01','8a01','7101','9401'];
 raw.forEach((hex,i)=>rows.set((i+4)*256,Buffer.from(hex,'hex')));
 rows.set(0x1f00,Buffer.from('71717694768f85ad8a588085947694808085717b7153767601010100','hex'));
 rows.set(0x2000,Buffer.from('80508f80800080a880f09480010101009e018001','hex'));return rows;
}
function pack(rows=blocks()){
 const out=[Buffer.from([78,67,80,0])];for(const [tag,value]of rows){const head=Buffer.alloc(8);head.writeUInt32BE(tag);head.writeUInt32BE(value.length,4);out.push(head,value);}out.push(Buffer.alloc(4));return Buffer.concat(out);
}
test('Negative静态44字段独立金标、名称、摘要、传参契约',()=>{
 const p=parseNp3(pack());assert.equal(p.label,'NEGATIVE CY BU');assert.equal(p.sha256.length,64);
 assert.deepEqual(p.values,golden);assert.equal(fieldNames.length,44);assert.equal(p.fields['grading.highlight.hue'],240);
 const encoded=encodeParameters(p).trim().split(/\s+/);assert.equal(encoded.shift(),'NIKONFLOW_FLEXIBLE_44_V1');assert.deepEqual(encoded.map(Number),golden);
});
test('严格拒绝截断/重复/越界/尾随/格式及超大文件',()=>{
 const b=pack();for(const bad of [b.subarray(0,10),b.subarray(0,b.length-1),Buffer.concat([b,Buffer.from([1])]),Buffer.alloc(32),Buffer.alloc(4*1024*1024+1)])assert.throws(()=>parseNp3(bad),/NP3/);
 const huge=Buffer.from(b);huge.writeUInt32BE(0xffffffff,8);assert.throws(()=>parseNp3(huge),/越界/);
 const duplicate=Buffer.concat([b.subarray(0,-4),b.subarray(4,16),Buffer.alloc(4)]);assert.throws(()=>parseNp3(duplicate),/重复/);
 for(const [tag,value]of [[0x100,Buffer.from('0320')],[0x300,Buffer.from([0,1])],[0x200,Buffer.alloc(19)],[0x600,Buffer.from([128])]]){const r=blocks();r.set(tag,value);assert.throws(()=>parseNp3(pack(r)),/NP3/);}
 const missing=blocks();missing.delete(0x1f00);assert.throws(()=>parseNp3(pack(missing)),/缺失/);
});
test('曲线/未知字段/自动项/非禁用旧控制/保留位均明确拒绝；0x1400 QuickSharp 整数档位放行',()=>{
 for(const [tag,b]of [[2,Buffer.alloc(578)],[0x2100,Buffer.alloc(2)],[0x600,Buffer.from([1,4])],[0x1900,Buffer.from([1,1])],[0x500,Buffer.from([128,1])],[0x1400,Buffer.from([0,1])],[0x1400,Buffer.from([136,1])],[0x1400,Buffer.from([128,4])],[0x1f00,Buffer.alloc(28)],[0x2000,Buffer.alloc(20)]]){const r=blocks();r.set(tag,b);assert.throws(()=>parseNp3(pack(r)),/NP3/);}
 for(const [byte,expected]of [[127,-1],[128,0],[129,1]]){const r0=blocks();r0.set(0x1400,Buffer.from([byte,1]));const p0=parseNp3(pack(r0));assert.equal(p0.control1400,'quick-sharp');assert.equal(p0.quickSharp,expected);assert.equal(p0.renderMode,'sdk-exact');}
});
test('SDK文档范围/步长/非有限值不被夹断；注释与UTF16名称',()=>{
 for(const [i,value]of [[0,9.25],[1,-5.25],[2,0.1],[3,101],[9,-101],[33,360],[34,-1],[42,101],[43,NaN]]){const v=[...golden];v[i]=value;assert.throws(()=>validateValues(v),/NP3/);}
 assert.throws(()=>validateValues(golden.slice(1)),/44/);
 const r=blocks();r.set(0x10100,Buffer.from('test\0\0'));r.get(0x200).fill(0);r.get(0x200).writeUInt16BE(0x4e2d);r.get(0x200).writeUInt16BE(0x6587,2);assert.equal(parseNp3(pack(r)).label,'中文');
 r.set(0x10100,Buffer.from([0xff,0]));assert.throws(()=>parseNp3(pack(r)),/注释/);
});
const base=path.join(process.env.TEMP||'E:/Software/nikonapp/08-Tools/.tmp','t041-tests');fs.mkdirSync(base,{recursive:true});
function fixture(t){
 const root=fs.mkdtempSync(path.join(base,'case-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const raw=path.join(root,'中文 原片.NEF'),np3=path.join(root,'配方.NP3');fs.writeFileSync(raw,'raw original');fs.writeFileSync(np3,pack());
 const sdk=new SdkManager(path.join(root,'sdk'));sdk.config={folder:root};sdk.localRawReady=true;sdk.verifyRuntime=async()=>({folder:root,version:'fixture'});
 return {root,raw,np3,sdk};
}
function stub(sdk,change=()=>{}){
 sdk.run=async(_exe,args)=>{
  assert.notEqual(args[3],'default');const values=fs.readFileSync(args[3],'utf8').trim().split(/\s+/).slice(1).map(Number);assert.deepEqual(values,golden);
  const m={width:2,height:3,bytes_per_component:2,bytes_returned:36,orientation:1,picture_control:32,raw_quality:1,parameter_count:44,flags_verified:true,max_difference:0,parameters:[...values]};
  change(m,args);fs.writeFileSync(args[2]+'.json',JSON.stringify(m));fs.writeFileSync(args[2]+'.rgb',Buffer.alloc(36,3));return {stdout:'NP3_OUTPUT_SUCCESS',stderr:''};
 };
}
test('管理器保留NP3/RAW，受管快照和真实参数摘要，网络能力仍关闭',async t=>{
 const {raw,np3,sdk}=fixture(t);stub(sdk);const result=await sdk.render({rawPath:raw,np3Path:np3});
 assert.equal(result.np3Applied,true);assert.equal(result.colorMode,'Latest/FlexibleColor');assert.deepEqual(result.parameters,golden);
 assert.equal(fs.readFileSync(raw,'utf8'),'raw original');assert.deepEqual(fs.readFileSync(np3),pack());
 assert.equal(fs.existsSync(path.join(result.folder,'preset.json')),true);assert.equal(result.parameterSha256.length,64);
 assert.equal(sdk.state().localRawReady,true);assert.equal(sdk.state().renderReady,false);
});
test('管理器拒绝任何一个锐度/色彩回读偏差及标志质量异常',async t=>{
 const {raw,np3,sdk}=fixture(t);
 for(let i=0;i<44;i++){
  sdk.localRawReady=true;stub(sdk,m=>m.parameters[i]+=0.25);
  await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/44参数/);assert.equal(sdk.localRawReady,true);
 }
 for(const change of [m=>m.flags_verified=false,m=>m.raw_quality=2,m=>m.picture_control=1,m=>m.parameter_count=41,m=>m.max_difference=null,m=>m.parameters[0]=null]){
  sdk.localRawReady=true;stub(sdk,change);await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/44参数/);
 }
});
test('管理器拒绝NP3原件/受管参数变化、摘要不符与缺失标记',async t=>{
 const {raw,np3,sdk}=fixture(t);stub(sdk);
 await assert.rejects(sdk.render({rawPath:raw,np3Path:np3,np3Sha256:'0'.repeat(64)}),/摘要/);
 sdk.localRawReady=true;stub(sdk,()=>fs.appendFileSync(np3,'changed'));await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/NP3发生改变/);
 fs.writeFileSync(np3,pack());sdk.localRawReady=true;stub(sdk,(_m,args)=>fs.appendFileSync(args[3],'changed'));await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/受管参数发生改变/);
 sdk.localRawReady=true;stub(sdk);const run=sdk.run;sdk.run=async(...args)=>({...await run(...args),stdout:'DEFAULT_OUTPUT_SUCCESS'});await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/完成标记/);
});
test('未支持NP3不启动worker；非法路径/健康检查不接受NP3',async t=>{
 const {raw,np3,sdk}=fixture(t);const r=blocks();r.set(2,Buffer.alloc(578));fs.writeFileSync(np3,pack(r));let calls=0;sdk.run=async()=>{calls++;};
 await assert.rejects(sdk.render({rawPath:raw,np3Path:np3}),/UDC|曲线/);assert.equal(calls,0);
 sdk.localRawReady=true;await assert.rejects(sdk.render({rawPath:raw,np3Path:'relative.np3'}),/绝对路径/);
 await assert.rejects(sdk.render({rawPath:raw,np3Path:np3},true),/健康检查/);
});
