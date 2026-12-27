'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const z30Dir = path.join(root, 'Z30SdkRuntime');
const baseTmp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't081-tests');
fs.mkdirSync(baseTmp, { recursive: true });

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(baseTmp, 'case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildSyntheticNp3({ schema = '0310', baseId = 0x20, b00 = [0xff, 0x04] } = {}) {
  const parts = [Buffer.from('NCP\x00', 'latin1')];
  const tlv = (tag, body) => {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(tag, 0);
    h.writeUInt32BE(body.length, 4);
    parts.push(h, body);
  };
  tlv(0x100, Buffer.from(schema, 'ascii'));
  const name = Buffer.alloc(20);
  name.write('TestRecipe', 'ascii');
  tlv(0x200, name);
  const base = Buffer.alloc(2);
  base.writeUInt16BE(baseId, 0);
  tlv(0x300, base);
  tlv(0xb00, Buffer.from(b00));
  for (let tag = 0x1900; tag <= 0x1e00; tag += 0x100) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(0x0180, 0);
    tlv(tag, b);
  }
  const blender = Buffer.alloc(28, 128);
  blender.set([1, 1, 1, 0], 24);
  tlv(0x1f00, blender);
  const grading = Buffer.alloc(20, 128);
  grading[0] = 0x80; grading[1] = 0; grading[4] = 0x80; grading[5] = 0; grading[8] = 0x80; grading[9] = 0;
  grading.set([1, 1, 1, 0], 12);
  grading[16] = 178; grading[17] = 1; grading[18] = 128; grading[19] = 1;
  tlv(0x2000, grading);
  parts.push(Buffer.alloc(4));
  return Buffer.concat(parts);
}

async function electronUiBehaviorCheck() {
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

  const img = nativeImage.createFromBitmap(Buffer.alloc(16 * 12 * 4, 160), { width: 16, height: 12 });
  const jpeg = 'data:image/jpeg;base64,' + img.toJPEG(90).toString('base64');
  const calls = { sdkPreview: [], z30Preview: [], z30FilterThumb: [], setSettings: [], setRawLock: [] };
  const state = {
    name: 'Nikon Flow-灵活色彩',
    version: '5.0.0-preview.42',
    settings: { renderEngine: 'official', z30Cam2nx: true, autoApprovePairing: true, autoLaunch: false },
    sdk: { status: 'np3-validated', message: '官方 SDK 就绪', busy: false, localRawReady: true, autoReady: true, exportReady: true },
    z30Sdk: { available: true, version: '1.0.0-whitebox65', gridSize: 65, license: 'MIT-NC', message: '已就绪 · 1.0.0-whitebox65（白盒 65³ · MIT-NC 非商用许可）' },
    network: { listening: true, port: 49272 },
    files: [
      { id: 'flt-static', kind: 'filter', name: 'StaticLook.NP3', displayName: 'StaticLook', sha256: 'a'.repeat(64), group: '云创档案', collection: '日系', supported: true, hasUdc: false },
      { id: 'flt-curve', kind: 'filter', name: 'CurveLook.NP3', displayName: 'CurveLook', sha256: 'b'.repeat(64), group: '云创档案', collection: '胶片', supported: true, hasUdc: true },
      { id: 'flt-long', kind: 'filter', name: 'CallItLove_Faloo Mi.NP3', displayName: 'CallItLove_Faloo Mi', sha256: 'f'.repeat(64), group: '云创档案', collection: '人像', supported: true, hasUdc: true },
      { id: 'flt-cube', kind: 'filter', name: 'Cine.cube', presetType: 'cube', sha256: 'c'.repeat(64), group: '3D LUT 滤镜', collection: '导入 3D LUT', supported: true, hasUdc: false },
    ],
    devices: [], pending: [], jobs: [], cache: [], logs: [], batches: [], exportResults: [],
  };
  const emptyHist = { available: true, samplePixels: 1, r: Array(256).fill(1), g: Array(256).fill(1), b: Array(256).fill(1), luma: Array(256).fill(1) };
  const handlers = {
    state: () => state,
    'raw-cached-recipes': () => [],
    'z30-sdk-status': () => state.z30Sdk,
    'z30-recipe-catalog': () => [
      { np3Id: 'flt-static', np3Sha256: 'a'.repeat(64), np3Name: 'StaticLook.NP3', label: 'StaticLook', hasCurve: false },
      { np3Id: 'flt-curve', np3Sha256: 'b'.repeat(64), np3Name: 'CurveLook.NP3', label: 'CurveLook', hasCurve: true },
      { np3Id: 'flt-long', np3Sha256: 'f'.repeat(64), np3Name: 'CallItLove_Faloo Mi.NP3', label: 'CallItLove_Faloo Mi', hasCurve: true },
    ],
    'z30-preview': (_e, input) => {
      calls.z30Preview.push(input);
      if (!input.np3Id) {
        return { url: jpeg, source: '原始预览（无滤镜） · 16×12', engine: 'z30', noFilter: true, hasCurve: false, histogram: emptyHist, elapsedMs: 0 };
      }
      const matched = state.files.find(x => x.id === input.np3Id);
      const label = matched?.displayName || 'StaticLook';
      const hasCurve = Boolean(matched?.hasUdc);
      return {
        url: jpeg,
        source: `即刻 · 白盒 65³${hasCurve ? ' 含曲线' : ''} · ${label}`,
        engine: 'z30',
        noFilter: false,
        hasCurve,
        histogram: emptyHist,
        width: 16,
        height: 12,
        elapsedMs: 12.3,
        fromCache: false,
      };
    },
    'z30-filter-thumb': (_e, input) => {
      calls.z30FilterThumb.push(input);
      const isCurve = input.np3Id === 'flt-curve';
      return {
        supported: true,
        engine: 'z30',
        url: jpeg,
        hasCurve: isCurve,
        label: isCurve ? '即刻 · 白盒 65³ 含曲线' : '即刻 · 白盒 65³',
      };
    },
    'sdk-preview': (_e, input) => { calls.sdkPreview.push(input); return { url: jpeg, source: '官方 SDK 预览', histogram: emptyHist }; },
    'set-settings': (_e, patch) => { calls.setSettings.push(patch); Object.assign(state.settings, patch); return state.settings; },
    'set-raw-lock': (_e, input) => {
      calls.setRawLock.push(input);
      const raw = state.files.find(x => x.id === input.rawId);
      if (raw) { raw.recipeLocked = input.locked; raw.lockedFilter = input.locked ? (input.filter || raw.lockedFilter) : null; }
      return true;
    },
    'raw-histogram': () => emptyHist,
    thumbnail: () => ({ url: jpeg }),
    preview: (_e, id) => ({ url: jpeg, source: '相机内嵌JPEG · ' + id }),
    'cloud-archive': () => ({ auto: false, busy: false, report: null }),
    'pair-code': () => ({ code: '123456', expires: Date.now() + 60000, qr: jpeg, addresses: ['127.0.0.1:49272'], fingerprint: 'fp' }),
    'set-auto-launch': (_e, v) => v,
    'set-theme': (_e, m) => m,
  };
  for (const [k, fn] of Object.entries(handlers)) ipcMain.handle(k, fn);

  const win = new BrowserWindow({
    width: 1280, height: 860, show: false,
    webPreferences: { preload: path.join(root, 'desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(root, 'desktop/ui/index.html'));
  const evalJs = fn => win.webContents.executeJavaScript(`(async()=>{const check=(v,m)=>{if(!v)throw Error(m);};const tick=ms=>new Promise(r=>setTimeout(r,ms));const waitFor=async(p,ms=4000)=>{const d=performance.now()+ms;while(!await p()){if(performance.now()>=d)throw Error('waitFor timeout: '+p);await tick(20);}};return await (${fn.toString()})();})()`);

  // 1. Default settings + Figure 2 (0 RAWs -> zero z30FilterThumb calls, keeps gradient placeholder)
  await evalJs(async () => {
    await waitFor(() => document.querySelector('#render-engine')?.value === 'official');
    check(document.querySelector('#z30-cam2nx').checked === true, 'cam2nx 默认开启');
    check(document.querySelector('#z30-sdk-status').textContent.includes('MIT-NC'), '设置页显示 MIT-NC 许可');
    check(document.querySelector('#preview-engine-select').value === 'official', '左下角引擎默认跟随设置 official');
    document.querySelector('[data-nav=filters]').click();
    await waitFor(() => document.querySelectorAll('#filters .filter-tile').length === 4);
    await tick(120);
    check(document.querySelectorAll('#filters .filter-effect-box img').length === 0, '图2无素材保持渐变占位无预览图');
    check(document.querySelectorAll('#filters .filter-effect-box.is-zoomable').length === 0, '图2无素材卡片不可点击全屏放大');
    document.querySelector('#filters .filter-effect-box').click();
    check(document.querySelector('#photo-viewer').open === false, '图2无素材点击占位不得打开全屏预览');
  });
  assert.equal(calls.z30FilterThumb.length, 0, '图2无 RAW 素材时必须零 Z30 渲染调用');

  // 2. Settings persistence switch to z30
  await evalJs(async () => {
    document.querySelector('[data-nav=settings]').click();
    const sel = document.querySelector('#render-engine');
    sel.value = 'z30';
    sel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-engine-select').value === 'z30');
  });
  assert.equal(state.settings.renderEngine, 'z30');

  // Switch back to official before importing RAW so we test official default cascade too
  await evalJs(async () => {
    const sel = document.querySelector('#render-engine');
    sel.value = 'official';
    sel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-engine-select').value === 'official');
  });

  // 3. Import RAW -> test Figure 1 lock icon (NO visible text!) + two-level cascade + Figure 3 Z30 filter library
  state.files.push({ id: 'raw-1', kind: 'raw', name: 'DSC_7575.NEF', bytes: 20000000, recipeLocked: false, lockedFilter: null, sha256: 'd'.repeat(64) });
  win.webContents.send('state', state);
  await evalJs(async () => {
    document.querySelector('[data-nav=work]').click();
    await waitFor(() => document.querySelector('#raws [data-id=raw-1]'));
    document.querySelector('#raws [data-id=raw-1] [data-select]').click();
    await waitFor(() => !document.querySelector('#canvas-lock-dock').hidden && !document.querySelector('#toggle-raw-lock').hidden);

    // Pure lock icon check (unlocked)
    const lockBtn = document.querySelector('#toggle-raw-lock');
    check(lockBtn.textContent.trim() === '', '未锁定按钮不得含任何可见文字');
    check(lockBtn.querySelector('svg') !== null, '锁定按钮必须为 inline SVG 图标');
    check(lockBtn.getAttribute('aria-pressed') === 'false', '初始 aria-pressed=false');
    check(Boolean(lockBtn.getAttribute('aria-label')) && Boolean(lockBtn.getAttribute('title')), '保留无障碍与悬停提示');

    // Toggle lock -> locked (still zero visible text), wait for run() finally to re-enable button
    lockBtn.click();
    await waitFor(() => lockBtn.getAttribute('aria-pressed') === 'true' && !lockBtn.disabled);
    check(lockBtn.textContent.trim() === '', '已锁定按钮不得含任何可见文字');
    check(!/上锁|未上锁|已锁定|未锁定/.test(lockBtn.textContent), '锁定按钮文本不含中文状态字');
    lockBtn.click();
    await waitFor(() => lockBtn.getAttribute('aria-pressed') === 'false' && !lockBtn.disabled);

    // Two-level vertical engine cascade order, short labels (官方/即刻/暂无配方), vertical writing-mode & right vertical dock
    const dock = document.querySelector('#canvas-lock-dock');
    const compareDock = document.querySelector('#canvas-compare-dock');
    check(getComputedStyle(dock).flexDirection === 'column', '左侧控件栏须为竖向一列');
    check(getComputedStyle(compareDock).flexDirection === 'column', '右侧对照栏须为竖向一列');
    const childrenIds = [...dock.children].map(el => el.id);
    check(JSON.stringify(childrenIds) === JSON.stringify(['toggle-raw-lock', 'preview-engine-switch', 'preview-engine-select', 'recipe-history-trigger', 'recipe-history', 'recipe-history-popover']), '控件结构须为锁→引擎二选一→竖向配方触发器: ' + childrenIds);
    const engineSel = document.querySelector('#preview-engine-select');
    check(engineSel.querySelectorAll('optgroup').length === 0, '引擎下拉禁止 optgroup');
    check(![...engineSel.options].some(o => /^0[12]/.test(o.textContent)), '引擎下拉禁止 01/02 编号');
    check([...engineSel.options].map(o => o.textContent).join('|') === '官方|即刻', '引擎选项文案精确为 官方|即刻');
    const swBtns = [...document.querySelectorAll('#preview-engine-switch button')];
    check(swBtns.map(b => b.textContent).join('|') === '官方|即刻', '竖向二选一按钮文案为 官方|即刻');

    // Official mode empty cached recipes (vertical label: 暂无配方)
    const hist = document.querySelector('#recipe-history');
    const trigger = document.querySelector('#recipe-history-trigger');
    await waitFor(() => hist.options.length === 1 && hist.options[0].textContent === '暂无配方');
    check(hist.selectedIndex === 0, '空官方缓存占位项须选中可见');
    check(trigger.textContent === '暂无配方', '竖向触发器显示 暂无配方');
    check(getComputedStyle(trigger).writingMode === 'vertical-rl', '暂无配方须竖向排列');
    check(trigger.disabled === true, '空官方缓存触发器应禁用');

    // Switch to Z30 mode via vertical segmented button -> NO left 142-item popover, unified right sidebar selection
    swBtns[1].click();
    await waitFor(() => engineSel.value === 'z30' && trigger.textContent === '无滤镜');
    check(swBtns[1].getAttribute('aria-pressed') === 'true', '即刻按钮激活态');
    check(trigger.disabled === false && trigger.textContent === '无滤镜', 'Z30 初始竖向标签为 无滤镜');
    check(getComputedStyle(trigger).textOrientation === 'mixed', '竖向配方按钮使用 mixed 排布避免英文堆叠');
    check(document.querySelector('#sdk-preview').textContent === 'Z30 即刻效果预览', '即刻态右侧主预览按钮文案同步');

    // Clicking vertical trigger in Z30 mode MUST NOT open left popover; it opens right #recipe-picker instead!
    const pop = document.querySelector('#recipe-history-popover');
    trigger.click();
    await waitFor(() => document.querySelector('#recipe-picker').open === true && document.querySelectorAll('#recipe-results button').length >= 4);
    check(pop.hidden === true && pop.querySelectorAll('button').length === 0, '即刻态禁止弹出左下角大列表');
    check(document.querySelectorAll('#recipe-results button').length >= 4, '点击即刻竖向标签打开右侧统一配方选择面板');
    document.querySelector('#recipe-picker').open = false;

    // Select long English name via right sidebar #recipe -> Z30 SDK (never official sdkPreview!), left vertical label syncs
    const rightSel = document.querySelector('#recipe');
    rightSel.value = 'flt-long';
    rightSel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-source').textContent.includes('CallItLove_Faloo Mi'));
    check(document.querySelector('#preview-source').textContent.includes('即刻 · 白盒 65³'), '右侧选配方在即刻态须走即刻双层引擎');
    check(document.querySelector('#preview-source').textContent.includes('65³'), '预览来源包含 65³');
    check(trigger.textContent === 'CallItLove_Faloo Mi', '竖向标签同步显示右侧所选完整英文名');
    check(pop.hidden === true, '即刻态左弹层始终保持收起');

    // Select curve recipe via right sidebar #recipe
    rightSel.value = 'flt-curve';
    rightSel.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#preview-source').textContent.includes('CurveLook'));
    check(document.querySelector('#preview-source').textContent.includes('即刻 · 白盒 65³'), '曲线配方在即刻态须走即刻引擎');
    check(trigger.textContent === 'CurveLook', '竖向标签随右侧配方切换');

    // Clicking right sidebar primary preview button in Z30 mode MUST also use Z30 SDK
    document.querySelector('#sdk-preview').click();
    await waitFor(() => !document.querySelector('#sdk-preview').disabled);
    check(document.querySelector('#preview-source').textContent.includes('即刻 · 白盒 65³'), '即刻态点击右侧主预览按钮仍走即刻引擎');

    // Clearing right sidebar #recipe resets preview and left vertical label back to 无滤镜
    rightSel.value = '';
    rightSel.dispatchEvent(new Event('change'));
    await waitFor(() => trigger.textContent === '无滤镜');
  });
  assert.equal(calls.sdkPreview.length, 0, '即刻态下切换/右侧选配方/主按钮预览绝不得调用官方 sdkPreview');
  assert.ok(calls.z30Preview.length >= 3, 'Z30 右侧选配方与主按钮预览均走 z30Preview');

  // Switch to another RAW that already has an applied recipe while staying in Z30 mode -> must NOT invoke official sdkPreview
  state.files.push({
    id: 'raw-2', kind: 'raw', name: 'DSC_7845.NEF', bytes: 20000000, recipeLocked: true,
    lockedFilter: { np3Id: 'flt-static', np3Name: 'StaticLook.NP3', label: 'StaticLook', np3Sha256: 'a'.repeat(64) },
    sha256: 'e'.repeat(64),
  });
  win.webContents.send('state', state);
  await evalJs(async () => {
    await waitFor(() => document.querySelector('#raws [data-id=raw-2]'));
    document.querySelector('#raws [data-id=raw-2] [data-select]').click();
    await waitFor(() => document.querySelector('#photo-name').textContent === 'DSC_7845.NEF');
    await waitFor(() => document.querySelector('#preview-source').textContent.includes('即刻 · 白盒 65³'));
    check(document.querySelector('#preview-source').textContent.includes('已锁定'), '锁定照片在即刻态保留锁定标注');
  });
  assert.equal(calls.sdkPreview.length, 0, '即刻态切换已锁定/已套配方原片绝不得调用官方 sdkPreview');

  // 4. Figure 3: filter library with RAW imported renders Z30 65³ thumbnails
  await evalJs(async () => {
    document.querySelector('[data-nav=filters]').click();
    await waitFor(() => document.querySelector('#filters [data-id=flt-static] .photo-effect-tag')?.textContent.includes('即刻 · 白盒 65³'));
    await waitFor(() => document.querySelector('#filters [data-id=flt-curve] .photo-effect-tag')?.textContent.includes('即刻 · 白盒 65³ 含曲线'));
    await waitFor(() => document.querySelector('#filters [data-id=flt-cube] .photo-effect-tag')?.textContent.includes('SDK 实显预览'));

    // 点击滤镜库照片进入全屏单图 Z30 即刻详情预览，点击空白处恢复原样
    const curveBox = document.querySelector('#filters [data-id=flt-curve] .filter-effect-box');
    check(curveBox.classList.contains('is-zoomable'), '有素材卡片照片须可点击全屏放大');
    check(curveBox.getAttribute('role') === 'button', '有素材卡片照片须具备 button 语义');
    check(getComputedStyle(curveBox).cursor === 'zoom-in', '有素材卡片照片须显示 zoom-in 光标');
    curveBox.click();
    const viewer = document.querySelector('#photo-viewer');
    await waitFor(() => viewer.open && document.querySelector('#photo-viewer-size').textContent.includes('16 × 12'));
    check(document.querySelector('#photo-viewer-title').textContent.includes('即刻 · 白盒 65³'), '全屏标题显示即刻引擎层级');
    check(document.querySelector('#photo-viewer-title').textContent.includes('含曲线'), '含曲线滤镜全屏标题带标注');
    check(document.querySelector('#photo-viewer-size').textContent.includes('点击空白处'), '副标题提示点击空白处返回');
    const vRect = viewer.getBoundingClientRect();
    check(vRect.width >= window.innerWidth - 2 && vRect.height >= window.innerHeight - 2, '全屏单图查看器须铺满窗口');
    // 点击照片本体中心应保持打开，不误关
    const vImg = document.querySelector('#photo-viewer-image');
    const iRect = vImg.getBoundingClientRect();
    vImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: iRect.left + iRect.width / 2, clientY: iRect.top + iRect.height / 2 }));
    check(viewer.open === true, '点击照片本体应保持全屏打开');
    // 点击图片留白区（object-fit:contain 黑边）也应关闭（精确取黑边中点，适配左侧滤镜栏）
    const boxRatio = iRect.width / iRect.height, natRatio = vImg.naturalWidth / vImg.naturalHeight;
    const blankX = boxRatio > natRatio ? iRect.left + Math.max(0.5, (iRect.width - iRect.height * natRatio) / 4) : iRect.left + iRect.width / 2;
    const blankY = boxRatio > natRatio ? iRect.top + iRect.height / 2 : iRect.top + Math.max(0.5, (iRect.height - iRect.width / natRatio) / 4);
    vImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: blankX, clientY: blankY }));
    await waitFor(() => !viewer.open);
    check(!vImg.getAttribute('src'), '点击留白关闭全屏后释放预览图 src');

    // 再次打开并点击空白处 (#photo-viewer-stage) 恢复回滤镜库多列网格
    curveBox.click();
    await waitFor(() => viewer.open && document.querySelector('#photo-viewer-size').textContent.includes('16 × 12'));
    document.querySelector('#photo-viewer-stage').click();
    await waitFor(() => !viewer.open);
    check(!vImg.getAttribute('src'), '点击 stage 空白关闭全屏后释放预览图 src');

    // .cube 卡片点击照片仅显示原图预览并说明，绝不触发官方 sdkPreview
    document.querySelector('#filters [data-id=flt-cube] .filter-effect-box').click();
    await waitFor(() => viewer.open && document.querySelector('#photo-viewer-title').textContent.includes('原图预览'));
    check(document.querySelector('#photo-viewer-size').textContent.includes('.cube'), '.cube 全屏提示需官方 SDK 实显');
    viewer.click();
    await waitFor(() => !viewer.open);
  });
  assert.equal(calls.sdkPreview.length, 0, '滤镜库全屏即刻预览绝不得调用官方 sdkPreview');
  assert.ok(calls.z30Preview.some(x => x.np3Id === 'flt-curve' && x.maxEdge === 1920), '滤镜库点击卡片须请求高分辨率 Z30 即刻预览');
  assert.ok(calls.z30FilterThumb.some(x => x.np3Id === 'flt-static'));
  assert.ok(calls.z30FilterThumb.some(x => x.np3Id === 'flt-curve'));
  assert.ok(!calls.z30FilterThumb.some(x => x.np3Id === 'flt-cube'), '.cube 不应走 z30FilterThumb');

  win.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 500);
}

if (process.versions.electron) {
  electronUiBehaviorCheck().catch(err => { console.error(err); require('electron').app.exit(1); });
} else {
  test('T081 Z30SdkRuntime 资产完整性、许可与 141 款云创 NP3 全量校验', t => {
    const manifestPath = path.join(z30Dir, 'assets', 'manifest.json');
    const licensePath = path.join(z30Dir, 'LICENSE-MIT-NC.txt');
    assert.ok(fs.existsSync(manifestPath));
    assert.ok(fs.existsSync(licensePath));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.version, '1.0.0-whitebox65');
    assert.equal(manifest.license, 'MIT-NC');
    assert.equal(sha(fs.readFileSync(licensePath)), manifest.licenseSha256);
    for (const [k, meta] of Object.entries(manifest.assets)) {
      const buf = fs.readFileSync(path.join(z30Dir, 'assets', meta.file));
      assert.equal(buf.length, meta.bytes, `${k} size`);
      assert.equal(sha(buf), meta.sha256, `${k} sha256`);
    }
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : [full];
    });
    assert.equal(walk(z30Dir).some(f => /\.(py|npz|pem)$/i.test(f)), false, 'Z30SdkRuntime 禁止含 .py/.npz/.pem');

    const cacheDir = makeTemp(t);
    const { createZ30Sdk } = require(path.join(z30Dir, 'z30-sdk.cjs'));
    const sdk = createZ30Sdk(z30Dir, { cacheDir, maxLutEntries: 8 });
    const np3Dir = path.join(root, 'assets', 'bundled-cloud-archive', 'np3');
    const files = fs.readdirSync(np3Dir).filter(f => /\.np3$/i.test(f)).sort();
    assert.equal(files.length, 141);
    let curves = 0;
    for (const f of files) {
      const res = sdk.checkSupport(path.join(np3Dir, f));
      assert.equal(res.supported, true, f + ' 应支持');
      if (res.hasCurve) curves++;
    }
    assert.equal(curves, 47);

    // 验证拦截非法配方：非 0310 / 非 0x20 / 活动 0x0b00 Hue / 垃圾文件
    assert.equal(sdk.checkSupport(buildSyntheticNp3({ schema: '0300' })).supported, false);
    assert.equal(sdk.checkSupport(buildSyntheticNp3({ baseId: 0x01 })).supported, false);
    assert.equal(sdk.checkSupport(buildSyntheticNp3({ b00: [0x84, 0x04] })).supported, false);
    assert.equal(sdk.checkSupport(Buffer.from('LUT_3D_SIZE 2\n0 0 0\n')).supported, false);

    // 验证缓存（内存 LRU + 磁盘持久化）与 direct / grid65 渲染
    const sample = path.join(np3Dir, files[0]);
    const first = sdk.getClut65(sample);
    assert.equal(first.fromCache, false);
    const second = sdk.getClut65(sample);
    assert.equal(second.fromCache, true);
    const sdkReloaded = createZ30Sdk(z30Dir, { cacheDir });
    const fromDisk = sdkReloaded.getClut65(sample);
    assert.equal(fromDisk.fromCache, true);

    const img = new Uint8Array(8 * 8 * 3);
    for (let i = 0; i < img.length; i++) img[i] = (i * 37) & 255;
    const outDirect = sdk.renderRgb8(img, 8, 8, sample, { applyCam2nx: true, mode: 'direct' });
    const outGrid = sdk.renderRgb8(img, 8, 8, sample, { applyCam2nx: true, mode: 'grid65' });
    assert.equal(outDirect.rgb.length, img.length);
    assert.equal(outGrid.rgb.length, img.length);
  });

  test('T081 main/preload/UI/package 静态契约与版本号', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '5.0.0-preview.42');
    const main = fs.readFileSync(path.join(root, 'desktop/main.cjs'), 'utf8');
    const preload = fs.readFileSync(path.join(root, 'desktop/preload.cjs'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'desktop/ui/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(root, 'desktop/ui/app.js'), 'utf8');
    const pkgPs1 = fs.readFileSync(path.join(root, 'scripts/package.ps1'), 'utf8');

    assert.match(main, /renderEngine:\s*'official'/);
    assert.match(main, /z30Cam2nx:\s*true/);
    assert.match(main, /bind\('z30-preview'/);
    assert.match(main, /bind\('z30-filter-thumb'/);
    assert.match(main, /bind\('z30-recipe-catalog'/);
    assert.match(main, /bind\('z30-sdk-status'/);
    assert.match(preload, /z30Preview/);
    assert.match(preload, /z30FilterThumb/);
    assert.match(preload, /z30RecipeCatalog/);
    assert.match(pkgPs1, /Z30SdkRuntime/);

    // #toggle-raw-lock 静态无文字断言
    const lockTag = html.match(/<button id="toggle-raw-lock"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(lockTag, '存在 #toggle-raw-lock');
    assert.equal(lockTag[1].replace(/<svg[\s\S]*?<\/svg>/g, '').trim(), '', '锁定按钮不得包含除 SVG 外的可见文字');
    assert.match(lockTag[1], /<svg[\s\S]*?<\/svg>/, '锁定按钮使用 inline SVG');
    assert.match(html, /id="preview-engine-select"/);
    assert.match(html, /id="render-engine"/);
    assert.match(html, /id="z30-cam2nx"/);
    assert.match(html, /id="z30-sdk-status"/);
    assert.doesNotMatch(appJs, /function mapFlexiblePhoto\(/, '已移除粗略 HSL 近似渲染器');
    assert.match(appJs, /cacheOnly:true/, '保留官方缓存复现路径');
    const settingsHtml = fs.readFileSync(path.join(root, 'desktop/ui/index.html'), 'utf8');
    const styleCss = fs.readFileSync(path.join(root, 'desktop/ui/style.css'), 'utf8');
    assert.match(settingsHtml, /class="render-engine-controls"/);
    assert.match(styleCss, /\.recipe-history-popover button\{[^}]*flex:0 0 auto;[^}]*min-height:30px/);
    assert.match(styleCss, /\.vertical-recipe-btn\{[^}]*text-orientation:mixed/);
    assert.match(appJs, /function currentPreviewEngine\(/);
    assert.match(appJs, /async function z30PreviewFor\(/);
    assert.match(appJs, /LOCK_ICON_OPEN/);
  });

  test('T081 真实 Electron：设置切换、纯锁图标、两级引擎联动与滤镜库无/有素材对比', { timeout: 45000 }, async () => {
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
        else reject(new Error(`Electron T081 exit=${code}\n${out}\n${err}`));
      });
    });
  });
}
