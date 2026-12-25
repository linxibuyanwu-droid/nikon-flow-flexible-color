'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseTmp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't085-tests');
fs.mkdirSync(baseTmp, { recursive: true });

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(baseTmp, 'case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function electronUiCheck() {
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
  const capturedStarts = [];
  const capturedSettings = [];
  const batchDir = path.join(evidence, '01-版本交付', '20261224_014500_LUT批次');

  const status = {
    env: {
      ready: true,
      cliPresent: true,
      sdkReady: true,
      sdkRoot: path.join(evidence, 'SdkRuntime'),
      python: { ok: true, python: '3.14.0', numpy: '2.4.4', pillow: '12.3.0' },
      sampleDir: path.join(evidence, '样本目录'),
      sampleTotal: 120,
      sampleCount: 100,
      baseCached: 100,
      cacheDir: path.join(evidence, 'cache'),
      outDir: path.join(evidence, '01-版本交付'),
      sizes: [65],
      workers: 6,
      totalWorkers: 6,
      parallelPresets: 3,
      totalWorkersMode: 'auto',
      parallelPresetsMode: 'auto',
      allowCurve: false,
      hardware: {
        logicalCores: 20,
        totalMemGiB: 31.8,
        freeMemGiB: 12.2,
        cpuCap: 16,
        ramCap: 6,
        ramPerWorkerGiB: 1.25,
        recommendedTotalWorkers: 6,
        recommendedParallelPresets: 3,
      },
      freeBytes: 50 * 1024 ** 3,
      estimatedBaseMinutes: 0,
      estimatedPerPresetMinutes: 8.7,
    },
    running: true,
    job: {
      id: 'job-29',
      batchDir,
      status: 'running',
      total: 3,
      currentIndex: 0,
      currentName: '春日胶片 01.NP3',
      overallPercent: 52,
      elapsedSeconds: 48,
      etaSeconds: 42,
      totalWorkers: 6,
      parallelPresets: 3,
      allowCurve: true,
      activeWorkerCount: 6,
      activeFitCount: 1,
      detail: '全局活跃 6/6 路 · 拟合 1 路 · 春日胶片 01.NP3 70/100',
      presetJobs: [
        { sha256: '1'.repeat(64), fileName: '春日胶片 01.NP3', stage: 'render', done: 70, total: 100, cached: 0, percent: 49, status: 'rendering', hasUdc: false, elapsedSeconds: 48, etaSeconds: 20, detail: '渲染目标配方 70/100 · DSC_2032 - 副本.NEF' },
        { sha256: '2'.repeat(64), fileName: 'Japanesque Aras 曲线.NP3', stage: 'fit', done: 100, total: 100, cached: 0, percent: 84, status: 'fitting', hasUdc: true, elapsedSeconds: 51, etaSeconds: 5, detail: '正在拟合 3D LUT（含 Rec.601 Y 曲线）…' },
      ],
      errors: [],
    },
    history: [
      {
        id: 'h-curve',
        batchId: 'b-29',
        batchDir,
        fileName: 'Japanesque Aras.NP3',
        label: 'Japanesque Aras',
        shortSha: 'abcd1234',
        status: 'curve_done',
        hasUdc: true,
        udcMode: 'y601-add',
        curveCalibrated: 'nx04-de0.51',
        registeredToInstant: true,
        elapsedSeconds: 95,
        outputs: [{ size: 65, path: path.join(batchDir, 'Japanesque Aras.cube'), bytes: 7689678 }],
      },
    ],
  };

  const fixtures = [
    { path: 'C:/fake/StaticLook.NP3', fileName: 'StaticLook.NP3', label: 'StaticLook', bytes: 392, sha256: 'a'.repeat(64), shortSha: 'aaaaaaaa', schema: '0310', hasUdc: false, sharpness: 1, clarity: 0, contrast: 10, status: 'ready', badge: '绿 · 可转换', reason: '纯静态灵活色彩', defaultSelected: true },
    { path: 'C:/fake/JapanesqueAras.NP3', fileName: 'JapanesqueAras.NP3', label: 'JapanesqueAras', bytes: 978, sha256: 'b'.repeat(64), shortSha: 'bbbbbbbb', schema: '0310', hasUdc: true, sharpness: 1, clarity: 0, contrast: 0, status: 'curve_pending', badge: '黄 · 曲线待验证', reason: '含 257 点 UDC 曲线（978 B）；已通过 NX 04 样组 Rec.601 Y 标定（ΔE=0.51），可在步骤 3 开启实验开关转换', defaultSelected: false },
  ];

  const state = {
    name: 'Nikon Flow-灵活色彩',
    version: '5.0.0-preview.40',
    settings: { renderEngine: 'official', z30Cam2nx: true, autoApprovePairing: true, autoLaunch: false, np3LutAllowCurve: false, np3LutTotalWorkers: 'auto', np3LutParallelPresets: 'auto' },
    sdk: { status: 'np3-validated', message: '官方 SDK 就绪', busy: false, localRawReady: true, autoReady: true, exportReady: true },
    z30Sdk: { available: true, whiteboxAvailable: true, version: '1.0.0-whitebox65', gridSize: 65, sdkLutCount: 11, sdkLutBuiltIn: 11, sdkLutUser: 0, license: 'MIT-NC', message: '已就绪' },
    network: { listening: true, port: 49272 },
    files: [], devices: [], pending: [], jobs: [], cache: [], logs: [], batches: [], exportResults: [],
  };

  let idleStatus = { ...status, running: false, job: { ...status.job, status: 'running' } };
  let curStatus = status;

  const handlers = {
    state: () => state,
    'raw-cached-recipes': () => [],
    'z30-sdk-status': () => state.z30Sdk,
    'z30-recipe-catalog': () => [],
    'cloud-archive': () => ({ auto: false, busy: false, report: null }),
    'pair-code': () => ({ code: '123456', expires: Date.now() + 60000, qr: jpeg, addresses: ['127.0.0.1:49272'], fingerprint: 'fp' }),
    'set-auto-launch': (_e, v) => v,
    'set-theme': (_e, m) => m,
    'set-settings': (_e, p) => { capturedSettings.push(p); return Object.assign(state.settings, p); },
    'np3-lut-status': () => curStatus,
    'np3-lut-load-library': () => fixtures,
    'np3-lut-pick-files': () => fixtures,
    'np3-lut-pick-folder': () => fixtures,
    'np3-lut-pick-dir': () => curStatus,
    'np3-lut-inspect': () => fixtures,
    'np3-lut-start': (_e, input) => { capturedStarts.push(input); return curStatus; },
    'np3-lut-cancel': () => ({ cancelled: true }),
    'np3-lut-reveal': () => true,
    'np3-lut-open-dir': () => '',
    'np3-lut-add-to-library': () => [],
    'np3-lut-remove-history': () => curStatus,
  };
  for (const [k, fn] of Object.entries(handlers)) ipcMain.handle(k, fn);

  const win = new BrowserWindow({
    width: 1360, height: 900, show: false,
    webPreferences: { preload: path.join(root, 'desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(root, 'desktop/ui/index.html'));
  const evalJs = fn => win.webContents.executeJavaScript(`(async()=>{const check=(v,m)=>{if(!v)throw Error(m);};const tick=ms=>new Promise(r=>setTimeout(r,ms));const waitFor=async(p,ms=4000)=>{const d=performance.now()+ms;while(!await p()){if(performance.now()>=d)throw Error('waitFor timeout: '+p);await tick(20);}};return await (${fn.toString()})();})()`);

  // Check active multi-card progress UI and result badge first
  await evalJs(async () => {
    document.querySelector('[data-nav=np3lut]').click();
    await waitFor(() => !document.querySelector('[data-panel=np3lut]').hidden && document.querySelector('#np3lut-env-badge').textContent === '环境就绪');
    const pj = document.querySelectorAll('#np3lut-preset-jobs .np3lut-preset-job');
    check(pj.length === 2, '须渲染 2 张并发子任务进度卡片');
    const pjText = document.querySelector('#np3lut-preset-jobs').textContent;
    check(pjText.includes('春日胶片 01.NP3') && pjText.includes('DSC_2032 - 副本.NEF'), '中文进度正常显示无乱码');
    check(!pjText.includes('\ufffd'), '严禁出现替换乱码字符');
    const resText = document.querySelector('#np3lut-results').textContent;
    check(resText.includes('含曲线 · Rec.601 Y（NX 04 样组 ΔE=0.51）'), '结果行须展示实验曲线标定标签');
    check(document.querySelector('#np3lut-total-workers option[value=auto]').textContent.includes('6 路'), '并发下拉显示自动推荐路数');
    check(document.querySelector('#np3lut-parallel-presets option[value=auto]').textContent.includes('3 款'), '并行配方下拉显示自动款数');

    // Warning when manual worker count exceeds ramCap (6)
    const wSel = document.querySelector('#np3lut-total-workers');
    wSel.value = '10';
    wSel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#np3lut-hw-hint').textContent.includes('超过当前内存安全上限'));
    check(document.querySelector('#np3lut-hw-hint').classList.contains('np3lut-warn-text'), '超内存上限须黄字提醒');
  });

  // Switch status to idle to test allowCurve checkbox gating & start payload
  curStatus = idleStatus;
  await evalJs(async () => {
    document.querySelector('#np3lut-refresh-env').click();
    await waitFor(() => !document.querySelector('#np3lut-start').disabled || document.querySelector('#np3lut-queue-body tr td').textContent.includes('暂无'));
    document.querySelector('#np3lut-load-library').click();
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 2);
    const cbs = [...document.querySelectorAll('#np3lut-queue-body input[type=checkbox]')];
    check(cbs[0].disabled === false && cbs[0].checked === true, '静态 NP3 默认可选且勾选');
    check(cbs[1].disabled === true && cbs[1].checked === false, '978 B 曲线默认不可选');

    // Enable experimental curve switch -> checkbox enabled & select-all includes it
    const curveToggle = document.querySelector('#np3lut-allow-curve');
    curveToggle.checked = true;
    curveToggle.dispatchEvent(new Event('change'));
    await waitFor(() => !document.querySelectorAll('#np3lut-queue-body input[type=checkbox]')[1].disabled);
    document.querySelector('#np3lut-select-all').click();
    await waitFor(() => document.querySelector('#np3lut-start').textContent.includes('2 款'));
    document.querySelector('#np3lut-start').click();
    await tick(40);
  });

  assert.equal(capturedStarts.length, 1);
  assert.equal(capturedStarts[0].allowCurve, true);
  assert.deepEqual(capturedStarts[0].items, ['C:/fake/StaticLook.NP3', 'C:/fake/JapanesqueAras.NP3']);
  assert.equal(capturedStarts[0].totalWorkers, 10);
  assert.ok(capturedSettings.some(s => s.np3LutAllowCurve === true));
  assert.ok(capturedSettings.some(s => s.np3LutTotalWorkers === 10));

  win.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 300).unref();
  app.exit(0);
}

if (process.versions.electron) {
  electronUiCheck().catch(err => { console.error(err); require('electron').app.exit(1); });
} else {
  test('T085 P0 UTF-8：中文目录与中文文件名 fit-only 端到端零乱码零伪 ENOENT', t => {
    const tmp = makeTemp(t);
    const zhBase = path.join(tmp, '01-版本交付', 'cache', 'base');
    const zhFlt = path.join(tmp, '01-版本交付', 'cache', 'flt');
    const zhOut = path.join(tmp, '01-版本交付', 'Windows版本', '20261224_014500_LUT批次');
    fs.mkdirSync(zhBase, { recursive: true });
    fs.mkdirSync(zhFlt, { recursive: true });
    const pyGen = `
import numpy as np, pathlib
rng = np.random.default_rng(29)
x = rng.integers(0, 65536, size=(20, 20, 3), dtype=np.uint16)
np.save(pathlib.Path(r"${zhBase}") / "DSC_2032 - 副本__default.npy", x)
np.save(pathlib.Path(r"${zhFlt}") / "DSC_2032 - 副本.npy", x)
`;
    execFileSync('python', ['-c', pyGen], { timeout: 15000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    const cli = path.join(root, 'scripts', 'np3_to_cube_cli.py');
    const cliSrc = fs.readFileSync(cli, 'utf8');
    assert.match(cliSrc, /reconfigure\(encoding="utf-8"/);
    assert.match(cliSrc, /encoding="utf-8",\s*errors="replace"/);
    assert.doesNotMatch(cliSrc, /渲染 100 张样本/);
    assert.doesNotMatch(cliSrc, /D:\\pictures|F:\\Users\\April/i);
    assert.doesNotMatch(cliSrc, /whitebox_compiler|wonder-lantern-z30|MIT-NC/i);

    const out = execFileSync('python', [
      cli, 'convert', '--fit-only', '--allow-legacy-glob', '--exact-name',
      '--base-cache-dir', zhBase,
      '--filter-cache-dir', zhFlt,
      '--out-dir', zhOut,
      '--sizes', '65',
      '--slug', 'zh_test',
      '--out-name', '春日胶片 Y2',
      '--title', '春日胶片 Y2',
    ], { encoding: 'utf8', timeout: 45000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    assert.ok(!out.includes('\ufffd'), 'CLI 输出不得含替换字符');
    const events = out.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const done = events.find(e => e.event === 'done');
    assert.ok(done && done.outputs.length === 1);
    const cubePath = done.outputs[0].path;
    assert.equal(cubePath, path.join(zhOut, '春日胶片 Y2.cube'));
    assert.ok(fs.existsSync(cubePath));
    const { readCubeLut } = require(path.join(root, 'desktop', 'np3.cjs'));
    const parsed = readCubeLut(cubePath);
    assert.equal(parsed.size, 65);
  });

  test('T085 UDC Rec.601 Y 曲线烘焙：仅改亮度保持中性且 --udc-json 端到端有效，同时校验 eval_phase4 修复', t => {
    const tmp = makeTemp(t);
    const cli = path.join(root, 'scripts', 'np3_to_cube_cli.py');
    const udcCheckPy = `
import sys, numpy as np
sys.path.insert(0, r"${path.join(root, 'scripts')}")
import np3_to_cube_cli as m
lut = np.linspace(0.0, 1.0, 257, dtype=np.float32)
lut[0] = 0.10
# Neutral gray should lift equally on R=G=B
g = np.array([[[0.0, 0.0, 0.0]]], dtype=np.float32)
go = m.apply_udc_y601_add(g, lut, normalized=True)
assert np.allclose(go, 0.10, atol=1e-5), f"expected 0.10 lift, got {go}"
# Saturated color: delta R == delta G == delta B (chroma difference preserved!)
c = np.array([[[0.20, 0.05, 0.0]]], dtype=np.float32)
co = m.apply_udc_y601_add(c, lut, normalized=True)
dr, dg, db = (co[0,0] - c[0,0])
assert abs(dr - dg) < 1e-5 and abs(dg - db) < 1e-5, f"Y601 add must shift RGB equally: {(dr, dg, db)}"
print("OK")
`;
    const ok = execFileSync('python', ['-c', udcCheckPy], { encoding: 'utf8', timeout: 15000 }).trim();
    assert.equal(ok, 'OK');

    // End-to-end fit-only with --udc-json lifting black floor to ~0.12
    const baseDir = path.join(tmp, 'base');
    const fltDir = path.join(tmp, 'flt');
    const outDir = path.join(tmp, 'out');
    const udcJson = path.join(tmp, 'udc.json');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(fltDir, { recursive: true });
    const lutPts = Array.from({ length: 257 }, (_, i) => Math.round(Math.min(1, 0.12 + 0.88 * (i / 256)) * 32767));
    fs.writeFileSync(udcJson, JSON.stringify({ lut257: lutPts }), 'utf8');
    execFileSync('python', ['-c', `
import numpy as np, pathlib
grid = np.linspace(0.0, 1.0, 24, dtype=np.float32)
rr, gg = np.meshgrid(grid, grid, indexing='ij')
for i, bval in enumerate((0.0, 0.5, 1.0)):
    bb = np.full_like(rr, bval)
    arr = np.stack([rr, gg, bb], axis=-1)
    x = np.rint(arr * 65535.0).astype(np.uint16)
    np.save(pathlib.Path(r"${baseDir}") / f"s{i}__default.npy", x)
    np.save(pathlib.Path(r"${fltDir}") / f"s{i}.npy", x)
`], { timeout: 15000 });
    const convOut = execFileSync('python', [
      cli, 'convert', '--fit-only', '--allow-legacy-glob', '--exact-name',
      '--base-cache-dir', baseDir, '--filter-cache-dir', fltDir,
      '--udc-json', udcJson, '--out-dir', outDir, '--sizes', '65',
      '--slug', 'udc_syn', '--out-name', 'CurveTest',
    ], { encoding: 'utf8', timeout: 45000 });
    const done = convOut.trim().split(/\r?\n/).map(l => JSON.parse(l)).find(e => e.event === 'done');
    assert.ok(done);
    assert.equal(done.udcMode, 'y601-add');
    const { readCubeLut } = require(path.join(root, 'desktop', 'np3.cjs'));
    const cube = readCubeLut(path.join(outDir, 'CurveTest.cube'));
    assert.equal(cube.size, 65);
    // First entry (0,0,0) should be lifted close to 0.12
    assert.ok(cube.data[0] > 0.09 && cube.data[0] < 0.15, `expected lifted black ~0.12, got ${cube.data[0]}`);

    // Verify eval_phase4_udc_vs_nx.py fixes
    const evalPy = path.resolve(root, '../../../NP3_SDK同源LUT验证实验_V2/scripts/eval_phase4_udc_vs_nx.py');
    if (fs.existsSync(evalPy)) {
      const src = fs.readFileSync(evalPy, 'utf8');
      assert.match(src, /p\.udc\.lut257/);
      assert.match(src, /32767\.0/);
      assert.match(src, /Image\.Resampling\.BOX/);
      assert.match(src, /apply_udc_y601_add/);
      execFileSync('python', ['-m', 'py_compile', evalPy], { timeout: 10000 });
    }
  });

  test('T085 Node NPY v1.0 写出与 4x4 降采样跨语言一致', t => {
    const tmp = makeTemp(t);
    const { writeNpyU16, downsampleArea4x4U16 } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));
    const w = 8, h = 8;
    const raw = Buffer.alloc(w * h * 3 * 2);
    for (let i = 0; i < w * h * 3; i++) raw.writeUInt16LE((i * 199) & 65535, i * 2);
    const ds = downsampleArea4x4U16(raw, w, h, 2);
    assert.equal(ds.width, 2);
    assert.equal(ds.height, 2);
    const npyPath = path.join(tmp, 'test__default.npy');
    writeNpyU16(npyPath, ds.arr, ds.height, ds.width);
    const check = execFileSync('python', ['-c', `
import numpy as np
a = np.load(r"${npyPath}")
assert a.shape == (2, 2, 3) and a.dtype == np.uint16
print(int(a[0,0,0]), int(a[1,1,2]))
`], { encoding: 'utf8', timeout: 10000 }).trim();
    assert.equal(check, `${ds.arr[0]} ${ds.arr[ds.arr.length - 1]}`);
  });

  test('T085 单全局 worker 槽位池：严格 <= totalWorkers、Phase A 仅 1 次、拟合与渲染重叠、取消保留缓存', async t => {
    const tmp = makeTemp(t);
    const { createNp3LutConverter, computeHardwareProfile } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));

    // Hardware profile matches real i7-12700 baseline (6.4 GiB free -> ramCap = 1)
    const hwLow = computeHardwareProfile({ logicalCores: 20, totalMemBytes: 31.8 * 1024 ** 3, freeMemBytes: 6.4 * 1024 ** 3 });
    assert.equal(hwLow.cpuCap, 16);
    assert.equal(hwLow.ramCap, 1);
    assert.equal(hwLow.recommendedTotalWorkers, 1);
    assert.equal(hwLow.recommendedParallelPresets, 1);

    const hwHigh = computeHardwareProfile({ logicalCores: 20, totalMemBytes: 31.8 * 1024 ** 3, freeMemBytes: 20.0 * 1024 ** 3 });
    assert.equal(hwHigh.ramCap, 12);
    assert.equal(hwHigh.recommendedTotalWorkers, 12);
    assert.equal(hwHigh.recommendedParallelPresets, 5);

    // Build sample dir with 6 fake NEFs and 5 distinct NP3 files from bundled archive
    const sampleDir = path.join(tmp, 'samples');
    fs.mkdirSync(sampleDir, { recursive: true });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
    const np3SrcDir = path.join(root, 'assets', 'bundled-cloud-archive', 'np3');
    const { readNp3 } = require(path.join(root, 'desktop', 'np3.cjs'));
    const staticNp3s = [];
    let curveNp3 = null;
    for (const f of fs.readdirSync(np3SrcDir)) {
      if (!/\.np3$/i.test(f)) continue;
      const full = path.join(np3SrcDir, f);
      const p = readNp3(full);
      if (p.hasUdc && !curveNp3) curveNp3 = full;
      else if (!p.hasUdc && staticNp3s.length < 4) staticNp3s.push(full);
      if (staticNp3s.length >= 4 && curveNp3) break;
    }
    assert.ok(staticNp3s.length === 4 && curveNp3);

    const items = [...staticNp3s, curveNp3];
    let activeWorkers = 0;
    let maxActiveWorkers = 0;
    let baseCalls = 0;
    let fitOverlapObserved = false;
    let activeFits = 0;

    const conv = createNp3LutConverter({
      dataRoot: tmp,
      hardwareOverride: { logicalCores: 20, totalMemBytes: 32 * 1024 ** 3, freeMemBytes: 18 * 1024 ** 3 },
      getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 6, totalWorkers: 3, parallelPresets: 10 }),
      renderOneImpl: async ({ slug, dstNpy }) => {
        activeWorkers++;
        maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
        if (activeFits > 0) fitOverlapObserved = true;
        if (slug === 'base') baseCalls++;
        await new Promise(r => setTimeout(r, 25));
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
        activeWorkers--;
        return { ok: true, elapsed: 0.025, note: 'ok@1' };
      },
      runFitImpl: async ({ item, opts, onProgress }) => {
        activeFits++;
        onProgress?.({ percent: 80, detail: '拟合测试…' });
        await new Promise(r => setTimeout(r, 60));
        const cubePath = path.join(opts.outDir, path.basename(item.fileName, path.extname(item.fileName)) + '.cube');
        fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
        activeFits--;
        return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.06, pairs: 6, udcMode: item.hasUdc ? 'y601-add' : null };
      },
    });

    // curve_pending reason updated & defaultSelected false
    const inspected = conv.inspectPaths(items);
    const curveInfo = inspected.find(x => x.hasUdc);
    assert.equal(curveInfo.status, 'curve_pending');
    assert.equal(curveInfo.defaultSelected, false);
    assert.match(curveInfo.reason, /Rec\.601 Y/);
    assert.match(curveInfo.reason, /0\.51/);

    await conv.startJob({ items, sizes: [65], sampleCount: 6, totalWorkers: 3, parallelPresets: 10, allowCurve: true });
    const deadline = Date.now() + 15000;
    while (conv.snapshot().running && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    const snap = conv.snapshot();
    assert.equal(snap.job.status, 'done', JSON.stringify(snap.job.errors));
    assert.equal(snap.job.completed.length, 5);
    assert.equal(baseCalls, 6, `Phase A 必须只执行 1 次/样本，实际 ${baseCalls}`);
    assert.ok(maxActiveWorkers <= 3, `活跃 worker 数严禁超过 totalWorkers=3，实际峰值 ${maxActiveWorkers}`);
    assert.ok(fitOverlapObserved, '拟合阶段应与其余配方渲染重叠执行');
    assert.equal(snap.history.filter(h => h.hasUdc && h.udcMode === 'y601-add').length, 1);

    // Cancel preserves completed cache (use dedicated tmp dir so assertion cannot false-positive!)
    const cancelRoot = path.join(tmp, 'cancel-isolated');
    fs.mkdirSync(cancelRoot, { recursive: true });
    const convCancel = createNp3LutConverter({
      dataRoot: cancelRoot,
      hardwareOverride: { logicalCores: 20, totalMemBytes: 32 * 1024 ** 3, freeMemBytes: 18 * 1024 ** 3 },
      getConfig: () => ({ sdkRoot: cancelRoot, sampleDir, sizes: [65], sampleCount: 6, totalWorkers: 2, parallelPresets: 2 }),
      renderOneImpl: async ({ dstNpy }) => {
        await new Promise(r => setTimeout(r, 40));
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 2));
        return { ok: true, elapsed: 0.04, note: 'ok@1' };
      },
      runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 6 }),
    });
    await convCancel.startJob({ items: staticNp3s.slice(0, 2), sizes: [65], sampleCount: 6, totalWorkers: 2, parallelPresets: 2, force: true });
    await new Promise(r => setTimeout(r, 65));
    const cRes = convCancel.cancelJob();
    assert.equal(cRes.cancelled, true);
    const cd = Date.now() + 5000;
    while (convCancel.snapshot().running && Date.now() < cd) await new Promise(r => setTimeout(r, 20));
    assert.equal(convCancel.snapshot().job.status, 'cancelled');
    assert.ok(fs.readdirSync(path.join(cancelRoot, 'np3-lut-cache', 'base_u16')).length > 0, '取消后保留已完成基底缓存');
  });

  test('T085 真实 Electron：并发多卡片、实验曲线开关、超内存黄字提醒与版本号 5.0.0-preview.40', { timeout: 90000 }, async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '5.0.0-preview.40');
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
        else reject(new Error(`Electron T085 exit=${code}\n${out}\n${err}`));
      });
    });
  });
}
