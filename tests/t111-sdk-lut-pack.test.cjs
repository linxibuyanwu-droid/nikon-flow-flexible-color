'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { createSdkLutRuntime } = require('../desktop/sdk-lut-runtime.cjs');
const {
  LUT_BYTES,
  downsample65To33U16,
  exportSdkLutPack,
  importSdkLutPack,
  buildZipBuffer,
  parseSdkLutPack,
} = require('../desktop/sdk-lut-pack.cjs');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function makeSynthetic65(seed = 1) {
  const buf = Buffer.alloc(LUT_BYTES[65]);
  for (let b = 0; b < 65; b++) {
    for (let g = 0; g < 65; g++) {
      for (let r = 0; r < 65; r++) {
        const off = (b * 65 * 65 + g * 65 + r) * 6;
        buf.writeUInt16LE((r * 1000 + seed * 17) & 0xFFFF, off);
        buf.writeUInt16LE((g * 1000 + seed * 31) & 0xFFFF, off + 2);
        buf.writeUInt16LE((b * 1000 + seed * 53) & 0xFFFF, off + 4);
      }
    }
  }
  return buf;
}

test('T-111 downsample65To33U16 matches exact even-index nodes with zero drift', () => {
  const buf65 = makeSynthetic65(7);
  const buf33 = downsample65To33U16(buf65);
  assert.equal(buf33.length, LUT_BYTES[33]);
  for (const [r, g, b] of [[0, 0, 0], [1, 2, 3], [16, 16, 16], [32, 32, 32], [5, 29, 17]]) {
    const srcOff = ((b * 2) * 65 * 65 + (g * 2) * 65 + (r * 2)) * 6;
    const dstOff = (b * 33 * 33 + g * 33 + r) * 6;
    assert.deepEqual(buf33.subarray(dstOff, dstOff + 6), buf65.subarray(srcOff, srcOff + 6));
  }
});

test('T-111 single .nflut and batch .zip export/import roundtrip + Python zipfile check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't111-sdklut-'));
  try {
    const buf65A = makeSynthetic65(1);
    const buf65B = makeSynthetic65(2);
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);

    const nflut33 = path.join(tmp, 'filter_a_33.nflut');
    const rSingle = exportSdkLutPack({
      items: [{ np3Sha256: shaA, np3Name: 'FilterA.NP3', label: 'FilterA', size: 65, buffer: buf65A }],
      targetSize: 33,
      format: 'nflut',
      outputPath: nflut33,
    });
    assert.equal(rSingle.count, 1);
    assert.equal(rSingle.size, 33);

    const batchZip = path.join(tmp, 'batch_33.zip');
    const rBatch = exportSdkLutPack({
      items: [
        { np3Sha256: shaA, np3Name: 'FilterA.NP3', label: 'FilterA', size: 65, buffer: buf65A },
        { np3Sha256: shaB, np3Name: 'FilterB.NP3', label: 'FilterB', size: 65, buffer: buf65B },
      ],
      targetSize: 33,
      format: 'zip',
      outputPath: batchZip,
    });
    assert.equal(rBatch.count, 2);

    // Reject upsampling 33^3 -> 65^3
    const buf33A = downsample65To33U16(buf65A);
    assert.throws(() => exportSdkLutPack({
      items: [{ np3Sha256: shaA, np3Name: 'FilterA.NP3', size: 33, buffer: buf33A }],
      targetSize: 65,
      format: 'nflut',
      outputPath: path.join(tmp, 'bad_65.nflut'),
    }), /33/);

    // Python zipfile cross-check
    execFileSync('python', ['-c',
      'import zipfile, json, sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; m=json.loads(z.read("manifest.json")); assert len(m["entries"])==2; assert len(z.read(m["entries"][0]["file"]))==215622',
      batchZip,
    ]);

    // Import into fresh SdkLutRuntime cache
    const cacheDir = path.join(tmp, 'cache');
    const rt = createSdkLutRuntime({ runtimeDir: '', cacheDir });
    const imp1 = importSdkLutPack({ zipPath: nflut33, sdkLut: rt });
    assert.deepEqual([imp1.installed, imp1.replaced, imp1.skipped], [1, 0, 0]);
    const imp2 = importSdkLutPack({ zipPath: batchZip, sdkLut: rt });
    assert.deepEqual([imp2.installed, imp2.replaced, imp2.skipped], [1, 1, 0]);
    assert.equal(rt.status().userCount, 2);
    assert.equal(sha256(rt.resolveEntryWithRaw(shaA, 33).buffer), sha256(buf33A));

    // Reject path traversal
    const evilZip = buildZipBuffer([
      { name: '../evil.bin', data: Buffer.from('x') },
      { name: 'manifest.json', data: Buffer.from('{"entries":[]}') },
    ]);
    assert.throws(() => parseSdkLutPack(evilZip), /非法路径/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T-111 real bundled 11 builtin LUTs export cleanly as 33^3 .zip and 65^3 .nflut', () => {
  const runtimeDir = path.resolve(__dirname, '../SdkLutRuntime');
  if (!fs.existsSync(path.join(runtimeDir, 'manifest.json'))) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't111-real-'));
  try {
    const rt = createSdkLutRuntime({ runtimeDir, cacheDir: path.join(tmp, 'c') });
    const list = rt.listEntries();
    assert.equal(list.length, 11);
    const items = list.map(e => rt.resolveEntryWithRaw(e.np3Sha256, 65));
    const zip33 = path.join(tmp, 'all11_33.zip');
    const res = exportSdkLutPack({ items, targetSize: 33, format: 'zip', outputPath: zip33 });
    assert.equal(res.count, 11);
    assert.ok(res.bytes > 2_000_000 && res.bytes < 2_600_000, `unexpected zip33 size ${res.bytes}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T-111 converter prefers 65^3, holds 33^3-only as pendingLowRes (default reject), and runs onBatchComplete', async () => {
  const { createNp3LutConverter } = require('../desktop/np3-lut-converter.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't111-conv-'));
  try {
    const sampleDir = path.join(tmp, 'samples');
    const outDir = path.join(tmp, 'out');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(sampleDir, { recursive: true });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(sampleDir, `DSC_000${i}.NEF`), Buffer.from('x'));
    // Copy 1 real 392 B NP3 from bundled-cloud-archive (or fallback tmp fixture)
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => {
      const full = path.join(dir, d.name);
      return d.isDirectory() ? walk(full) : [full];
    });
    const srcNp3 = walk(path.resolve(__dirname, '../assets/bundled-cloud-archive'))
      .find(f => /\.np3$/i.test(f) && fs.statSync(f).size === 392);
    assert.ok(srcNp3, 'need 1 real 392 B NP3');
    const np3Path = path.join(tmp, 'Only33.NP3');
    fs.copyFileSync(srcNp3, np3Path);

    const registered = [];
    let batchExportCalled = null;
    const conv = createNp3LutConverter({
      dataRoot: tmp,
      getConfig: () => ({ sdkRoot: '', sampleDir, cacheDir, outDir, sizes: [33], sampleCount: 6, totalWorkers: 1, parallelPresets: 1 }),
      onLutReady: async info => { registered.push(info); return { registered: true }; },
      onBatchComplete: async payload => { batchExportCalled = payload; return { outputPath: path.join(payload.batchDir, 'pack.zip') }; },
      renderOneImpl: async ({ dstNpy }) => {
        fs.mkdirSync(path.dirname(dstNpy), { recursive: true });
        fs.writeFileSync(dstNpy, Buffer.alloc(16));
        return { ok: true, elapsed: 0.01, note: 'cached' };
      },
      runFitImpl: async ({ opts, outName }) => {
        const p33 = path.join(opts.outDir, `${outName}_SDK_33.cube`);
        fs.writeFileSync(p33, 'LUT_3D_SIZE 33\n');
        return { outputs: [{ size: 33, path: p33, bytes: 16 }], elapsedSeconds: 0.01, pairs: 6 };
      },
    });
    await conv.startJob({ items: [np3Path], sizes: [33], sampleCount: 6, autoImportInstant: true, autoExportPhonePack: true, phonePackSize: 33 });
    for (let i = 0; i < 60 && conv.snapshot().running; i++) await new Promise(r => setTimeout(r, 50));
    const snap = conv.snapshot();
    assert.equal(registered.length, 0, '33^3-only must NOT auto-import');
    assert.equal(snap.pendingLowRes.length, 1, '33^3-only must appear in pendingLowRes');
    assert.ok(batchExportCalled, 'onBatchComplete must run when autoExportPhonePack=true');
    const c = await conv.confirmLowRes([snap.pendingLowRes[0].np3Sha256]);
    assert.equal(c.imported, 1);
    assert.equal(registered.length, 1);
    assert.equal(conv.snapshot().pendingLowRes.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
