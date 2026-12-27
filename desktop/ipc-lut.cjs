'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { importMatchedCubeFilesAsync } = require('./sdk-lut-matcher.cjs');

/**
 * Modular IPC registration for NP3 -> LUT (.cube) and cross-platform SDK LUT packs (.nflut/.zip).
 * Extracted from desktop/main.cjs to reduce file size while keeping pack-protected.cjs unchanged.
 */
function registerLutIpc({
  bind,
  getMain,
  dialog,
  shell,
  app,
  settings,
  saveSettings,
  rememberedDirectory,
  library,
  cloud,
  np3Lut,
  sdkLut,
  sdk,
  readNp3,
  exportSdkLutPack,
  importSdkLutPack,
  invalidateZ30CachesForSha,
  journal,
  broadcast,
}) {
  bind('np3-lut-load-library', opts => {
    const paths = [];
    for (const item of library.items) {
      if (item.kind !== 'filter') continue;
      if (item.presetType === 'cube' || !/\.np3$/i.test(item.name || '')) continue;
      try {
        const file = cloud.pin(item);
        if (file && fs.existsSync(file)) paths.push(file);
      } catch (_) {}
    }
    return np3Lut.inspectPaths(paths, opts || {});
  }, getMain);

  bind('np3-lut-status', opts => {
    const snap = np3Lut.snapshot();
    if (opts?.reprobe) snap.env = np3Lut.environment({ reprobe: true });
    return snap;
  }, getMain);

  bind('np3-lut-pick-files', async opts => {
    const res = await dialog.showOpenDialog(getMain(), {
      title: '选择要转换为 .cube LUT 的 .NP3 文件',
      defaultPath: rememberedDirectory(settings.lastFilterDir) || rememberedDirectory(settings.lastImportDir),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Nikon NP3 灵活色彩', extensions: ['np3'] }],
    });
    if (res.canceled || !res.filePaths.length) return [];
    settings.lastFilterDir = rememberedDirectory(path.dirname(res.filePaths[0]));
    saveSettings();
    return np3Lut.inspectPaths(res.filePaths, opts || {});
  }, getMain);

  bind('np3-lut-pick-folder', async opts => {
    const res = await dialog.showOpenDialog(getMain(), {
      title: '选择包含 .NP3 预设的文件夹',
      defaultPath: rememberedDirectory(settings.lastFilterDir) || rememberedDirectory(settings.lastImportDir),
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return [];
    settings.lastFilterDir = rememberedDirectory(res.filePaths[0]);
    saveSettings();
    return np3Lut.inspectPaths(res.filePaths, opts || {});
  }, getMain);

  bind('np3-lut-pick-dir', async kind => {
    if (!['sample', 'cache', 'out'].includes(kind)) throw Error('未知目录类型');
    const titles = { sample: '选择 Z30 RAW 底图样本目录（只读）', cache: '选择中间渲染缓存目录（断点续跑 & 基底复用）', out: '选择 .cube 输出目录' };
    const cur = kind === 'sample' ? settings.np3LutSampleDir : kind === 'cache' ? settings.np3LutCacheDir : settings.np3LutOutDir;
    const res = await dialog.showOpenDialog(getMain(), {
      title: titles[kind],
      defaultPath: rememberedDirectory(cur, true) || rememberedDirectory(settings.workspaceDir, true),
      properties: kind === 'sample' ? ['openDirectory'] : ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return np3Lut.snapshot();
    const chosen = res.filePaths[0];
    if (kind === 'sample') settings.np3LutSampleDir = chosen;
    else if (kind === 'cache') settings.np3LutCacheDir = chosen;
    else settings.np3LutOutDir = chosen;
    saveSettings();
    return np3Lut.snapshot();
  }, getMain);

  bind('np3-lut-inspect', (paths, opts) => np3Lut.inspectPaths(paths, opts || {}), getMain);
  bind('np3-lut-start', input => np3Lut.startJob(input || {}), getMain);
  bind('np3-lut-cancel', () => np3Lut.cancelJob(), getMain);

  bind('np3-lut-open-dir', (kind, customPath) => {
    if (kind === 'dir' && customPath) {
      if (!np3Lut.isKnownOutputFile(customPath)) throw Error('仅允许打开本工具生成的批次输出目录');
      if (!fs.existsSync(customPath)) throw Error('目标批次目录不存在');
      return shell.openPath(customPath);
    }
    const env = np3Lut.environment();
    const dir = kind === 'cache' ? env.cacheDir : kind === 'sample' ? env.sampleDir : env.outDir;
    if (!dir) throw Error('尚未设置目标目录');
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  }, getMain);

  bind('np3-lut-remove-history', id => np3Lut.removeHistory(id), getMain);
  bind('np3-lut-confirm-lowres', shas => np3Lut.confirmLowRes(shas), getMain);
  bind('np3-lut-dismiss-lowres', () => np3Lut.dismissLowRes(), getMain);
  bind('np3-lut-clean-cache', opts => {
    const cleanOpts = {};
    if (opts && typeof opts === 'object' && opts.maxAgeMs !== undefined) {
      const n = Number(opts.maxAgeMs);
      if (Number.isFinite(n) && n >= 0) cleanOpts.maxAgeMs = n;
    }
    const res = np3Lut.cleanExpiredCache(cleanOpts);
    let sdkLutDeleted = 0, sdkLutFreed = 0, renderTempDeleted = 0, renderTempFreed = 0, renderEvicted = 0;
    if (!res?.skippedBusy) {
      try {
        if (sdkLut?.cleanOrphanFiles) {
          const orphanRes = sdkLut.cleanOrphanFiles();
          sdkLutDeleted = Number(orphanRes?.deletedFiles) || 0;
          sdkLutFreed = Number(orphanRes?.freedBytes) || 0;
        }
      } catch (_) {}
      try {
        if (sdk?.renderCache?.cleanStaleTemps) {
          const rcRes = sdk.renderCache.cleanStaleTemps();
          renderTempDeleted = Number(rcRes?.deletedFiles) || 0;
          renderTempFreed = Number(rcRes?.freedBytes) || 0;
        }
        if (sdk?.renderCache?.prune) {
          const prRes = sdk.renderCache.prune();
          const pr = prRes && typeof prRes.then === 'function' ? null : prRes;
          renderEvicted = Number(pr?.evicted) || 0;
        }
      } catch (_) {}
    }
    const merged = {
      ...res,
      deletedFiles: (Number(res?.deletedFiles) || 0) + sdkLutDeleted + renderTempDeleted,
      freedBytes: (Number(res?.freedBytes) || 0) + sdkLutFreed + renderTempFreed,
      np3LutDeleted: Number(res?.deletedFiles) || 0,
      sdkLutOrphanDeleted: sdkLutDeleted,
      renderTempDeleted,
      renderEvicted,
    };
    journal.write('render', 'np3lut.cache.cleaned', {
      skippedBusy: Boolean(merged.skippedBusy),
      deletedFiles: merged.deletedFiles,
      freedBytes: merged.freedBytes,
      np3LutDeleted: merged.np3LutDeleted,
      sdkLutOrphanDeleted: merged.sdkLutOrphanDeleted,
      renderTempDeleted: merged.renderTempDeleted,
      remainingFiles: Number(res?.remainingFiles) || 0,
    });
    return merged;
  }, getMain);

  bind('sdk-lut-list', () => {
    if (!sdkLut) return { status: { available: false, builtInCount: 0, userCount: 0, totalCount: 0 }, entries: [] };
    return { status: sdkLut.status(), entries: sdkLut.listEntries() };
  }, getMain);

  bind('sdk-lut-export-pack', async input => {
    if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
    const size = Number(input?.size) === 65 ? 65 : 33;
    const mode = input?.mode === 'single' ? 'single' : input?.mode === 'batch' ? 'batch' : 'all';
    const allEntries = sdkLut.listEntries();
    let targets = [];
    if (mode === 'single') {
      const sha = String(input?.np3Sha256 || '').toLowerCase();
      const hit = allEntries.find(e => e.np3Sha256 === sha);
      if (!hit) throw Error('未在同源 LUT 库中找到该条目，请先转换或导入');
      targets = [hit];
    } else if (mode === 'batch') {
      const wanted = new Set((input?.np3Sha256s || []).map(x => String(x || '').toLowerCase()).filter(Boolean));
      targets = allEntries.filter(e => wanted.has(e.np3Sha256));
      if (!targets.length) throw Error('当前批次暂无已入库的同源 LUT');
    } else {
      targets = allEntries;
      if (!targets.length) throw Error('当前尚无已入库的同源 LUT');
    }
    const items = targets.map(t => sdkLut.resolveEntryWithRaw(t.np3Sha256, size)).filter(Boolean);
    if (!items.length) throw Error('未能读取源 LUT 数据');
    const format = mode === 'single' ? 'nflut' : 'zip';
    const stem = mode === 'single'
      ? (String(items[0].np3Name || items[0].label || 'preset').replace(/\.np3$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 64) || 'preset') + `_${size}`
      : `NikonFlow-SdkLuts-${items.length}款_${size}`;
    const res = await dialog.showSaveDialog(getMain(), {
      title: mode === 'single' ? `导出手机同源 LUT 单文件 (${size}³ .nflut)` : `导出手机同源 LUT 批量包 (${items.length} 款 · ${size}³ .zip)`,
      defaultPath: path.join(rememberedDirectory(settings.np3LutOutDir, true) || rememberedDirectory(settings.workspaceDir, true) || app.getPath('downloads'), `${stem}.${format}`),
      filters: mode === 'single'
        ? [{ name: 'Nikon Flow 同源 LUT 单文件 (.nflut)', extensions: ['nflut'] }]
        : [{ name: 'ZIP 同源 LUT 批量包 (.zip)', extensions: ['zip'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    const result = exportSdkLutPack({ items, targetSize: size, format, outputPath: res.filePath });
    journal.write('render', 'sdklut.exported', { mode, count: result.count, size: result.size, bytes: result.bytes });
    return { canceled: false, ...result };
  }, getMain);

  bind('sdk-lut-import-pack', async input => {
    if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
    if (input?.kind === 'cube') {
      const cubeRes = await dialog.showOpenDialog(getMain(), {
        title: '选择已转换的官方 SDK 同源 .cube LUT',
        defaultPath: rememberedDirectory(settings.np3LutOutDir, true) || rememberedDirectory(settings.lastFilterDir),
        properties: ['openFile'],
        filters: [{ name: 'Adobe 3D LUT (.cube)', extensions: ['cube'] }],
      });
      if (cubeRes.canceled || !cubeRes.filePaths.length) return { canceled: true };
      const cubePath = cubeRes.filePaths[0];
      const np3Res = await dialog.showOpenDialog(getMain(), {
        title: '选择该 .cube 对应的原始 .NP3 文件（用于绑定 SHA-256 指纹）',
        defaultPath: rememberedDirectory(settings.lastFilterDir) || path.dirname(cubePath),
        properties: ['openFile'],
        filters: [{ name: 'Nikon NP3 灵活色彩', extensions: ['np3'] }],
      });
      if (np3Res.canceled || !np3Res.filePaths.length) return { canceled: true };
      const np3Path = np3Res.filePaths[0];
      const parsed = readNp3(np3Path);
      const entry = sdkLut.registerCubeFile({ np3Sha256: parsed.sha256, np3Name: path.basename(np3Path), cubePath });
      invalidateZ30CachesForSha(entry.np3Sha256);
      journal.write('render', 'sdklut.registered', { np3Name: entry.np3Name, size: entry.size, sha256: entry.np3Sha256, via: 'manual-cube' });
      await broadcast();
      return { canceled: false, installed: 1, replaced: 0, skipped: 0, errors: [], entry, status: sdkLut.status() };
    }
    const pick = await dialog.showOpenDialog(getMain(), {
      title: '导入同源 LUT 包（支持单文件 .nflut 或批量 .zip，可多选）',
      defaultPath: rememberedDirectory(settings.np3LutOutDir, true) || rememberedDirectory(settings.lastFilterDir),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '同源 LUT 包 (.nflut / .zip)', extensions: ['nflut', 'zip'] }],
    });
    if (pick.canceled || !pick.filePaths.length) return { canceled: true };
    let installed = 0;
    let replaced = 0;
    let skipped = 0;
    const errors = [];
    for (const fp of pick.filePaths) {
      try {
        const r = importSdkLutPack({ zipPath: fp, sdkLut });
        installed += r.installed;
        replaced += r.replaced;
        skipped += r.skipped;
        for (const sha of r.shas) invalidateZ30CachesForSha(sha);
        errors.push(...r.errors.map(e => `${path.basename(fp)}: ${e}`));
      } catch (err) {
        skipped++;
        errors.push(`${path.basename(fp)}: ${err.message || err}`);
      }
    }
    journal.write('render', 'sdklut.imported', { installed, replaced, skipped });
    await broadcast();
    return { canceled: false, installed, replaced, skipped, errors, status: sdkLut.status() };
  }, getMain);

  async function runDirectCubeImport(inputPaths, opts = {}) {
    if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
    const np3Items = library.items.filter(x => x.kind === 'filter' && x.presetType !== 'cube');
    if (!np3Items.length) throw Error('当前滤镜库中暂无 .NP3 配方，请先同步云创或导入 .NP3');
    const res = await importMatchedCubeFilesAsync({
      paths: inputPaths,
      np3Items,
      sdkLut,
      forceDowngrade: Boolean(opts.forceDowngrade),
    });
    for (const sha of res.shas) invalidateZ30CachesForSha(sha);
    journal.write('render', 'sdklut.direct_cubes_imported', {
      scanned: res.scanned,
      totalBound: res.totalBound,
      size65Count: res.size65Count,
      size33Count: res.size33Count,
      skippedExistingHigher: res.skippedExistingHigher,
      unmatched: res.unmatched,
      invalid: res.invalid,
    });
    await broadcast();
    return { canceled: false, ...res, status: sdkLut.status() };
  }

  bind('sdk-lut-import-cubes', async input => {
    if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
    let targetPaths = Array.isArray(input?.paths) && input.paths.length ? input.paths : null;
    if (!targetPaths) {
      const pick = await dialog.showOpenDialog(getMain(), {
        title: '选择已转换的 .cube LUT 文件（支持多选，自动匹配对应 .NP3）',
        defaultPath: rememberedDirectory(settings.np3LutOutDir, true) || rememberedDirectory(settings.lastFilterDir),
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Adobe 3D LUT (.cube)', extensions: ['cube'] }],
      });
      if (pick.canceled || !pick.filePaths.length) return { canceled: true };
      targetPaths = pick.filePaths;
      settings.lastFilterDir = rememberedDirectory(path.dirname(targetPaths[0]));
      saveSettings();
    }
    return runDirectCubeImport(targetPaths, input || {});
  }, getMain);

  bind('sdk-lut-import-cube-dir', async input => {
    if (!sdkLut) throw Error('同源 LUT 引擎未初始化');
    let targetDirs = Array.isArray(input?.paths) && input.paths.length ? input.paths : null;
    if (!targetDirs) {
      const pick = await dialog.showOpenDialog(getMain(), {
        title: '选择包含 .cube LUT 文件的文件夹（自动扫描并匹配对应 .NP3）',
        defaultPath: rememberedDirectory(settings.np3LutOutDir, true) || rememberedDirectory(settings.lastFilterDir),
        properties: ['openDirectory', 'multiSelections'],
      });
      if (pick.canceled || !pick.filePaths.length) return { canceled: true };
      targetDirs = pick.filePaths;
      settings.lastFilterDir = rememberedDirectory(targetDirs[0]);
      saveSettings();
    }
    return runDirectCubeImport(targetDirs, input || {});
  }, getMain);
}

module.exports = { registerLutIpc };
