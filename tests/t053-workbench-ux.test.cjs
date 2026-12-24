'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { JPEG_PRESETS, jpegOptions, findWicEncoder, wicEncode } = require('../desktop/exporter.cjs');
const catalog = require('../assets/bundled-filter-catalog.json');

const baseTemp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't053-tests');
fs.mkdirSync(baseTemp, { recursive: true });
function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(baseTemp, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

test('T053 同步手机端元数据：161 套完整匹配且「小明 / 芒果 / 芒果小明」可模糊搜出 vitality_film_pman', () => {
 assert.equal(catalog.filters.length, 161);
 assert.equal(catalog.filters.every(x => Boolean(x.displayName)), true);
 const vitality = catalog.filters.find(x => x.name === 'vitality_film_pman.NP3');
 assert.ok(vitality);
 assert.equal(vitality.creator, '芒果小明');
 assert.match(vitality.originTag, /芒果小明/);

 const appJs = fs.readFileSync(path.join(__dirname, '../desktop/ui/app.js'), 'utf8');
 const startFuzzy = appJs.indexOf('function fuzzy(');
 const endFuzzy = appJs.indexOf('\n}', startFuzzy) + 2;
 const startSearch = appJs.indexOf('function filterSearchText(');
 const endSearch = appJs.indexOf('\n}', startSearch) + 2;
 const { fuzzy, filterSearchText } = vm.runInNewContext(
  appJs.slice(startFuzzy, endFuzzy) + '\n' + appJs.slice(startSearch, endSearch) + '\n({ fuzzy, filterSearchText });'
 );

 for (const q of ['小明', '芒果', '芒果小明', '胶片颗粒']) {
  const hits = catalog.filters.filter(f => fuzzy(filterSearchText(f), q));
  assert.ok(hits.some(x => x.name === 'vitality_film_pman.NP3'), `查询 ${q} 应命中 vitality_film_pman.NP3`);
 }
});

test('T053 SdkManager 预览缓存命中且导出阶段直接复用预览缓存，避免重复调用 SDK', async t => {
 const root = tempDir(t);
 const raw = path.join(root, 'DSC_0001.NEF');
 const np3 = 'E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3/07_FUFU_Cinematic_Contrast.np3';
 const icc = path.join(root, 'Profiles', 'NKsRGB.icm');
 const pcDir = path.join(root, 'exports-out');
 fs.mkdirSync(path.dirname(icc), { recursive: true });
 const iccBuf = Buffer.alloc(160);
 iccBuf.write('RGB ', 16); iccBuf.write('acsp', 36);
 fs.writeFileSync(icc, iccBuf);
 const rawBuf = Buffer.alloc(26);
 rawBuf.write('II'); rawBuf.writeUInt16LE(42, 2); rawBuf.writeUInt32LE(8, 4);
 rawBuf.writeUInt16LE(1, 8); rawBuf.writeUInt16LE(274, 10); rawBuf.writeUInt16LE(3, 12);
 rawBuf.writeUInt32LE(1, 14); rawBuf.writeUInt16LE(1, 18);
 fs.writeFileSync(raw, rawBuf);

 const sdk = new SdkManager(path.join(root, 'sdk'));
 sdk.config = { folder: root, status: 'np3-validated', version: '1.47.0.3000' };
 sdk.localRawReady = true;
 sdk.verifyRuntime = async () => ({ folder: root, version: '1.47.0.3000' });

 let workerCalls = 0;
 sdk.run = async (_exe, args) => {
  workerCalls++;
  if (args[3] === 'default') {
   fs.writeFileSync(args[2] + '.rgb', Buffer.alloc(2 * 3 * 6, 40));
   fs.writeFileSync(args[2] + '.json', JSON.stringify({ width: 2, height: 3, bytes_per_component: 2, bytes_returned: 36, orientation: 1 }));
   return { stdout: 'DEFAULT_OUTPUT_SUCCESS', stderr: '' };
  }
  const values = fs.readFileSync(args[3], 'utf8').trim().split(/\s+/).slice(1).map(Number);
  fs.writeFileSync(args[2] + '.rgb', Buffer.alloc(2 * 3 * 6, 55));
  fs.writeFileSync(args[2] + '.json', JSON.stringify({
   width: 2, height: 3, bytes_per_component: 2, bytes_returned: 36, orientation: 1,
   picture_control: 32, raw_quality: 1, parameter_count: 44, flags_verified: true, max_difference: 0, parameters: values
  }));
  return { stdout: 'NP3_OUTPUT_SUCCESS', stderr: '' };
 };

 const encodeBitmap = () => Buffer.from([255, 216, 255, 217]);
 const first = await sdk.renderPreview({ rawPath: raw, np3Path: np3 }, { encodeBitmap });
 assert.equal(first.fromCache, false);
 assert.equal(workerCalls, 1);

 const second = await sdk.renderPreview({ rawPath: raw, np3Path: np3 }, { encodeBitmap });
 assert.equal(second.fromCache, true);
 assert.equal(workerCalls, 1);

 const exportJob = await sdk.runExportJob({
  rawPaths: [raw],
  np3Path: np3,
  sourceType: 'desktop',
  formats: 'jpg_only',
  routing: { jpgTarget: 'pc', rawTarget: 'pc', pcOutputDir: pcDir },
  jpegQualityPreset: 'max_444'
 }, { encodeBitmap });

 assert.equal(workerCalls, 1, '导出阶段必须直接复用已预览的 SDK 结果');
 assert.equal(exportJob.reusedCacheCount, 1);
 assert.equal(exportJob.results[0].reusedPreviewCache, true);
});

test('T053 JPEG max_444 为 100 无损全 1 量化表，且工作台精简格式/对照/红叉/路径记忆完整', async () => {
 assert.deepEqual(JPEG_PRESETS.max_444, { quality: 100, subsampling: 444 });
 assert.equal(jpegOptions().quality, 100);
 const exe = findWicEncoder();
 assert.ok(exe);
 const bitmap = Buffer.alloc(64 * 48 * 4);
 for (let i = 0; i < bitmap.length; i++) bitmap[i] = (i * 53) % 256;
 const jpeg = await wicEncode(bitmap, { width: 64, height: 48, ...jpegOptions('max_444') }, exe);
 let o = 2, firstDqtSum = null;
 while (o < jpeg.length && jpeg[o] === 255) {
  const m = jpeg[o + 1]; if (m === 217 || m === 218) break;
  const l = jpeg.readUInt16BE(o + 2);
  if (m === 219) { firstDqtSum = [...jpeg.subarray(o + 5, o + 69)].reduce((a, b) => a + b, 0); break; }
  o += 2 + l;
 }
 assert.equal(firstDqtSum, 64, 'WIC q=100 应产生全 1 亮度量化表 (sum=64)');

 const html = fs.readFileSync(path.join(__dirname, '../desktop/ui/index.html'), 'utf8');
 assert.doesNotMatch(html, /id="batch-all"/);
 assert.doesNotMatch(html, /id="sdk-only"/);
 assert.doesNotMatch(html, /id="recipe-sdk-only"/);
 assert.doesNotMatch(html, /value="tiff16_only"/);
 assert.match(html, /id="compare-original"/);

 const css = fs.readFileSync(path.join(__dirname, '../desktop/ui/style.css'), 'utf8');
 assert.match(css, /\.raw-direct-remove\{[^}]*top:6px;left:6px;[^}]*border-radius:50%/);

 const mainJs = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
 assert.match(mainJs, /rememberedDirectory\(settings\.lastImportDir,\s*true\)/);
 assert.match(mainJs, /whitelistedBundledFiles/);
});
