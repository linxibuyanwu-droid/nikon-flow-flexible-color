'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Library } = require('../desktop/imports.cjs');
const { SdkManager } = require('../desktop/sdk-manager.cjs');
const { createNp3LutConverter } = require('../desktop/np3-lut-converter.cjs');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 't095-port-'));
}

test('T095 Library 相对路径落盘、搬迁自动重映射与 linked 外链保护', () => {
  const base = tmp();
  try {
    const libDir = path.join(base, 'NikonFlowData', 'library');
    const subDir = path.join(libDir, 'id-1');
    fs.mkdirSync(subDir, { recursive: true });
    const np3 = path.join(subDir, 'Demo.NP3');
    fs.writeFileSync(np3, 'np3');
    const extRaw = path.join(base, 'external', 'DSC_0001.NEF');
    fs.mkdirSync(path.dirname(extRaw), { recursive: true });
    fs.writeFileSync(extRaw, 'raw');

    const lib = new Library(libDir);
    lib.items = [
      { id: 'f1', name: 'Demo.NP3', kind: 'filter', file: np3 },
      { id: 'r1', name: 'DSC_0001.NEF', kind: 'raw', linked: true, file: extRaw },
    ];
    lib.save();

    const disk = JSON.parse(fs.readFileSync(path.join(libDir, 'library.json'), 'utf8'));
    assert.equal(disk[0].file, 'id-1/Demo.NP3', '受管文件必须落盘为相对路径');
    assert.equal(disk[1].file, extRaw, 'linked 外部原片必须保持绝对路径');

    // 重新加载还原为当前目录绝对路径
    const lib2 = new Library(libDir);
    assert.equal(path.resolve(lib2.items[0].file), path.resolve(np3));
    assert.equal(lib2.items[1].file, extRaw);

    // 模拟搬迁旧版本含 preview.37 绝对路径的 library.json
    fs.writeFileSync(path.join(libDir, 'library.json'), JSON.stringify([
      {
        id: 'f1',
        name: 'Demo.NP3',
        kind: 'filter',
        file: 'E:\\OldApp\\v5.0.0-preview.37\\NikonFlowData\\library\\id-1\\Demo.NP3',
      },
    ]), 'utf8');
    const lib3 = new Library(libDir);
    assert.equal(path.resolve(lib3.items[0].file), path.resolve(np3), '旧绝对路径应自动重映射至当前目录');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('T095 SdkManager app:SdkRuntime 相对标记与旧便携路径自动重映射', () => {
  const base = tmp();
  try {
    const sdkRoot = path.join(base, 'NikonFlowData', 'sdk');
    const newBundled = path.join(base, 'NikonFlow-FlexibleColor-v5.0.0-preview.40-win-x64', 'SdkRuntime');
    fs.mkdirSync(newBundled, { recursive: true });
    const sdk = new SdkManager(sdkRoot);
    sdk.setBundledRuntime(newBundled);
    sdk.commitConfig(cur => ({ ...cur, folder: newBundled, status: 'np3-validated' }));

    const disk = JSON.parse(fs.readFileSync(path.join(sdkRoot, 'sdk.json'), 'utf8'));
    assert.equal(disk.folder, 'app:SdkRuntime', '随包 SDK 应落盘为相对标记 app:SdkRuntime');
    assert.equal(sdk.config.folder, newBundled, '内存对象保持绝对路径');

    // 重新加载并指向新便携版 bundledRuntime
    const sdk2 = new SdkManager(sdkRoot);
    sdk2.setBundledRuntime(newBundled);
    assert.equal(sdk2.config.folder, newBundled);

    // 模拟旧版绝对便携路径自动重映射
    fs.writeFileSync(path.join(sdkRoot, 'sdk.json'), JSON.stringify({
      folder: 'E:\\Old\\v5.0.0-preview.37\\NikonFlow-FlexibleColor-v5.0.0-preview.37-win-x64\\SdkRuntime',
    }), 'utf8');
    const sdk3 = new SdkManager(sdkRoot);
    sdk3.setBundledRuntime(newBundled);
    assert.equal(sdk3.config.folder, newBundled);

    // 外部自定义 SDK 路径保持不变
    const customSdk = path.join(base, 'MyCustomNikonSdk');
    fs.writeFileSync(path.join(sdkRoot, 'sdk.json'), JSON.stringify({ folder: customSdk }), 'utf8');
    const sdk4 = new SdkManager(sdkRoot);
    sdk4.setBundledRuntime(newBundled);
    assert.equal(sdk4.config.folder, customSdk);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('T095 np3-lut/state.json 相对路径重映射与外部 sourcePath 保持绝对', () => {
  const base = tmp();
  try {
    const dataRoot = path.join(base, 'NikonFlowData');
    const stateDir = path.join(dataRoot, 'np3-lut');
    const batchDir = path.join(dataRoot, 'lut_exports', '20261224_LUT批次');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(batchDir, { recursive: true });
    const extSrc = 'F:\\MyPresets\\Demo.NP3';

    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      history: [{
        id: 'h1',
        fileName: 'Demo.NP3',
        batchDir: 'E:\\Old\\v5.0.0-preview.37\\NikonFlowData\\lut_exports\\20261224_LUT批次',
        sourcePath: extSrc,
        outputs: [{ path: 'lut_exports/20261224_LUT批次/Demo.cube' }],
      }],
    }), 'utf8');

    const conv = createNp3LutConverter({ dataRoot });
    const snap = conv.snapshot();
    assert.equal(path.resolve(snap.history[0].batchDir), path.resolve(batchDir));
    assert.equal(path.resolve(snap.history[0].outputs[0].path), path.resolve(path.join(batchDir, 'Demo.cube')));
    assert.equal(snap.history[0].sourcePath, extSrc, '外部源文件路径必须保持绝对');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('T095 main.cjs inspectLegacyData 兼容相对路径与版本 5.0.0-preview.42', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  const mainJs = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
  assert.equal(pkg.version, '5.0.0-preview.42');
  assert.match(mainJs, /!path\.isAbsolute\(rawRef\)\?path\.resolve\(libRoot,rawRef\):rawRef/);
  assert.match(mainJs, /sdk\.setBundledRuntime\(detectedBundled\)/);
});
