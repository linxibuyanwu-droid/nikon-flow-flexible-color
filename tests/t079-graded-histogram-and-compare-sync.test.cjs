'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const https=require('node:https');
const vm=require('node:vm');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {BridgeServer}=require('../desktop/server.cjs');
const {Pairing}=require('../desktop/pairing.cjs');
const {Storage}=require('../desktop/storage.cjs');
const {Library,computeHistogramFromRgb16}=require('../desktop/imports.cjs');
const {digest,within}=require('../desktop/core.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const main=read('desktop/main.cjs'),ui=read('desktop/ui/app.js');
const slice=(source,start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)+1));
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
test('T079 按住原图瞬时切换直方图，无 IPC',()=>{
 const env={gradedHistogramData:{available:true},rawHistogramData:{available:true},histogramStatus:{},compareOriginalMode:false,$:()=>env.label,label:{},drawHistogram(){}};
 vm.runInNewContext(slice(ui,'function syncHistogramDisplay','let histogramSequence'),env);
 for(const held of [false,true,false]){
  env.compareOriginalMode=held;env.syncHistogramDisplay();
  assert.equal(env.histogramData,held?env.rawHistogramData:env.gradedHistogramData);
  assert.equal(env.label.textContent,held?'原片预览直方图':'显影效果直方图');
 }
 assert.match(slice(ui,'function endCompareHold','async function beginCompareHold'),/syncHistogramDisplay/);
 assert.match(slice(ui,'async function beginCompareHold','function preview('),/syncHistogramDisplay/);
 const html=read('desktop/ui/index.html');
 for(const id of ['compare-original','compare-split-toggle'])assert.match(html.split('id="'+id+'"')[1].split('</button>')[0],/<svg/);
});
