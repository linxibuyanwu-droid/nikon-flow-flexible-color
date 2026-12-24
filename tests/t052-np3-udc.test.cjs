'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readNp3, parseNp3, parseUdcBlock, buildUdcLut16, applyUdcLut16 } = require('../desktop/np3.cjs');
const { encodeRendered, encodeRenderedTiff16, exportRendered, maybeApplyUdc } = require('../desktop/exporter.cjs');
const catalog = require('../assets/bundled-filter-catalog.json');

const baseTemp = path.join(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp', 't052-tests');
fs.mkdirSync(baseTemp, { recursive: true });
function tempDir(t) {
 const dir = fs.mkdtempSync(path.join(baseTemp, 'case-'));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 return dir;
}

function makeTestIcc() {
 const b = Buffer.alloc(160);
 b.write('RGB ', 16);
 b.write('acsp', 36);
 return b;
}

function makeTestRaw(file) {
 const b = Buffer.alloc(26);
 b.write('II');
 b.writeUInt16LE(42, 2);
 b.writeUInt32LE(8, 4);
 b.writeUInt16LE(1, 8);
 b.writeUInt16LE(274, 10);
 b.writeUInt16LE(3, 12);
 b.writeUInt32LE(1, 14);
 b.writeUInt16LE(1, 18);
 fs.writeFileSync(file, b);
}

function makeUdcBlock({ blackLift = 2056, whiteDrop = 28527, magic = 'I0', pointCount = 7, zeroPad = true, outOfRange = false } = {}) {
 const b = Buffer.alloc(578);
 b.write(magic, 0, 'ascii');
 b[2] = 0; b[3] = 255; b[4] = 0; b[5] = 255;
 b.writeUInt16BE(256, 6);
 b[8] = pointCount;
 if (!zeroPad) b[55] = 1;
 for (let i = 0; i < 257; i++) {
  const val = outOfRange && i === 128 ? 32768 : Math.round(blackLift + ((whiteDrop - blackLift) * i) / 256);
  b.writeUInt16BE(val, 64 + i * 2);
 }
 return b;
}

function packUdcNp3({ udcBuf = makeUdcBlock(), toneHex = '0101', hex1400 = 'ff01' } = {}) {
 const rows = new Map([
  [0x100, Buffer.from('0310')],
  [0x200, Buffer.alloc(20)],
  [0x300, Buffer.from([0, 32])]
 ]);
 Buffer.from('T052 UDC TEST').copy(rows.get(0x200));
 const rawHex = [
  '0000', 'ff01', '7a04', '7804', 'ff04', 'ff04', 'ff04', 'ff04', 'ff00', 'ff00',
  'ff04', 'ff01', 'ff01', 'ff01', 'ff01', 'ff01', hex1400, 'ff0a', '8404', 'ff04',
  'ff04', toneHex, toneHex, toneHex, toneHex, toneHex, '8501'
 ];
 rawHex.forEach((hex, i) => rows.set((i + 4) * 256, Buffer.from(hex, 'hex')));
 rows.set(0x1f00, Buffer.from('71717694768f85ad8a588085947694808085717b7153767601010100', 'hex'));
 rows.set(0x2000, Buffer.from('80508f80800080a880f09480010101009e018001', 'hex'));
 if (udcBuf) rows.set(2, udcBuf);
 const out = [Buffer.from([78, 67, 80, 0])];
 for (const [tag, value] of rows) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(tag);
  head.writeUInt32BE(value.length, 4);
  out.push(head, value);
 }
 out.push(Buffer.alloc(4));
 return Buffer.concat(out);
}

test('T052 buildUdcLut16 与 applyUdcLut16：插值精度、端到端映射与原缓冲区只读', () => {
 const identity257 = Array.from({ length: 257 }, (_, i) => Math.round((32767 * i) / 256));
 const idLut16 = buildUdcLut16(identity257);
 assert.equal(idLut16.length, 65536);
 assert.equal(idLut16[0], 0);
 assert.equal(idLut16[65535], 65535);
 for (const v of [0, 257, 16384, 32768, 49152, 65535]) {
  assert.ok(Math.abs(idLut16[v] - v) <= 1);
 }

 const lift257 = Array.from({ length: 257 }, (_, i) => Math.round(4096 + ((28672 - 4096) * i) / 256));
 const liftLut16 = buildUdcLut16(lift257);
 assert.ok(liftLut16[0] > 8000);
 assert.ok(liftLut16[65535] < 58000);

 const src = Buffer.alloc(12);
 src.writeUInt16LE(0, 0);
 src.writeUInt16LE(32768, 2);
 src.writeUInt16LE(65535, 4);
 src.writeUInt16LE(1000, 6);
 src.writeUInt16LE(20000, 8);
 src.writeUInt16LE(50000, 10);
 const snapshot = Buffer.from(src);

 const dst = applyUdcLut16(src, liftLut16);
 assert.deepEqual(src, snapshot);
 assert.notEqual(dst, src);
 assert.equal(dst.readUInt16LE(0), liftLut16[0]);
 assert.equal(dst.readUInt16LE(2), liftLut16[32768]);
 assert.equal(dst.readUInt16LE(4), liftLut16[65535]);
 assert.equal(dst.readUInt16LE(6), liftLut16[1000]);
});

test('T052 161 套内置 NP3 目录审计：100% 可用（107 纯 SDK + 54 SDK+本地曲线），已剔除 Bluegrain', () => {
 const dir = 'E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3';
 assert.equal(catalog.filters.length, 161);
 assert.equal(catalog.filters.some(x => x.name === 'Bluegrain_jyota_beb649.NP3'), false);
 let sdkExact = 0, sdkPlusUdc = 0, rejected0x1400 = 0, rejectedBase = 0, otherRejected = 0;
 for (const row of catalog.filters) {
  const file = path.join(dir, row.name);
  try {
   const parsed = readNp3(file);
   if (parsed.renderMode === 'sdk-plus-udc') {
    sdkPlusUdc++;
    assert.equal(parsed.hasUdc, true);
    assert.equal(parsed.udc.lut257.length, 257);
    assert.equal(parsed.udc.preview33.length, 33);
   } else {
    assert.equal(parsed.renderMode, 'sdk-exact');
    assert.equal(parsed.hasUdc, false);
    sdkExact++;
   }
  } catch (e) {
   if (e.message.includes('0x1400')) rejected0x1400++;
   else if (e.message.includes('Flexible Color')) rejectedBase++;
   else otherRejected++;
  }
 }
 assert.equal(sdkExact, 107);
 assert.equal(sdkPlusUdc, 54);
 assert.equal(sdkExact + sdkPlusUdc, 161);
 assert.equal(rejected0x1400, 0);
 assert.equal(rejectedBase, 0);
 assert.equal(otherRejected, 0);

 const cyanFilms = readNp3(path.join(dir, '09_CyanFilms2_Cyan_Cinema.np3'));
 assert.equal(cyanFilms.control1400, 'quick-sharp');
 assert.equal(cyanFilms.quickSharp, 0);
 assert.equal(cyanFilms.renderMode, 'sdk-exact');

 const blueHour = readNp3(path.join(dir, 'bluehour_luna.NP3'));
 assert.equal(blueHour.control1400, 'quick-sharp');
 assert.equal(blueHour.quickSharp, 1);
 assert.equal(blueHour.renderMode, 'sdk-exact');

 const cineBias = readNp3(path.join(dir, 'CineBias-CC_3e542a.NP3'));
 assert.equal(cineBias.hasUdc, true);
 assert.equal(cineBias.control1400, 'quick-sharp');
 assert.equal(cineBias.quickSharp, -1);
 assert.equal(cineBias.renderMode, 'sdk-plus-udc');

 const matte = readNp3(path.join(dir, 'Mattebluegray.NP3'));
 assert.equal(matte.hasUdc, true);
 assert.equal(matte.control1400, 'quick-sharp');
 assert.equal(matte.quickSharp, 0);
 assert.equal(matte.renderMode, 'sdk-plus-udc');
});

test('T052 畸形 UDC 块、非 0101 占位符与非法 0x1400 严格拒绝', () => {
 assert.throws(() => parseUdcBlock(Buffer.alloc(577)), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ udcBuf: makeUdcBlock({ magic: 'X0' }) })), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ udcBuf: makeUdcBlock({ pointCount: 1 }) })), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ udcBuf: makeUdcBlock({ zeroPad: false }) })), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ udcBuf: makeUdcBlock({ outOfRange: true }) })), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ toneHex: '8001' })), /UDC/);
 assert.throws(() => parseNp3(packUdcNp3({ hex1400: '0001' })), /0x1400/);
 assert.throws(() => parseNp3(packUdcNp3({ hex1400: '8801' })), /0x1400/);
 assert.throws(() => parseNp3(packUdcNp3({ hex1400: '8004' })), /0x1400/);
});

test('T052 exporter 端到端套用 UDC 16-bit 曲线，保留原 RGB16 摘要并写入清单 mode', async t => {
 const root = tempDir(t);
 const raw = path.join(root, 'DSC_0001.NEF');
 const pixels = path.join(root, 'sdk.rgb');
 const icc = path.join(root, 'sRGB.icm');
 const pcDir = path.join(root, 'pc-out');
 const managed = path.join(root, 'managed');
 makeTestRaw(raw);
 fs.writeFileSync(icc, makeTestIcc());

 const np3Path = 'E:/Software/nikonapp/滤镜包/全部滤镜_原版NP3/Mattebluegray.NP3';
 const profile = readNp3(np3Path);
 assert.equal(profile.hasUdc, true);

 // 构造 2x2 纯黑 (0) 与纯白 (65535) 混合 SDK 16-bit 像素
 const rgb = Buffer.alloc(2 * 2 * 6);
 rgb.writeUInt16LE(65535, 6);
 rgb.writeUInt16LE(65535, 8);
 rgb.writeUInt16LE(65535, 10);
 fs.writeFileSync(pixels, rgb);
 const rawSha = crypto.createHash('sha256').update(fs.readFileSync(raw)).digest('hex');
 const rgbSha = crypto.createHash('sha256').update(rgb).digest('hex');

 const rendered = {
  width: 2,
  height: 2,
  orientation: 1,
  orientationNormalized: true,
  pixels,
  np3Applied: true,
  parameter_count: 44,
  parameters: profile.values,
  inputSha256: rawSha,
  np3Sha256: profile.sha256,
  hasUdc: true,
  renderMode: profile.renderMode,
  control1400: profile.control1400,
  udcSha256: profile.udc.sha256,
  udcLut257: profile.udc.lut257,
  sdkVersion: '1.47.0',
  elapsedMs: 120
 };

 const maybe = maybeApplyUdc(rgb, rendered);
 assert.ok(maybe.readUInt16LE(0) > 9500, '暗部黑位应被 Mattebluegray UDC 曲线抬升');
 assert.ok(maybe.readUInt16LE(6) < 63000, '高光白位应被 Mattebluegray UDC 曲线压低');

 let seenBitmap = null;
 await encodeRendered(rendered, {
  rawPath: raw,
  iccPath: icc,
  wicPath: null,
  encodeBitmap: bitmap => { seenBitmap = bitmap; return Buffer.from([255, 216, 255, 217]); }
 });
 assert.ok(seenBitmap[0] > 10 && seenBitmap[2] > 10, 'JPEG 前位图应包含曲线暗部抬升');

 const tiff = await encodeRenderedTiff16(rendered, { rawPath: raw, iccPath: icc });
 const pixelOffset = tiff.buffer.length - 24;
 assert.equal(tiff.buffer.readUInt16LE(pixelOffset), maybe.readUInt16LE(0));

 const out = await exportRendered({
  rendered,
  rawPath: raw,
  np3Path,
  plan: {
   sourceType: 'desktop',
   formats: 'raw_nksc_tiff16',
   targetDeviceId: null,
   pcOutputDir: pcDir,
   outputs: [
    { kind: 'tiff16', target: 'pc', pc: true, phone: false },
    { kind: 'raw', target: 'pc', pc: true, phone: false },
    { kind: 'nksc', target: 'pc', pc: true, phone: false }
   ]
  },
  managedRoot: managed,
  iccPath: icc
 });

 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(pixels)).digest('hex'), rgbSha);
 assert.equal(out.np3.renderMode, 'sdk-plus-udc');
 assert.equal(out.np3.hasUdc, true);
 assert.equal(out.np3.udcSha256, profile.udc.sha256);
});
