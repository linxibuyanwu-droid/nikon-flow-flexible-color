'use strict';
const fs = require('node:fs');
const path = require('node:path');

const UPDATE_MANIFEST_URLS = Object.freeze([
  'https://linxibuyanwu-droid.github.io/latest.json',
  'https://raw.githubusercontent.com/linxibuyanwu-droid/linxibuyanwu-droid.github.io/main/latest.json',
]);
const DOWNLOAD_CENTER_URL = 'https://linxibuyanwu-droid.github.io/';
const PRIMARY_REPO_NAME = 'nikon-flow-flexible-color';
const PLATFORM_REPOS = Object.freeze([
  { name: 'nikon-flow-flexible-color', key: 'windows', label: 'Windows V5 桌面端' },
  { name: 'nikon-flow-linux-arm64', key: 'linux', label: 'Linux ARM64 服务端' },
  { name: 'nikon-flow-android', key: 'android', label: 'Android 客户端' },
]);
const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const ALLOWED_GITHUB_OWNER = 'linxibuyanwu-droid';

function validateUpdateUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
    throw Error('更新链接无效');
  }
  if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) {
    throw Error('更新链接含非法字符');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw Error('更新链接格式无效');
  }
  if (parsed.protocol !== 'https:') throw Error('更新链接必须使用 HTTPS');
  if (parsed.username || parsed.password || parsed.port) throw Error('更新链接不允许包含认证信息或自定义端口');
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw Error('更新链接路径编码无效');
  }
  if (/[\x00-\x1f\x7f\\]/.test(decodedPath) || /\/\.\.?(?:\/|$)/.test(decodedPath)) {
    throw Error('更新链接路径不安全');
  }
  const allowedPages = parsed.origin === 'https://linxibuyanwu-droid.github.io';
  const allowedGithub = parsed.origin === 'https://github.com' &&
    (decodedPath === `/${ALLOWED_GITHUB_OWNER}` || decodedPath.startsWith(`/${ALLOWED_GITHUB_OWNER}/`));
  if (!allowedPages && !allowedGithub) {
    throw Error('更新链接不在允许域名白名单内');
  }
  return parsed.href;
}

function safeOptionalUrl(rawUrl, fallback = '') {
  if (!rawUrl) return fallback;
  try {
    return validateUpdateUrl(rawUrl);
  } catch {
    return fallback;
  }
}

function validateManifestFetchUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw Error('更新源地址无效');
  const trimmed = rawUrl.trim();
  if (trimmed.includes('api.github.com')) throw Error('禁止直接请求 api.github.com');
  if (trimmed.startsWith('https://linxibuyanwu-droid.github.io/')) return validateUpdateUrl(trimmed);
  if (trimmed === UPDATE_MANIFEST_URLS[1]) return trimmed;
  throw Error('更新源不在允许静态清单白名单内');
}

function parseVersion(input) {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/^[vV]/, '').split('+')[0];
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').filter(Boolean) : [];
  if (m[4] && !pre.length) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
  };
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1;
    if (xNum) return -1;
    if (yNum) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function extractDigest(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  for (const asset of assets) {
    const raw = typeof asset?.digest === 'string' ? asset.digest.trim() : '';
    const m = /^(?:sha256:)?([a-fA-F0-9]{64})$/.exec(raw);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

function extractRepoSummary(repo, meta, currentVersion = '') {
  const repoUrl = safeOptionalUrl(repo?.html_url, `https://github.com/${ALLOWED_GITHUB_OWNER}/${meta.name}`);
  const rel = repo?.latest_release && typeof repo.latest_release === 'object' ? repo.latest_release : null;
  const tag = rel && typeof rel.tag_name === 'string' && rel.tag_name.trim() ? rel.tag_name.trim() : null;
  const hasRelease = Boolean(tag);
  const parsed = tag ? parseVersion(tag) : null;
  const version = parsed ? tag.replace(/^[vV]/, '').split('+')[0] : null;
  const isNewer = Boolean(currentVersion && hasRelease && version && compareVersions(version, currentVersion) > 0);
  const releaseUrl = hasRelease ? safeOptionalUrl(rel.html_url, repoUrl) : repoUrl;
  const primaryAsset = Array.isArray(rel?.assets) && rel.assets[0] ? rel.assets[0] : null;
  return {
    name: meta.name,
    key: meta.key,
    label: meta.label,
    repoUrl,
    pushedAt: typeof repo?.pushed_at === 'string' ? repo.pushed_at : null,
    hasRelease,
    tag,
    version,
    releaseTitle: hasRelease && typeof rel.name === 'string' ? rel.name : '',
    releaseNotes: hasRelease && typeof rel.body === 'string' ? rel.body : '',
    publishedAt: hasRelease && typeof rel.published_at === 'string' ? rel.published_at : null,
    releaseUrl,
    assetName: hasRelease && typeof primaryAsset?.name === 'string' ? primaryAsset.name : '',
    assetBytes: hasRelease && Number.isFinite(primaryAsset?.size) ? primaryAsset.size : 0,
    sha256: hasRelease ? extractDigest(rel) : '',
    isNewer,
  };
}

function parseManifestJson(text, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) {
    throw Error('更新源返回了 HTML 页面而非 JSON 清单');
  }
  if (typeof text !== 'string') throw Error('更新清单内容无效');
  if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) throw Error('更新清单体积超出限制');
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<')) {
    throw Error('更新源返回了非 JSON 内容（疑似拦截页/HTML）');
  }
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw Error('更新清单 JSON 解析失败');
  }
  if (!data || typeof data !== 'object' || data.owner !== ALLOWED_GITHUB_OWNER || !Array.isArray(data.repos)) {
    throw Error('更新清单结构无效');
  }
  return data;
}

function createUpdateChecker({
  dataDir,
  currentVersion,
  fetchImpl = globalThis.fetch,
  urls = UPDATE_MANIFEST_URLS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  if (!dataDir) throw Error('缺少更新状态数据目录');
  const statePath = path.join(dataDir, 'update-state.json');

  function loadPersisted() {
    try {
      if (!fs.existsSync(statePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  let persisted = {
    lastCheckedMs: 0,
    ignoredTag: '',
    lastPromptedTag: '',
    lastError: '',
    lastGeneratedAt: null,
    platforms: [],
    ...loadPersisted(),
  };

  function savePersisted() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8');
    fs.renameSync(tmp, statePath);
  }

  function buildState(extra = {}) {
    const platforms = Array.isArray(persisted.platforms) ? persisted.platforms : [];
    const primary = platforms.find(p => p.name === PRIMARY_REPO_NAME) || {
      name: PRIMARY_REPO_NAME,
      key: 'windows',
      label: 'Windows V5 桌面端',
      repoUrl: `https://github.com/${ALLOWED_GITHUB_OWNER}/${PRIMARY_REPO_NAME}`,
      pushedAt: null,
      hasRelease: false,
      tag: null,
      version: null,
      releaseTitle: '',
      releaseNotes: '',
      publishedAt: null,
      releaseUrl: `https://github.com/${ALLOWED_GITHUB_OWNER}/${PRIMARY_REPO_NAME}`,
      assetName: '',
      assetBytes: 0,
      sha256: '',
      isNewer: false,
    };
    const updateAvailable = Boolean(primary.hasRelease && primary.version && compareVersions(primary.version, currentVersion) > 0);
    const ignored = Boolean(primary.tag && persisted.ignoredTag === primary.tag);
    const prompted = Boolean(primary.tag && persisted.lastPromptedTag === primary.tag);
    return {
      currentVersion,
      downloadCenterUrl: DOWNLOAD_CENTER_URL,
      repoUrl: primary.repoUrl,
      lastCheckedMs: Number(persisted.lastCheckedMs) || 0,
      lastGeneratedAt: persisted.lastGeneratedAt || null,
      lastError: persisted.lastError || '',
      ignoredTag: persisted.ignoredTag || '',
      lastPromptedTag: persisted.lastPromptedTag || '',
      primary: { ...primary, isNewer: updateAvailable },
      platforms: platforms.map(p => ({ ...p })),
      updateAvailable,
      hasUpdate: updateAvailable && !ignored,
      shouldPrompt: updateAvailable && !ignored && !prompted,
      ...extra,
    };
  }

  async function fetchManifestText(url) {
    const u = validateManifestFetchUrl(url);
    if (u.includes('api.github.com')) throw Error('禁止直接请求 api.github.com');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(u, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res?.ok) throw Error(`HTTP ${res?.status ?? 'error'}`);
      const contentType = res.headers?.get?.('content-type') || '';
      const text = await res.text();
      return parseManifestJson(text, contentType);
    } finally {
      clearTimeout(timer);
    }
  }

  let inFlight = null;

  async function checkNow({ force = false } = {}) {
    const ts = now();
    if (!force && persisted.lastCheckedMs > 0 && ts - persisted.lastCheckedMs < cooldownMs) {
      return buildState({ skippedCooldown: true });
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const candidates = Array.isArray(urls) && urls.length ? urls.slice(0, 2) : UPDATE_MANIFEST_URLS;
      let manifest = null;
      let lastErr = null;
      for (const candidate of candidates) {
        try {
          manifest = await fetchManifestText(candidate);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!manifest) {
        persisted.lastError = String(lastErr?.message || lastErr || '检查更新失败');
        savePersisted();
        return buildState({ ok: false, skippedCooldown: false });
      }
      const byName = new Map(manifest.repos.filter(r => r && typeof r.name === 'string').map(r => [r.name, r]));
      const platforms = PLATFORM_REPOS.map(meta =>
        extractRepoSummary(byName.get(meta.name) || null, meta, meta.name === PRIMARY_REPO_NAME ? currentVersion : '')
      );
      persisted.lastCheckedMs = now();
      persisted.lastGeneratedAt = typeof manifest.generated_at === 'string' ? manifest.generated_at : null;
      persisted.lastError = '';
      persisted.platforms = platforms;
      savePersisted();
      return buildState({ ok: true, skippedCooldown: false });
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  }

  function markPrompted(tag) {
    if (typeof tag !== 'string' || !tag.trim()) return buildState();
    persisted.lastPromptedTag = tag.trim();
    savePersisted();
    return buildState();
  }

  function ignoreTag(tag) {
    if (typeof tag !== 'string' || !tag.trim()) return buildState();
    persisted.ignoredTag = tag.trim();
    savePersisted();
    return buildState();
  }

  return {
    statePath,
    getState: () => buildState(),
    checkNow,
    markPrompted,
    ignoreTag,
  };
}

module.exports = {
  UPDATE_MANIFEST_URLS,
  DOWNLOAD_CENTER_URL,
  PRIMARY_REPO_NAME,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_TIMEOUT_MS,
  validateUpdateUrl,
  parseVersion,
  compareVersions,
  parseManifestJson,
  createUpdateChecker,
};
