'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { Queue } = require('../desktop/queue.cjs');

const base = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't059-tests');
fs.mkdirSync(base, { recursive: true });

function readFile(rel) {
 return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(base, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function makeFakeJpeg(width, height, payloadSize = 2048) {
 const soi = Buffer.from([0xff, 0xd8]);
 const sof = Buffer.alloc(19);
 sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
 sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
 sof[10] = 1; sof[11] = 0x11; sof[12] = 0;
 sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
 sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
 const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
 const body = Buffer.alloc(payloadSize, 0x3b);
 const eoi = Buffer.from([0xff, 0xd9]);
 return Buffer.concat([soi, sof, sos, body, eoi]);
}

function makeSeededRawFixture(dir, name = 'DSC_0001.NEF') {
 const icc = path.join(dir, 'Profiles', 'NKsRGB.icm');
 fs.mkdirSync(path.dirname(icc), { recursive: true });
 if (!fs.existsSync(icc)) {
  const iccBuf = Buffer.alloc(160);
  iccBuf.write('RGB ', 16); iccBuf.write('acsp', 36);
  fs.writeFileSync(icc, iccBuf);
 }
 const raw = path.join(dir, name);
 const rawBuf = Buffer.alloc(26);
 rawBuf.write('II'); rawBuf.writeUInt16LE(42, 2); rawBuf.writeUInt32LE(8, 4);
 rawBuf.writeUInt16LE(1, 8); rawBuf.writeUInt16LE(274, 10); rawBuf.writeUInt16LE(3, 12);
 rawBuf.writeUInt32LE(1, 14); rawBuf.writeUInt16LE(1, 18);
 fs.writeFileSync(raw, rawBuf);
 return raw;
}

test('T059 顶部自定义标题栏居中对齐、全屏无推挤与主窗口边缘吸附不改宽高', () => {
 const css = readFile('desktop/ui/style.css');
 const main = readFile('desktop/main.cjs');

 assert.match(css, /\.window-titlebar\{[^}]*position:fixed;inset:0 0 auto;height:34px;display:flex;align-items:center;justify-content:space-between;[^}]*line-height:1/);
 assert.match(css, /\.window-titlebar>span\{[^}]*display:inline-flex;align-items:center;height:100%;[^}]*line-height:1/);
 assert.match(css, /\.window-controls\{[^}]*display:flex;align-items:stretch/);
 assert.match(css, /\.window-controls button\{[^}]*display:inline-flex;align-items:center;justify-content:center;line-height:1/);
 assert.match(css, /body\.fullscreen\{--window-title-height:0px\}/);

 assert.match(main, /main\.on\('moved',\s*\(\)\s*=>/);
 assert.match(main, /snapBoundsToWorkArea\(b,\s*area,\s*24\)/);
 assert.match(main, /main\.setBounds\(\{\s*x:\s*next\.x,\s*y:\s*next\.y,\s*width:\s*b\.width,\s*height:\s*b\.height\s*\}\)/);
});

test('T059 输出结果行间距拉大、spacious 动态切换与二级删除文案双端一致', () => {
 const css = readFile('desktop/ui/style.css');
 const app = readFile('desktop/ui/app.js');

 assert.match(css, /\.outputs-scroll-box \.row\{[^}]*padding:15px 0/);
 assert.match(css, /\.outputs-scroll-box \.grow\{[^}]*display:flex;flex-direction:column;gap:6px;line-height:1\.55/);
 assert.match(css, /\.outputs-scroll-box\.spacious \.row\{[^}]*padding:22px 0/);
 assert.match(css, /\.outputs-scroll-box\.spacious \.grow\{[^}]*gap:9px;line-height:1\.65/);

 assert.match(app, /\$\('#batches-list'\)\?\.classList\.toggle\('spacious',/);
 assert.match(app, /'删除校验完成后的相机原 RAW'/);
 assert.match(app, /'删除校验完成后的相机原 JPG'/);
 assert.doesNotMatch(app, /保存校验完成后删除相机原|完成后删除相机 (RAW|JPG)/);
});

test('T059 SdkManager.runExportJob 命中缓存的后续照片先完成并先触发 onResult 且清单校验一致', async t => {
 const dir = tempDir(t);
 const raw1 = makeSeededRawFixture(dir, 'DSC_0001_uncached.NEF');
 const raw2 = makeSeededRawFixture(dir, 'DSC_0002_cached.NEF');
 fs.appendFileSync(raw2, Buffer.from([1, 2, 3, 4]));
 const np3 = 'E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3/07_FUFU_Cinematic_Contrast.np3';

 const sdk = new SdkManager(path.join(dir, 'sdk'));
 sdk.config = { folder: dir, status: 'np3-validated', version: '1.47.0.3000' };
 sdk.localRawReady = true;
 sdk.verifyRuntime = async () => ({ folder: dir, version: '1.47.0.3000' });

 sdk.run = async (_exe, args) => {
  const values = fs.readFileSync(args[3], 'utf8').trim().split(/\s+/).slice(1).map(Number);
  fs.writeFileSync(args[2] + '.rgb', Buffer.alloc(2 * 3 * 6, 33));
  fs.writeFileSync(args[2] + '.json', JSON.stringify({
   width: 2, height: 3, bytes_per_component: 2, bytes_returned: 36, orientation: 1,
   picture_control: 32, raw_quality: 1, parameter_count: 44, flags_verified: true, max_difference: 0, parameters: values
  }));
  return { stdout: 'NP3_OUTPUT_SUCCESS', stderr: '' };
 };

 const encodeBitmap = () => makeFakeJpeg(2, 3, 1024);
 // 先单独预览 raw2，使其命中 RenderCache
 await sdk.renderPreview({ rawPath: raw2, np3Path: np3 }, { encodeBitmap });

 const resultOrder = [];
 const out = await sdk.runExportJob({
  rawPaths: [raw1, raw2],
  np3Path: np3,
  sourceType: 'desktop',
  formats: 'jpg_only',
  routing: { jpgTarget: 'pc', rawTarget: 'pc', pcOutputDir: path.join(dir, 'exports') },
  batchName: 'priority_batch'
 }, {
  encodeBitmap,
  onResult: item => resultOrder.push(item.source.name)
 });

 assert.deepEqual(resultOrder, ['DSC_0002_cached.NEF', 'DSC_0001_uncached.NEF']);
 assert.equal(out.reusedCacheCount, 1);
 assert.equal(out.results.length, 2);
 assert.equal(out.results[0].reusedPreviewCache, true);
 assert.equal(out.results[1].reusedPreviewCache, false);

 const manifest = JSON.parse(fs.readFileSync(path.join(out.folder, 'export-manifest.json'), 'utf8'));
 assert.equal(manifest.total, 2);
 assert.equal(manifest.reusedCacheCount, 1);
 assert.deepEqual(manifest.items.map(i => i.source.name), ['DSC_0002_cached.NEF', 'DSC_0001_uncached.NEF']);
 assert.ok(manifest.items.every(i => i.artifacts.length === 1 && i.artifacts[0].sha256.length === 64));
});

test('T059 Queue 支持缓存优先出队（prioritize）', async t => {
 const dir = tempDir(t);
 const executed = [];
 let releaseFirst;
 const gate = new Promise(r => releaseFirst = r);

 const queue = new Queue(
  path.join(dir, 'jobs.json'),
  async job => {
   executed.push(job.name);
   if (executed.length === 1) await gate;
   return { id: job.id, ok: true };
  },
  { write() {} },
  async job => !!job.cachedHint
 );

 queue.enqueue({ deviceId: 'dev-a', idempotencyKey: 'k1', name: 'first-uncached.NEF', cachedHint: false });
 await new Promise(r => setImmediate(r));
 queue.enqueue({ deviceId: 'dev-a', idempotencyKey: 'k2', name: 'second-uncached.NEF', cachedHint: false });
 queue.enqueue({ deviceId: 'dev-a', idempotencyKey: 'k3', name: 'third-cached.NEF', cachedHint: true });

 await new Promise(r => setTimeout(r, 40));
 releaseFirst();
 await new Promise(r => setTimeout(r, 60));

 assert.equal(executed[0], 'first-uncached.NEF');
 assert.equal(executed[1], 'third-cached.NEF', '队列剩余任务中命中缓存者必须优先出队');
 assert.equal(executed[2], 'second-uncached.NEF');
});
