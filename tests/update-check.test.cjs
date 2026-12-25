'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  UPDATE_MANIFEST_URLS,
  DEFAULT_COOLDOWN_MS,
  validateUpdateUrl,
  compareVersions,
  parseManifestJson,
  createUpdateChecker,
} = require('../desktop/update-check.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nikonflow-update-'));
}

function makeManifest({ winRelease = null, linuxTag = 'v5.0.0-linux.12', androidTag = 'v5.3.69' } = {}) {
  return JSON.stringify({
    owner: 'linxibuyanwu-droid',
    generated_at: '2026-12-25T18:14:02Z',
    repos: [
      {
        name: 'nikon-flow-flexible-color',
        html_url: 'https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color',
        pushed_at: '2026-12-24T15:31:19Z',
        latest_release: winRelease,
      },
      {
        name: 'nikon-flow-linux-arm64',
        html_url: 'https://github.com/linxibuyanwu-droid/nikon-flow-linux-arm64',
        pushed_at: '2026-12-24T11:08:38Z',
        latest_release: linuxTag ? {
          tag_name: linuxTag,
          name: `Linux ${linuxTag}`,
          html_url: `https://github.com/linxibuyanwu-droid/nikon-flow-linux-arm64/releases/tag/${linuxTag}`,
          published_at: '2026-12-24T10:53:00Z',
          assets: [{ name: 'portable.run', size: 123, digest: 'sha256:' + 'a'.repeat(64) }],
        } : null,
      },
      {
        name: 'nikon-flow-android',
        html_url: 'https://github.com/linxibuyanwu-droid/nikon-flow-android',
        pushed_at: '2026-12-24T10:52:50Z',
        latest_release: androidTag ? {
          tag_name: androidTag,
          name: `Android ${androidTag}`,
          html_url: `https://github.com/linxibuyanwu-droid/nikon-flow-android/releases/tag/${androidTag}`,
          published_at: '2026-12-24T10:52:50Z',
          assets: [{ name: 'app.apk', size: 456, digest: 'sha256:' + 'b'.repeat(64) }],
        } : null,
      },
    ],
  });
}

function mockRes(body, { ok = true, status = 200, contentType = 'application/json; charset=utf-8' } = {}) {
  return {
    ok,
    status,
    headers: { get: k => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => body,
  };
}

test('update-check: 正式版与 pre-release 版本比较', () => {
  assert.equal(compareVersions('5.0.0-preview.39', '5.0.0-preview.38'), 1);
  assert.equal(compareVersions('v5.0.0-preview.39', '5.0.0-preview.38'), 1);
  assert.equal(compareVersions('5.0.0-preview.38', '5.0.0-preview.39'), -1);
  assert.equal(compareVersions('5.0.0', '5.0.0-preview.39'), 1);
  assert.equal(compareVersions('5.0.0-preview.39', '5.0.0'), -1);
  assert.equal(compareVersions('5.0.0-preview.10', '5.0.0-preview.2'), 1);
  assert.equal(compareVersions('5.0.0-alpha.1', '5.0.0-preview.1'), -1);
  assert.equal(compareVersions('5.0.0', 'v5.0.0'), 0);
  assert.equal(compareVersions('5.0.1', '5.0.0'), 1);
});

test('update-check: latest_release == null 绝不误报并保留 pushed_at 与多端概览', async () => {
  const dir = tempDir();
  try {
    const checker = createUpdateChecker({
      dataDir: dir,
      currentVersion: '5.0.0-preview.38',
      fetchImpl: async url => {
        assert.ok(!url.includes('api.github.com'), '严禁请求 api.github.com');
        return mockRes(makeManifest({ winRelease: null }));
      },
    });
    const st = await checker.checkNow({ force: false });
    assert.equal(st.ok, true);
    assert.equal(st.hasUpdate, false);
    assert.equal(st.updateAvailable, false);
    assert.equal(st.shouldPrompt, false);
    assert.equal(st.primary.hasRelease, false);
    assert.equal(st.primary.pushedAt, '2026-12-24T15:31:19Z');
    assert.equal(st.platforms.length, 3);
    assert.equal(st.platforms.find(p => p.key === 'linux').tag, 'v5.0.0-linux.12');
    assert.equal(st.platforms.find(p => p.key === 'android').tag, 'v5.3.69');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update-check: 拦截假 HTML 200 并静默回退镜像一次', async () => {
  assert.throws(() => parseManifestJson('<!doctype html><html><body>hi</body></html>', 'text/html'), /HTML/);
  assert.throws(() => parseManifestJson('  <html>bad</html>', 'application/json'), /非 JSON/);
  assert.throws(() => parseManifestJson('{"owner":"other","repos":[]}', 'application/json'), /结构无效/);

  const dir = tempDir();
  const seenUrls = [];
  try {
    const checker = createUpdateChecker({
      dataDir: dir,
      currentVersion: '5.0.0-preview.38',
      fetchImpl: async url => {
        seenUrls.push(url);
        if (seenUrls.length === 1) return mockRes('<html>captive portal</html>', { contentType: 'text/html' });
        return mockRes(makeManifest({ winRelease: null }));
      },
    });
    const st = await checker.checkNow({ force: true });
    assert.equal(seenUrls.length, 2);
    assert.equal(seenUrls[0], UPDATE_MANIFEST_URLS[0]);
    assert.equal(seenUrls[1], UPDATE_MANIFEST_URLS[1]);
    assert.equal(st.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update-check: 6h 冷却、force 绕过、ignoredTag 与 lastPromptedTag 持久化', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    let calls = 0;
    const winRelease = {
      tag_name: 'v5.0.0-preview.39',
      name: 'Preview 39',
      body: '更新说明测试',
      html_url: 'https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color/releases/tag/v5.0.0-preview.39',
      published_at: '2026-12-26T00:00:00Z',
      assets: [{ name: 'win.zip', size: 1024, digest: 'sha256:' + 'c'.repeat(64) }],
    };
    const checker = createUpdateChecker({
      dataDir: dir,
      currentVersion: '5.0.0-preview.38',
      now: () => clock,
      fetchImpl: async () => {
        calls++;
        return mockRes(makeManifest({ winRelease }));
      },
    });

    const first = await checker.checkNow({ force: false });
    assert.equal(calls, 1);
    assert.equal(first.hasUpdate, true);
    assert.equal(first.shouldPrompt, true);
    assert.equal(first.primary.sha256, 'c'.repeat(64));

    // 1h 内静默检查命中 6h 冷却
    clock += 60 * 60 * 1000;
    const cooled = await checker.checkNow({ force: false });
    assert.equal(calls, 1);
    assert.equal(cooled.skippedCooldown, true);

    // force: true 忽略 6h 冷却
    const forced = await checker.checkNow({ force: true });
    assert.equal(calls, 2);
    assert.equal(forced.skippedCooldown, false);

    // markPrompted 后不再重复弹窗，但红点仍在
    const prompted = checker.markPrompted('v5.0.0-preview.39');
    assert.equal(prompted.shouldPrompt, false);
    assert.equal(prompted.hasUpdate, true);

    // ignoreTag 后不再提示红点，且重启持久化生效
    checker.ignoreTag('v5.0.0-preview.39');
    const checker2 = createUpdateChecker({
      dataDir: dir,
      currentVersion: '5.0.0-preview.38',
      now: () => clock + DEFAULT_COOLDOWN_MS + 1000,
      fetchImpl: async () => mockRes(makeManifest({ winRelease })),
    });
    const st2 = await checker2.checkNow({ force: false });
    assert.equal(st2.ignoredTag, 'v5.0.0-preview.39');
    assert.equal(st2.lastPromptedTag, 'v5.0.0-preview.39');
    assert.equal(st2.updateAvailable, true);
    assert.equal(st2.hasUpdate, false);
    assert.equal(st2.shouldPrompt, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update-check: URL 白名单严格校验与静态契约', () => {
  assert.equal(
    validateUpdateUrl('https://linxibuyanwu-droid.github.io/'),
    'https://linxibuyanwu-droid.github.io/'
  );
  assert.equal(
    validateUpdateUrl('https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color/releases/tag/v5.0.0-preview.38'),
    'https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color/releases/tag/v5.0.0-preview.38'
  );

  const badUrls = [
    'http://linxibuyanwu-droid.github.io/',
    'javascript:alert(1)',
    'file:///C:/Windows/win.ini',
    'https://api.github.com/repos/linxibuyanwu-droid/nikon-flow-flexible-color/releases',
    'https://linxibuyanwu-droid.github.io.evil.com/',
    'https://github.com/linxibuyanwu-droid-evil/repo',
    'https://github.com/other-user/nikon-flow-flexible-color',
    'https://user:pass@linxibuyanwu-droid.github.io/',
    'https://github.com/linxibuyanwu-droid/../other',
    'https://github.com/linxibuyanwu-droid/repo\\evil',
  ];
  for (const bad of badUrls) {
    assert.throws(() => validateUpdateUrl(bad), `必须拦截非法 URL: ${bad}`);
  }

  // 确认未改动 desktop/updater.cjs 与受保护文件接口契约
  const updaterSrc = fs.readFileSync(path.join(__dirname, '../desktop/updater.cjs'), 'utf8');
  assert.match(updaterSrc, /function verifyManifest\(manifest,signature,key,current\)/);
  assert.match(updaterSrc, /module\.exports=\{verifyManifest\};/);

  const mainSrc = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '../desktop/ui/index.html'), 'utf8');
  assert.match(mainSrc, /bind\('update:getState'/);
  assert.match(mainSrc, /bind\('update:checkNow'/);
  assert.match(mainSrc, /bind\('update:ignoreTag'/);
  assert.match(mainSrc, /bind\('update:openUrl'/);
  assert.match(mainSrc, /validateUpdateUrl\(rawUrl\)/);
  assert.match(preloadSrc, /updateGetState:/);
  assert.match(preloadSrc, /updateCheckNow:/);
  assert.match(preloadSrc, /updateIgnoreTag:/);
  assert.match(preloadSrc, /updateOpenUrl:/);
  assert.match(htmlSrc, /id="settings-update-dot"/);
  assert.match(htmlSrc, /id="update-check-card"/);
  assert.match(htmlSrc, /id="update-prompt-dialog"/);
});
