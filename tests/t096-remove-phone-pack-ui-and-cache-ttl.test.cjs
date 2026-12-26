'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  createNp3LutConverter,
  DEFAULT_CACHE_TTL_MS,
  writeNpyU16,
} = require('../desktop/np3-lut-converter.cjs');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function makeTempDir(prefix) {
  const base = process.env.TEMP && fs.existsSync(process.env.TEMP) ? process.env.TEMP : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function writeAgedFile(filePath, content, ageMs, nowMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const ts = new Date(nowMs - ageMs);
  fs.utimesSync(filePath, ts, ts);
}

test('T096 需求 A：移除 NP3 → LUT 冗余手机包 UI 入口，保留同源 LUT 备份与高级 .cube 绑定', () => {
  const html = read('desktop/ui/index.html');
  const np3LutJs = read('desktop/ui/np3-lut.js');

  for (const removedId of [
    'np3lut-auto-export-phone',
    'np3lut-auto-phone-size',
    'np3lut-phone-size',
    'np3lut-import-pack',
    'np3lut-export-all',
  ]) {
    assert.ok(!html.includes(`id="${removedId}"`), `index.html 不应再包含 #${removedId}`);
    assert.ok(!np3LutJs.includes(`#${removedId}`), `np3-lut.js 不应再引用 #${removedId}`);
  }
  assert.ok(!np3LutJs.includes('导出本批手机包'), '不应保留批次手机包按钮');
  assert.ok(!np3LutJs.includes('导出手机单文件'), '不应保留单条手机包按钮');
  assert.match(np3LutJs, /autoExportPhonePack:\s*false/, '前端启动任务必须固定传 autoExportPhonePack: false');

  assert.match(html, /id="np3lut-auto-import-instant"/, '须保留同步导入「即刻」开关');
  assert.match(html, /id="np3lut-result-count"/, '须保留输出结果计数');
  assert.match(html, /class="muted sdklut-advanced"[\s\S]*?id="sdklut-import-cube"/, '须保留高级折叠区内的 #sdklut-import-cube');
  assert.match(html, /id="sdklut-import-pack"[^>]*>导入同源 LUT 备份（\.nflut \/ \.zip）<\/button>/);
  assert.match(html, /id="sdklut-export-all"[^>]*>导出同源 LUT 备份（\.zip）<\/button>/);
});

test('T096 需求 B：>72h 过期中间缓存清理、新近缓存保留、.cube 绝不删除及空子目录回收', t => {
  const base = makeTempDir('t096-ttl-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataRoot = path.join(base, 'NikonFlowData');
  const cacheDir = path.join(dataRoot, 'np3-lut-cache');
  const outDir = path.join(dataRoot, 'lut_exports');
  const now = Date.now();
  const h = 3600 * 1000;

  assert.equal(DEFAULT_CACHE_TTL_MS, 72 * h);

  const oldBase = path.join(cacheDir, 'base_u16', 'old__default.npy');
  const freshBase = path.join(cacheDir, 'base_u16', 'fresh__default.npy');
  const oldFilter = path.join(cacheDir, 'filters_u16', 'demo', 'old.npy');
  const oldMeta = path.join(cacheDir, 'filters_u16', 'demo', 'old.json');
  const oldExpiredOnly = path.join(cacheDir, 'filters_u16', 'empty_slug', 'expired.npy');
  const oldCubeInsideCache = path.join(cacheDir, 'filters_u16', 'demo', 'keep.cube');
  const oldCubeInOut = path.join(outDir, 'batch', 'keep.cube');

  writeAgedFile(oldBase, Buffer.alloc(128, 1), 73 * h, now);
  writeAgedFile(freshBase, Buffer.alloc(128, 2), 10 * h, now);
  writeAgedFile(oldFilter, Buffer.alloc(256, 3), 80 * h, now);
  writeAgedFile(oldMeta, '{"ok":true}', 80 * h, now);
  writeAgedFile(oldExpiredOnly, Buffer.alloc(64, 4), 90 * h, now);
  writeAgedFile(oldCubeInsideCache, 'TITLE "keep"\n', 100 * h, now);
  writeAgedFile(oldCubeInOut, 'TITLE "keep-out"\n', 120 * h, now);

  const conv = createNp3LutConverter({ dataRoot });
  const res = conv.cleanExpiredCache({ now });

  assert.equal(res.skippedBusy, false);
  assert.equal(res.deletedFiles, 4);
  assert.equal(res.freedBytes, 128 + 256 + Buffer.byteLength('{"ok":true}') + 64);
  assert.equal(fs.existsSync(oldBase), false, '超过 72h 的基底缓存应被删除');
  assert.equal(fs.existsSync(oldFilter), false, '超过 72h 的配方缓存应被删除');
  assert.equal(fs.existsSync(oldMeta), false, '超过 72h 的配方 meta 应被删除');
  assert.equal(fs.existsSync(oldExpiredOnly), false, '超过 72h 的过期文件应被删除');
  assert.equal(fs.existsSync(path.join(cacheDir, 'filters_u16', 'empty_slug')), false, '清理后空子目录应被回收');
  assert.equal(fs.existsSync(path.join(cacheDir, 'base_u16')), true, '白名单根目录应保留');
  assert.equal(fs.existsSync(path.join(cacheDir, 'filters_u16')), true, '白名单根目录应保留');
  assert.equal(fs.existsSync(freshBase), true, '未满 72h 的缓存必须保留');
  assert.equal(fs.existsSync(oldCubeInsideCache), true, '即使误放进缓存目录的 .cube 也绝不能删除');
  assert.equal(fs.existsSync(oldCubeInOut), true, 'lut_exports 内的 .cube 绝不能删除');

  const second = conv.cleanExpiredCache({ now });
  assert.equal(second.deletedFiles, 0);
});

test('T096 需求 B：任务运行中返回 skippedBusy；拒绝重叠目录/lut_exports/符号链接', async t => {
  const base = makeTempDir('t096-guard-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataRoot = path.join(base, 'NikonFlowData');
  const cacheDir = path.join(dataRoot, 'np3-lut-cache');
  const outDir = path.join(dataRoot, 'lut_exports');
  const sampleDir = path.join(base, 'samples');
  const extTargetDir = path.join(base, 'external-keep');
  fs.mkdirSync(sampleDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(extTargetDir, { recursive: true });
  fs.mkdirSync(path.join(cacheDir, 'base_u16'), { recursive: true });

  // 5 dummy samples so startJob passes sample count check
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), Buffer.alloc(16, i));
  const np3Path = path.resolve(root, 'assets/bundled-cloud-archive/np3/At Dusk_Woo.NP3');
  const fakeSdkRoot = path.join(base, 'fake-sdk');
  fs.mkdirSync(path.join(fakeSdkRoot, 'Bin', 'x64', 'Release'), { recursive: true });
  fs.writeFileSync(path.join(fakeSdkRoot, 'Bin', 'x64', 'Release', 'sdk-worker.exe'), 'stub');

  const now = Date.now();
  const h = 3600 * 1000;
  const oldFile = path.join(cacheDir, 'base_u16', 'stale__default.npy');
  writeAgedFile(oldFile, Buffer.alloc(32, 9), 100 * h, now);

  // Create external target + symlink/junction inside cacheDir
  const extFile = path.join(extTargetDir, 'never_delete.npy');
  writeAgedFile(extFile, Buffer.alloc(32, 7), 100 * h, now);
  const linkInside = path.join(cacheDir, 'base_u16', 'linked_dir');
  fs.symlinkSync(extTargetDir, linkInside, process.platform === 'win32' ? 'junction' : 'dir');
  const linkCacheRoot = path.join(base, 'cache_symlink');
  fs.symlinkSync(cacheDir, linkCacheRoot, process.platform === 'win32' ? 'junction' : 'dir');

  let releaseRender;
  const gate = new Promise(r => { releaseRender = r; });

  const conv = createNp3LutConverter({
    dataRoot,
    getConfig: () => ({ sdkRoot: fakeSdkRoot, sampleDir, cacheDir, outDir, sampleCount: 5, sizes: [65], totalWorkers: 1, parallelPresets: 1 }),
    renderOneImpl: async () => { await gate; return { ok: false, elapsed: 0, note: 'cancelled' }; },
    runFitImpl: async () => ({ outputs: [] }),
  });

  // Security guards before job starts
  assert.throws(() => conv.cleanExpiredCache({ cacheDir: outDir }), /lut_exports|重叠/);
  assert.throws(() => conv.cleanExpiredCache({ cacheDir: sampleDir }), /重叠/);
  assert.throws(() => conv.cleanExpiredCache({ cacheDir: linkCacheRoot }), /符号链接/);

  // Symlink child must NOT be followed
  const guardRes = conv.cleanExpiredCache({ now, maxAgeMs: 200 * h });
  assert.ok(guardRes.skippedSymlinks >= 1, '应跳过缓存目录内符号链接/junction');
  assert.equal(fs.existsSync(extFile), true, '符号链接指向的外部文件绝不能被删除');

  // Busy job guard
  await conv.startJob({ items: [np3Path], sizes: [65], sampleCount: 5, resume: true });
  assert.equal(conv.snapshot().running, true);
  const busyRes = conv.cleanExpiredCache({ now, maxAgeMs: 0 });
  assert.equal(busyRes.skippedBusy, true);
  assert.equal(busyRes.deletedFiles, 0);
  assert.equal(busyRes.freedBytes, 0);
  assert.equal(fs.existsSync(oldFile), true, '任务运行中绝不能删除缓存文件');

  conv.cancelJob();
  releaseRender();
  const deadline = Date.now() + 5000;
  while (conv.snapshot().running && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.equal(conv.snapshot().running, false);

  // After job finishes, cleanup works normally and still spares symlink target
  const afterRes = conv.cleanExpiredCache({ now });
  assert.equal(afterRes.skippedBusy, false);
  assert.equal(afterRes.deletedFiles, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(extFile), true);
});

test('T096 需求 B：缓存命中时轻触 mtime，避免 NTFS 关闭 atime 误删活跃基底', async t => {
  const base = makeTempDir('t096-touch-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataRoot = path.join(base, 'NikonFlowData');
  const cacheDir = path.join(dataRoot, 'np3-lut-cache');
  const outDir = path.join(dataRoot, 'lut_exports');
  const sampleDir = path.join(base, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const fakeSdkRoot = path.join(base, 'fake-sdk');
  fs.mkdirSync(path.join(fakeSdkRoot, 'Bin', 'x64', 'Release'), { recursive: true });
  fs.writeFileSync(path.join(fakeSdkRoot, 'Bin', 'x64', 'Release', 'sdk-worker.exe'), 'stub');

  const np3Path = path.resolve(root, 'assets/bundled-cloud-archive/np3/At Dusk_Woo.NP3');
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_100${i}.NEF`), Buffer.alloc(16, i));

  const oldTs = new Date(Date.now() - 70 * 3600 * 1000);
  const touchedPaths = [];
  const conv = createNp3LutConverter({
    dataRoot,
    getConfig: () => ({ sdkRoot: fakeSdkRoot, sampleDir, cacheDir, outDir, sampleCount: 5, sizes: [65], totalWorkers: 1, parallelPresets: 1 }),
    renderOneImpl: async ({ dstNpy }) => {
      writeNpyU16(dstNpy, new Uint16Array(2 * 2 * 3), 2, 2);
      fs.writeFileSync(dstNpy.replace(/\.npy$/i, '.json'), '{}');
      fs.utimesSync(dstNpy, oldTs, oldTs);
      fs.utimesSync(dstNpy.replace(/\.npy$/i, '.json'), oldTs, oldTs);
      touchedPaths.push(dstNpy);
      return { ok: true, elapsed: 0, note: 'cached' };
    },
    runFitImpl: async () => ({ outputs: [] }),
  });

  await conv.startJob({ items: [np3Path], sizes: [65], sampleCount: 5, resume: true });
  const deadline = Date.now() + 5000;
  while (conv.snapshot().running && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.ok(touchedPaths.length >= 5);
  const freshMtime = fs.statSync(touchedPaths[0]).mtimeMs;
  assert.ok(Date.now() - freshMtime < 60 * 1000, '缓存命中后 mtime 应刷新至当前时间');
});

test('T096 UI / IPC / preload / main / 版本号 5.0.0-preview.41 静态契约', () => {
  const pkg = JSON.parse(read('package.json'));
  const html = read('desktop/ui/index.html');
  const np3LutJs = read('desktop/ui/np3-lut.js');
  const ipcLut = read('desktop/ipc-lut.cjs');
  const preload = read('desktop/preload.cjs');
  const main = read('desktop/main.cjs');

  assert.equal(pkg.version, '5.0.0-preview.41');
  assert.match(html, /id="np3lut-auto-clean-cache"[^>]*checked/);
  assert.match(html, /id="np3lut-clean-cache-now"/);
  assert.match(np3LutJs, /np3LutAutoCleanCache72h/);
  assert.match(np3LutJs, /np3LutCleanCache/);
  assert.match(ipcLut, /bind\('np3-lut-clean-cache'/);
  assert.match(preload, /np3LutCleanCache:\s*opts\s*=>\s*ipcRenderer\.invoke\('np3-lut-clean-cache',\s*opts\)/);
  assert.match(main, /np3LutAutoCleanCache72h:\s*true/);
  assert.match(main, /if\(quitting\|\|smoke\|\|settings\.np3LutAutoCleanCache72h===false\)return;/);
  assert.match(main, /6\*60\*60\*1000\)\.unref\(\)/);
});
