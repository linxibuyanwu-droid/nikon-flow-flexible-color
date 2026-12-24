'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { readNp3, buildUdcLut16, applyUdcLut16, applyUdcLuma601Lut16 } = require('../desktop/np3.cjs');
const { maybeApplyUdc } = require('../desktop/exporter.cjs');

test('T092 applyUdcLuma601Lut16：校验、只读、灰阶一致性与 BT.601 亮度偏移不偏色', () => {
  const identity257 = Array.from({ length: 257 }, (_, i) => Math.round((i * 32767) / 256));
  const idLut = buildUdcLut16(identity257);

  // 非法输入拒绝
  assert.throws(() => applyUdcLuma601Lut16(Buffer.alloc(4), idLut), /RGB16/);
  assert.throws(() => applyUdcLuma601Lut16(Buffer.alloc(6), new Uint16Array(10)), /LUT/);

  // 真实 04_japanesque_aras 978 B 黑位抬升曲线
  const p04 = readNp3('E:/Software/nikonapp/灵活色彩对比实验/精选10款日常综合滤镜/04_japanesque_aras.NP3');
  assert.equal(p04.hasUdc, true);
  const lut16 = buildUdcLut16(p04.udc.lut257);

  // 4 像素：纯黑 / 中灰 / 纯白 / 高饱和未裁剪暖色
  const samples = [
    [0, 0, 0],
    [32768, 32768, 32768],
    [65535, 65535, 65535],
    [45000, 15000, 12000],
  ];
  const src = Buffer.alloc(samples.length * 6);
  samples.forEach(([r, g, b], idx) => {
    src.writeUInt16LE(r, idx * 6);
    src.writeUInt16LE(g, idx * 6 + 2);
    src.writeUInt16LE(b, idx * 6 + 4);
  });
  const srcCopy = Buffer.from(src);

  const outY601 = applyUdcLuma601Lut16(src, lut16);
  const outRgb = applyUdcLut16(src, lut16);
  assert.ok(src.equals(srcCopy), '源 RGB16 缓冲区不得被原地修改');

  // 灰阶（黑/灰/白）必须与逐通道完全一致（误差 <= 1 LSB）
  for (let idx = 0; idx < 3; idx++) {
    for (let c = 0; c < 3; c++) {
      const a = outY601.readUInt16LE(idx * 6 + c * 2);
      const b = outRgb.readUInt16LE(idx * 6 + c * 2);
      assert.ok(Math.abs(a - b) <= 1, `灰阶像素 ${idx} 通道 ${c} 差异过大: ${a} vs ${b}`);
    }
  }

  // 高饱和像素：BT.601 Y 偏移保持 R-G 与 G-B 色差不变（无暗部偏蓝）
  const [r0, g0, b0] = samples[3];
  const r1 = outY601.readUInt16LE(18);
  const g1 = outY601.readUInt16LE(20);
  const b1 = outY601.readUInt16LE(22);
  const y = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
  const expectedDelta = lut16[Math.round(y)] - y;
  assert.ok(Math.abs((r1 - r0) - expectedDelta) <= 1);
  assert.ok(Math.abs((g1 - g0) - expectedDelta) <= 1);
  assert.ok(Math.abs((b1 - b0) - expectedDelta) <= 1);
  assert.ok(Math.abs((r1 - g1) - (r0 - g0)) <= 1, '未裁剪前 R-G 应保持不变');
  assert.ok(Math.abs((g1 - b1) - (g0 - b0)) <= 1, '未裁剪前 G-B 应保持不变');

  // 与旧逐通道相比，高饱和像素 b 通道不应被黑位大幅抬蓝
  const bOld = outRgb.readUInt16LE(22);
  assert.ok(Math.abs(bOld - b1) > 1000, 'Rec.601 Y 应与旧逐通道 RGB 有显著差异，避免暗部偏蓝');

  // exporter.maybeApplyUdc() 必须已切至 Rec.601 Y
  const viaExporter = maybeApplyUdc(src, {
    hasUdc: true,
    np3Sha256: p04.sha256,
    udcSha256: p04.udc.sha256,
    udcLut257: p04.udc.lut257,
  });
  assert.ok(viaExporter.equals(outY601), 'exporter.maybeApplyUdc 必须使用 applyUdcLuma601Lut16');
});

test('T092 版本号 5.0.0-preview.38 契约', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(pkg.version, '5.0.0-preview.38');
});
