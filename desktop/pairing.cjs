const crypto = require('node:crypto');
const { atomic, read, id } = require('./core.cjs');

const VALID_FORMATS = ['raw_nksc_jpg', 'jpg_only', 'raw_nksc_only', 'tiff16_only', 'raw_nksc_tiff16', 'jpg_tiff16', 'raw_nksc_jpg_tiff16'];
const {jpegOptions}=require('./exporter.cjs');
const VALID_TARGETS = ['pc', 'phone', 'both'];

const BOOLEAN_DEFAULTS = {
 autoDeletePhoneRawOnAck: true,
 deleteCameraRawAfterDone: false,
 deleteCameraJpgAfterDone: false,
 keepCameraJpgLocally: false,
 keepPhoneLocalRaw: true,
 keepPhoneLocalJpg: true,
 keepPolicyForConnection: false
};
const BOOLEAN_KEYS = Object.keys(BOOLEAN_DEFAULTS);

function defaultPolicy() {
 return {
  jpegQualityPreset:'max_444',jpegQuality:100,
  ...BOOLEAN_DEFAULTS,
  formats: 'raw_nksc_jpg',
  jpgTarget: 'phone',
  tiffTarget: 'phone',
  rawTarget: 'phone',
  policyVersion: 1,
  updatedAt: new Date().toISOString()
 };
}

function jpegPolicy(p){let preset=['max_444','high_95','standard_90'].includes(p.jpegQualityPreset)?p.jpegQualityPreset:'max_444';return {jpegQualityPreset:preset,jpegQuality:Number.isInteger(p.jpegQuality)&&p.jpegQuality>=70&&p.jpegQuality<=100?p.jpegQuality:jpegOptions(preset).quality};}
function normalizePolicy(policy) {
 const base = defaultPolicy();
 if (!policy || typeof policy !== 'object') return base;
 const jpgTarget = VALID_TARGETS.includes(policy.jpgTarget) ? policy.jpgTarget : base.jpgTarget;
 return {
  ...jpegPolicy(policy),
  ...Object.fromEntries(BOOLEAN_KEYS.map(key => [key, typeof policy[key] === 'boolean' ? policy[key] : base[key]])),
  formats: VALID_FORMATS.includes(policy.formats) ? policy.formats : base.formats,
  jpgTarget,
  tiffTarget: VALID_TARGETS.includes(policy.tiffTarget) ? policy.tiffTarget : jpgTarget,
  rawTarget: VALID_TARGETS.includes(policy.rawTarget) ? policy.rawTarget : base.rawTarget,
  policyVersion: Number.isInteger(policy.policyVersion) && policy.policyVersion > 0 ? policy.policyVersion : 1,
  updatedAt: typeof policy.updatedAt === 'string' ? policy.updatedAt : base.updatedAt
 };
}

class Pairing {
 constructor(file) {
  this.file = file;
  this.devices = read(file, []).map(d => ({ ...d, policy: normalizePolicy(d.policy) }));
  this.pending = new Map();
  this.rotate();
 }

 rotate() {
  this.nonce = crypto.randomBytes(24).toString('base64url');
  this.code = String(crypto.randomInt(100000, 1000000));
  this.expires = Date.now() + 5 * 60000;
  this.attempts = new Map();
 }

 challenge(address, code, name, clientId = null) {
  const attempts = (this.attempts.get(address) || 0) + 1;
  this.attempts.set(address, attempts);
  if (attempts > 5 || Date.now() > this.expires || typeof code !== 'string' || code !== this.code) {
   throw Error('配对码错误、过期或尝试过多');
  }
  return this.addPending(address,name,clientId);
 }

 challengePasswordless(address,name){
  const now=Date.now();
  this.passwordlessAttempts??=new Map();
  for(const [key,row] of this.passwordlessAttempts)if(now-row.start>=60000)this.passwordlessAttempts.delete(key);
  const row=this.passwordlessAttempts.get(address)||{start:now,count:0};
  if(!this.passwordlessAttempts.has(address)&&this.passwordlessAttempts.size>=256)throw Error('配对尝试过多');
  if(++row.count>5)throw Error('配对尝试过多');
  this.passwordlessAttempts.set(address,row);
  return this.addPending(address,name,null,true);
 }

 addPending(address,name,clientId,passwordless=false){
  if (this.pending.size >= 8) throw Error('待确认设备过多');
  const normalizedClientId = typeof clientId === 'string' && clientId.trim() ? clientId.trim().slice(0, 128) : null;
  const key = id();
  this.pending.set(key, {
   id: key,
   name: String(name || '新手机').slice(0, 60),
   clientId: normalizedClientId,
   address,
   passwordless,
   expires: Date.now() + 60000
  });
  return key;
 }

 approve(key) {
  const row = this.pending.get(key);
  if (!row || row.expires < Date.now()) throw Error('请求已过期');
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  // 同一 clientId 重连或重新配对时原地轮换令牌，避免生成重复设备卡片。
  let device = row.clientId ? this.devices.find(x => x.clientId && x.clientId === row.clientId) : null;
  if (device) {
   device.name = row.name;
   device.tokenHash = tokenHash;
   device.revoked = false;
   device.repairedAt = Date.now();
   if (!device.policy) device.policy = defaultPolicy();
  } else {
   device = {
    id: id(),
    name: row.name,
    clientId: row.clientId || null,
    tokenHash,
    created: Date.now(),
    revoked: false,
    policy: defaultPolicy()
   };
   this.devices.push(device);
  }
  atomic(this.file, this.devices);
  this.pending.delete(key);
  this.rotate();
  return { deviceId: device.id, token, policy: { ...device.policy } };
 }

 reject(key) {
  return this.pending.delete(key);
 }

 auth(token) {
  if (typeof token !== 'string' || token.length > 200) return null;
  const hashBuf = Buffer.from(crypto.createHash('sha256').update(token).digest('hex'));
  return this.devices.find(x => {
   if (x.revoked || typeof x.tokenHash !== 'string') return false;
   const storedBuf = Buffer.from(x.tokenHash);
   return storedBuf.length === hashBuf.length && crypto.timingSafeEqual(storedBuf, hashBuf);
  });
 }

 revoke(key) {
  const row = this.devices.find(x => x.id === key);
  if (row) {
   row.revoked = true;
   atomic(this.file, this.devices);
  }
 }

 getPolicy(deviceId) {
  const row = this.devices.find(x => x.id === deviceId && !x.revoked);
  if (!row) throw Error('设备未配对或已撤销');
  row.policy = normalizePolicy(row.policy);
  return { ...row.policy };
 }

 updatePolicy(deviceId, patch = {}) {
  const row = this.devices.find(x => x.id === deviceId && !x.revoked);
  if (!row) throw Error('设备未配对或已撤销');
  if (!patch || typeof patch !== 'object') throw Error('策略参数无效');
  const current = normalizePolicy(row.policy);
  if (patch.formats !== undefined && !VALID_FORMATS.includes(patch.formats)) throw Error('输出格式无效');
  if (patch.jpgTarget !== undefined && !VALID_TARGETS.includes(patch.jpgTarget)) throw Error('JPG去向无效');
  if (patch.tiffTarget !== undefined && !VALID_TARGETS.includes(patch.tiffTarget)) throw Error('TIFF去向无效');
  if (patch.rawTarget !== undefined && !VALID_TARGETS.includes(patch.rawTarget)) throw Error('RAW去向无效');
  if (patch.policyVersion !== undefined && (!Number.isInteger(patch.policyVersion) || patch.policyVersion !== current.policyVersion)) {
   throw Error('策略版本已更新，请刷新后重试');
  }
  if(patch.jpegQualityPreset!==undefined||patch.jpegQuality!==undefined)jpegOptions(patch.jpegQualityPreset??current.jpegQualityPreset,patch.jpegQuality);
  for(const key of BOOLEAN_KEYS)if(patch[key]!==undefined&&typeof patch[key]!=='boolean')throw Error('保留与清理策略须为布尔值');
  row.policy = {
   ...current,
   ...Object.fromEntries(BOOLEAN_KEYS.filter(k => patch[k] !== undefined).map(k => [k, patch[k]])),
   ...jpegPolicy({...current,...patch,jpegQuality:patch.jpegQuality??(patch.jpegQualityPreset?jpegOptions(patch.jpegQualityPreset).quality:current.jpegQuality)}),
   formats: patch.formats ?? current.formats,
   jpgTarget: patch.jpgTarget ?? current.jpgTarget,
   tiffTarget: patch.tiffTarget ?? current.tiffTarget,
   rawTarget: patch.rawTarget ?? current.rawTarget,
   policyVersion: current.policyVersion + 1,
   updatedAt: new Date().toISOString()
  };
  atomic(this.file, this.devices);
  return { ...row.policy };
 }

 list() {
  return this.devices.map(({ tokenHash, ...row }) => ({ ...row, policy: normalizePolicy(row.policy) }));
 }
}

module.exports = { Pairing, VALID_FORMATS, VALID_TARGETS };
