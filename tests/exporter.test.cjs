const test=require('node:test');
const assert=require('node:assert/strict');
const {planRouting}=require('../desktop/exporter.cjs');
test('JPG发手机，RAW与NKSC保存在电脑',()=>{
 const result=planRouting({routing:{jpgTarget:'phone',rawTarget:'pc',targetDeviceId:'phone-a',pcOutputDir:'E:\\exports'}});
 assert.deepEqual(result.outputs.map(x=>[x.kind,x.pc,x.phone]),[['jpg',false,true],['raw',true,false],['nksc',true,false]]);
});
test('Android来源默认返手机',()=>{
 const result=planRouting({sourceType:'android',formats:'jpg_only',routing:{targetDeviceId:'phone-a'}});
 assert.equal(result.outputs[0].target,'phone');
});
test('拒绝缺失设备和无效电脑目录',()=>{
 assert.throws(()=>planRouting({sourceType:'android'}),/目标手机/);
 assert.equal(planRouting({routing:{pcOutputDir:'C:\\exports'}}).pcOutputDir,'C:\\exports'); assert.throws(()=>planRouting({routing:{pcOutputDir:'C:\\Windows'}}),/本地电脑输出目录/);
});
const {rgb16ToBitmap,embedMetadata,makeNksc,readCamera}=require('../desktop/exporter.cjs');
const fs=require('node:fs'),path=require('node:path');
test('16位RGB降位保留通道顺序与端点',()=>{
 const raw=Buffer.alloc(12);[65535,0,32768,0,65535,65535].forEach((v,i)=>raw.writeUInt16LE(v,i*2));
 assert.deepEqual([...rgb16ToBitmap(raw,2,1)],[128,0,255,255,255,255,0,255]);
 assert.throws(()=>rgb16ToBitmap(raw,3,1),/长度/);
});
test('ICC分段可重组且写入EXIF方向',()=>{
 const icc=Buffer.alloc(70000);icc.write('RGB ',16);icc.write('acsp',36);
 const jpeg=embedMetadata(Buffer.from([255,216,255,217]),icc,{model:'NIKON Z 30',orientation:6});
 assert.ok(jpeg.includes(Buffer.from('Exif\0\0')));assert.ok(jpeg.includes(Buffer.from('NIKON Z 30')));
 const blocks=[];let o=2;while(jpeg[o]===255&&jpeg[o+1]!==217){const marker=jpeg[o+1],len=jpeg.readUInt16BE(o+2),payload=jpeg.subarray(o+4,o+2+len);if(marker===226){assert.equal(payload[13],2);blocks.push(payload.subarray(14));}o+=2+len;}
 assert.deepEqual(Buffer.concat(blocks),icc);assert.throws(()=>embedMetadata(Buffer.from([255,216]),Buffer.alloc(128),{}),/ICC/);
});
test('NKSC采用官方PictureControl结构保存原始NP3字节',()=>{
 const input=Buffer.from('NP3 original bytes'),xml=makeNksc(input);
 assert.ok(xml.includes('http://ns.nikon.com/sdc/1.0/'));assert.ok(xml.includes('nikon sidecar/1.0'));
 const edits=xml.match(/<nine:NineEdits>([\s\S]*?)<\/nine:NineEdits>/)[1].replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
 assert.match(edits,/filter id="nikon::PictureControl"/);
 for(const tag of ['ExportData','CustomData'])assert.deepEqual(Buffer.from(edits.match(new RegExp('<'+tag+'>(.*?)</'+tag+'>'))[1],'base64'),input);
});
test('分流仅启用格式需要的目标，双端保留支持Android来源',()=>{
 const a=planRouting({formats:'jpg_only',routing:{jpgTarget:'pc',rawTarget:'phone',pcOutputDir:'E:\\exports'}});assert.equal(a.outputs.length,1);
 const b=planRouting({sourceType:'android',formats:'raw_nksc_only',routing:{rawTarget:'both',targetDeviceId:'phone',pcOutputDir:'E:\\exports'}});assert.ok(b.outputs.every(x=>x.pc&&x.phone));
 assert.throws(()=>planRouting({formats:'tiff'}),/格式/);assert.throws(()=>planRouting({sourceType:'remote'}),/来源/);
});
if(process.env.NIKONFLOW_REAL_EXPORT_TEST==='1')test('真实Z30与Vitality/Negative端到端成品、ICC、EXIF、RAW和配套校验', {timeout:180000},async()=>{
 const {execFile}=require('node:child_process');
 const root=path.resolve(process.env.TEMP||'E:/Software/nikonapp/08-Tools/.tmp');
 assert.match(root,/^[eE]:[\\/]/);
 const script=path.join(__dirname,'helpers','validate-real.cjs');
 assert.ok(fs.existsSync(script),'缺少受控真实回归脚本: '+script);
 const runtime=process.env.NIKONFLOW_ELECTRON||'E:/Software/MistBridge/node_modules/electron/dist/electron.exe';
 assert.ok(fs.existsSync(runtime),'缺少本地Electron runtime: '+runtime);
 const env={...process.env,TEMP:root,TMP:root};delete env.ELECTRON_RUN_AS_NODE;
 const output=await new Promise((resolve,reject)=>execFile(runtime,[script],{env,timeout:170000,maxBuffer:1024*1024},(e,stdout,stderr)=>e?reject(Error(stdout+'\n'+stderr+'\n'+e.message)):resolve(stdout)));
 assert.match(output,/T043_REAL_EXPORT_SUCCESS/);
 assert.equal((output.match(/T058_EXIF_OK/g)||[]).length,2);
});
