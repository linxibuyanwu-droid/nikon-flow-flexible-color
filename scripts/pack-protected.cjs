'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PROTECTED_DESKTOP_FILES = new Set([
 'np3.cjs',
 'exporter.cjs',
 'server.cjs',
 'pairing.cjs',
 'sdk-manager.cjs',
 'queue.cjs',
 'storage.cjs',
 'network.cjs',
 'imports.cjs',
 'logs.cjs',
 'render-cache.cjs',
 'updater.cjs',
 'main.cjs'
]);

function obfuscateCjs(source, relName = 'module.cjs') {
 const compressed = zlib.deflateRawSync(Buffer.from(String(source), 'utf8'), { level: 9 });
 const salt = crypto.randomBytes(16);
 const iv = crypto.randomBytes(12);
 const keySeed = crypto.randomBytes(32);
 const masked = Buffer.alloc(32);
 for (let i = 0; i < 32; i++) masked[i] = keySeed[i] ^ salt[i % 16];
 const key = crypto.createHash('sha256').update(keySeed).update(salt).digest();
 const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
 const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
 const tag = cipher.getAuthTag();
 const a = salt.toString('base64');
 const b = masked.toString('base64');
 const c = iv.toString('base64');
 const d = tag.toString('base64');
 const e = enc.toString('base64');
 return [
  "'use strict';",
  `/* protected module: ${path.basename(relName)} */`,
  '(function(_ex,_rq,_md,_fn,_dn){',
  'const _cr=require("node:crypto"),_zl=require("node:zlib");',
  `const _s=Buffer.from("${a}","base64"),_m=Buffer.from("${b}","base64"),_i=Buffer.from("${c}","base64"),_t=Buffer.from("${d}","base64"),_p=Buffer.from("${e}","base64");`,
  'const _r=Buffer.alloc(32);for(let k=0;k<32;k++)_r[k]=_m[k]^_s[k%16];',
  'const _k=_cr.createHash("sha256").update(_r).update(_s).digest();',
  'const _d=_cr.createDecipheriv("aes-256-gcm",_k,_i);_d.setAuthTag(_t);',
  'const _src=_zl.inflateRawSync(Buffer.concat([_d.update(_p),_d.final()])).toString("utf8");',
  'return (new Function("exports","require","module","__filename","__dirname",_src))(_ex,_rq,_md,_fn,_dn);',
  '})(exports,require,module,__filename,__dirname);'
 ].join('');
}

function compactCss(css) {
 return String(css).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\r?\n\s*/g, '').trim();
}

function buildAsar(sourceDir, outAsarPath) {
 const resolvedRoot = path.resolve(sourceDir);
 const payloads = [];
 let offset = 0;

 function walkTree(dir) {
  const files = {};
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
   const full = path.join(dir, entry.name);
   if (entry.isSymbolicLink()) continue;
   if (entry.isDirectory()) {
    files[entry.name] = walkTree(full);
   } else if (entry.isFile()) {
    const data = fs.readFileSync(full);
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    files[entry.name] = {
     size: data.length,
     offset: String(offset),
     integrity: { algorithm: 'SHA256', hash, blockSize: 4194304, blocks: [hash] }
    };
    payloads.push(data);
    offset += data.length;
   }
  }
  return { files };
 }

 const headerObj = walkTree(resolvedRoot);
 const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
 const padLen = (4 - (jsonBuf.length % 4)) % 4;
 const alignedSize = jsonBuf.length + padLen;
 const headerPrefix = Buffer.alloc(16);
 headerPrefix.writeUInt32LE(4, 0);
 headerPrefix.writeUInt32LE(alignedSize + 8, 4);
 headerPrefix.writeUInt32LE(alignedSize + 4, 8);
 headerPrefix.writeUInt32LE(jsonBuf.length, 12);
 const padding = padLen ? Buffer.alloc(padLen, 0) : Buffer.alloc(0);

 fs.mkdirSync(path.dirname(outAsarPath), { recursive: true });
 const out = Buffer.concat([headerPrefix, jsonBuf, padding, ...payloads]);
 fs.writeFileSync(outAsarPath, out);
 return { asarPath: outAsarPath, bytes: out.length, fileCount: payloads.length };
}

function protectAppDir(appDir, { removeSourceDir = true } = {}) {
 const resolvedApp = path.resolve(appDir);
 if (!fs.existsSync(resolvedApp) || !fs.statSync(resolvedApp).isDirectory()) {
  throw Error('待封装 app 目录不存在: ' + resolvedApp);
 }
 for (const docRel of ['docs', 'README.md']) {
  const p = path.join(resolvedApp, docRel);
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
 }

 const desktopDir = path.join(resolvedApp, 'desktop');
 if (fs.existsSync(desktopDir)) {
  for (const name of fs.readdirSync(desktopDir)) {
   if (PROTECTED_DESKTOP_FILES.has(name)) {
    const target = path.join(desktopDir, name);
    fs.writeFileSync(target, obfuscateCjs(fs.readFileSync(target, 'utf8'), name), 'utf8');
   }
  }
  const uiDir = path.join(desktopDir, 'ui');
  if (fs.existsSync(uiDir)) {
   for (const name of fs.readdirSync(uiDir)) {
    if (name.endsWith('.css')) {
     const target = path.join(uiDir, name);
     fs.writeFileSync(target, compactCss(fs.readFileSync(target, 'utf8')), 'utf8');
    }
   }
  }
 }

 const outAsar = path.join(path.dirname(resolvedApp), 'app.asar');
 const built = buildAsar(resolvedApp, outAsar);
 if (removeSourceDir) fs.rmSync(resolvedApp, { recursive: true, force: true });
 return { ...built, removedPlaintextApp: removeSourceDir };
}

if (require.main === module) {
 const target = process.argv[2];
 if (!target) {
  console.error('Usage: node pack-protected.cjs <resources/app>');
  process.exit(2);
 }
 const res = protectAppDir(target, { removeSourceDir: true });
 console.log('PROTECTED_ASAR_OK', JSON.stringify(res));
}

module.exports = { obfuscateCjs, compactCss, buildAsar, protectAppDir, PROTECTED_DESKTOP_FILES };
