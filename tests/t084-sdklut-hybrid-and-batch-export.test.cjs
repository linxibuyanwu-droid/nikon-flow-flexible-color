'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseTmp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't084-tests');
fs.mkdirSync(baseTmp, { recursive: true });

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(baseTmp, 'case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function electronHybridUiCheck() {
  const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
  const evidence = path.join(baseTmp, 'electron-ui');
  fs.mkdirSync(evidence, { recursive: true });
  app.setPath('userData', path.join(evidence, 'user'));
  app.setPath('sessionData', path.join(evidence, 'session'));
  app.setPath('crashDumps', path.join(evidence, 'crashes'));
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-crash-reporter');
  app.disableHardwareAcceleration();
  await app.whenReady();

  const img = nativeImage.createFromBitmap(Buffer.alloc(16 * 12 * 4, 140), { width: 16, height: 12 });
  const jpeg = 'data:image/jpeg;base64,' + img.toJPEG(85).toString('base64');
  const sdkLutSha = '448299b52677b06a6df831e06c028f43caf8da71b5b5039f1bc8cf9ca56e01ea';
  const whiteboxSha = '9'.repeat(64);
  const calls = { sdkPreview: [], z30Preview: [], z30Thumb: [], openDir: [] };

  const libFixtures = [];
  for (let i = 0; i < 94; i++) {
    libFixtures.push({
      path: `C:/fake/Static_${i}.NP3`,
      fileName: `Static_${i}.NP3`,
      label: `Static ${i}`,
      bytes: 392,
      sha256: String(i).padStart(64, 'a'),
      shortSha: String(i).padStart(8, 'a'),
      schema: '0310',
      hasUdc: false,
      sharpness: 1,
      clarity: 0,
      contrast: 10,
      status: i === 0 ? 'risk' : 'ready',
      badge: i === 0 ? '黄 · 风险提示' : '绿 · 可转换',
      reason: i === 0 ? '极端参数风险提示' : '纯静态灵活色彩',
      defaultSelected: true,
    });
  }
  for (let i = 0; i < 47; i++) {
    libFixtures.push({
      path: `C:/fake/Curve_${i}.NP3`,
      fileName: `Curve_${i}.NP3`,
      label: `Curve ${i}`,
      bytes: 978,
      sha256: String(i).padStart(64, 'b'),
      shortSha: String(i).padStart(8, 'b'),
      schema: '0310',
      hasUdc: true,
      sharpness: 1,
      clarity: 0,
      contrast: 0,
      status: 'curve_pending',
      badge: '黄 · 曲线待验证',
      reason: '含 257 点自定义 UDC 曲线',
      defaultSelected: false,
    });
  }

  const batchDir = path.join(evidence, '20261223_231500_LUT批次');
  const lutStatus = {
    env: {
      ready: true,
      cliPresent: true,
      sdkReady: true,
      sdkRoot: path.join(evidence, 'SdkRuntime'),
      python: { ok: true, python: '3.14.0', numpy: '2.4.4', pillow: '12.3.0' },
      sampleDir: path.join(evidence, 'samples'),
      sampleTotal: 120,
      sampleCount: 100,
      baseCached: 100,
      cacheDir: path.join(evidence, 'cache'),
      outDir: evidence,
      sizes: [65],
      workers: 4,
      freeBytes: 50 * 1024 ** 3,
      estimatedBaseMinutes: 0,
      estimatedPerPresetMinutes: 12.5,
    },
    running: false,
    job: null,
    history: [
      {
        id: 'h1', batchId: 'b1', batchDir, fileName: 'VitalityFilm_Pmango.NP3', label: 'VitalityFilm Pmango', shortSha: '448299b5',
        status: 'done', registeredToInstant: true, elapsedSeconds: 12,
        outputs: [{ size: 65, path: path.join(batchDir, 'VitalityFilm_Pmango.cube'), bytes: 7689674 }],
      },
      {
        id: 'h2', batchId: 'b1', batchDir, fileName: 'Hidamari_Haruka.NP3', label: 'Hidamari Haruka', shortSha: '08444c02',
        status: 'done', registeredToInstant: true, elapsedSeconds: 11,
        outputs: [{ size: 65, path: path.join(batchDir, 'Hidamari_Haruka.cube'), bytes: 7689674 }],
      },
    ],
  };

  const state = {
    name: 'Nikon Flow-灵活色彩',
    version: '5.0.0-preview.34',
    settings: { renderEngine: 'z30', z30Cam2nx: true, autoApprovePairing: true, autoLaunch: false },
    sdk: { status: 'np3-validated', message: '官方 SDK 就绪', busy: false, localRawReady: true, autoReady: true, exportReady: true },
    z30Sdk: {
      available: true, whiteboxAvailable: true, version: '1.0.0-whitebox65', gridSize: 65,
      sdkLutCount: 11, sdkLutBuiltIn: 11, sdkLutUser: 0,
      license: 'MIT-NC', message: '已就绪 · 同源 LUT 11 款（内置 11 + 自建 0）｜ 白盒兜底 1.0.0-whitebox65',
    },
    network: { listening: true, port: 49272 },
    files: [
      { id: 'raw-1', kind: 'raw', name: 'DSC_7575.NEF', bytes: 20000000, sha256: 'c'.repeat(64) },
      { id: 'flt-lut', kind: 'filter', name: 'VitalityFilm_Pmango.NP3', displayName: '活力胶片 · VitalityFilm', group: '云创档案', collection: '胶片', presetType: 'np3', hasUdc: false, supported: true, sha256: sdkLutSha },
      { id: 'flt-wb', kind: 'filter', name: 'OtherStatic.NP3', displayName: '其他白盒配方', group: '云创档案', collection: '日常', presetType: 'np3', hasUdc: false, supported: true, sha256: whiteboxSha },
    ],
    devices: [], pending: [], jobs: [], cache: [], logs: [], batches: [], exportResults: [],
  };

  const handlers = {
    state: () => state,
    'raw-cached-recipes': () => [],
    'z30-sdk-status': () => state.z30Sdk,
    'z30-recipe-catalog': () => state.files.filter(f => f.kind === 'filter').map(f => ({
      np3Id: f.id, np3Sha256: f.sha256, np3Name: f.name, label: f.displayName, hasCurve: false,
      previewTier: f.sha256 === sdkLutSha ? 'sdk-lut' : 'whitebox', lutSize: 65,
    })),
    'preview': () => ({ url: jpeg, source: '相机内嵌预览' }),
    'thumbnail': () => ({ url: jpeg }),
    'raw-histogram': () => ({ available: false }),
    'sdk-preview': (_e, input) => { calls.sdkPreview.push(input); return { url: jpeg, source: '官方 SDK' }; },
    'z30-preview': (_e, input) => {
      calls.z30Preview.push(input);
      const hitLut = input.np3Sha256 === sdkLutSha || input.np3Id === 'flt-lut';
      const label = hitLut ? '活力胶片 · VitalityFilm' : '其他白盒配方';
      return {
        url: jpeg,
        engine: 'z30',
        previewTier: hitLut ? 'sdk-lut' : 'whitebox',
        lutSize: 65,
        source: hitLut ? `即刻 · 同源 LUT 65³ · ${label}` : `即刻 · 白盒 65³ · ${label}`,
        hasCurve: false,
        width: 16,
        height: 12,
        elapsedMs: 4.2,
        fromCache: false,
        histogram: { available: false },
      };
    },
    'z30-filter-thumb': (_e, input) => {
      calls.z30Thumb.push(input);
      const hitLut = input.np3Sha256 === sdkLutSha || input.np3Id === 'flt-lut';
      return {
        supported: true,
        engine: 'z30',
        previewTier: hitLut ? 'sdk-lut' : 'whitebox',
        lutSize: 65,
        url: jpeg,
        hasCurve: false,
        label: hitLut ? '即刻 · 同源 LUT 65³' : '即刻 · 白盒 65³',
        elapsedMs: 1.5,
      };
    },
    'cloud-archive': () => ({ auto: false, busy: false, report: null }),
    'pair-code': () => ({ code: '123456', expires: Date.now() + 60000, qr: jpeg, addresses: ['127.0.0.1:49272'], fingerprint: 'fp' }),
    'set-auto-launch': (_e, v) => v,
    'set-theme': (_e, m) => m,
    'set-settings': (_e, p) => Object.assign(state.settings, p),
    'np3-lut-status': () => lutStatus,
    'np3-lut-load-library': () => libFixtures,
    'np3-lut-pick-files': () => [],
    'np3-lut-pick-folder': () => [],
    'np3-lut-pick-dir': () => lutStatus,
    'np3-lut-inspect': () => [],
    'np3-lut-open-dir': (_e, kind, customPath) => { calls.openDir.push({ kind, customPath }); return ''; },
    'np3-lut-reveal': () => true,
    'np3-lut-add-to-library': () => [],
    'np3-lut-remove-history': () => lutStatus,
  };
  for (const [k, fn] of Object.entries(handlers)) ipcMain.handle(k, fn);

  const win = new BrowserWindow({
    width: 1360, height: 860, show: false,
    webPreferences: { preload: path.join(root, 'desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(root, 'desktop/ui/index.html'));
  const evalJs = fn => win.webContents.executeJavaScript(`(async()=>{const check=(v,m)=>{if(!v)throw Error(m);};const tick=ms=>new Promise(r=>setTimeout(r,ms));const waitFor=async(p,ms=4000)=>{const d=performance.now()+ms;while(!await p()){if(performance.now()>=d)throw Error('waitFor timeout: '+p);await tick(20);}};return await (${fn.toString()})();})()`);

  await evalJs(async () => {
    // 1. Settings page displays hybrid LUT counts
    document.querySelector('[data-nav=settings]').click();
    await waitFor(() => document.querySelector('#z30-sdk-status').textContent.includes('同源 LUT 11 款'));

    // 2. NP3 -> LUT panel: compact collapsed summary + one-click load 141 + filter/search + batch folder grouping
    document.querySelector('[data-nav=np3lut]').click();
    await waitFor(() => !document.querySelector('[data-panel=np3lut]').hidden && document.querySelector('#np3lut-env-badge').textContent === '环境就绪');
    const details = document.querySelector('#np3lut-config-details');
    check(details && details.open === false, '配置详情默认必须折叠收起');
    const summaryH = document.querySelector('.np3lut-compact-card').getBoundingClientRect().height;
    check(summaryH < 120, '顶部摘要条高度须足够紧凑: ' + summaryH);
    check(document.querySelector('#np3lut-summary-text').textContent.includes('SDK ✓'), '摘要条显示环境状态');

    document.querySelector('#np3lut-load-library').click();
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 141);
    check(document.querySelector('#np3lut-start').textContent.includes('94 款'), '默认仅勾选 94 款静态/风险');

    document.querySelector('#np3lut-filter-mode').value = 'curve_pending';
    document.querySelector('#np3lut-filter-mode').dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 47);

    document.querySelector('#np3lut-filter-mode').value = 'convertible';
    document.querySelector('#np3lut-filter-mode').dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 94);

    document.querySelector('#np3lut-filter-search').value = 'Static_12';
    document.querySelector('#np3lut-filter-search').dispatchEvent(new Event('input'));
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 1);

    // Check step 4 unified batch folder grouping + clean original names
    const groups = document.querySelectorAll('#np3lut-results .np3lut-batch-group');
    check(groups.length === 1, '同批 2 款结果必须聚合到同一个批次文件夹分组');
    const resText = groups[0].textContent;
    check(resText.includes('VitalityFilm_Pmango.cube') && resText.includes('Hidamari_Haruka.cube'), '命名严格对齐原 NP3 基名');
    check(resText.includes('已自动接入即刻'), '显示自动接入即刻标签');
    check(resText.includes('打开本批文件夹'), '提供打开本批文件夹按钮');
    [...groups[0].querySelectorAll('button')].find(b => b.textContent === '打开本批文件夹').click();
    await tick(40);

    // 3. Filter library shows dual-tier badges side by side (同源 LUT 65³ vs 白盒 65³)
    document.querySelector('[data-nav=filters]').click();
    await waitFor(() => document.querySelector('#filters [data-id=flt-lut] .photo-effect-tag')?.textContent === '即刻 · 同源 LUT 65³');
    await waitFor(() => document.querySelector('#filters [data-id=flt-wb] .photo-effect-tag')?.textContent === '即刻 · 白盒 65³');
    check(document.querySelector('#filters [data-id=flt-lut] .photo-effect-tag').classList.contains('is-sdklut'), '同源 LUT 徽章使用 is-sdklut 样式');
    check(!document.querySelector('#filters [data-id=flt-wb] .photo-effect-tag').classList.contains('is-sdklut'), '白盒兜底不使用 is-sdklut');

    // 4. Workbench hybrid routing: sdk-lut hit vs whitebox fallback (zero official sdkPreview calls)
    document.querySelector('[data-nav=work]').click();
    await waitFor(() => document.querySelector('#raws [data-id=raw-1]'));
    document.querySelector('#raws [data-id=raw-1] [data-select]').click();
    await waitFor(() => document.querySelector('#photo-name').textContent === 'DSC_7575.NEF');
    const rightSel = document.querySelector('#recipe');
    rightSel.value = 'flt-lut';
    rightSel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-source').textContent.includes('即刻 · 同源 LUT 65³'));
    rightSel.value = 'flt-wb';
    rightSel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-source').textContent.includes('即刻 · 白盒 65³'));
  });

  assert.equal(calls.sdkPreview.length, 0, '即刻双层预览严禁触发官方 sdkPreview');
  assert.ok(calls.z30Preview.length >= 2);
  assert.equal(calls.openDir.length, 1);
  assert.equal(calls.openDir[0].kind, 'dir');
  assert.equal(calls.openDir[0].customPath, batchDir);

  win.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 300).unref();
  app.exit(0);
}

if (process.versions.electron) {
  electronHybridUiCheck().catch(err => { console.error(err); require('electron').app.exit(1); });
} else {
  test('T084 SdkLutRuntime 资产校验：11 款 65³ uint16 完整且零 MIT-NC 污染', () => {
    const rtDir = path.join(root, 'SdkLutRuntime');
    const manifest = JSON.parse(fs.readFileSync(path.join(rtDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, '1.0.0-sdklut65');
    assert.equal(manifest.entries.length, 11);
    const engineSrc = fs.readFileSync(path.join(root, 'desktop/sdk-lut-runtime.cjs'), 'utf8');
    assert.doesNotMatch(engineSrc, /whitebox_compiler|wonder-lantern-z30|z30-sdk/i);
    assert.doesNotMatch(JSON.stringify(manifest), /wonder-lantern|whitebox_fc/i);

    for (const e of manifest.entries) {
      assert.equal(e.size, 65);
      assert.equal(e.bytes, 1647750);
      const buf = fs.readFileSync(path.join(rtDir, 'luts', e.file));
      assert.equal(buf.length, e.bytes);
      assert.equal(sha256(buf), e.sha256);
    }
  });

  test('T084 createSdkLutRuntime：查表渲染、内置命中与用户 .cube 自动注册覆盖', t => {
    const tmp = makeTemp(t);
    const { createSdkLutRuntime } = require(path.join(root, 'desktop/sdk-lut-runtime.cjs'));
    const rtDir = path.join(root, 'SdkLutRuntime');
    const cacheDir = path.join(tmp, 'sdk-lut-cache');
    const rt = createSdkLutRuntime({ runtimeDir: rtDir, cacheDir });
    const st = rt.status();
    assert.equal(st.builtInCount, 11);
    assert.equal(st.userCount, 0);
    assert.equal(st.totalCount, 11);

    const vitalitySha = '448299b52677b06a6df831e06c028f43caf8da71b5b5039f1bc8cf9ca56e01ea';
    const hit = rt.lookupBySha256(vitalitySha);
    assert.ok(hit && hit.origin === 'builtin');
    const src = Buffer.from([128, 128, 128, 255, 200, 100, 50, 255]);
    const out = rt.renderBgra8(src, 2, 1, hit);
    assert.equal(out.bgra.length, 8);
    assert.equal(out.bgra[3], 255);
    assert.equal(out.origin, 'builtin');

    // Create a synthetic 33^3 identity cube file and register for the same SHA -> must override built-in
    const idCube = path.join(tmp, 'IdentityTest.cube');
    const lines = ['TITLE "IdentityTest"', 'LUT_3D_SIZE 33'];
    for (let b = 0; b < 33; b++) {
      for (let g = 0; g < 33; g++) {
        for (let r = 0; r < 33; r++) {
          lines.push(`${(r / 32).toFixed(6)} ${(g / 32).toFixed(6)} ${(b / 32).toFixed(6)}`);
        }
      }
    }
    fs.writeFileSync(idCube, lines.join('\n') + '\n', 'utf8');
    rt.registerCubeFile({ np3Sha256: vitalitySha, np3Name: 'VitalityFilm_Pmango.NP3', cubePath: idCube, size: 33 });
    assert.equal(rt.status().userCount, 1);
    assert.equal(rt.status().totalCount, 11); // same SHA upgraded, not duplicated

    const overrideHit = rt.lookupBySha256(vitalitySha);
    assert.equal(overrideHit.origin, 'user');
    assert.equal(overrideHit.size, 33);
    const idOut = rt.renderBgra8(src, 2, 1, overrideHit);
    for (let i = 0; i < src.length; i++) {
      assert.ok(Math.abs(idOut.bgra[i] - src[i]) <= 1, `identity err at ${i}: ${idOut.bgra[i]} vs ${src[i]}`);
    }

    // Persistence check across new runtime instance
    const rt2 = createSdkLutRuntime({ runtimeDir: rtDir, cacheDir });
    assert.equal(rt2.lookupBySha256(vitalitySha).origin, 'user');
  });

  test('T084 统一批次命名规则与 CLI --exact-name（单档无后缀 / 双档 _65 _33）', t => {
    const tmp = makeTemp(t);
    const { sanitizeCubeBaseName, makeBatchDirName } = require(path.join(root, 'desktop/np3-lut-converter.cjs'));
    assert.equal(sanitizeCubeBaseName('ClrMode Bu 01a.NP3'), 'ClrMode Bu 01a');
    assert.equal(sanitizeCubeBaseName('Bad:Name?.NP3'), 'Bad_Name_');
    assert.match(makeBatchDirName(new Date(2026, 11, 23, 23, 15, 30)), /^20261223_231530_LUT批次$/);

    const cli = path.join(root, 'scripts/np3_to_cube_cli.py');
    const baseDir = path.join(tmp, 'base');
    const fltDir = path.join(tmp, 'flt');
    const batchDir = path.join(tmp, '20261223_231530_LUT批次');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(fltDir, { recursive: true });
    const pyGen = `
import numpy as np, pathlib
rng = np.random.default_rng(11)
for i in range(2):
    x = rng.integers(0, 65536, size=(20, 20, 3), dtype=np.uint16)
    np.save(pathlib.Path(r"${baseDir}") / f"s{i}__default.npy", x)
    np.save(pathlib.Path(r"${fltDir}") / f"s{i}.npy", x)
`;
    execFileSync('python', ['-c', pyGen], { timeout: 15000 });

    // Single size -> exact original name without hash/SDK suffix
    execFileSync('python', [
      cli, 'convert', '--fit-only', '--allow-legacy-glob', '--exact-name',
      '--base-cache-dir', baseDir, '--filter-cache-dir', fltDir,
      '--out-dir', batchDir, '--sizes', '65', '--slug', 's1', '--out-name', 'ClrMode Bu 01a',
    ], { timeout: 45000 });
    assert.ok(fs.existsSync(path.join(batchDir, 'ClrMode Bu 01a.cube')));

    // Dual sizes -> <name>_65.cube and <name>_33.cube in the SAME batch directory
    execFileSync('python', [
      cli, 'convert', '--fit-only', '--allow-legacy-glob', '--exact-name',
      '--base-cache-dir', baseDir, '--filter-cache-dir', fltDir,
      '--out-dir', batchDir, '--sizes', '65,33', '--slug', 's2', '--out-name', 'Hidamari Haruka',
    ], { timeout: 45000 });
    assert.ok(fs.existsSync(path.join(batchDir, 'Hidamari Haruka_65.cube')));
    assert.ok(fs.existsSync(path.join(batchDir, 'Hidamari Haruka_33.cube')));
  });

  test('T084 真实 Electron：紧凑折叠面板、一键载入141、筛选搜索、同批归档与双层即刻路由', { timeout: 45000 }, async () => {
    const runtime = process.env.NIKONFLOW_ELECTRON || 'E:/Software/MistBridge/node_modules/electron/dist/electron.exe';
    assert.ok(fs.existsSync(runtime));
    const env = { ...process.env, TEMP: baseTmp, TMP: baseTmp };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_TEST_CONTEXT;
    await new Promise((resolve, reject) => {
      const child = spawn(runtime, [__filename], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('exit', code => {
        if (code === 0) resolve();
        else reject(new Error(`Electron T084 exit=${code}\n${out}\n${err}`));
      });
    });
  });
}
