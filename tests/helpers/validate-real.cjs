'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { app, nativeImage } = require('electron');

// 受控真实 Z30 成品回归脚本（供 tests/exporter.test.cjs 在显式开关下运行，不匹配 *.test.cjs）。
const source = path.resolve(__dirname, '../..');
const tempBase = path.resolve(process.env.TEMP || 'E:/Software/nikonapp/08-Tools/.tmp');
assert.match(tempBase, /^[eE]:[\\/]/, '真实回归输出必须位于E盘');
const runRoot = path.resolve(
  process.env.NIKONFLOW_REAL_EXPORT_OUT ||
  fs.mkdtempSync(path.join(tempBase, 't045-real-export-'))
);
assert.match(runRoot, /^[eE]:[\\/]/, '运行目录必须位于E盘');
fs.mkdirSync(runRoot, { recursive: true });

app.setPath('userData', path.join(runRoot, 'encoder-user'));
app.setPath('sessionData', path.join(runRoot, 'encoder-session'));
app.setPath('crashDumps', path.join(runRoot, 'encoder-crashes'));
app.commandLine.appendSwitch('disk-cache-dir', path.join(runRoot, 'encoder-cache'));
app.disableHardwareAcceleration();

const { SdkManager } = require(path.join(source, 'desktop/sdk-manager.cjs'));
const { digest } = require(path.join(source, 'desktop/core.cjs'));
const { readNp3 } = require(path.join(source, 'desktop/np3.cjs'));
const { readExif } = require(path.join(source, 'desktop/exif-meta.cjs'));
const { readCamera } = require(path.join(source, 'desktop/exporter.cjs'));

app.whenReady().then(async () => {
  const raw = path.resolve(
    process.env.NIKONFLOW_REAL_RAW ||
    'E:/Software/nikonapp/08-Tools/.tmp/t034-nikon-image-sdk/inputs/DSC_1979.NEF'
  );
  const presets = path.resolve(
    process.env.NIKONFLOW_REAL_PRESETS ||
    'E:/Software/nikonapp/灵活色彩对比实验/精选10款日常综合滤镜'
  );
  const runtimeDir = path.resolve(
    process.env.NIKONFLOW_REAL_SDK_RUNTIME ||
    'E:/Software/nikonapp/08-Tools/.tmp/t052-sdk-runtime'
  );

  assert.ok(fs.existsSync(raw), '缺少真实测试RAW原片: ' + raw);
  assert.ok(fs.existsSync(presets), '缺少测试NP3目录: ' + presets);
  assert.ok(fs.existsSync(runtimeDir), '缺少已构建SDK运行目录: ' + runtimeDir);

  const manager = new SdkManager(path.join(runRoot, 'real-sdk'));
  await manager.stage(runtimeDir);
  const before = await digest(raw);
  console.log('Camera', JSON.stringify(readCamera(raw)));
  await manager.healthCheck(raw);

  const encodeBitmap = (bitmap, info) =>
    nativeImage.createFromBitmap(bitmap, { width: info.width, height: info.height }).toJPEG(95);

  const records = [];
  for (const name of ['03_vitality_film_pman.NP3', '01_NEGATIVE_CY_BU.NP3']) {
    const np3Path = path.join(presets, name);
    assert.ok(fs.existsSync(np3Path), '缺少测试NP3文件: ' + np3Path);
    const start = Date.now();
    const result = await manager.runExportJob(
      {
        rawPaths: [raw],
        np3Path,
        formats: 'raw_nksc_jpg',
        routing: {
          jpgTarget: 'both',
          rawTarget: 'pc',
          targetDeviceId: 'validation-phone',
          pcOutputDir: path.join(runRoot, 'outputs')
        }
      },
      { encodeBitmap, onProgress: x => console.log(name, JSON.stringify(x)) }
    );
    const r = result.results[0];
    const jpg = r.artifacts.find(x => x.kind === 'jpg');
    const image = nativeImage.createFromPath(jpg.path);
    assert.deepEqual(image.getSize(), { width: 5568, height: 3712 });

    const bytes = fs.readFileSync(jpg.path);
    assert.ok(bytes.includes(Buffer.from('ICC_PROFILE\0')));
    assert.ok(bytes.includes(Buffer.from('acsp')));
    assert.ok(bytes.includes(Buffer.from('NIKON Z 30')));

    const originalExif = readExif(raw), outputExif = readExif(bytes);
    for (const [tag,label] of [[36867,'DateTimeOriginal'],[33437,'FNumber'],[33434,'ExposureTime'],[34855,'ISOSpeedRatings'],[37386,'FocalLength']]) {
      assert.ok(originalExif.exif.has(tag), 'Z30 fixture missing ' + label);
      assert.deepEqual(outputExif.exif.get(tag), originalExif.exif.get(tag), label);
    }
    assert.equal(outputExif.ifd0.get(274).data.readUInt16LE(), 1);
    assert.equal(outputExif.exif.get(40961).data.readUInt16LE(), 1);
    assert.equal(outputExif.exif.get(40962).data.readUInt32LE(), 5568);
    assert.equal(outputExif.exif.get(40963).data.readUInt32LE(), 3712);
    console.log('T058_EXIF_OK', name, outputExif.exif.size, outputExif.ifd0.size);

    assert.equal(await digest(raw), before);
    assert.equal(r.artifacts.find(x => x.kind === 'raw').sha256, before);
    assert.equal(r.np3.sha256, readNp3(np3Path).sha256);
    assert.equal(r.np3.values.length, 44);
    assert.ok(fs.existsSync(path.join(path.dirname(r.manifest), 'pending-send.json')));
    assert.match(fs.readFileSync(r.artifacts.find(x => x.kind === 'nksc').path, 'utf8'), /nikon sidecar/);

    records.push({ name, wallMs: Date.now() - start, ...r });
    fs.writeFileSync(path.join(runRoot, 'real-export-validation.json'), JSON.stringify(records, null, 2));
    console.log('EXPORT_SUCCESS', name, jpg.bytes);
  }

  assert.notEqual(records[0].artifacts[0].sha256, records[1].artifacts[0].sha256);
  console.log('T043_REAL_EXPORT_SUCCESS');
  app.exit(0);
}).catch(e => {
  console.error(e.stack || e.message || e);
  app.exit(1);
});
