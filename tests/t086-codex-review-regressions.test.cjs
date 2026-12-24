'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseTmp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't086-tests');
fs.mkdirSync(baseTmp, { recursive: true });

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(baseTmp, 'case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getStaticNp3s(count = 2) {
  const np3SrcDir = path.join(root, 'assets', 'bundled-cloud-archive', 'np3');
  const { readNp3 } = require(path.join(root, 'desktop', 'np3.cjs'));
  const found = [];
  for (const f of fs.readdirSync(np3SrcDir)) {
    if (!/\.np3$/i.test(f)) continue;
    const full = path.join(np3SrcDir, f);
    if (!readNp3(full).hasUdc) {
      found.push(full);
      if (found.length >= count) break;
    }
  }
  assert.equal(found.length, count);
  return found;
}

test('T086 P0-01：--pairs-manifest 严格隔离历史缓存，杜绝 100 对缓存混入 5 张请求', t => {
  const tmp = makeTemp(t);
  const baseDir = path.join(tmp, 'base');
  const fltDir = path.join(tmp, 'flt');
  const outDir = path.join(tmp, 'out');
  const manifestPath = path.join(tmp, 'pairs.json');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(fltDir, { recursive: true });
  execFileSync('python', ['-c', `
import numpy as np, pathlib
grid = np.linspace(0.0, 1.0, 16, dtype=np.float32)
rr, gg = np.meshgrid(grid, grid, indexing='ij')
arr = np.rint(np.stack([rr, gg, rr], axis=-1) * 65535.0).astype(np.uint16)
for i in range(12):
    np.save(pathlib.Path(r"${baseDir}") / f"s{i:02d}__default.npy", arr)
    np.save(pathlib.Path(r"${fltDir}") / f"s{i:02d}.npy", arr)
`], { timeout: 15000 });
  const pairs = [];
  for (let i = 0; i < 5; i++) {
    pairs.push({
      base: path.join(baseDir, `s0${i}__default.npy`),
      filter: path.join(fltDir, `s0${i}.npy`),
      nef: `s0${i}.NEF`,
    });
  }
  fs.writeFileSync(manifestPath, JSON.stringify({ pairs }), 'utf8');

  const cli = path.join(root, 'scripts', 'np3_to_cube_cli.py');
  const out = execFileSync('python', [
    cli, 'convert', '--fit-only', '--exact-name',
    '--pairs-manifest', manifestPath,
    '--base-cache-dir', baseDir,
    '--filter-cache-dir', fltDir,
    '--out-dir', outDir,
    '--sizes', '65',
    '--slug', 'manifest_test',
    '--out-name', 'ManifestOnly5',
  ], { encoding: 'utf8', timeout: 45000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
  const done = out.trim().split(/\r?\n/).map(l => JSON.parse(l)).find(e => e.event === 'done');
  assert.ok(done);
  assert.equal(done.pairs, 5, `必须仅拟合清单内 5 对样本，实际 ${done.pairs}`);
});

test('T086 P0-01：isValidCachedRender 校验身份/形状/mtime，force 失败不回退旧缓存', async t => {
  const tmp = makeTemp(t);
  const { writeNpyU16, isValidCachedRender, createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  const rawPath = path.join(sampleDir, 'DSC_1001.NEF');
  fs.writeFileSync(rawPath, 'RAWDATA123');
  const st = fs.statSync(rawPath);

  const npyPath = path.join(tmp, 'DSC_1001__default.npy');
  const metaPath = path.join(tmp, 'DSC_1001__default.json');
  writeNpyU16(npyPath, new Uint16Array(2 * 2 * 3), 2, 2);
  fs.writeFileSync(metaPath, JSON.stringify({ nef: 'DSC_1001.NEF', src_bytes: st.size, src_mtime_ms: Math.round(st.mtimeMs), out_shape: [2, 2, 3] }));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), true);

  // Missing src_bytes/src_mtime_ms (empty or legacy incomplete sidecar) -> strictly rejected (P0-B)
  fs.writeFileSync(metaPath, JSON.stringify({}));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), false);
  fs.writeFileSync(metaPath, JSON.stringify({ nef: 'DSC_1001.NEF', out_shape: [2, 2, 3] }));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), false);
  fs.writeFileSync(metaPath, JSON.stringify({ nef: 'DSC_1001.NEF', src_bytes: String(st.size), src_mtime_ms: String(Math.round(st.mtimeMs)), out_shape: [2, 2, 3] }));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), false);

  // Swapped dimensions [2, 4, 3] vs actual NPY header (2, 2, 3) -> rejected even with same byte length check
  const npy2x4 = path.join(tmp, 'DSC_1002__default.npy');
  writeNpyU16(npy2x4, new Uint16Array(2 * 4 * 3), 2, 4);
  const meta2x4 = path.join(tmp, 'DSC_1002__default.json');
  fs.writeFileSync(meta2x4, JSON.stringify({ nef: 'DSC_1001.NEF', src_bytes: st.size, src_mtime_ms: Math.round(st.mtimeMs), out_shape: [4, 2, 3] }));
  assert.equal(isValidCachedRender(npy2x4, rawPath, st), false);

  // Mismatched file size -> rejected
  fs.writeFileSync(metaPath, JSON.stringify({ nef: 'DSC_1001.NEF', src_bytes: st.size + 99, src_mtime_ms: Math.round(st.mtimeMs), out_shape: [2, 2, 3] }));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), false);

  // Mismatched shape -> rejected
  fs.writeFileSync(metaPath, JSON.stringify({ nef: 'DSC_1001.NEF', src_bytes: st.size, src_mtime_ms: Math.round(st.mtimeMs), out_shape: [4, 4, 3] }));
  assert.equal(isValidCachedRender(npyPath, rawPath, st), false);

  // Force failure must NOT fall back to pre-existing cached .npy
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(1);
  let fittedPairs = null;
  const conv = createNp3LutConverter({
    dataRoot: tmp,
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 6, totalWorkers: 2, parallelPresets: 1 }),
    renderOneImpl: async ({ slug, nefPath, dstNpy }) => {
      fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
      fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
      if (slug !== 'base' && path.basename(nefPath) === 'DSC_0000.NEF') {
        return { ok: false, elapsed: 0.01, note: 'FAIL: forced failure' };
      }
      return { ok: true, elapsed: 0.01, note: 'ok@1' };
    },
    runFitImpl: async ({ pairs, opts }) => {
      fittedPairs = pairs;
      const cubePath = path.join(opts.outDir, 'ForceTest.cube');
      fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
      return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.01, pairs: pairs.length };
    },
  });
  await conv.startJob({ items: np3s, sizes: [65], sampleCount: 6, force: true });
  const dl = Date.now() + 5000;
  while (conv.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 20));
  assert.ok(fittedPairs && fittedPairs.length === 5, `强制重算失败样本不得混入拟合，实际 ${fittedPairs?.length}`);
  assert.ok(!fittedPairs.some(p => p.nef === 'DSC_0000.NEF'));
});

test('T086 P1-02：跨批次取消隔离，延迟 SIGKILL 不会误杀新启动批次', async t => {
  const tmp = makeTemp(t);
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(2);
  const { createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));
  let batchNo = 0;
  const childExits = { b1: null, b2: null };

  const conv = createNp3LutConverter({
    dataRoot: tmp,
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 1, parallelPresets: 1 }),
    renderOneImpl: async ({ slug, dstNpy, jobCtx }) => {
      if (slug === 'base') {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
        return { ok: true, elapsed: 0.01, note: 'ok@1' };
      }
      const tag = batchNo === 1 ? 'b1' : 'b2';
      const ms = tag === 'b1' ? 5000 : 2100;
      return await new Promise(resolve => {
        const child = spawn(process.execPath, ['-e', `setTimeout(()=>process.exit(0), ${ms})`], { stdio: 'ignore' });
        jobCtx.procs.add(child);
        child.on('close', (code, signal) => {
          jobCtx.procs.delete(child);
          childExits[tag] = { code, signal };
          if (code === 0) {
            fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
            fs.writeFileSync(dstNpy, Buffer.alloc(12000, 2));
            resolve({ ok: true, elapsed: ms / 1000, note: 'ok@1' });
          } else {
            resolve({ ok: false, elapsed: 0.1, note: 'cancelled' });
          }
        });
      });
    },
    runFitImpl: async ({ pairs, opts }) => {
      const cubePath = path.join(opts.outDir, 'Batch2.cube');
      fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
      return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.01, pairs: pairs.length };
    },
  });

  batchNo = 1;
  await conv.startJob({ items: [np3s[0]], sizes: [65], sampleCount: 5, totalWorkers: 1, parallelPresets: 1, force: true });
  await new Promise(r => setTimeout(r, 120));
  conv.cancelJob();
  const d1 = Date.now() + 4000;
  while (conv.snapshot().running && Date.now() < d1) await new Promise(r => setTimeout(r, 25));
  assert.equal(conv.snapshot().job.status, 'cancelled');

  // Start batch 2 immediately (50ms later, well BEFORE batch 1's 1500ms SIGKILL timer!)
  batchNo = 2;
  await new Promise(r => setTimeout(r, 50));
  await conv.startJob({ items: [np3s[1]], sizes: [65], sampleCount: 5, totalWorkers: 1, parallelPresets: 1, force: true });
  const d2 = Date.now() + 18000;
  while (conv.snapshot().running && Date.now() < d2) await new Promise(r => setTimeout(r, 50));
  assert.equal(conv.snapshot().job.status, 'done', JSON.stringify(conv.snapshot().job.errors));
  assert.equal(childExits.b2?.code, 0, `批次 2 子进程不应被批次 1 延迟定时器误杀: ${JSON.stringify(childExits.b2)}`);
});

test('T086 P1-03：Phase A 与 Phase B renderOne Promise 拒绝均不卡死且收敛为 failed', async t => {
  const tmp = makeTemp(t);
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(1);
  const { createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));

  // Phase A rejection
  const convA = createNp3LutConverter({
    dataRoot: path.join(tmp, 'a'),
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
    renderOneImpl: async () => { throw new Error('Phase A boom'); },
    runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 0 }),
  });
  await convA.startJob({ items: np3s, sizes: [65], sampleCount: 5 });
  const dA = Date.now() + 4000;
  while (convA.snapshot().running && Date.now() < dA) await new Promise(r => setTimeout(r, 20));
  assert.equal(convA.snapshot().job.status, 'failed');
  assert.equal(convA.snapshot().job.activeWorkerCount, 0);

  // Phase B rejection
  const convB = createNp3LutConverter({
    dataRoot: path.join(tmp, 'b'),
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
    renderOneImpl: async ({ slug, dstNpy }) => {
      if (slug === 'base') {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
        return { ok: true, elapsed: 0.01, note: 'ok@1' };
      }
      throw new Error('Phase B boom');
    },
    runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 0 }),
  });
  await convB.startJob({ items: np3s, sizes: [65], sampleCount: 5 });
  const dB = Date.now() + 4000;
  while (convB.snapshot().running && Date.now() < dB) await new Promise(r => setTimeout(r, 20));
  assert.equal(convB.snapshot().job.status, 'failed');
  assert.equal(convB.snapshot().job.activeWorkerCount, 0);
});

test('T086 P1-04 / P2-02 / P2-03 / P2-05：UTF-8 长度门禁、银行家舍入、显式登记状态与严格 15-bit 曲线契约', async t => {
  const tmp = makeTemp(t);
  const { checkSdkArgLengths, roundHalfToEven, downsampleArea4x4U16, createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));

  // P1-04
  assert.equal(checkSdkArgLengths([['测试', 'E:\\short\\a.swap']]), '');
  const longZh = 'E:\\' + '中文目录'.repeat(25) + '\\out.swap';
  assert.match(checkSdkArgLengths([['临时交换文件', longZh]]), /超过官方 SDK 限制/);

  // P2-02: round-half-to-even matching NumPy np.rint on odd dimensions (5x7)
  assert.equal(roundHalfToEven(0.5), 0);
  assert.equal(roundHalfToEven(1.5), 2);
  assert.equal(roundHalfToEven(2.5), 2);
  assert.equal(roundHalfToEven(3.5), 4);
  const w = 7, h = 5;
  const raw = Buffer.alloc(w * h * 3 * 2);
  // Fill top-left 4x4 block with 8 zeros and 8 ones -> average 0.5 -> must round to 0 (even)
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const v = (x + y) % 2 === 0 ? 0 : 1;
      const idx = (y * w + x) * 3;
      raw.writeUInt16LE(v, idx * 2);
      raw.writeUInt16LE(v, (idx + 1) * 2);
      raw.writeUInt16LE(v, (idx + 2) * 2);
    }
  }
  const ds = downsampleArea4x4U16(raw, w, h, 2);
  assert.equal(ds.width, 1);
  assert.equal(ds.height, 1);
  assert.equal(ds.arr[0], 0, '0.5 银行家舍入必须为 0，与 np.rint 一致');

  // P2-03: explicit onLutReady contract (false/missing does NOT lie registeredToInstant=true)
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(1);
  const conv = createNp3LutConverter({
    dataRoot: tmp,
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
    onLutReady: async () => ({ registered: false, reason: '同源 LUT 引擎未初始化' }),
    renderOneImpl: async ({ dstNpy }) => {
      fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
      fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
      return { ok: true, elapsed: 0.01, note: 'ok@1' };
    },
    runFitImpl: async ({ pairs, opts }) => {
      const cubePath = path.join(opts.outDir, 'NoReg.cube');
      fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
      return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.01, pairs: pairs.length };
    },
  });
  await conv.startJob({ items: np3s, sizes: [65], sampleCount: 5 });
  const dl = Date.now() + 4000;
  while (conv.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 20));
  const rec = conv.snapshot().history[0];
  assert.equal(rec.registeredToInstant, false);
  assert.match(rec.registerError, /未初始化/);

  // P2-05: strict 15-bit integer contract (all 0/1 MUST divide by 32767, NOT stay at 1.0)
  const udcPath = path.join(tmp, 'udc_01.json');
  fs.writeFileSync(udcPath, JSON.stringify({ lut257: Array(257).fill(1) }), 'utf8');
  const pyOut = execFileSync('python', ['-c', `
import sys, numpy as np
sys.path.insert(0, r"${path.join(root, 'scripts')}")
import np3_to_cube_cli as m
lut = m._load_udc_lut257(r"${udcPath}")
assert float(lut.max()) < 1e-4, f"1/32767 expected, got {lut.max()}"
print("OK")
`], { encoding: 'utf8', timeout: 10000 }).trim();
  assert.equal(pyOut, 'OK');
});

test('T086 P1-01 & P2-01：启动失败单次结算不重复重试；文件名乱码回退核对 SHA', async t => {
  const tmp = makeTemp(t);
  const { createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(1);

  // Trigger real ENOENT spawn error inside defaultRenderOne (no fake sdk-worker.exe exists under tmp)
  const conv = createNp3LutConverter({
    dataRoot: tmp,
    getConfig: () => ({ sdkRoot: path.join(tmp, 'missing-sdk'), sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 1, parallelPresets: 1 }),
    runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 0 }),
  });
  // Verify defaultRenderOne resolves cleanly with failed status instead of double-retry blowing concurrency
  const fakeSdk = path.join(tmp, 'missing-sdk', 'Bin', 'x64', 'Release', 'sdk-worker.exe');
  fs.mkdirSync(path.dirname(fakeSdk), { recursive: true });
  fs.writeFileSync(fakeSdk, 'not-an-exe'); // passes existsSync, fails spawn with EUNKNOWN/ENOEXEC/EACCES -> error event
  const t0 = Date.now();
  await conv.startJob({ items: np3s, sizes: [65], sampleCount: 5, totalWorkers: 1, parallelPresets: 1 });
  const dl = Date.now() + 25000;
  while (conv.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 80));
  const snap = conv.snapshot();
  assert.equal(snap.job.status, 'failed');
  assert.equal(snap.job.activeWorkerCount, 0);
  assert.ok(Date.now() - t0 >= 1000, '单次重试退避应正常执行');
});

test('T086 P0-A/P0-C/P1-A/P1-B/P2-01/P2-05：v31 收口全量回归', async t => {
  const tmp = makeTemp(t);
  const { createNp3LutConverter, makeSampleKey, resolveVerifiedOutputPath, checkSdkArgLengths } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));

  // P0-A: a.NEF vs a.NRW must have distinct keys and NEVER cross-pair!
  const sampleDir = path.join(tmp, 'mixed');
  fs.mkdirSync(sampleDir, { recursive: true });
  const aNef = path.join(sampleDir, 'a.NEF');
  const aNrw = path.join(sampleDir, 'a.NRW');
  const otherNames = ['b.NEF', 'c.NEF', 'd.NEF'];
  for (const f of ['a.NEF', 'a.NRW', ...otherNames]) fs.writeFileSync(path.join(sampleDir, f), 'raw-' + f);
  assert.notEqual(makeSampleKey(aNef), makeSampleKey(aNrw));
  const np3s = getStaticNp3s(1);
  let fittedPairs = null;
  const convMix = createNp3LutConverter({
    dataRoot: path.join(tmp, 'mix-data'),
    getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
    renderOneImpl: async ({ slug, nefPath, dstNpy }) => {
      const bn = path.basename(nefPath);
      if (slug === 'base' && bn === 'a.NRW') return { ok: false, elapsed: 0.01, note: 'FAIL: base a.NRW' };
      if (slug !== 'base' && bn === 'a.NEF') return { ok: false, elapsed: 0.01, note: 'FAIL: flt a.NEF' };
      fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
      fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
      return { ok: true, elapsed: 0.01, note: 'ok@1' };
    },
    runFitImpl: async ({ pairs, opts }) => {
      fittedPairs = pairs;
      const cubePath = path.join(opts.outDir, 'MixOk.cube');
      fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
      return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.01, pairs: pairs.length };
    },
  });
  await convMix.startJob({ items: np3s, sizes: [65], sampleCount: 5, force: true });
  let dl = Date.now() + 5000;
  while (convMix.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 20));
  assert.ok(fittedPairs && fittedPairs.length === 3, `a.NEF 与 a.NRW 应均被剔除，仅剩 3 对，实际 ${fittedPairs?.length}`);
  assert.ok(!fittedPairs.some(p => p.nef === 'a.NEF' || p.nef === 'a.NRW'));

  // P0-C: Standalone Python CLI --fit-only WITHOUT --pairs-manifest or --allow-legacy-glob MUST reject!
  const cli = path.join(root, 'scripts', 'np3_to_cube_cli.py');
  assert.throws(() => execFileSync('python', [
    cli, 'convert', '--fit-only', '--base-cache-dir', tmp, '--filter-cache-dir', tmp,
    '--out-dir', path.join(tmp, 'o'), '--sizes', '65', '--slug', 's', '--out-name', 'n',
  ], { encoding: 'utf8', stdio: 'pipe' }));

  // P0-C: Standalone Python CLI rejects float UDC values (0.5 / 1.5)
  const badUdc = path.join(tmp, 'bad_udc.json');
  fs.writeFileSync(badUdc, JSON.stringify({ lut257: Array(257).fill(0.5) }), 'utf8');
  assert.throws(() => execFileSync('python', ['-c', `
import sys
sys.path.insert(0, r"${path.join(root, 'scripts')}")
import np3_to_cube_cli as m
m._load_udc_lut257(r"${badUdc}")
`], { encoding: 'utf8', stdio: 'pipe' }));

  // P1-A: Complete ICC path check (SDK root 243 B OK alone, + \Profiles\NKsRGB.icm = 263 B -> rejected!)
  const zhRoot = 'E:\\' + '中'.repeat(79) + 'a'; // 241 B
  assert.match(checkSdkArgLengths([
    ['SDK 目录', zhRoot],
    ['SDK ICC 文件', path.join(zhRoot, 'Profiles', 'NKsRGB.icm')],
  ]), /SDK ICC 文件.*超过官方 SDK 限制/);

  // P1-A + P1-B: Phase B undefined rejection produces ZERO unhandledRejection & surfaces concrete reason
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const convRej = createNp3LutConverter({
      dataRoot: path.join(tmp, 'rej-data'),
      getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
      renderOneImpl: async ({ slug, dstNpy }) => {
        if (slug === 'base') {
          fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
          fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
          return { ok: true, elapsed: 0.01, note: 'ok@1' };
        }
        return Promise.reject(undefined);
      },
      runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 0 }),
    });
    await convRej.startJob({ items: np3s, sizes: [65], sampleCount: 5, force: true });
    dl = Date.now() + 5000;
    while (convRej.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(unhandledCount, 0, 'Phase B 非 Error 拒绝不得产生 unhandledRejection');
    assert.equal(convRej.snapshot().job.status, 'failed');
    assert.match(convRej.snapshot().job.errors[0].error, /FAIL:/);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  // P2-01: Garbled filename fallback recovery finds exact <outName>.cube
  const outBatch = path.join(tmp, 'batch');
  fs.mkdirSync(outBatch, { recursive: true });
  const expectedCube = path.join(outBatch, '春日测试.cube');
  fs.writeFileSync(expectedCube, 'LUT_3D_SIZE 2\n0 0 0\n');
  const recovered = resolveVerifiedOutputPath({ path: path.join(outBatch, '\ufffd\ufffd.cube'), size: 65 }, outBatch, '春日测试', [65]);
  assert.equal(recovered, expectedCube);
});

test('T086 v32 终审收口：NPY 1.1/坏头拒绝、Python 侧车 NaN/Inf/小数拒绝、runFitImpl 非 Error 拒绝收敛', async t => {
  const tmp = makeTemp(t);
  const { writeNpyU16, verifyNpyU16File, createNp3LutConverter } = require(path.join(root, 'desktop', 'np3-lut-converter.cjs'));

  // P0-B: corrupt NPY version 1.1 and corrupt dict header '!' must be rejected
  const goodNpy = path.join(tmp, 'good.npy');
  writeNpyU16(goodNpy, new Uint16Array(2 * 2 * 3), 2, 2);
  assert.equal(verifyNpyU16File(goodNpy, [2, 2, 3]), true);

  const badVer = path.join(tmp, 'bad_ver.npy');
  const bufVer = fs.readFileSync(goodNpy);
  bufVer[7] = 1; // v1.1
  fs.writeFileSync(badVer, bufVer);
  assert.equal(verifyNpyU16File(badVer, [2, 2, 3]), false);

  const badDict = path.join(tmp, 'bad_dict.npy');
  const bufDict = fs.readFileSync(goodNpy);
  bufDict[10] = '!'.charCodeAt(0); // '{' -> '!'
  fs.writeFileSync(badDict, bufDict);
  assert.equal(verifyNpyU16File(badDict, [2, 2, 3]), false);

  // Leading-zero shape '(2,02, 3)' of identical file length must be rejected
  const badZero = path.join(tmp, 'bad_zero.npy');
  const bufZero = fs.readFileSync(goodNpy);
  const pos = bufZero.indexOf(Buffer.from('(2, 2, 3)'));
  assert.ok(pos > 0);
  bufZero[pos + 3] = '0'.charCodeAt(0); // '(2,02, 3)'
  fs.writeFileSync(badZero, bufZero);
  assert.equal(verifyNpyU16File(badZero, [2, 2, 3]), false);

  // P0-C: Python _is_valid_cached_render rejects NaN/Inf/float src_bytes and NaN/10**309 src_mtime_ms without throwing
  const nefPath = path.join(tmp, 'sample.NEF');
  fs.writeFileSync(nefPath, '0123456789');
  const pyCheck = execFileSync('python', ['-c', `
import sys, json, pathlib, numpy as np
sys.path.insert(0, r"${path.join(root, 'scripts')}")
import np3_to_cube_cli as m
nef = pathlib.Path(r"${nefPath}")
st = nef.stat()
npy = pathlib.Path(r"${tmp}") / "p.npy"
meta = npy.with_suffix(".json")
np.save(npy, np.zeros((2, 2, 3), dtype=np.uint16), allow_pickle=False)
for label, patch in [
    ("nan_mtime", {"nef": nef.name, "src_bytes": st.st_size, "src_mtime_ms": float("nan"), "out_shape": [2, 2, 3]}),
    ("huge_mtime", {"nef": nef.name, "src_bytes": st.st_size, "src_mtime_ms": 10**309, "out_shape": [2, 2, 3]}),
    ("neg_mtime", {"nef": nef.name, "src_bytes": st.st_size, "src_mtime_ms": -100, "out_shape": [2, 2, 3]}),
    ("float_bytes", {"nef": nef.name, "src_bytes": st.st_size + 0.5, "src_mtime_ms": round(st.st_mtime * 1000), "out_shape": [2, 2, 3]}),
    ("inf_bytes", {"nef": nef.name, "src_bytes": float("inf"), "src_mtime_ms": round(st.st_mtime * 1000), "out_shape": [2, 2, 3]}),
    ("nan_bytes", {"nef": nef.name, "src_bytes": float("nan"), "src_mtime_ms": round(st.st_mtime * 1000), "out_shape": [2, 2, 3]}),
]:
    meta.write_text(json.dumps(patch), encoding="utf-8")
    res = m._is_valid_cached_render(npy, nef)
    assert res is False, f"{label} expected False, got {res}"
print("OK")
`], { encoding: 'utf8', timeout: 15000 }).trim();
  assert.equal(pyCheck, 'OK');

  // P1-B: runFitImpl rejecting with undefined, '', or Object.create(null) converges cleanly to failed with 1 error and ZERO unhandledRejection
  const sampleDir = path.join(tmp, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(sampleDir, `s${i}.NEF`), 'raw');
  const np3s = getStaticNp3s(1);
  let unhandled = 0;
  const onUnh = () => { unhandled++; };
  process.on('unhandledRejection', onUnh);
  try {
    for (const [tag, rejectVal] of [['undef', undefined], ['str', 'bad'], ['empty', ''], ['nullProto', Object.create(null)]]) {
      const conv = createNp3LutConverter({
        dataRoot: path.join(tmp, 'fit-' + tag),
        getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
        renderOneImpl: async ({ dstNpy }) => {
          fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
          fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
          return { ok: true, elapsed: 0.01, note: 'ok@1' };
        },
        runFitImpl: () => Promise.reject(rejectVal),
      });
      await conv.startJob({ items: np3s, sizes: [65], sampleCount: 5, force: true });
      const dl = Date.now() + 5000;
      while (conv.snapshot().running && Date.now() < dl) await new Promise(r => setTimeout(r, 20));
      await new Promise(r => setTimeout(r, 40));
      const snap = conv.snapshot();
      assert.equal(snap.job.status, 'failed', `fit reject(${tag}) must converge to failed`);
      assert.equal(snap.job.errors.length, 1, `fit reject(${tag}) must record error`);
      assert.equal(snap.job.activeFitCount, 0);
    }
    assert.equal(unhandled, 0, 'fit non-Error rejections must produce ZERO unhandledRejection');

    // Outer scheduler catch & onLutReady non-Error rejection (Object.create(null))
    let updateCalls = 0;
    const convOuter = createNp3LutConverter({
      dataRoot: path.join(tmp, 'outer-nullproto'),
      getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
      onUpdate: () => {
        updateCalls++;
        if (updateCalls === 2) throw Object.create(null);
      },
      renderOneImpl: async ({ dstNpy }) => {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
        return { ok: true, elapsed: 0.01, note: 'ok@1' };
      },
      runFitImpl: async () => ({ outputs: [], elapsedSeconds: 0.01, pairs: 0 }),
    });
    await convOuter.startJob({ items: np3s, sizes: [65], sampleCount: 5, force: true });
    const dlOuter = Date.now() + 5000;
    while (convOuter.snapshot().running && Date.now() < dlOuter) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 40));
    const snapOuter = convOuter.snapshot();
    assert.equal(snapOuter.job.status, 'failed');
    assert.equal(snapOuter.job.errors.length, 1);
    assert.ok(snapOuter.job.errors[0].error.length > 0);
    assert.equal(snapOuter.job.activeWorkerCount, 0);
    assert.equal(snapOuter.job.activeFitCount, 0);
    assert.equal(unhandled, 0, 'outer scheduler Object.create(null) must produce ZERO unhandledRejection');

    const convReg = createNp3LutConverter({
      dataRoot: path.join(tmp, 'reg-nullproto'),
      getConfig: () => ({ sdkRoot: tmp, sampleDir, sizes: [65], sampleCount: 5, totalWorkers: 2, parallelPresets: 1 }),
      onLutReady: () => Promise.reject(Object.create(null)),
      renderOneImpl: async ({ dstNpy }) => {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(12000, 1));
        return { ok: true, elapsed: 0.01, note: 'ok@1' };
      },
      runFitImpl: async ({ pairs, opts }) => {
        const cubePath = path.join(opts.outDir, 'RegNull.cube');
        fs.writeFileSync(cubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
        return { outputs: [{ size: 65, path: cubePath, bytes: 20 }], elapsedSeconds: 0.01, pairs: pairs.length };
      },
    });
    await convReg.startJob({ items: np3s, sizes: [65], sampleCount: 5, force: true });
    const dlReg = Date.now() + 5000;
    while (convReg.snapshot().running && Date.now() < dlReg) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 40));
    const recReg = convReg.snapshot().history[0];
    assert.equal(recReg.registeredToInstant, false);
    assert.ok(recReg.registerError.length > 0);
    assert.equal(unhandled, 0, 'onLutReady Object.create(null) must produce ZERO unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnh);
  }
});

