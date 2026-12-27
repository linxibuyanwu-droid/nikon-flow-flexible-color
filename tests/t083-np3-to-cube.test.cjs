'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseTmp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't083-tests');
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

  const img = nativeImage.createFromBitmap(Buffer.alloc(16 * 12 * 4, 150), { width: 16, height: 12 });
  const jpeg = 'data:image/jpeg;base64,' + img.toJPEG(85).toString('base64');
  const called = { reveal: [], added: [], started: [], openDir: [], cancel: 0 };
  const sampleBatch = path.join(evidence, '20261223_231500_LUT批次');
  const sampleOut = path.join(sampleBatch, 'ClrMode_Bu_01a.cube');
  let status = {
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
    history: [],
  };
  const inspectedFixtures = [
    { path: 'C:/fake/ClrMode_Bu_01a.NP3', fileName: 'ClrMode_Bu_01a.NP3', label: 'ClrMode Bu 01a', bytes: 392, sha256: '1'.repeat(64), shortSha: '11111111', schema: '0310', hasUdc: false, sharpness: 2, clarity: 0, contrast: 20, status: 'ready', badge: '绿 · 可转换', reason: '纯静态灵活色彩（SDK 同源拟合支持）', defaultSelected: true },
    { path: 'C:/fake/SunkissedCool_Julia.NP3', fileName: 'SunkissedCool_Julia.NP3', label: 'SunkissedCool', bytes: 392, sha256: '2'.repeat(64), shortSha: '22222222', schema: '0310', hasUdc: false, sharpness: 0.25, clarity: -2.25, contrast: 10, status: 'risk', badge: '黄 · 风险提示', reason: '可正常导出 .cube；但清晰度 -2.25（≤ -1.5）', defaultSelected: true },
    { path: 'C:/fake/WarmPortrait_Y2.NP3', fileName: 'WarmPortrait_Y2.NP3', label: 'WarmPortrait Y2', bytes: 978, sha256: '3'.repeat(64), shortSha: '33333333', schema: '0310', hasUdc: true, sharpness: 1, clarity: 0, contrast: 0, status: 'curve_pending', badge: '黄 · 曲线待验证', reason: '含 257 点自定义 UDC 曲线', defaultSelected: false },
    { path: 'C:/fake/AlreadyDone.NP3', fileName: 'AlreadyDone.NP3', label: 'AlreadyDone', bytes: 392, sha256: '4'.repeat(64), shortSha: '44444444', schema: '0310', hasUdc: false, sharpness: 1, clarity: 0, contrast: 0, status: 'exists', badge: '蓝 · 已生成', reason: '已存在对应规格 .cube', defaultSelected: false },
    { path: 'C:/fake/bad.txt', fileName: 'bad.txt', bytes: 10, status: 'unsupported', badge: '红 · 不支持', reason: '仅支持尼康 .NP3 文件', defaultSelected: false },
  ];
  const state = {
    name: 'Nikon Flow-灵活色彩',
    version: '5.0.0-preview.43',
    settings: { renderEngine: 'official', z30Cam2nx: true, autoApprovePairing: true, autoLaunch: false },
    sdk: { status: 'np3-validated', message: '官方 SDK 就绪', busy: false, localRawReady: true, autoReady: true, exportReady: true },
    z30Sdk: { available: true, version: '1.0.0-whitebox65', gridSize: 65, license: 'MIT-NC', message: '已就绪' },
    network: { listening: true, port: 49272 },
    files: [], devices: [], pending: [], jobs: [], cache: [], logs: [], batches: [], exportResults: [],
  };
  let win;
  const handlers = {
    state: () => state,
    'raw-cached-recipes': () => [],
    'z30-sdk-status': () => state.z30Sdk,
    'z30-recipe-catalog': () => [],
    'cloud-archive': () => ({ auto: false, busy: false, report: null }),
    'pair-code': () => ({ code: '123456', expires: Date.now() + 60000, qr: jpeg, addresses: ['127.0.0.1:49272'], fingerprint: 'fp' }),
    'set-auto-launch': (_e, v) => v,
    'set-theme': (_e, m) => m,
    'set-settings': (_e, p) => Object.assign(state.settings, p),
    'np3-lut-status': () => status,
    'np3-lut-pick-files': () => inspectedFixtures,
    'np3-lut-pick-folder': () => inspectedFixtures,
    'np3-lut-pick-dir': () => status,
    'np3-lut-inspect': () => inspectedFixtures,
    'np3-lut-start': (_e, input) => {
      called.started.push(input);
      status = {
        ...status,
        running: false,
        job: { id: 'j1', status: 'done', total: input.items.length, currentIndex: 0, currentName: 'ClrMode_Bu_01a.NP3', overallPercent: 100, elapsedSeconds: 12, etaSeconds: 0, detail: '完成 2/2 款', errors: [] },
        history: [{
          id: 'h1', batchId: 'b1', batchDir: sampleBatch, fileName: 'ClrMode_Bu_01a.NP3', label: 'ClrMode Bu 01a', shortSha: '11111111', status: 'done', registeredToInstant: true, elapsedSeconds: 12,
          outputs: [{ size: 65, path: sampleOut, bytes: 7689674 }],
        }],
      };
      setTimeout(() => win.webContents.send('np3-lut-update', status), 20);
      return status;
    },
    'np3-lut-cancel': () => { called.cancel++; return { cancelled: true }; },
    'np3-lut-reveal': (_e, fp) => { called.reveal.push(fp); return true; },
    'np3-lut-open-dir': (_e, kind, customPath) => { called.openDir.push({ kind, customPath }); return ''; },
    'np3-lut-load-library': () => inspectedFixtures,
    'np3-lut-add-to-library': (_e, fp) => { called.added.push(fp); return [{ status: 'imported' }]; },
    'np3-lut-remove-history': () => status,
  };
  for (const [k, fn] of Object.entries(handlers)) ipcMain.handle(k, fn);

  win = new BrowserWindow({
    width: 1360, height: 860, show: false,
    webPreferences: { preload: path.join(root, 'desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(root, 'desktop/ui/index.html'));
  const evalJs = fn => win.webContents.executeJavaScript(`(async()=>{const check=(v,m)=>{if(!v)throw Error(m);};const tick=ms=>new Promise(r=>setTimeout(r,ms));const waitFor=async(p,ms=4000)=>{const d=performance.now()+ms;while(!await p()){if(performance.now()>=d)throw Error('waitFor timeout: '+p);await tick(20);}};return await (${fn.toString()})();})()`);

  await evalJs(async () => {
    // Verify sidebar placement: NP3 → LUT (.cube) is directly above 本地文件
    const navButtons = [...document.querySelectorAll('aside nav button[data-nav]')].map(b => b.dataset.nav);
    const idxLut = navButtons.indexOf('np3lut');
    const idxFiles = navButtons.indexOf('files');
    check(idxLut >= 0 && idxFiles === idxLut + 1, '侧边栏 NP3 → LUT (.cube) 必须位于本地文件正上方: ' + navButtons);
    check(document.querySelector('[data-nav=np3lut]').textContent.includes('NP3 → LUT (.cube)'), '入口文案符合方案');

    // Open converter panel
    document.querySelector('[data-nav=np3lut]').click();
    await waitFor(() => !document.querySelector('[data-panel=np3lut]').hidden && document.querySelector('#np3lut-env-badge').textContent === '环境就绪');

    // Pick .NP3 batch -> verify red/yellow/green/blue detection badges
    document.querySelector('#np3lut-pick-files').click();
    await waitFor(() => document.querySelectorAll('#np3lut-queue-body tr').length === 5);
    const bodyText = document.querySelector('#np3lut-queue-body').textContent;
    for (const badge of ['绿 · 可转换', '黄 · 风险提示', '黄 · 曲线待验证', '蓝 · 已生成', '红 · 不支持']) {
      check(bodyText.includes(badge), '缺少检测状态徽章: ' + badge);
    }
    check(document.querySelector('#np3lut-start').textContent.includes('2 款'), '默认仅勾选绿/黄风险 2 款');

    // Start job -> verify progress & batch folder grouping & result buttons
    document.querySelector('#np3lut-start').click();
    await waitFor(() => document.querySelectorAll('#np3lut-results .np3lut-output-line').length === 1);
    const resText = document.querySelector('#np3lut-results').textContent;
    check(resText.includes('ClrMode_Bu_01a.cube'), '结果按原 NP3 基名显示');
    check(resText.includes('20261223_231500_LUT批次'), '结果显示统一批次目录');
    const batchBtn = [...document.querySelectorAll('#np3lut-results .np3lut-batch-head button')][0];
    check(batchBtn && batchBtn.textContent === '打开本批文件夹', '批次头提供打开本批文件夹按钮');
    const btns = [...document.querySelectorAll('#np3lut-results .np3lut-output-actions button')];
    check(btns.map(b => b.textContent).join('|') === '打开文件所在位置|复制路径|加入我的滤镜库', '结果操作按钮完整');
    btns[0].click();
    batchBtn.click();
    btns[2].click();
    await tick(60);

    // Shortcut button inside filters panel navigates to np3lut
    document.querySelector('[data-nav=filters]').click();
    await waitFor(() => !document.querySelector('[data-panel=filters]').hidden);
    document.querySelector('#np3lut-go-btn').click();
    await waitFor(() => !document.querySelector('[data-panel=np3lut]').hidden);
  });
  assert.equal(called.started.length, 1);
  assert.deepEqual(called.started[0].items, ['C:/fake/ClrMode_Bu_01a.NP3', 'C:/fake/SunkissedCool_Julia.NP3']);
  assert.deepEqual(called.reveal, [sampleOut]);
  assert.deepEqual(called.openDir, [{ kind: 'dir', customPath: sampleBatch }]);
  assert.deepEqual(called.added, [sampleOut]);

  win.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 300).unref();
  app.exit(0);
}

if (process.versions.electron) {
  electronUiCheck().catch(err => { console.error(err); require('electron').app.exit(1); });
} else {
  test('T083 np3-lut-converter 检测逻辑：纯静态/曲线/极端风险/已生成/损坏与安全约束', t => {
    const tmp = makeTemp(t);
    const np3Dir = path.join(root, 'assets', 'bundled-cloud-archive', 'np3');
    const files = fs.readdirSync(np3Dir).filter(f => /\.np3$/i.test(f));
    const { readNp3 } = require(path.join(root, 'desktop', 'np3.cjs'));
    let staticNormal = '', curveFile = '', extremeFile = '';
    for (const f of files) {
      const full = path.join(np3Dir, f);
      const p = readNp3(full);
      if (p.hasUdc && !curveFile) curveFile = full;
      else if (!p.hasUdc && (p.fields.clarity <= -1.5 || p.fields.contrast >= 95) && !extremeFile) extremeFile = full;
      else if (!p.hasUdc && p.fields.clarity > -1.5 && p.fields.contrast < 95 && !staticNormal) staticNormal = full;
      if (staticNormal && curveFile && extremeFile) break;
    }
    assert.ok(staticNormal && curveFile && extremeFile, '需要样本 NP3 覆盖三类状态');

    const badTxt = path.join(tmp, 'not_np3.txt');
    fs.writeFileSync(badTxt, 'hello');
    const badNp3 = path.join(tmp, 'corrupt.NP3');
    fs.writeFileSync(badNp3, 'BAD!');

    const { createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));
    const conv = createNp3LutConverter({ dataRoot: tmp });
    const res = conv.inspectPaths([staticNormal, curveFile, extremeFile, badTxt, badNp3]);
    const byPath = new Map(res.map(x => [x.path, x]));
    assert.equal(byPath.get(staticNormal).status, 'ready');
    assert.equal(byPath.get(staticNormal).defaultSelected, true);
    assert.equal(byPath.get(curveFile).status, 'curve_pending');
    assert.equal(byPath.get(curveFile).defaultSelected, false);
    assert.equal(byPath.get(extremeFile).status, 'risk');
    assert.equal(byPath.get(extremeFile).defaultSelected, true);
    assert.match(byPath.get(extremeFile).reason, /256/);
    assert.equal(byPath.get(badTxt).status, 'unsupported');
    assert.equal(byPath.get(badNp3).status, 'unsupported');

    // Verify existing output detection (blue)
    const shortSha = byPath.get(staticNormal).shortSha;
    fs.mkdirSync(conv.defaultOutDir, { recursive: true });
    const fakeCube = path.join(conv.defaultOutDir, `existing_${shortSha}_SDK_65.cube`);
    fs.writeFileSync(fakeCube, 'LUT_3D_SIZE 2\n0 0 0\n');
    const recheck = conv.inspectPaths([staticNormal], { sizes: [65] });
    assert.equal(recheck[0].status, 'exists');
    assert.equal(recheck[0].defaultSelected, false);
    assert.equal(conv.isKnownOutputFile(fakeCube), true);
    assert.equal(conv.isKnownOutputFile('C:/Windows/System32/notepad.exe'), false);
  });

  test('T083 np3_to_cube_cli.py：无硬编码路径/无白盒依赖，且 fit-only 端到端产出合法 65³/33³ .cube', t => {
    const cli = path.join(root, 'scripts', 'np3_to_cube_cli.py');
    const src = fs.readFileSync(cli, 'utf8');
    assert.doesNotMatch(src, /D:\\pictures/i);
    assert.doesNotMatch(src, /F:\\Users\\April/i);
    assert.doesNotMatch(src, /whitebox_compiler|wonder-lantern-z30|MIT-NC/i);

    const probeOut = execFileSync('python', [cli, 'probe'], { encoding: 'utf8', timeout: 10000 });
    const probe = JSON.parse(probeOut.trim());
    assert.equal(probe.ok, true);

    const tmp = makeTemp(t);
    const baseDir = path.join(tmp, 'base');
    const fltDir = path.join(tmp, 'flt');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(fltDir, { recursive: true });
    // Create 2 deterministic synthetic uint16 RGB pairs (warm shift: R*1.05, G*0.98, B*0.90)
    const pyGen = `
import numpy as np, pathlib
rng = np.random.default_rng(7)
for i in range(2):
    x = rng.integers(0, 65536, size=(24, 24, 3), dtype=np.uint16)
    xf = x.astype(np.float32) / 65535.0
    yf = np.clip(xf * np.array([1.05, 0.98, 0.90], dtype=np.float32), 0.0, 1.0)
    y = np.rint(yf * 65535.0).astype(np.uint16)
    np.save(pathlib.Path(r"${baseDir}") / f"s{i}__default.npy", x)
    np.save(pathlib.Path(r"${fltDir}") / f"s{i}.npy", y)
`;
    execFileSync('python', ['-c', pyGen], { timeout: 15000 });
    const convOut = execFileSync('python', [
      cli, 'convert', '--fit-only', '--allow-legacy-glob',
      '--base-cache-dir', baseDir,
      '--filter-cache-dir', fltDir,
      '--out-dir', outDir,
      '--sizes', '65,33',
      '--slug', 'syn',
      '--out-name', 'syn_test',
      '--title', 'SyntheticTest',
    ], { encoding: 'utf8', timeout: 45000 });
    const events = convOut.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const done = events.find(e => e.event === 'done');
    assert.ok(done, '应发出 done 事件');
    assert.equal(done.outputs.length, 2);

    const { readCubeLut } = require(path.join(root, 'desktop', 'np3.cjs'));
    const c65 = readCubeLut(path.join(outDir, 'syn_test_SDK_65.cube'));
    const c33 = readCubeLut(path.join(outDir, 'syn_test_SDK_33.cube'));
    assert.equal(c65.size, 65);
    assert.equal(c33.size, 33);
  });

  test('T083 静态契约与版本 5.0.0-preview.43', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '5.0.0-preview.43');
    const html = fs.readFileSync(path.join(root, 'desktop/ui/index.html'), 'utf8');
    const main = fs.readFileSync(path.join(root, 'desktop/main.cjs'), 'utf8');
    const preload = fs.readFileSync(path.join(root, 'desktop/preload.cjs'), 'utf8');
    const pkgPs1 = fs.readFileSync(path.join(root, 'scripts/package.ps1'), 'utf8');
    assert.match(html, /data-nav="np3lut"[\s\S]{0,160}data-nav="files"/);
    assert.match(html, /<script src="np3-lut\.js"><\/script>/);
    assert.match(main, /createNp3LutConverter/);
    assert.match(main, /bind\('np3-lut-reveal'/);
    assert.match(main, /showItemInFolder/);
    assert.match(main, /bind\('np3-lut-add-to-library'/);
    assert.match(preload, /np3LutReveal/);
    assert.match(preload, /np3LutAddToLibrary/);
    assert.match(pkgPs1, /Np3LutTools/);
  });

  test('T083 真实 Electron：左侧导航位置、四步流程、状态徽章与输出定位/入库', { timeout: 45000 }, async () => {
    const runtime = process.env.NIKONFLOW_ELECTRON || 'E:/Software/MistBridge/node_modules/electron/dist/electron.exe';
    assert.ok(fs.existsSync(runtime), '需要本地 Electron runtime');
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
        else reject(new Error(`Electron T083 exit=${code}\n${out}\n${err}`));
      });
    });
  });
}
