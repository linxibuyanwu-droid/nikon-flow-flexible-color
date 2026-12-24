const dgram = require('node:dgram');
const os = require('node:os');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { id, atomic, read, digest, safeName, within } = require('./core.cjs');
const { VALID_FORMATS, jpegOptions, recipeFolderSuffix, makeBatchFolderName } = require('./exporter.cjs');
const { readPreset,cubeFormats,readNp3, parseNp3 } = require('./np3.cjs');

function selectDiscoveryReplySourceIp(peerAddress, interfaces = os.networkInterfaces()) {
 if (!/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)\d+/.test(peerAddress)) return null;
 const subnet = peerAddress.split('.').slice(0, 3).join('.') + '.';
 const addresses = new Set(Object.values(interfaces).flat().filter(entry =>
  entry && !entry.internal && (entry.family === 'IPv4' || entry.family === 4) &&
  /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(entry.address)
 ).map(entry => entry.address));
 if (addresses.size < 2) return null;
 const matches = [...addresses].filter(address => address.startsWith(subnet));
 return matches.length === 1 ? matches[0] : null;
}

async function json(req, limit = 16384) {
 let size = 0;
 const parts = [];
 for await (const b of req) {
  size += b.length;
  if (size > limit) throw Error('请求过大');
  parts.push(b);
 }
 return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function rawBody(req, limit = 4 * 1024 * 1024) {
 let size = 0;
 const parts = [];
 for await (const b of req) {
  size += b.length;
  if (size > limit) throw Error('上传体过大');
  parts.push(b);
 }
 return Buffer.concat(parts);
}

function artifactMime(kind, name) {
 if (kind === 'jpg' || /\.jpe?g$/i.test(name || '')) return 'image/jpeg';
 if (kind === 'tiff16' || /\.tiff?$/i.test(name || '')) return 'image/tiff';
 if (kind === 'nksc' || /\.nksc$/i.test(name || '')) return 'application/xml; charset=utf-8';
 return 'application/octet-stream';
}

function parseByteRange(header, total) {
 if (typeof header !== 'string' || !header.trim()) return null;
 const raw = header.trim();
 if (!/^bytes=/i.test(raw) || raw.includes(',')) return { invalid: true };
 const spec = raw.slice(6).trim();
 const match = /^(\d*)-(\d*)$/.exec(spec);
 if (!match || (!match[1] && !match[2])) return { invalid: true };
 let start, end;
 if (!match[1]) {
  const suffix = Number(match[2]);
  if (!Number.isSafeInteger(suffix) || suffix <= 0 || total === 0) return { invalid: true };
  start = Math.max(0, total - suffix);
  end = total - 1;
 } else {
  start = Number(match[1]);
  end = match[2] ? Number(match[2]) : total - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) {
   return { invalid: true };
  }
  end = Math.min(end, total - 1);
 }
 return { invalid: false, start, end };
}

function formatTransferRate(bytesPerSec) {
 const rate = Math.max(0, bytesPerSec);
 return rate >= 1048576 ? (rate / 1048576).toFixed(1) + ' MB/s' : Math.round(rate / 1024) + ' KB/s';
}

class TransferRateTracker {
 constructor(meta, notify, { now = () => performance.now(), windowMs = 1800, intervalMs = 250 } = {}) {
  Object.assign(this, { meta, notify, now, windowMs, intervalMs });
  this.started = now();
  this.lastUpdate = -Infinity;
  this.samples = [];
  this.windowBytes = 0;
 }

 update(bytes, transferred, done = false) {
  const now = this.now();
  while (this.samples.length && this.samples[0].time <= now - this.windowMs) {
   this.windowBytes -= this.samples.shift().bytes;
  }
  // 合并同一时间片的字节，避免高速小分块产生过多样本。
  if (bytes) {
   const last = this.samples.at(-1);
   if (last && now - last.time < 25) last.bytes += bytes;
   else this.samples.push({ time: now, bytes });
   this.windowBytes += bytes;
  }
  if (!done && now - this.lastUpdate < this.intervalMs) return;
  this.lastUpdate = now;
  const bytesPerSec = this.windowBytes * 1000 / Math.max(1, Math.min(this.windowMs, now - this.started));
  const { total } = this.meta;
  const percent = total > 0 ? Math.min(100, Math.round(transferred / total * 100)) : 0;
  this.notify?.({ ...this.meta, transferred, percent, bytesPerSec, rateText: formatTransferRate(bytesPerSec), done }, this);
 }
}

function resolvePhoneGroup(jobs, request, gapMinutes, now=Date.now()) {
 const scope=jobs.filter(job=>job.sourceType==='android'&&job.deviceId===request.deviceId);
 const explicit=request.batchId&&scope.find(job=>job.batchId===request.batchId&&job.phoneGroupId&&!job.phoneBatchEnded&&!job.hiddenFromOutputs);
 if(explicit)return {phoneGroupId:explicit.phoneGroupId,batchFolderName:explicit.batchFolderName,phoneOutputDir:explicit.phoneOutputDir};
 const latest=scope.filter(job=>!job.hiddenFromOutputs&&!job.phoneBatchEnded&&!['canceled','failed'].includes(job.state)&&job.phoneGroupId&&
  job.phoneSettingsKey===request.phoneSettingsKey&&now>=job.created&&now-job.created<=gapMinutes*60000)
  .reduce((best,job)=>!best||job.created>=best.created?job:best,null);
 if(latest)return {phoneGroupId:latest.phoneGroupId,batchFolderName:latest.batchFolderName,phoneOutputDir:latest.phoneOutputDir};
 const phoneGroupId=id();
 const tag=request.batchFolderName||request.defaultFolderName;
 const live=tag.endsWith('-');
 return {phoneGroupId,batchFolderName:tag.replace(/-$/,'')+'_'+phoneGroupId+(live?'-':''),phoneOutputDir:request.phoneOutputDir};
}

class BridgeServer {
 constructor({
  root,
  pairing,
  queue,
  storage,
  log,
  sdk,
  library = null,
  discovery = true,
  discoveryPort = 49271,
  encodeBitmap = null,
  autoApprovePairing = false,
  getSettings = null,
  catalogBySha = null,
  onJobUpdated = null,
  onPairRequested = null,
  onPolicyUpdated = null,
  onFilterSync = null,
  onFilterImported = null,
  onTransferProgress = null,
  onReceive = null,
  onDeviceActivity = null
 }) {
  Object.assign(this, {
   root,
   pairing,
   queue,
   storage,
   log,
   sdk,
   library,
   discoveryEnabled: discovery,
   discoveryPort,
   encodeBitmap,
   autoApprovePairing,
   getSettings,
   catalogBySha,
   onJobUpdated,
   onPairRequested,
   onPolicyUpdated, onFilterSync, onFilterImported, onReceive, onTransferProgress, onDeviceActivity
  });
  this.discovery = null;
  this.claims = new Map();
  this.active = new Set();
  this.activeUploads = new Map();
  this.phoneBatchClosuresFile = path.join(root, 'closed-phone-batches.json');
  this.phoneBatchClosures = new Map(read(this.phoneBatchClosuresFile, []).map(batch => [batch.id, batch]));
  this.closedPhoneTokens = new Set();
  this.closedPhoneRawIds = new Set();
  for (const batch of this.phoneBatchClosures.values()) this.indexPhoneBatchClosure(batch);
  this.pushedFilters = [];
  this.liveSessions = new Map();
  this.lastFilterSync = new Map();
  this.server = null;
  this.status = { listening: false, port: 0 };
 }

 indexPhoneBatchClosure(batch) {
  for (const token of batch.tokens) this.closedPhoneTokens.add(JSON.stringify([batch.deviceId, token]));
  for (const rawId of batch.rawIds) this.closedPhoneRawIds.add(JSON.stringify([batch.deviceId, rawId]));
 }

 isPhoneBatchClosed(deviceId, token, rawId) {
  return (token && this.closedPhoneTokens.has(JSON.stringify([deviceId, token]))) ||
   (rawId && this.closedPhoneRawIds.has(JSON.stringify([deviceId, rawId])));
 }

 savePhoneBatchClosure(batch) {
  const next = new Map(this.phoneBatchClosures).set(batch.id, batch);
  atomic(this.phoneBatchClosuresFile, [...next.values()]);
  this.phoneBatchClosures = next;
  this.indexPhoneBatchClosure(batch);
 }

 setAutoApprovePairing(enabled) {
  this.autoApprovePairing = !!enabled;
 }

 canRender() {
  const { localRawReady, bundledRuntime, config } = this.sdk || {};
  if (typeof this.encodeBitmap !== 'function' || config?.status === 'failed') return false;
  return Boolean(localRawReady || bundledRuntime || (config?.folder && config.status === 'staged-unverified'));
 }

 sanitizeArtifact(artifact) {
  return {
   id: artifact.id,
   phone: !!artifact.phone,
   kind: artifact.kind,
   name: String(artifact.name || '').replace(/\\/g, '/'),
   sha256: artifact.sha256,
   bytes: artifact.bytes,
   acknowledged: !!artifact.acknowledged,
   acknowledgedAt: artifact.acknowledgedAt || null
  };
 }

 sanitizeJob(job) {
  const artifacts = (job.state === 'canceled' ? [] : job.result?.artifacts || []).filter(x => x && x.phone).map(x => this.sanitizeArtifact(x));
  const effectiveArtifacts=job.result?.effectivePolicy?(job.result.artifacts||[]).map(item=>({...this.sanitizeArtifact(item),pc:!!item.pcPath})):undefined;
  const acknowledgedCount = artifacts.filter(x => x.acknowledged).length;
  return {
   id: job.id,
   deviceId: job.deviceId,
   idempotencyKey: job.idempotencyKey || null,
   sourceType: job.sourceType || 'android',
   sourceEntry: job.sourceEntry || null,
   batchId: job.batchId || null,
   batchTotal: job.batchTotal || null,
   batchMode: job.batchMode || 'batch',
   sessionId: job.sessionId || null,
   batchFolderName: job.batchFolderName || job.result?.batchFolderName || null,
   name: job.name || job.result?.source?.name || null,
   formats: job.formats || job.result?.routing?.formats || null,
   routing: job.routing || null,
   state: job.state,
   error: job.error || null,
   created: job.created || null,
   acknowledgedAt: job.acknowledgedAt || null,
   totalPhoneArtifacts: artifacts.length,
   acknowledgedCount,
   artifacts,
   ...(job.result?.effectivePolicy?{effectivePolicy:job.result.effectivePolicy,policyVersion:job.result.policyVersion}:{}),
   result:{effectiveArtifacts,effectivePolicy:job.result?.effectivePolicy,policyVersion:job.result?.policyVersion,folder:job.sourceType==='desktop'?null:job.result?.folder||null,batchFolderName:job.batchFolderName||job.result?.batchFolderName||null,artifacts}
  };
 }

 sanitizeFilter(item) {
  let supported = false, reason = null, parsed = null;
  try {
   parsed = readNp3(item.file);
   supported = true;
  } catch (e) {
   reason = e.message;
  }
  const source = this.catalogBySha?.get?.(item.sha256);
  return {
   filterId: item.id,
   name: item.name,
   displayName: source?.displayName || item.displayName || parsed?.label || item.name,
   group: item.group || source?.group || '我的滤镜',
   collection: item.collection || source?.collection || '未分类',
   creator: source?.creator || null,
   originTag: source?.originTag || null,
   sourceTag: source?.sourceTag || null,
   favorite: !!source?.favorite,
   updatedAt: item.updatedAt || item.created || null,
   bytes: item.bytes,
   sha256: item.sha256,
   supported,
   hasUdc: !!parsed?.hasUdc,
   renderMode: parsed?.renderMode || null,
   reason
  };
 }

 buildFilterManifest() {
  const filters = (this.library?.items || []).filter(x => x.kind === 'filter'&&x.presetType!=='cube'&&/\.np3$/i.test(x.name)).map(x => this.sanitizeFilter(x));
  const updatedAt = filters.reduce((max, x) => x.updatedAt && x.updatedAt > max ? x.updatedAt : max, '');
  return { updatedAt: updatedAt || new Date().toISOString(), total: filters.length, filters };
 }

 computeFilterSync(deviceId, payload = {}) {
  const mode = ['latest', 'merge', 'prefer_pc', 'prefer_phone'].includes(payload.mode) ? payload.mode : 'latest';
  const manifest = this.buildFilterManifest();
  const phoneUpdatedAt = typeof payload.updatedAt === 'string' ? payload.updatedAt : '';
  const phoneItems = Array.isArray(payload.items) ? payload.items.filter(x => x && typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(x.sha256)) : [];
  const pcBySha = new Map(manifest.filters.map(x => [x.sha256.toLowerCase(), x]));
  const phoneBySha = new Map(phoneItems.map(x => [x.sha256.toLowerCase(), x]));

  const pcOnly = manifest.filters.filter(x => !phoneBySha.has(x.sha256.toLowerCase()));
  const phoneOnly = phoneItems.filter(x => !pcBySha.has(x.sha256.toLowerCase())).map(x => ({
   name: safeName(String(x.name || 'filter.np3')),
   sha256: x.sha256.toLowerCase(),
   group: typeof x.group === 'string' ? x.group.slice(0, 80) : '手机同步',
   collection: typeof x.collection === 'string' ? x.collection.slice(0, 80) : '未分类',
   updatedAt: typeof x.updatedAt === 'string' ? x.updatedAt : null
  }));

  const categoryUpdates = [];
  for (const [sha, pcRow] of pcBySha) {
   const phRow = phoneBySha.get(sha);
   if (!phRow) continue;
   const phGroup = typeof phRow.group === 'string' ? phRow.group : pcRow.group;
   const phCollection = typeof phRow.collection === 'string' ? phRow.collection : pcRow.collection;
   if (phGroup !== pcRow.group || phCollection !== pcRow.collection) {
    categoryUpdates.push({
     sha256: sha,
     name: pcRow.name,
     pc: { group: pcRow.group, collection: pcRow.collection },
     phone: { group: phGroup, collection: phCollection }
    });
   }
  }

  let effectiveDirection = mode;
  if (mode === 'latest') {
   if (phoneUpdatedAt && phoneUpdatedAt > manifest.updatedAt) effectiveDirection = 'prefer_phone';
   else if (manifest.updatedAt && phoneUpdatedAt && manifest.updatedAt > phoneUpdatedAt) effectiveDirection = 'prefer_pc';
   else effectiveDirection = 'merge';
  }

  const pushToPhone = effectiveDirection === 'prefer_phone' ? [] : pcOnly;
  const pullToPc = effectiveDirection === 'prefer_pc' ? [] : phoneOnly;
  if (effectiveDirection === 'prefer_phone' && this.library?.updateFilterCategory) {
   for (const upd of categoryUpdates) {
    const pcItem = pcBySha.get(upd.sha256);
    if (pcItem) this.library.updateFilterCategory([pcItem.filterId], upd.phone.group, upd.phone.collection);
   }
  }

  const summary = {
   deviceId,
   mode,
   effectiveDirection,
   pcTotal: manifest.total,
   phoneTotal: phoneItems.length,
   pcOnlyCount: pcOnly.length,
   phoneOnlyCount: phoneOnly.length,
   pushToPhoneCount: pushToPhone.length,
   pullToPcCount: pullToPc.length,
   categoryDiffCount: categoryUpdates.length,
   syncedAt: new Date().toISOString()
  };
  const result = { ...summary, pcUpdatedAt: manifest.updatedAt, phoneUpdatedAt, pcOnly: pushToPhone, phoneOnly: pullToPc, categoryUpdates };
  this.lastFilterSync.set(deviceId, summary);
  return result;
 }

 formatStampMinute(ts = Date.now()) {
  const d = new Date(ts), pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`;
 }

 resolveLiveSession(deviceId, np3Name = '', requestedSessionId = null, now = Date.now()) {
  const cfg = this.getSettings?.() || {};
  const autoStart = cfg.autoStartNewBackupFolder !== false;
  const gapMinutes = Math.max(1, Math.min(240, Number(cfg.liveShootGapMinutes) || 30));
  const gapMs = gapMinutes * 60000;
  const existing = this.liveSessions.get(deviceId);
  const keyMatch = !requestedSessionId || (existing && (existing.sessionId === requestedSessionId || (existing.clientSessionKey && existing.clientSessionKey === requestedSessionId)));
  const canReuse = existing && !this.isPhoneBatchClosed(deviceId,'live:'+existing.sessionId) && keyMatch && (!autoStart || (now >= existing.lastActivityAt && now - existing.lastActivityAt <= gapMs));
  if (canReuse) {
   existing.lastActivityAt = now;
   return { ...existing, reused: true, gapMinutes, autoStartNewBackupFolder: autoStart };
  }
  const stamp = this.formatStampMinute(now);
  const suffix = np3Name ? '_' + recipeFolderSuffix(np3Name) : '';
  const session = {
   sessionId: id(),
   clientSessionKey: requestedSessionId || null,
   deviceId,
   np3Name: np3Name || null,
   folderName: `${stamp}${suffix}-`,
   startedAt: now,
   lastActivityAt: now
  };
  this.liveSessions.set(deviceId, session);
  return { ...session, reused: false, gapMinutes, autoStartNewBackupFolder: autoStart };
 }

 queueFilterPush(deviceId, filterIds) {
  const rows = [];
  for (const filterId of filterIds) {
   const item = this.library?.items?.find(x => x.id === filterId && x.kind === 'filter');
   if (!item) continue;
   const existing = this.pushedFilters.find(p => p.deviceId === deviceId && p.filterId === filterId && !p.acknowledged);
   if (existing) {
    rows.push(existing);
    continue;
   }
   const row = {
    pushId: id(),
    deviceId,
    filterId: item.id,
    name: item.name,
    sha256: item.sha256,
    bytes: item.bytes,
    created: Date.now(),
    acknowledged: false,
    acknowledgedAt: null
   };
   this.pushedFilters.push(row);
   rows.push(row);
  }
  return rows;
 }

 syncPendingSend(job) {
  const manifestPath = job.result?.manifest;
  if (!manifestPath) return;
  const pendingPath = path.join(path.dirname(manifestPath), 'pending-send.json');
  if (!fs.existsSync(pendingPath)) return;
  const phoneArtifacts = (job.result?.artifacts || []).filter(x => x && x.phone);
  const isCanceled = job.state === 'canceled';
  const allAcked = !isCanceled && phoneArtifacts.length > 0 && phoneArtifacts.every(x => x.acknowledged);
  atomic(pendingPath, {
   id: job.id,
   state: isCanceled ? 'canceled' : (allAcked ? 'acknowledged' : 'delivering'),
   deviceId: job.deviceId,
   manifest: manifestPath,
   artifacts: phoneArtifacts,
   acknowledged: allAcked,
   acknowledgedAt: job.acknowledgedAt || null,
   canceledAt: isCanceled ? (job.canceledAt || new Date().toISOString()) : null
  });
 }

 releaseSourceLeases(job) {
  if (!Array.isArray(job.sourceFileIds) || !job.sourceFileIds.length || !this.storage?.rows) return;
  const activeStates = new Set(['declared', 'receiving', 'verified', 'queued', 'rendering', 'packaging', 'ready', 'delivering']);
  const stillReferenced = new Set();
  for (const other of this.queue.jobs || []) {
   if (other.id === job.id || other.deviceId !== job.deviceId || !activeStates.has(other.state)) continue;
   for (const fid of other.sourceFileIds || []) stillReferenced.add(fid);
  }
  let changed = false;
  for (const fid of job.sourceFileIds) {
   if (stillReferenced.has(fid)) continue;
   const row = this.storage.rows.find(x => x.id === fid && x.deviceId === job.deviceId);
   if (row && (row.leased || !row.acknowledged)) {
    row.leased = false;
    row.acknowledged = true;
    changed = true;
   }
  }
  if (changed) this.storage.save();
 }

 async stopUpload(fileId) {
  const upload=this.activeUploads.get(fileId);
  if(upload){upload.request.destroy();await upload.finished;}
 }

 async start(port = 0, { fallbackRandom = false } = {}) {
  const selfsigned = require('selfsigned');
  fs.mkdirSync(this.root, { recursive: true });
  const certFile = path.join(this.root, 'tls.json');
  let cert;
  if (fs.existsSync(certFile)) cert = JSON.parse(fs.readFileSync(certFile, 'utf8'));
  else {
   cert = await selfsigned.generate([{ name: 'commonName', value: 'Nikon Flow Color Bridge' }], { keySize: 2048, algorithm: 'sha256', days: 365 });
   atomic(certFile, { private: cert.private, cert: cert.cert });
  }
  this.fingerprint = new crypto.X509Certificate(cert.cert).fingerprint256;
  const listen = targetPort => new Promise((resolve, reject) => {
   const srv = https.createServer({ key: cert.private, cert: cert.cert, minVersion: 'TLSv1.2' }, (req, res) => this.handle(req, res));
   srv.keepAliveTimeout = 65000;
   srv.headersTimeout = 70000;
   srv.requestTimeout = 120000;
   srv.timeout = 120000;
   srv.on('connection', socket => {
    try { socket.setKeepAlive(true, 15000); socket.setNoDelay(true); } catch {}
   });
   srv.once('error', err => {
    try { srv.close(); } catch {}
    reject(err);
   });
   srv.listen(targetPort, '0.0.0.0', () => resolve(srv));
  });
  for (let attempt = 0; ; attempt++) {
   try {
    this.server = await listen(port);
    break;
   } catch (error) {
    if (port <= 0 || error.code !== 'EADDRINUSE') throw error;
    if (attempt < 3) {
     await new Promise(resolve => setTimeout(resolve, 250));
     continue;
    }
    if (!fallbackRandom) throw error;
    this.log.write('general', 'bridge.port.fallback', { requestedPort: port, error: error.code });
    this.server = await listen(0);
    break;
   }
  }
  this.status = { listening: true, port: this.server.address().port, fingerprint: this.fingerprint };
  this.log.write('general', 'bridge.listening', { port: this.status.port });
  if (this.discoveryEnabled) await this.startDiscovery();
  return this.status;
 }

 // 发现仅提供主机元信息，不携带凭据；接入仍经过原有 HTTPS 指纹校验及设备鉴权。
 async ensureDiscoveryAlive() {
  if (!this.discoveryEnabled || !this.status.listening || this.discovery || this.status.discovery) return false;
  await this.startDiscovery();
  if (!this.status.discovery) return false;
  this.log.write('general', 'bridge.discovery.recovered', { port: this.status.discoveryPort });
  return true;
 }

 async startDiscovery() {
  if (!Number.isInteger(this.discoveryPort) || this.discoveryPort < 0 || this.discoveryPort > 65535) throw Error('发现端口无效');
  const socket = dgram.createSocket('udp4');
  this.discovery = socket;
  const recent = new Map();
  let second = 0, count = 0;
  socket.on('message', (bytes, peer) => {
   if (bytes.length > 128 || !this.status.listening) return;
   const fields = peer.address.split('.').map(Number);
   if (!(fields[0] === 10 || fields[0] === 172 && fields[1] >= 16 && fields[1] <= 31 || fields[0] === 192 && fields[1] === 168 || peer.address === '127.0.0.1')) return;
   let probe;
   try { probe = JSON.parse(bytes.toString('utf8')); } catch { return; }
   if (!probe || probe.role !== 'color-bridge-discovery' || probe.apiVersion !== 1 || Object.keys(probe).length !== 2) return;
   const now = Date.now();
   if (now - second >= 1000) {
    second = now;
    count = 0;
    for (const [key, time] of recent) if (now - time >= 1000) recent.delete(key);
   }
   const peerKey = `${peer.address}:${peer.port}`;
   if (count >= 32 || (recent.has(peer.address) && now - recent.get(peer.address) < 300) || (recent.has(peerKey) && now - recent.get(peerKey) < 300)) return;
   recent.set(peer.address, now);
   recent.set(peerKey, now);
   count++;
   const state = this.sdk.state();
   const sdkStatus = /^[a-z0-9-]{1,48}$/.test(state.status || '') ? state.status : 'unknown';
   const pendingJobsCount=(this.queue?.list?.()||[]).filter(job=>['ready','delivering'].includes(job.state)&&
    job.result?.artifacts?.some(item=>item.phone&&!item.acknowledged)).length;
   const reply = {
    role: 'color-bridge',
    apiVersion: 1,
    hostName: os.hostname().replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 64) || 'Windows',
    port: this.status.port,
    fingerprint: this.fingerprint.replaceAll(':', '').toLowerCase(),
    sdkStatus,
    ...(pendingJobsCount?{pendingJobsCount}:{})
   };
   const payload = Buffer.from(JSON.stringify(reply));
   const current = () => this.status.listening && this.discovery === socket;
   const sendDefault = () => {
    if (!current()) return;
    socket.send(payload, peer.port, peer.address, error => {
     if (error) this.log.write('general', 'bridge.discovery.send-failed', { error: error.code });
    });
   };
   const source = selectDiscoveryReplySourceIp(peer.address);
   if (!source) return sendDefault();
   const sender = dgram.createSocket('udp4');
   let settled = false;
   const finish = error => {
    if (settled) return;
    settled = true;
    try { sender.close(); } catch {}
    if (error) sendDefault();
   };
   sender.once('error', finish);
   sender.bind(0, source, () => {
    if (!current()) return finish();
    sender.send(payload, peer.port, peer.address, finish);
   });
  });
  await new Promise(resolve => {
   const invalidate = () => {
    if (this.discovery !== socket) return;
    this.discovery = null;
    this.status.discovery = false;
    delete this.status.discoveryPort;
   };
   socket.on('error', error => {
    invalidate();
    try { socket.close(); } catch {}
    this.log.write('general', 'bridge.discovery.unavailable', { error: error.code });
    resolve();
   });
   socket.on('close', () => { invalidate(); resolve(); });
   socket.bind(this.discoveryPort, '0.0.0.0', () => {
    if (this.discovery !== socket || !this.status.listening) return resolve();
    this.status.discovery = true;
    this.status.discoveryPort = socket.address().port;
    resolve();
   });
  });
 }

 reply(res, status, body) {
  if (!res.headersSent) {
   res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
   });
  }
  res.end(JSON.stringify(body));
 }

 approve(key) {
  const claim = this.claims.get(key);
  if (!claim || claim.expires < Date.now()) throw Error('请求已过期');
  claim.credentials = this.pairing.approve(key);
 }

 reject(key) {
  this.claims.delete(key);
  const removed = typeof this.pairing.reject === 'function' ? this.pairing.reject(key) : false;
  if (removed) this.log.write('general', 'pair.rejected', { requestId: key });
  return removed;
 }

 async streamFile(req, res, filePath, { kind, name, sha256, bytes, logEvent, logMeta }) {
  if (!filePath || !fs.existsSync(filePath)) return this.reply(res, 404, { error: '文件已缺失' });
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes) return this.reply(res, 409, { error: '文件校验异常' });

  const total = bytes;
  const range = parseByteRange(req.headers.range, total);
  if (range?.invalid) {
   res.writeHead(416, {
    'Content-Range': 'bytes */' + total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
   });
   return res.end();
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : Math.max(0, total - 1);
  const length = total === 0 ? 0 : end - start + 1;
  const headers = {
   'Content-Type': artifactMime(kind, name),
   'Content-Length': String(length),
   'Accept-Ranges': 'bytes',
   'X-Artifact-Sha256': sha256,
   'X-Artifact-Kind': kind,
   'Cache-Control': 'no-store',
   'X-Content-Type-Options': 'nosniff'
  };
  if (kind === 'np3') headers['X-Filter-Sha256'] = sha256;
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;

  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  this.log.write('transfer', logEvent, { ...logMeta, start, end, bytes: length });
  if (total === 0) return res.end();
  const source = fs.createReadStream(filePath, { start, end, highWaterMark: 1024 * 1024 });
  if (!logMeta?.artifactId || !this.onTransferProgress) {
   source.once('end', () => this.log.write('transfer', logEvent + '.completed', { ...logMeta, sentBytes: length, total }));
   await pipeline(source, res);
   return;
  }
  const tracker = new TransferRateTracker({
   key: 'tx:' + logMeta.artifactId, direction: 'delivering', deviceId: logMeta.deviceId,
   jobId: logMeta.jobId, artifactId: logMeta.artifactId, name, total: length
  }, this.onTransferProgress);
  let sent = 0;
  const meter = new Transform({
   transform(chunk, _encoding, next) {
    sent += chunk.length;
    tracker.update(chunk.length, sent);
    next(null, chunk);
   }
  });
  try {
   await pipeline(source, meter, res);
   this.log.write('transfer', logEvent + '.completed', { ...logMeta, sentBytes: sent, total });
  } finally {
   tracker.update(0, sent, true);
  }
 }

 async handle(req, res) {
  try {
   const url = new URL(req.url, 'https://local');
   if (!url.pathname.startsWith('/v1/color-bridge/')) return this.reply(res, 404, { error: '未知接口' });
   const route = url.pathname.slice(17);

   if (route === 'pair/request' && req.method === 'POST') {
    for (const [k, v] of this.claims) if (v.expires < Date.now()) this.claims.delete(k);
    if (this.claims.size >= 16) return this.reply(res, 429, { error: '配对请求过多' });
    const data = await json(req);
    const passwordless=data.passwordless===true;
    const address=req.socket.remoteAddress;
    if(passwordless&&(!(this.allowPasswordlessPairing===true||this.getSettings?.()?.allowPasswordlessPairing===true)||
      !/^(?:::ffff:)?(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)))
     return this.reply(res,403,{error:'电脑端未开启“允许局域网搜索免密加入”，请在电脑配对策略开启或输入六位码'});
    const autoApproved=passwordless||this.autoApprovePairing;
    const key=passwordless?this.pairing.challengePasswordless(address,data.name):
     this.pairing.challenge(address,data.code,data.name,data.clientId);
    const secret = crypto.randomBytes(24).toString('base64url');
    this.claims.set(key, { secret, expires: Date.now() + 60000 });
    this.log.write('general', 'pair.request', { requestId: key, autoApprove: autoApproved });
    if (autoApproved) {
     this.approve(key);
     this.log.write('general', 'pair.auto-approved', { requestId: key });
    }
    this.onPairRequested?.({ requestId: key, name: data.name, autoApproved: autoApproved });
    return this.reply(res, 202, { requestId: key, claim: secret, autoApproved: autoApproved });
   }

   if (route === 'pair/claim' && req.method === 'POST') {
    const data = await json(req);
    const row = this.claims.get(data.requestId);
    if (!row || row.expires < Date.now() || typeof data.claim !== 'string' || data.claim !== row.secret) {
     return this.reply(res, 403, { error: '无效请求' });
    }
    if (!row.credentials) return this.reply(res, 202, { status: 'waiting-for-desktop-approval' });
    this.claims.delete(data.requestId);
    return this.reply(res, 200, row.credentials);
   }

   const device = this.pairing.auth((req.headers.authorization || '').replace(/^Bearer /, ''));
   if (!device) return this.reply(res, 401, { error: '设备未配对或已撤销' });

   const previousSeen=Date.parse(device.lastSeenAt)||0;
   device.lastSeenAt = new Date().toISOString();
   if(Date.now()-previousSeen>=15000)this.onDeviceActivity?.(device.id);

   if (route === 'capabilities' && req.method === 'GET') {
    return this.reply(res, 200, {
     apiVersion: 1,
     hostName: os.hostname().replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 64) || 'Windows',
     keepAliveTimeoutMs: 65000,
     sdk: this.sdk.state(),
     uploadTypes: ['NEF', 'NRW', 'NP3','CUBE'],supportsCubeLut:true,maxCubeBytes:16777216,
     maxChunk: 8 * 1024 ** 2,
     maxChunkBytes: 128 * 1024 * 1024,
     supportsStreamingUpload: true,
     renderReady: this.canRender(),
     resultTransfer: true,
     ackRequired: true,
     supportsRange: true,
     supportsPolicy: true,
     supportsFilters: true,
     supportsFilterSync: true,
     supportsLiveSession: true,
     supportsBatchMeta: true,
     supportsPipelineConcurrency: true,
     maxConcurrentUploads: 4,
     maxConcurrentDownloads: 3,
     supportsSourceEntries: true,
     supportsExifPreservation: true,
     supportsTiffTarget: true,
     formats: [...VALID_FORMATS]
    });
   }

   if (route === 'policy' && req.method === 'GET') {
    const cfg = this.getSettings?.() || {};
    const gapMinutes = Math.max(1, Math.min(240, Number(cfg.liveShootGapMinutes) || 30));
    return this.reply(res, 200, {
     deviceId: device.id,
     policy: this.pairing.getPolicy(device.id),
     backupSettings: {
      liveShootGapMinutes: gapMinutes,
      instantGapMinutes: gapMinutes,
      autoStartNewBackupFolder: cfg.autoStartNewBackupFolder !== false
     }
    });
   }

   if (route === 'policy' && req.method === 'PUT') {
    const data = await json(req);
    if (data.pcOutputDir !== undefined) return this.reply(res, 403, { error: '手机端不可指定电脑物理目录' });
    let nextPolicy;
    try {
     nextPolicy = this.pairing.updatePolicy(device.id, data);
    } catch (err) {
     if (/版本/.test(err.message)) return this.reply(res, 409, { error: err.message, policy: this.pairing.getPolicy(device.id) });
     throw err;
    }
    this.log.write('general', 'policy.updated', { deviceId: device.id, source: 'phone', ...nextPolicy });
    this.onPolicyUpdated?.(device.id, nextPolicy);
    const cfg = this.getSettings?.() || {};
    const requestedGap = Number(data?.instantGapMinutes ?? data?.liveShootGapMinutes);
    const gapMinutes = Math.max(1, Math.min(240, Number.isFinite(requestedGap) && requestedGap > 0 ? requestedGap : Number(cfg.liveShootGapMinutes) || 30));
    return this.reply(res, 200, {
     deviceId: device.id,
     policy: nextPolicy,
     backupSettings: {
      liveShootGapMinutes: gapMinutes,
      instantGapMinutes: gapMinutes,
      autoStartNewBackupFolder: cfg.autoStartNewBackupFolder !== false
     }
    });
   }

   if (route === 'filters' && req.method === 'GET') {
    const filters = (this.library?.items || []).filter(x => x.kind === 'filter'&&x.presetType!=='cube'&&/\.np3$/i.test(x.name)).map(x => this.sanitizeFilter(x));
    return this.reply(res, 200, { filters });
   }

   if (route === 'filters/manifest' && req.method === 'GET') {
    return this.reply(res, 200, this.buildFilterManifest());
   }

   if (route === 'filters/sync' && req.method === 'POST') {
    const data = await json(req, 512 * 1024);
    const syncResult = this.computeFilterSync(device.id, data);
    this.log.write('transfer', 'filter.sync.checked', { deviceId: device.id, mode: syncResult.mode, pcOnly: syncResult.pcOnlyCount, phoneOnly: syncResult.phoneOnlyCount });
    this.onFilterSync?.(syncResult);
    return this.reply(res, 200, syncResult);
   }

   if (route === 'filters/upload' && req.method === 'POST') {
    if (!this.library) return this.reply(res, 503, { error: '滤镜库未就绪' });
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let name, expectedSha, bytes, group, collection;
    if (ct.includes('application/json')) {
     const data = await json(req, 6 * 1024 * 1024);
     name = safeName(String(data.name || 'phone-filter.np3'));
     expectedSha = String(data.sha256 || '').trim().toLowerCase();
     bytes = Buffer.from(String(data.contentBase64 || ''), 'base64');
     group = typeof data.group === 'string' && data.group.trim() ? data.group.trim().slice(0, 80) : '手机同步';
     collection = typeof data.collection === 'string' && data.collection.trim() ? data.collection.trim().slice(0, 80) : '未分类';
    } else {
     const rawHeaderName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'phone-filter.np3';
     name = safeName(rawHeaderName);
     expectedSha = String(req.headers['x-file-sha256'] || '').trim().toLowerCase();
     bytes = await rawBody(req, 4 * 1024 * 1024);
     group = req.headers['x-filter-group'] ? decodeURIComponent(String(req.headers['x-filter-group'])).slice(0, 80) : '手机同步';
     collection = req.headers['x-filter-collection'] ? decodeURIComponent(String(req.headers['x-filter-collection'])).slice(0, 80) : '未分类';
    }
    if (!/\.np3$/i.test(name)) throw Error('仅支持导入 .NP3 滤镜');
    if (!bytes.length || bytes.length > 4 * 1024 * 1024) throw Error('NP3 文件大小无效');
    const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (expectedSha && (!/^[a-f0-9]{64}$/.test(expectedSha) || expectedSha !== actualSha)) {
     return this.reply(res, 409, { error: 'NP3 SHA-256 校验失败' });
    }
    parseNp3(bytes);
    const stageDir = path.join(this.root, 'filter-upload-' + id());
    fs.mkdirSync(stageDir, { recursive: true });
    const stageFile = path.join(stageDir, name);
    try {
     fs.writeFileSync(stageFile, bytes);
     const imported = await this.library.import([stageFile], { group, collection });
     const stored = this.library.items.find(x => x.sha256 === actualSha && x.kind === 'filter');
     this.log.write('transfer', 'filter.uploaded.from.phone', { deviceId: device.id, name, sha256: actualSha, status: imported[0]?.status });
     this.onFilterImported?.({ deviceId: device.id, item: stored || null, status: imported[0]?.status });
     return this.reply(res, 200, { status: imported[0]?.status || 'imported', filter: stored ? this.sanitizeFilter(stored) : null });
    } finally {
     fs.rmSync(stageDir, { recursive: true, force: true });
    }
   }

   const filterShaMatch = /^filters\/by-sha\/([a-f0-9]{64})$/i.exec(route);
   if (filterShaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const item = this.library?.items?.find(x => x.kind === 'filter' && x.sha256.toLowerCase() === filterShaMatch[1].toLowerCase());
    if (!item || !within(this.library.root, item.file)) return this.reply(res, 404, { error: '滤镜不存在' });
    return this.streamFile(req, res, item.file, {
     kind: 'np3',
     name: item.name,
     sha256: item.sha256,
     bytes: item.bytes,
     logEvent: 'filter.download.by_sha',
     logMeta: { deviceId: device.id, filterId: item.id }
    });
   }

   if (route === 'live-session/start' && req.method === 'POST') {
    const data = await json(req);
    const np3Name = typeof data?.np3Name === 'string' ? safeName(data.np3Name) : '';
    const session = this.resolveLiveSession(device.id, np3Name, typeof data?.sessionId === 'string' ? data.sessionId : null);
    this.log.write('general', 'live.session.started', { deviceId: device.id, sessionId: session.sessionId, folderName: session.folderName, reused: session.reused });
    return this.reply(res, 200, { session });
   }

   if (route === 'live-session/end' && req.method === 'POST') {
    const existing = this.liveSessions.get(device.id);
    if (existing) this.liveSessions.delete(device.id);
    this.log.write('general', 'live.session.ended', { deviceId: device.id, sessionId: existing?.sessionId || null });
    return this.reply(res, 200, { ended: !!existing, sessionId: existing?.sessionId || null });
   }

   if (route === 'live-session' && req.method === 'GET') {
    return this.reply(res, 200, { session: this.liveSessions.get(device.id) || null });
   }

   if (route === 'filters/pushed' && req.method === 'GET') {
    const items = this.pushedFilters.filter(x => x.deviceId === device.id && !x.acknowledged);
    return this.reply(res, 200, { items });
   }

   const filterPushAckMatch = /^filters\/pushed\/([a-f0-9-]{36})\/ack$/.exec(route);
   if (filterPushAckMatch && req.method === 'POST') {
    const row = this.pushedFilters.find(x => x.pushId === filterPushAckMatch[1] && x.deviceId === device.id);
    if (!row) return this.reply(res, 404, { error: '滤镜推送记录不存在' });
    const data = await json(req);
    const sha256 = typeof data?.sha256 === 'string' ? data.sha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(sha256) || sha256 !== row.sha256 || !Number.isSafeInteger(data?.bytes) || data.bytes !== row.bytes) {
     return this.reply(res, 409, { error: '滤镜摘要或字节数校验不符' });
    }
    if (!row.acknowledged) {
     row.acknowledged = true;
     row.acknowledgedAt = new Date().toISOString();
    }
    this.log.write('transfer', 'filter.pushed.acknowledged', { deviceId: device.id, pushId: row.pushId, filterId: row.filterId });
    return this.reply(res, 200, { pushId: row.pushId, acknowledged: true });
   }

   const filterFileMatch = /^filters\/([a-f0-9-]{36})$/.exec(route);
   if (filterFileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const item = this.library?.items?.find(x => x.id === filterFileMatch[1] && x.kind === 'filter');
    if (!item || !within(this.library.root, item.file)) return this.reply(res, 404, { error: '滤镜不存在' });
    return this.streamFile(req, res, item.file, {
     kind: 'np3',
     name: item.name,
     sha256: item.sha256,
     bytes: item.bytes,
     logEvent: 'filter.download',
     logMeta: { deviceId: device.id, filterId: item.id }
    });
   }

   if (route === 'jobs' && req.method === 'GET') {
    device.lastJobPollAt = device.lastSeenAt;
    const jobs = this.queue.list(device.id).map(j => this.sanitizeJob(j));
    const readyCount = jobs.filter(j => j.state === 'ready' || j.state === 'delivering').length;
    this.log.write('transfer', 'jobs.queried', { deviceId: device.id, total: jobs.length, readyCount });
    return this.reply(res, 200, { jobs });
   }

   if (route === 'jobs' && req.method === 'POST') {
    if (!this.canRender()) return this.reply(res, 409, { error: 'SDK显影尚未验证，当前不可提交显影任务' });
    const data = await json(req);
    const idempotencyKey = typeof data?.idempotencyKey === 'string' ? data.idempotencyKey.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) throw Error('幂等键无效');
    const policy = typeof this.pairing.getPolicy === 'function' ? this.pairing.getPolicy(device.id) : { formats: 'raw_nksc_jpg', jpgTarget: 'phone', tiffTarget: 'phone', rawTarget: 'phone' };
    let formats = data.formats || policy.formats || 'raw_nksc_jpg';
    if (!VALID_FORMATS.includes(formats)) throw Error('输出格式无效');
    const legacyTarget={pc_only:'pc',phone_only:'phone',both:'both'}[data.saveTarget];
    const quality=jpegOptions(data.jpegQualityPreset??policy.jpegQualityPreset??'max_444',data.jpegQuality??(data.jpegQualityPreset?undefined:policy.jpegQuality));
    const jpgTarget = data.routing?.jpgTarget ?? legacyTarget ?? policy.jpgTarget ?? 'phone';
    const routing = {
     jpgTarget,
     tiffTarget: data.routing?.tiffTarget ?? legacyTarget ?? (data.routing?.jpgTarget !== undefined ? data.routing.jpgTarget : (policy.tiffTarget ?? jpgTarget)),
     rawTarget: data.routing?.rawTarget ?? legacyTarget ?? policy.rawTarget ?? 'phone'
    };
    if (!['pc', 'phone', 'both'].includes(routing.jpgTarget) || !['pc', 'phone', 'both'].includes(routing.tiffTarget) || !['pc', 'phone', 'both'].includes(routing.rawTarget)) throw Error('输出去向无效');
    if (data.routing?.pcOutputDir !== undefined) return this.reply(res, 403, { error: '手机端不可指定电脑物理目录' });

    const rawRow = this.storage.rows.find(x => x.id === data.rawFileId && x.deviceId === device.id);
    const np3Row = this.storage.rows.find(x => x.id === data.np3FileId && x.deviceId === device.id);
    if (this.isPhoneBatchClosed(device.id, typeof data.batchId === 'string' ? data.batchId.trim() : null, data.rawFileId) ||
     this.isPhoneBatchClosed(device.id, rawRow?.batchId)) return this.reply(res, 409, { error: '该手机批次已结束，请开启新批次' });
    if (!rawRow || rawRow.abandoned || rawRow.state !== 'verified' || !/\.(nef|nrw)$/i.test(rawRow.name)) throw Error('RAW文件不存在或尚未校验完成');
    if (!np3Row || np3Row.state !== 'verified' || !/\.(np3|cube)$/i.test(np3Row.name)) throw Error('NP3文件不存在或尚未校验完成');
    const rawPath = path.join(rawRow.path, rawRow.name);
    const np3Path = path.join(np3Row.path, np3Row.name);
    if (!within(this.storage.root, rawPath) || !within(this.storage.root, np3Path)) throw Error('文件目录越界');
    if (!fs.lstatSync(rawPath).isFile() || !fs.lstatSync(np3Path).isFile()) throw Error('源文件状态异常');
    const profile=readPreset(np3Path);
    if(profile.presetType==='cube')formats=cubeFormats(formats);
    const sourceEntry = typeof data.sourceEntry === 'string' ? data.sourceEntry.slice(0, 48) : null;
    const batchMode = (data.batchMode === 'live_shoot' || data.sessionMode === 'instant') ? 'live_shoot' : 'batch';
    const rawBatchId = typeof data.batchId === 'string' && /^[a-zA-Z0-9_.:-]{4,64}$/.test(data.batchId.trim()) ? data.batchId.trim() : null;
    const batchTotal = Number.isInteger(data.batchTotal) && data.batchTotal > 0 && data.batchTotal <= 5000 ? data.batchTotal : null;
    const rawSessionKey = data.sessionId ?? data.instantSessionKey;
    const reqSessionId = typeof rawSessionKey === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(rawSessionKey.trim()) ? rawSessionKey.trim() : null;
    const tag=typeof data.batchTag==='string'?data.batchTag.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,40):null;
    let batchFolderName = typeof data.batchFolderName === 'string' && /^[a-zA-Z0-9_-]{4,40}$/.test(data.batchFolderName) ? data.batchFolderName : tag&&tag.length>=4?tag:null;
    let resolvedSessionId = reqSessionId;
    let resolvedBatchId = rawBatchId;
    if (batchMode === 'live_shoot') {
     if(reqSessionId&&this.isPhoneBatchClosed(device.id,'live:'+reqSessionId))return this.reply(res,409,{error:'该手机批次已结束，请开启新批次'});
     const session = this.resolveLiveSession(device.id, np3Row.name, reqSessionId);
     resolvedSessionId = session.sessionId;
     if (!batchFolderName) batchFolderName = session.folderName;
     if (!resolvedBatchId) resolvedBatchId = 'live:' + session.sessionId;
    }

    if (this.isPhoneBatchClosed(device.id, resolvedBatchId)) return this.reply(res, 409, { error: '该手机批次已结束，请开启新批次' });
    const settings = this.getSettings?.() || {};
    const gapMinutes = Math.max(1,Math.min(240,Number(settings.liveShootGapMinutes)||30));
    const phoneOutputDir = settings.phonePcOutputDir || null;
    const phoneSettingsKey = JSON.stringify([sourceEntry,batchMode,resolvedSessionId,np3Row.name,np3Row.sha256,formats,
     quality.preset,quality.quality,routing.jpgTarget,routing.tiffTarget,routing.rawTarget,phoneOutputDir,!!settings.useFastLut]);
    const group = resolvePhoneGroup(this.queue.list(device.id),{
     deviceId:device.id,batchId:rawBatchId,phoneSettingsKey,batchFolderName,phoneOutputDir,
     defaultFolderName:makeBatchFolderName(null,new Date(),np3Row.name)
    },gapMinutes);
    const { job, created } = this.queue.enqueue({
     deviceId: device.id,
     idempotencyKey,
     sourceType: 'android',
     sourceEntry,
     batchId: resolvedBatchId,
     batchTotal,
     batchMode,
     sessionId: resolvedSessionId,
     phoneSessionRequestId:reqSessionId,
     ...group,
     phoneSettingsKey,
     useFastLut:!!settings.useFastLut,
     name: rawRow.name,
     rawFileId: rawRow.id,
     np3FileId: np3Row.id,
     rawPath,
     np3Path,
     policySnapshot: { ...policy, formats, jpegQualityPreset: quality.preset, jpegQuality: quality.quality, ...routing },
     rawSha256: rawRow.sha256,
     np3Sha256: np3Row.sha256,
     formats,
     jpegQualityPreset:quality.preset,jpegQuality:quality.quality,
     routing,
     sourceFileIds: [rawRow.id, np3Row.id]
    });
    if(created)this.onReceive?.({event:'job.queued',deviceId:device.id,name:rawRow.name,fileId:rawRow.id,sourceEntry,batchId:resolvedBatchId,jobId:job.id});
    if (created) this.log.write('render', 'job.queued', { deviceId: device.id, jobId: job.id, formats, sourceEntry });
    return this.reply(res, created ? 201 : 200, { job: this.sanitizeJob(job), deduplicated: !created });
   }

   const jobMatch = /^jobs\/([a-f0-9-]{36})$/.exec(route);
   if (jobMatch && req.method === 'GET') {
    const job = this.queue.find(jobMatch[1], device.id);
    if (!job) return this.reply(res, 404, { error: '任务不存在' });
    return this.reply(res, 200, { job: this.sanitizeJob(job) });
   }

   const cancelMatch = /^jobs\/([a-f0-9-]{36})\/cancel$/.exec(route);
   if (cancelMatch && req.method === 'POST') {
    const job = this.queue.find(cancelMatch[1], device.id);
    if (!job) return this.reply(res, 404, { error: '任务不存在' });
    if (['ready', 'delivering', 'acknowledged'].includes(job.state)) return this.reply(res, 409, { error: '已成品或返图任务不可取消' });
    if (!['queued','rendering','canceled'].includes(job.state)) return this.reply(res,409,{error:'任务状态不可取消'});
    if (job.state!=='canceled') {
     job.cancelConfirmed=true;
     this.queue.cancel(job.id);
     this.onJobUpdated?.(job);
    }
    return this.reply(res, 200, { jobId:job.id,state:'canceled',confirmed:true,job:this.sanitizeJob(job) });
   }

   const artifactMatch = /^jobs\/([a-f0-9-]{36})\/artifacts\/([a-f0-9-]{36})$/.exec(route);
   if (artifactMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const job = this.queue.find(artifactMatch[1], device.id);
    if (!job) return this.reply(res, 404, { error: '任务不存在' });
    if (!['ready', 'delivering', 'acknowledged'].includes(job.state)) return this.reply(res, 409, { error: '任务结果尚未就绪' });
    const artifact = (job.result?.artifacts || []).find(x => x && x.id === artifactMatch[2] && x.phone);
    if (!artifact) return this.reply(res, 404, { error: '成品不存在或无权访问' });
    if (req.method === 'GET' && job.state === 'ready') {
     job.state = 'delivering';
     this.queue.save();
     this.onJobUpdated?.(job);
    }
    return await this.streamFile(req, res, artifact.path, {
     kind: artifact.kind,
     name: artifact.name,
     sha256: artifact.sha256,
     bytes: artifact.bytes,
     logEvent: 'artifact.download',
     logMeta: { deviceId: device.id, jobId: job.id, artifactId: artifact.id, kind: artifact.kind }
    });
   }

   const ackMatch = /^jobs\/([a-f0-9-]{36})\/artifacts\/([a-f0-9-]{36})\/ack$/.exec(route);
   if (ackMatch && req.method === 'POST') {
    const job = this.queue.find(ackMatch[1], device.id);
    if (!job) return this.reply(res, 404, { error: '任务不存在' });
    if (!['ready', 'delivering', 'acknowledged'].includes(job.state)) return this.reply(res, 409, { error: '当前任务状态不可确认收到' });
    const artifact = (job.result?.artifacts || []).find(x => x && x.id === ackMatch[2] && x.phone);
    if (!artifact) return this.reply(res, 404, { error: '成品不存在或无权确认' });

    const data = await json(req);
    const sha256 = typeof data?.sha256 === 'string' ? data.sha256.trim().toLowerCase() : '';
    const bytes = data?.bytes;
    if (!/^[a-f0-9]{64}$/.test(sha256) || sha256 !== artifact.sha256 || !Number.isSafeInteger(bytes) || bytes !== artifact.bytes) {
     this.log.write('transfer', 'artifact.ack.mismatch', {
      deviceId: device.id,
      jobId: job.id,
      artifactId: artifact.id,
      expectedBytes: artifact.bytes,
      actualBytes: bytes
     });
     return this.reply(res, 409, { error: '成品摘要或字节数校验不符，拒绝确认收到' });
    }

    if (!artifact.acknowledged) {
     artifact.acknowledged = true;
     artifact.acknowledgedAt = new Date().toISOString();
    }
    const phoneArtifacts = (job.result?.artifacts || []).filter(x => x && x.phone);
    const acknowledgedCount = phoneArtifacts.filter(x => x.acknowledged).length;
    const allAcked = phoneArtifacts.length > 0 && acknowledgedCount === phoneArtifacts.length;
    if (allAcked) {
     job.state = 'acknowledged';
     job.acknowledgedAt = job.acknowledgedAt || new Date().toISOString();
    } else if (job.state === 'ready') {
     job.state = 'delivering';
    }

    this.syncPendingSend(job);
    if (allAcked) this.releaseSourceLeases(job);
    this.queue.save();
    this.log.write('transfer', 'artifact.acknowledged', {
     deviceId: device.id,
     jobId: job.id,
     artifactId: artifact.id,
     kind: artifact.kind,
     sha256: artifact.sha256,
     bytes: artifact.bytes,
     jobState: job.state,
     acknowledgedCount,
     totalPhoneArtifacts: phoneArtifacts.length
    });
    this.onJobUpdated?.(job);
    return this.reply(res, 200, {
     jobId: job.id,
     artifactId: artifact.id,
     acknowledged: true,
     jobState: job.state,
     acknowledgedCount,
     totalPhoneArtifacts: phoneArtifacts.length
    });
   }

   if (route === 'files' && req.method === 'POST') {
    const data = await json(req);
    const name = safeName(data.name);
    if (/\.cube$/i.test(name)&&data.bytes>16777216)throw Error('CUBE 超出 16 MiB');
    if (!/\.(nef|nrw|np3|cube)$/i.test(name) || !/^[a-f0-9]{64}$/.test(data.sha256)) throw Error('文件类型或摘要无效');
    if (/\.(nef|nrw)$/i.test(name) && this.isPhoneBatchClosed(device.id, typeof data.batchId === 'string' ? data.batchId.trim() : null)) {
     return this.reply(res, 409, { error: '该手机批次已结束，请开启新批次' });
    }
    this.storage.reserve(device.id, data.bytes);
    const key = id(), folder = path.join(this.storage.root, key);
    fs.mkdirSync(folder);
    const row = { id: key, deviceId: device.id, path: folder, name, bytes: data.bytes, sha256: data.sha256, time: Date.now(), leased: true, acknowledged: false, state: 'receiving', committedOffset: 0 };
    if(typeof data.batchId==='string'&&/^[a-zA-Z0-9_.:-]{4,64}$/.test(data.batchId.trim()))row.batchId=data.batchId.trim();
    if(typeof data.sourceEntry==='string')row.sourceEntry=data.sourceEntry.slice(0,48);
    fs.writeFileSync(path.join(folder, name + '.part'), '', {flag:'wx'});
    this.storage.rows.push(row);
    this.storage.save();
    this.onReceive?.({event:'receiving',deviceId:device.id,name});
    return this.reply(res, 201, { fileId: key, offset: 0 });
   }

   const match = /^files\/([a-f0-9-]{36})$/.exec(route);
   if (match) {
    const row = this.storage.rows.find(x => x.id === match[1] && x.deviceId === device.id);
    if (!row || row.abandoned) return this.reply(res, 404, { error: '文件不存在' });
    if (req.method==='PUT' && /\.(nef|nrw)$/i.test(row.name) && this.isPhoneBatchClosed(device.id, row.batchId, row.id)) {
     return this.reply(res, 409, { error: '该手机批次已结束，请开启新批次' });
    }
    const part = path.join(row.path, row.name + '.part');
    const target = path.join(row.path, row.name);
    // Old receiving records have no durable boundary. Restart those uploads at zero.
    const offset = row.state==='verified' ? row.bytes : row.committedOffset ?? 0;
    const writing = this.active.has(row.id);
    const position = {offset,committedOffset:offset,writing};
    if (req.method === 'GET') return this.reply(res, 200, {fileId:row.id,...position,state:row.state});
    if (req.method === 'PUT') {
     if (writing) return this.reply(res,409,{error:'同文件正在接收',busy:true,...position});
     if (row.state!=='receiving') return this.reply(res,409,{error:'文件已完成',...position});
     if (Number(req.headers['x-offset'])!==offset) return this.reply(res,409,{error:'偏移不一致',...position});
     const length = Number(req.headers['content-length']);
     if (!Number.isSafeInteger(length) || length <= 0 || length > 128 * 1024 * 1024 || offset + length > row.bytes) throw Error('分块长度无效');
     this.active.add(row.id);
     let finishUpload;
     const finished=new Promise(resolve=>{finishUpload=resolve;});
     this.activeUploads.set(row.id,{request:req,finished});
     const tracker = new TransferRateTracker({
      key: 'rx:' + row.id, direction: 'receiving', deviceId: device.id,
      fileId: row.id, name: row.name, total: row.bytes
     }, this.onTransferProgress);
     let count = 0;
     let committed = offset;
     const streamingHash = offset === 0 && length === row.bytes ? crypto.createHash('sha256') : null;
     try {
      const bounded = new Transform({
       transform(chunk, enc, done) {
        count += chunk.length;
        if (count > length) return done(Error('分块超长'));
        streamingHash?.update(chunk);
        tracker.update(chunk.length, offset + count);
        done(null, chunk);
       }
      });
      try {
       if (!fs.existsSync(part)&&fs.existsSync(target)) await fs.promises.rename(target,part);
       const previous=await fs.promises.stat(part);
       if (previous.size<offset) {
        row.committedOffset=0;
        this.storage.save();
        committed=0;
        throw Error('暂存文件不完整，已重置偏移');
       }
       if (previous.size>offset) await fs.promises.truncate(part,offset);
       await pipeline(req, bounded, fs.createWriteStream(part, { flags: 'r+', start: offset, highWaterMark: 1024 * 1024 }));
       if (count !== length) throw Error('分块不完整');
      } catch (e) {
       if(fs.existsSync(part))await fs.promises.truncate(part,committed);
       throw e;
      }
      if(row.abandoned)return;
      committed = offset + length;
      if (committed === row.bytes) {
       if ((streamingHash ? streamingHash.digest('hex') : await digest(part)) !== row.sha256) {
        row.committedOffset=0;
        this.storage.save();
        committed=0;
        await fs.promises.truncate(part,0);
        throw Error('文件摘要校验失败，已重置偏移');
       }
       if(row.abandoned)return;
       await fs.promises.rename(part, target);
       if(row.abandoned)return;
       row.state = 'verified';
       row.committedOffset=committed;
       try{this.storage.save();}catch(error){row.state='receiving';row.committedOffset=offset;throw error;}
       this.onReceive?.({event:'upload.verified',deviceId:device.id,name:row.name,fileId:row.id,sourceEntry:row.sourceEntry,batchId:row.batchId});
       this.log.write('transfer', 'upload.verified', { deviceId: device.id, fileId: row.id, bytes: row.bytes });
      }else{
       row.committedOffset=committed;
       try{this.storage.save();}catch(error){row.committedOffset=offset;throw error;}
      }
      return this.reply(res,200,{offset:committed,committedOffset:committed,writing:false,state:row.state});
     } finally {
      this.active.delete(row.id);
      this.activeUploads.delete(row.id);
      finishUpload();
      tracker.update(0, committed, true);
     }
    }
   }

   return this.reply(res, 404, { error: '未知接口' });
  } catch (e) {
   this.log.write('general', 'request.failed', { error: e.message });
   if (!res.destroyed) this.reply(res, 400, { error: e.message });
  }
 }

 async close() {
  this.status.listening = false;
  this.status.discovery = false;
  delete this.status.discoveryPort;
  if (this.discovery) {
   const socket = this.discovery;
   this.discovery = null;
   await new Promise(resolve => {
    try { socket.close(resolve); } catch { resolve(); }
   });
  }
  if (this.server) {
   this.server.closeAllConnections();
   await new Promise(r => this.server.close(r));
  }
 }
}

module.exports = { selectDiscoveryReplySourceIp, resolvePhoneGroup, BridgeServer, TransferRateTracker, formatTransferRate };
