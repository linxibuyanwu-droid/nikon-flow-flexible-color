'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createSdkLutRuntime } = require('../desktop/sdk-lut-runtime.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `未找到函数 ${name}`);
  let depth = 0;
  let inBody = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') { depth++; inBody = true; }
    else if (ch === '}') {
      depth--;
      if (inBody && depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name} 大括号未闭合`);
}

function makeSolidLutBuf(size, rVal, gVal, bVal) {
  const total = size * size * size * 3;
  const u16 = new Uint16Array(total);
  for (let i = 0; i < total; i += 3) {
    u16[i] = rVal;
    u16[i + 1] = gVal;
    u16[i + 2] = bVal;
  }
  return Buffer.from(u16.buffer);
}

test('T093 orientBgra8 像素旋转单元测试（EXIF 6 / 8 / 3）', () => {
  const mainJs = read('desktop/main.cjs');
  const fnSrc = extractFunction(mainJs, 'orientBgra8');
  const orientBgra8 = vm.runInNewContext(`(${fnSrc})`, { Buffer });

  // 构造 3x2 图像，每个像素唯一标记 (B=x, G=y, R=x*10+y, A=255)
  const w = 3, h = 2;
  const src = Buffer.alloc(w * h * 4);
  const put = (buf, bw, x, y, r, g, b) => {
    const i = (y * bw + x) * 4;
    buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = 255;
  };
  const get = (buf, bw, x, y) => {
    const i = (y * bw + x) * 4;
    return [buf[i + 2], buf[i + 1], buf[i]];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) put(src, w, x, y, x * 10 + y, y, x);
  }

  // EXIF 6 (90° CW): 3x2 -> 2x3; (x=0,y=0) -> (dx=1,dy=0), (x=2,y=0) -> (dx=1,dy=2)
  const r6 = orientBgra8(src, 3, 2, 6);
  assert.equal(r6.width, 2);
  assert.equal(r6.height, 3);
  assert.deepEqual(get(r6.bgra, 2, 1, 0), [0, 0, 0]);
  assert.deepEqual(get(r6.bgra, 2, 1, 2), [20, 0, 2]);
  assert.deepEqual(get(r6.bgra, 2, 0, 0), [1, 1, 0]);

  // EXIF 8 (90° CCW): 3x2 -> 2x3; (x=0,y=0) -> (dx=0,dy=2), (x=2,y=0) -> (dx=0,dy=0)
  const r8 = orientBgra8(src, 3, 2, 8);
  assert.equal(r8.width, 2);
  assert.equal(r8.height, 3);
  assert.deepEqual(get(r8.bgra, 2, 0, 2), [0, 0, 0]);
  assert.deepEqual(get(r8.bgra, 2, 0, 0), [20, 0, 2]);

  // EXIF 3 (180°): 3x2 -> 3x2; (x=0,y=0) -> (dx=2,dy=1)
  const r3 = orientBgra8(src, 3, 2, 3);
  assert.equal(r3.width, 3);
  assert.equal(r3.height, 2);
  assert.deepEqual(get(r3.bgra, 3, 2, 1), [0, 0, 0]);
  assert.deepEqual(get(r3.bgra, 3, 0, 0), [21, 1, 2]);

  assert.match(mainJs, /resolveZ30BaseImage[\s\S]*?orientBgra8\(/);
  assert.match(mainJs, /'o'\s*\+\s*ori/);
});

test('T093 SdkLutRuntime lookupBySha256 严格按 65³ → 33³ 最高规格优先', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't093-lut-'));
  try {
    const runtimeDir = path.join(tmp, 'runtime');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(path.join(runtimeDir, 'luts'), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, 'luts'), { recursive: true });

    const sha = 'a'.repeat(64);
    const b65 = makeSolidLutBuf(65, 50000, 10000, 10000);
    const b33 = makeSolidLutBuf(33, 10000, 50000, 10000);
    fs.writeFileSync(path.join(runtimeDir, 'luts', 'b65.bin'), b65);
    fs.writeFileSync(path.join(cacheDir, 'luts', 'u33.bin'), b33);
    const h = buf => crypto.createHash('sha256').update(buf).digest('hex');

    fs.writeFileSync(path.join(runtimeDir, 'manifest.json'), JSON.stringify({
      version: 'test',
      entries: [{ np3Sha256: sha, np3Name: 'Test.NP3', size: 65, file: 'b65.bin', sha256: h(b65) }],
    }));
    fs.writeFileSync(path.join(cacheDir, 'index.json'), JSON.stringify({
      version: 1,
      entries: [{ np3Sha256: sha, np3Name: 'Test.NP3', size: 33, file: 'u33.bin', sha256: h(b33) }],
    }));

    const rt = createSdkLutRuntime({ runtimeDir, cacheDir });
    const picked = rt.lookupBySha256(sha, { preferHighestSize: true });
    assert.ok(picked);
    assert.equal(picked.size, 65, '同 SHA 同时存在 user 33³ 与 builtin 65³ 时必须优先选用 65³');
    assert.equal(picked.origin, 'builtin');
    assert.equal(rt.lookupBySha256('b'.repeat(64), { preferHighestSize: true }), null, '缺失同源 LUT 时返回 null 交由白盒兜底');
    // 默认调用保持 T084 覆盖契约（user 优先）
    assert.equal(rt.lookupBySha256(sha).origin, 'user');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T093 UI / IPC / 导出禁迁缓存 / 徽章简写 / 全屏快览与版本契约', () => {
  const pkg = JSON.parse(read('package.json'));
  const html = read('desktop/ui/index.html');
  const css = read('desktop/ui/style.css');
  const appJs = read('desktop/ui/app.js');
  const np3LutJs = read('desktop/ui/np3-lut.js');
  const mainJs = read('desktop/main.cjs');
  const preloadJs = read('desktop/preload.cjs');

  assert.equal(pkg.version, '5.0.0-preview.38');

  // 模块 A：锁定态临时覆盖 + 「即刻 → 官方」继承 + 冻结契约保留
  assert.match(appJs, /let manualRecipeOverride=false, lastAppliedPreview=null, lockedManualOverride=null;/);
  assert.match(appJs, /function activeLockedManualId\(rawId\)/);
  assert.match(appJs, /!locked&&recipeId&&sdkAvailableForUser/);
  assert.match(appJs, /临时预览 · /);
  assert.match(appJs, /else if\(next==='official'&&targetId&&flow\.sdkPreview&&sdkAvailableForUser\(\)\)/);
  assert.match(mainJs, /raw\.recipeLocked=true/);
  assert.match(appJs, /cacheOnly:true/);

  // 模块 B：对称导出/导入入口 + 3 分类 + 排除全部缓存
  assert.match(preloadJs, /exportLegacyData:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('export-legacy-data'\)/);
  assert.match(mainJs, /bind\('export-legacy-data'/);
  assert.match(mainJs, /MIGRATION_EXCLUDED_CACHES/);
  for (const cacheName of ['render-cache', 'np3-lut-cache', 'z30-lut-cache', 'transfer-cache']) {
    assert.ok(mainJs.includes(`'${cacheName}'`), `导出/迁移排除清单必须包含 ${cacheName}`);
  }
  assert.match(html, /id="export-legacy-data"/);
  assert.match(html, /id="migrate-legacy-data"/);

  // 模块 C：手机包工具栏去迷惑重构 & 删除工作台 3 按钮
  assert.doesNotMatch(html, /id="np3lut-import-cube"/);
  assert.doesNotMatch(html, /id="wb-sdklut-import"/);
  assert.doesNotMatch(html, /id="wb-sdklut-cube"/);
  assert.doesNotMatch(html, /id="wb-sdklut-export"/);
  assert.doesNotMatch(np3LutJs, /wb-sdklut-/);
  assert.match(html, /<details[\s\S]*?id="sdklut-import-cube"[\s\S]*?<\/details>/);

  // 模块 E：全屏快览左悬浮搜滤镜 + 右图 + 左上紧凑直方图 + 缩放退出
  assert.match(html, /id="photo-viewer-filters"/);
  assert.match(html, /id="photo-viewer-filter-search"/);
  assert.match(html, /id="photo-viewer-filter-list"/);
  assert.match(html, /id="photo-viewer-histogram"/);
  assert.match(html, /id="photo-viewer-close"/);
  assert.match(css, /\.pv-histogram\{position:absolute;top:10px;left:10px;/);
  assert.match(appJs, /zoomPhotoViewerAt\(/);
  assert.match(appJs, /drawPhotoViewerHistogram\(/);
  assert.match(appJs, /event\.ctrlKey/);

  // 模块 F：徽章简写为 即刻 65³ / 33³ / 白盒 65³
  assert.match(mainJs, /`即刻 \$\{lutSize\}³ · \$\{label\}`/);
  assert.match(mainJs, /`即刻 \$\{lutSize\}³`/);
  assert.match(appJs, /`即刻 \$\{res\.lutSize\|\|65\}³`/);
  assert.doesNotMatch(mainJs, /即刻 · 同源 LUT/);
  assert.doesNotMatch(appJs, /即刻 · 同源 LUT/);
});
