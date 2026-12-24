'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PACK_FORMAT = 'nikonflow-sdk-lut-pack';
const PACK_VERSION = '1.0.0-nflut';
const MAX_PACK_ENTRIES = 512;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 260 * 1024 * 1024;
const LUT_BYTES = { 33: 33 * 33 * 33 * 6, 65: 65 * 65 * 65 * 6 };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isSafeEntryName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name.includes('\\') || name.startsWith('/') || name.includes('..') || name.includes('\0')) return false;
  return /^[a-zA-Z0-9_.-]+\.bin$/.test(name);
}

/** Exact even-index subsampling from 65^3 to 33^3 uint16le-rgb-r-fastest (zero interpolation error). */
function downsample65To33U16(buf65) {
  if (!Buffer.isBuffer(buf65) || buf65.length !== LUT_BYTES[65]) {
    throw Error(`65³ LUT 字节长度无效：${buf65?.length ?? 0}`);
  }
  const out = Buffer.allocUnsafe(LUT_BYTES[33]);
  const strideG65 = 65 * 6;
  const strideB65 = 65 * strideG65;
  const strideG33 = 33 * 6;
  const strideB33 = 33 * strideG33;
  for (let b = 0; b < 33; b++) {
    const sb = (b * 2) * strideB65;
    const db = b * strideB33;
    for (let g = 0; g < 33; g++) {
      const sg = sb + (g * 2) * strideG65;
      const dg = db + g * strideG33;
      for (let r = 0; r < 33; r++) {
        const srcOff = sg + (r * 2) * 6;
        const dstOff = dg + r * 6;
        buf65.copy(out, dstOff, srcOff, srcOff + 6);
      }
    }
  }
  return out;
}

/** Pure Node.js zero-dependency ZIP32 writer (STORE if DEFLATE would not shrink). */
function buildZipBuffer(files) {
  if (!Array.isArray(files) || !files.length) throw Error('ZIP 文件列表为空');
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of files) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const crc = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);        // version needed
    lfh.writeUInt16LE(0x0800, 6);    // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);        // time
    lfh.writeUInt16LE(0x5421, 12);   // date 2022-01-01
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, body);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);        // version made by
    cdh.writeUInt16LE(20, 6);        // version needed
    cdh.writeUInt16LE(0x0800, 8);    // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** Pure Node.js zero-dependency ZIP32 reader with strict path/size/CRC checks. */
function readZipEntries(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) throw Error('压缩包损坏或过短');
  let eocdOff = -1;
  const minOff = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOff; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocdOff = i; break; }
  }
  if (eocdOff < 0) throw Error('未找到 ZIP 目录尾记录');
  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOff = zipBuf.readUInt32LE(eocdOff + 16);
  if (totalEntries < 1 || totalEntries > MAX_PACK_ENTRIES + 8) throw Error(`ZIP 条目数越界：${totalEntries}`);
  if (cdOff + cdSize > zipBuf.length) throw Error('ZIP 中央目录越界');

  const out = new Map();
  let totalUncompressed = 0;
  let pos = cdOff;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) throw Error('ZIP 中央目录头无效');
    const method = zipBuf.readUInt16LE(pos + 10);
    const crcExpected = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const rawSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const lfhOff = zipBuf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > zipBuf.length) throw Error('ZIP 条目元数据越界');
    const name = zipBuf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue;
    if (name.includes('\\') || name.startsWith('/') || name.includes('..') || name.includes('\0')) {
      throw Error(`ZIP 含非法路径：${name}`);
    }
    const baseAllowed = name === 'manifest.json' || name === 'index.json' ||
      isSafeEntryName(name) ||
      (name.startsWith('luts/') && isSafeEntryName(name.slice(5)));
    if (!baseAllowed) continue;

    const maxEntry = (name === 'manifest.json' || name === 'index.json') ? MAX_MANIFEST_BYTES : LUT_BYTES[65];
    if (rawSize > maxEntry) throw Error(`ZIP 条目超出大小限制：${name} (${rawSize} B)`);
    totalUncompressed += rawSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) throw Error('ZIP 总解压体积超出上限 (260 MiB)');

    if (lfhOff + 30 > zipBuf.length || zipBuf.readUInt32LE(lfhOff) !== 0x04034b50) throw Error(`ZIP 本地头无效：${name}`);
    const lNameLen = zipBuf.readUInt16LE(lfhOff + 26);
    const lExtraLen = zipBuf.readUInt16LE(lfhOff + 28);
    const dataOff = lfhOff + 30 + lNameLen + lExtraLen;
    if (dataOff + compSize > zipBuf.length) throw Error(`ZIP 数据区越界：${name}`);
    const compData = zipBuf.subarray(dataOff, dataOff + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compData, { maxOutputLength: maxEntry });
    } else {
      throw Error(`不支持的 ZIP 压缩方式 (${method})：${name}`);
    }
    if (data.length !== rawSize) throw Error(`ZIP 条目长度不匹配：${name}`);
    if (crc32(data) !== crcExpected) throw Error(`ZIP 条目 CRC-32 校验失败：${name}`);
    if (out.has(name)) throw Error(`ZIP 含重复条目：${name}`);
    out.set(name, data);
  }
  return out;
}

function buildSdkLutPackBuffer({ items, targetSize = 33, format = 'zip' }) {
  const size = Number(targetSize);
  if (size !== 33 && size !== 65) throw Error(`仅支持导出 33³ 或 65³（当前 ${size}）`);
  if (format !== 'nflut' && format !== 'zip') throw Error(`不支持的包格式：${format}`);
  if (!Array.isArray(items) || !items.length) throw Error('没有可导出的同源 LUT 条目');
  if (format === 'nflut' && items.length !== 1) throw Error('单文件 .nflut 仅允许包含 1 款同源 LUT');
  if (items.length > MAX_PACK_ENTRIES) throw Error(`单包最多导出 ${MAX_PACK_ENTRIES} 款`);

  const manifestEntries = [];
  const files = [];
  const seenSha = new Set();

  for (const item of items) {
    const shaKey = String(item.np3Sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(shaKey)) throw Error(`NP3 SHA-256 无效：${item.np3Name || ''}`);
    if (seenSha.has(shaKey)) continue;
    seenSha.add(shaKey);

    const srcSize = Number(item.size);
    const srcBuf = item.buffer;
    if (!Buffer.isBuffer(srcBuf) || !LUT_BYTES[srcSize] || srcBuf.length !== LUT_BYTES[srcSize]) {
      throw Error(`源 LUT 数据无效：${item.np3Name || shaKey.slice(0, 8)}`);
    }
    let outBuf;
    if (srcSize === size) {
      outBuf = srcBuf;
    } else if (size === 33 && srcSize === 65) {
      outBuf = downsample65To33U16(srcBuf);
    } else {
      throw Error(`仅存在 33³ 数据，不支持伪造/升采样为 65³：${item.np3Name || shaKey.slice(0, 8)}`);
    }
    const fileName = `${shaKey.slice(0, 16)}_${size}.bin`;
    const entry = {
      np3Sha256: shaKey,
      np3Name: String(item.np3Name || `${shaKey.slice(0, 12)}.NP3`),
      label: String(item.label || String(item.np3Name || '').replace(/\.np3$/i, '')),
      size,
      file: fileName,
      bytes: outBuf.length,
      sha256: sha256(outBuf),
      format: 'uint16le-rgb-r-fastest',
      source: String(item.source || 'windows-v5-export'),
    };
    if (typeof item.avgDeltaE2000 === 'number' && Number.isFinite(item.avgDeltaE2000)) {
      entry.avgDeltaE2000 = item.avgDeltaE2000;
    }
    manifestEntries.push(entry);
    files.push({ name: fileName, data: outBuf });
  }

  const manifest = {
    version: PACK_VERSION,
    format: PACK_FORMAT,
    entries: manifestEntries,
  };
  const zipBuf = buildZipBuffer([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    ...files,
  ]);
  return { buffer: zipBuf, manifest, count: manifestEntries.length, size };
}

function exportSdkLutPack({ items, targetSize = 33, format = 'zip', outputPath }) {
  if (!outputPath) throw Error('未指定导出路径');
  const built = buildSdkLutPackBuffer({ items, targetSize, format });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmp = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, built.buffer);
  fs.renameSync(tmp, outputPath);
  return {
    outputPath,
    bytes: built.buffer.length,
    count: built.count,
    size: built.size,
    format,
    sha256: sha256(built.buffer),
  };
}

function parseSdkLutPack(zipBuf) {
  const map = readZipEntries(zipBuf);
  const manifestName = map.has('manifest.json') ? 'manifest.json' : map.has('index.json') ? 'index.json' : null;
  if (!manifestName) throw Error('包内缺少 manifest.json / index.json');
  const rawManifest = JSON.parse(map.get(manifestName).toString('utf8'));
  const rows = Array.isArray(rawManifest?.entries) ? rawManifest.entries : [];
  if (!rows.length) throw Error('清单 entries 为空');
  if (rows.length > MAX_PACK_ENTRIES) throw Error(`包内条目超过上限 (${MAX_PACK_ENTRIES})`);

  const prefix = manifestName === 'index.json' ? 'luts/' : '';
  const valid = [];
  const errors = [];
  for (const e of rows) {
    const shaKey = String(e?.np3Sha256 || '').toLowerCase();
    const size = Number(e?.size);
    const file = String(e?.file || '');
    if (!/^[a-f0-9]{64}$/.test(shaKey)) { errors.push(`指纹无效：${file || 'unknown'}`); continue; }
    if (size !== 33 && size !== 65) { errors.push(`规格不支持 (${size})：${file}`); continue; }
    if (!isSafeEntryName(file)) { errors.push(`文件名不安全：${file}`); continue; }
    if (e?.format && e.format !== 'uint16le-rgb-r-fastest') { errors.push(`格式不支持：${file}`); continue; }
    const bin = map.get(prefix + file) || map.get(file);
    if (!bin) { errors.push(`缺少数据文件：${file}`); continue; }
    if (bin.length !== LUT_BYTES[size] || (e.bytes !== undefined && Number(e.bytes) !== LUT_BYTES[size])) {
      errors.push(`字节长度不符：${file}`); continue;
    }
    const digest = sha256(bin);
    if (e?.sha256 && String(e.sha256).toLowerCase() !== digest) {
      errors.push(`SHA-256 校验失败：${file}`); continue;
    }
    valid.push({
      np3Sha256: shaKey,
      np3Name: String(e.np3Name || `${shaKey.slice(0, 12)}.NP3`),
      label: String(e.label || String(e.np3Name || '').replace(/\.np3$/i, '')),
      size,
      buffer: bin,
      sha256: digest,
      source: String(e.source || 'imported-nflut-pack'),
      avgDeltaE2000: (typeof e.avgDeltaE2000 === 'number' && Number.isFinite(e.avgDeltaE2000)) ? e.avgDeltaE2000 : undefined,
    });
  }
  return { valid, errors };
}

function importSdkLutPack({ zipPath, sdkLut }) {
  if (!sdkLut?.registerBinaryEntry) throw Error('同源 LUT 运行时不支持二进制导入');
  const buf = fs.readFileSync(zipPath);
  const { valid, errors } = parseSdkLutPack(buf);
  let installed = 0;
  let replaced = 0;
  const shas = [];
  for (const item of valid) {
    const res = sdkLut.registerBinaryEntry(item);
    if (res.replaced) replaced++; else installed++;
    shas.push(item.np3Sha256);
  }
  return { installed, replaced, skipped: errors.length, errors, shas };
}

module.exports = {
  PACK_FORMAT,
  PACK_VERSION,
  LUT_BYTES,
  crc32,
  downsample65To33U16,
  buildZipBuffer,
  readZipEntries,
  buildSdkLutPackBuffer,
  exportSdkLutPack,
  parseSdkLutPack,
  importSdkLutPack,
};
