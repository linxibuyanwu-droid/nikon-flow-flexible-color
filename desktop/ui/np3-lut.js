'use strict';
(() => {
  const q = sel => document.querySelector(sel);
  let lutStatus = null;
  let inspectedItems = [];
  let selectedPaths = new Set();
  let initialized = false;

  function formatBytesLocal(value) {
    const n = Number(value) || 0;
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GiB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MiB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
    return n + ' B';
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${s}s`;
  }

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }

  function statusClass(status) {
    if (status === 'ready') return 'is-green';
    if (status === 'risk' || status === 'curve_pending') return 'is-yellow';
    if (status === 'exists') return 'is-blue';
    return 'is-red';
  }

  function selectedSizes() {
    const out = [];
    if (q('#np3lut-size-65')?.checked) out.push(65);
    if (q('#np3lut-size-33')?.checked) out.push(33);
    return out.length ? out : [65];
  }

  function allowCurveEnabled() {
    return Boolean(q('#np3lut-allow-curve')?.checked);
  }

  function isItemSelectable(item, force, allowCurve) {
    if (!item) return false;
    return item.status === 'ready' ||
      item.status === 'risk' ||
      (force && item.status === 'exists') ||
      (allowCurve && item.status === 'curve_pending');
  }

  function selectedWorkerMode() {
    const val = q('#np3lut-total-workers')?.value || 'auto';
    return val === 'auto' ? 'auto' : Math.max(1, Math.min(12, Number(val) || 4));
  }

  function selectedParallelMode() {
    const val = q('#np3lut-parallel-presets')?.value || 'auto';
    return val === 'auto' ? 'auto' : Math.max(1, Math.min(10, Number(val) || 2));
  }

  function renderHardwareControls(env, preserveSelection = false) {
    const hw = env?.hardware;
    const workerSel = q('#np3lut-total-workers');
    const parallelSel = q('#np3lut-parallel-presets');
    const hint = q('#np3lut-hw-hint');
    if (workerSel) {
      const autoOpt = workerSel.querySelector('option[value="auto"]');
      if (autoOpt) {
        autoOpt.textContent = hw ? `自动推荐 (${hw.recommendedTotalWorkers} 路)` : '自动推荐';
      }
      if (!preserveSelection && !workerSel.dataset.userTouched) {
        if (env?.totalWorkersMode === 'manual' && env.totalWorkers) {
          workerSel.value = String(env.totalWorkers);
        } else if (env?.totalWorkersMode === 'auto') {
          workerSel.value = 'auto';
        }
      }
    }
    if (parallelSel) {
      const autoOpt = parallelSel.querySelector('option[value="auto"]');
      if (autoOpt) {
        autoOpt.textContent = hw ? `自动 (${hw.recommendedParallelPresets} 款)` : '自动';
      }
      if (!preserveSelection && !parallelSel.dataset.userTouched) {
        if (env?.parallelPresetsMode === 'manual' && env.parallelPresets) {
          parallelSel.value = String(env.parallelPresets);
        } else if (env?.parallelPresetsMode === 'auto') {
          parallelSel.value = 'auto';
        }
      }
    }
    if (hint && hw) {
      const chosenWorkers = selectedWorkerMode() === 'auto' ? hw.recommendedTotalWorkers : Number(selectedWorkerMode());
      const baseMsg = `本机 ${hw.logicalCores} 线程 · 空闲内存 ${hw.freeMemGiB}/${hw.totalMemGiB} GiB（单路预算 ~${hw.ramPerWorkerGiB} GiB）`;
      if (chosenWorkers > hw.ramCap) {
        hint.className = 'np3lut-warn-text';
        hint.textContent = `⚠ 所选 ${chosenWorkers} 路超过当前内存安全上限（建议 ≤ ${hw.ramCap} 路），仍按单全局池上限运行（不会按配方数倍增） · ${baseMsg}`;
      } else {
        hint.className = 'muted';
        hint.textContent = baseMsg;
      }
    }
  }

  function renderEnv(env) {
    if (!env || !q('#np3lut-env-badge')) return;
    const badge = q('#np3lut-env-badge');
    badge.textContent = env.ready ? '环境就绪' : '待完善配置';
    badge.className = 'badge ' + (env.ready ? 'np3lut-badge-ready' : 'np3lut-badge-warn');

    if (q('#np3lut-summary-text')) {
      const sdkMark = env.sdkReady ? 'SDK ✓' : 'SDK ✗';
      const pyMark = env.python?.ok ? 'Python ✓' : 'Python ✗';
      const baseText = `底图 ${env.sampleTotal || 0} 张 · 缓存 ${env.baseCached || 0} 张`;
      const concText = env.hardware ? ` · 推荐 ${env.hardware.recommendedTotalWorkers} 路/${env.hardware.recommendedParallelPresets} 款` : '';
      const freeText = typeof env.freeBytes === 'number' ? ` · 可用 ${formatBytesLocal(env.freeBytes)}` : '';
      q('#np3lut-summary-text').textContent = `${sdkMark} · ${pyMark} · ${baseText}${concText}${freeText}`;
    }

    if (q('#np3lut-sdk-state')) {
      q('#np3lut-sdk-state').textContent = env.sdkReady ? '已就绪（sdk-worker.exe）' : '未就绪（请先在日志与设置配置官方 SDK）';
    }
    if (q('#np3lut-py-state')) {
      q('#np3lut-py-state').textContent = env.python?.ok
        ? `Python ${env.python.python} · NumPy ${env.python.numpy} · Pillow ${env.python.pillow}`
        : `未就绪：${env.python?.error || '需安装 Python 3 + numpy + Pillow'}`;
    }
    if (q('#np3lut-sample-path')) {
      q('#np3lut-sample-path').textContent = env.sampleDir
        ? `${env.sampleDir}（检出 ${env.sampleTotal} 张 RAW，本轮使用 ${Math.min(env.sampleTotal, env.sampleCount)} 张）`
        : '尚未设置底图样本目录（请选择含 Z30 .NEF/.NRW 的目录，建议 ≥ 100 张）';
    }
    if (q('#np3lut-cache-path')) {
      q('#np3lut-cache-path').textContent = `${env.cacheDir}（已缓存基底底图 ${env.baseCached} 张）`;
    }
    if (q('#np3lut-out-path')) {
      const freeText = typeof env.freeBytes === 'number' ? ` · 可用空间 ${formatBytesLocal(env.freeBytes)}` : '';
      q('#np3lut-out-path').textContent = `${env.outDir}${freeText}`;
    }
    const allowCurveCb = q('#np3lut-allow-curve');
    if (allowCurveCb && typeof env.allowCurve === 'boolean' && !allowCurveCb.dataset.userTouched) {
      allowCurveCb.checked = env.allowCurve;
    }
    const autoCleanCb = q('#np3lut-auto-clean-cache');
    if (autoCleanCb && typeof env.autoCleanCache72h === 'boolean' && !autoCleanCb.dataset.userTouched) {
      autoCleanCb.checked = env.autoCleanCache72h;
    }
    renderHardwareControls(env);
    renderEstimate();
  }

  function estimateSecPerImageUi(totalWorkers) {
    const w = Math.max(1, Number(totalWorkers) || 4);
    if (w <= 6) return Math.min(20, 30 / w);
    return Math.max(3.5, 5.0 * (6 / (6 + (w - 6) * 0.35)));
  }

  function renderEstimate() {
    const env = lutStatus?.env;
    const target = q('#np3lut-estimate');
    if (!target || !env) return;
    const force = Boolean(q('#np3lut-force')?.checked);
    const allowCurve = allowCurveEnabled();
    const chosenCount = inspectedItems.filter(it => selectedPaths.has(it.path) && isItemSelectable(it, force, allowCurve)).length;
    const sampleCountVal = Math.max(5, Math.min(200, Number(q('#np3lut-sample-count')?.value) || env.sampleCount || 100));
    const effectiveSamples = env.sampleTotal > 0 ? Math.min(env.sampleTotal, sampleCountVal) : sampleCountVal;
    const hw = env.hardware;
    const wMode = selectedWorkerMode();
    const effectiveWorkers = wMode === 'auto' ? (hw?.recommendedTotalWorkers || env.totalWorkers || 4) : Number(wMode);
    const secPerImg = estimateSecPerImageUi(effectiveWorkers);
    const needBase = force ? effectiveSamples : Math.max(0, effectiveSamples - (env.baseCached || 0));
    const baseMin = Number(((needBase * secPerImg) / 60).toFixed(1));
    const perPresetMin = Number(((effectiveSamples * secPerImg) / 60 + 0.4).toFixed(1));
    if (!chosenCount) {
      target.textContent = env.ready
        ? `单款复用缓存约 ${perPresetMin} 分钟（${effectiveWorkers} 路 · N*=${effectiveSamples}）` + (baseMin > 0 ? `（首次补建基底约 +${baseMin} 分钟）` : '')
        : '请先补齐底图样本目录、官方 SDK 与 Python 环境';
      return;
    }
    const totalMin = Number((baseMin + chosenCount * perPresetMin).toFixed(1));
    target.textContent = `已选 ${chosenCount} 款 · 预计总耗时约 ${totalMin} 分钟（${effectiveWorkers} 路 · N*=${effectiveSamples}）`;
  }

  function filteredQueue() {
    const mode = q('#np3lut-filter-mode')?.value || 'all';
    const kw = (q('#np3lut-filter-search')?.value || '').trim().toLowerCase();
    return inspectedItems.filter(it => {
      if (mode === 'convertible' && it.status !== 'ready' && it.status !== 'risk') return false;
      if (mode === 'curve_pending' && it.status !== 'curve_pending') return false;
      if (mode === 'exists' && it.status !== 'exists') return false;
      if (kw) {
        const hay = [it.fileName, it.label, it.shortSha, it.reason].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function renderQueue() {
    const tbody = q('#np3lut-queue-body');
    const summary = q('#np3lut-queue-summary');
    const startBtn = q('#np3lut-start');
    if (!tbody || !summary) return;
    const force = Boolean(q('#np3lut-force')?.checked);
    const allowCurve = allowCurveEnabled();

    const counts = { ready: 0, risk: 0, curve_pending: 0, exists: 0, unsupported: 0 };
    for (const it of inspectedItems) counts[it.status] = (counts[it.status] || 0) + 1;
    const visible = filteredQueue();
    summary.textContent = inspectedItems.length
      ? `共 ${inspectedItems.length} 项（当前显示 ${visible.length}）· 可转换 ${counts.ready} · 风险 ${counts.risk} · 曲线待验证 ${counts.curve_pending} · 已生成 ${counts.exists}`
      : '尚未导入 .NP3 文件，可载入滤镜库 .NP3 或拖入文件';

    const navBadge = q('#np3lut-nav-badge');
    if (navBadge) {
      const running = Boolean(lutStatus?.running);
      navBadge.hidden = !running && !inspectedItems.length;
      navBadge.textContent = running ? `${lutStatus?.job?.overallPercent || 0}%` : String(inspectedItems.length);
    }

    if (!visible.length) {
      const tr = el('tr');
      const td = el('td', inspectedItems.length ? '当前筛选/搜索条件下无匹配项。' : '暂无待检测文件，点击“载入滤镜库 .NP3”或拖入 .NP3 文件。', 'muted np3lut-empty-cell');
      td.colSpan = 5;
      tr.append(td);
      tbody.replaceChildren(tr);
      if (startBtn) startBtn.disabled = true;
      renderEstimate();
      return;
    }

    const rows = visible.map(item => {
      const tr = el('tr');
      const checkTd = el('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      const selectable = isItemSelectable(item, force, allowCurve);
      cb.disabled = !selectable || Boolean(lutStatus?.running);
      cb.checked = selectable && selectedPaths.has(item.path);
      cb.onchange = () => {
        if (cb.checked) selectedPaths.add(item.path);
        else selectedPaths.delete(item.path);
        updateStartState();
      };
      checkTd.append(cb);

      const nameTd = el('td');
      nameTd.append(el('div', item.fileName, 'np3lut-file-name'));
      const metaParts = [];
      if (item.bytes) metaParts.push(formatBytesLocal(item.bytes));
      if (item.shortSha) metaParts.push('SHA ' + item.shortSha);
      if (item.schema) metaParts.push('Schema ' + item.schema);
      nameTd.append(el('small', metaParts.join(' · '), 'muted'));

      const stateTd = el('td');
      stateTd.append(el('span', item.badge || item.status, 'np3lut-pill ' + statusClass(item.status)));

      const paramTd = el('td');
      if (item.status !== 'unsupported') {
        paramTd.textContent = `锐度 ${item.sharpness ?? '-'} / 清晰度 ${item.clarity ?? '-'} / 反差 ${item.contrast ?? '-'}`;
      } else {
        paramTd.textContent = '—';
      }

      const reasonTd = el('td', item.reason || '', 'np3lut-reason-cell');
      tr.append(checkTd, nameTd, stateTd, paramTd, reasonTd);
      return tr;
    });
    tbody.replaceChildren(...rows);
    updateStartState();
  }

  function updateStartState() {
    const startBtn = q('#np3lut-start');
    const cancelBtn = q('#np3lut-cancel');
    const running = Boolean(lutStatus?.running);
    const force = Boolean(q('#np3lut-force')?.checked);
    const allowCurve = allowCurveEnabled();
    const runnableCount = inspectedItems.filter(it => selectedPaths.has(it.path) && isItemSelectable(it, force, allowCurve)).length;
    if (startBtn) {
      startBtn.disabled = running || !lutStatus?.env?.ready || runnableCount === 0;
      startBtn.textContent = running ? '正在生成 .cube…' : (runnableCount ? `开始生成 .cube (${runnableCount} 款)` : '开始生成 .cube');
    }
    if (cancelBtn) cancelBtn.disabled = !running;
    renderEstimate();
  }

  function stageLabel(status) {
    const map = {
      queued: '排队中',
      rendering: '渲染中',
      fit_queued: '待拟合',
      fitting: '拟合中',
      done: '已完成',
      failed: '失败',
      cancelled: '已取消',
    };
    return map[status] || status;
  }

  function renderPresetJobs(job, running) {
    const host = q('#np3lut-preset-jobs');
    if (!host) return;
    const list = Array.isArray(job?.presetJobs) ? job.presetJobs : [];
    if (!list.length) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    host.hidden = false;
    const active = list.filter(pj => ['rendering', 'fitting', 'fit_queued'].includes(pj.status));
    const display = active.length ? active : list.slice(0, 6);
    const nodes = display.map(pj => {
      const card = el('div', null, 'np3lut-preset-job');
      const head = el('div', null, 'np3lut-preset-job-head');
      const name = el('span', pj.fileName || '', 'np3lut-preset-job-name');
      name.title = pj.fileName || '';
      const pct = Math.max(0, Math.min(100, Number(pj.percent) || 0));
      head.append(name, el('span', `${stageLabel(pj.status)} ${pct}%`, 'np3lut-pill ' + (pj.status === 'done' ? 'is-green' : pj.status === 'failed' ? 'is-red' : 'is-blue')));
      const track = el('div', null, 'progress-track');
      const fill = el('div', null, 'progress-fill' + (running && ['rendering', 'fitting'].includes(pj.status) ? ' running' : ''));
      fill.style.width = `${pct}%`;
      track.append(fill);
      const eta = running && pj.etaSeconds > 0 ? ` · 剩 ${formatDuration(pj.etaSeconds)}` : '';
      const detail = el('div', (pj.detail || '') + eta, 'np3lut-preset-job-detail');
      detail.title = pj.detail || '';
      card.append(head, track, detail);
      return card;
    });
    host.replaceChildren(...nodes);
  }

  function renderProgress(job, running) {
    const card = q('#np3lut-progress-card');
    if (!card) return;
    if (!job) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const pct = Math.max(0, Math.min(100, Number(job.overallPercent) || 0));
    if (q('#np3lut-progress-title')) {
      const map = { running: `正在生成（${(job.currentIndex || 0) + 1}/${job.total}）：${job.currentName || ''}`, done: '生成任务已完成', cancelled: '任务已取消（已完成缓存保留，可续跑）', failed: '任务执行失败' };
      q('#np3lut-progress-title').textContent = map[job.status] || job.status;
    }
    if (q('#np3lut-progress-pct')) q('#np3lut-progress-pct').textContent = `${pct}%`;
    if (q('#np3lut-progress-bar')) {
      q('#np3lut-progress-bar').style.width = `${pct}%`;
      q('#np3lut-progress-bar').classList.toggle('running', Boolean(running));
    }
    if (q('#np3lut-progress-detail')) q('#np3lut-progress-detail').textContent = job.detail || '';
    if (q('#np3lut-progress-time')) {
      const eta = running && job.etaSeconds > 0 ? ` · 预计剩余 ${formatDuration(job.etaSeconds)}` : '';
      q('#np3lut-progress-time').textContent = `已用 ${formatDuration(job.elapsedSeconds || 0)}${eta}`;
    }
    renderPresetJobs(job, running);
    const lowResBox = q('#np3lut-lowres-notice');
    if (lowResBox) {
      const pending = Array.isArray(job?.pendingLowRes) ? job.pendingLowRes : [];
      if (!running && pending.length > 0) {
        lowResBox.hidden = false;
        const text = el('span', `检测提醒：本批共 ${pending.length} 款仅生成 33³ 轻量版（未生成 65³ 高精版），默认已拒绝导入「即刻」显影工作台。是否仍要临时导入这 ${pending.length} 款 33³？ `);
        const rejectBtn = el('button', '保持拒绝（默认）');
        rejectBtn.type = 'button';
        rejectBtn.onclick = async () => {
          const next = await window.flow.np3LutDismissLowRes();
          applyStatus(next);
          window.toast?.('已保持拒绝，33³ 轻量版未导入「即刻」');
        };
        const acceptBtn = el('button', `仍然导入 ${pending.length} 款 33³`);
        acceptBtn.type = 'button';
        acceptBtn.onclick = async () => {
          const res = await window.flow.np3LutConfirmLowRes(pending.map(x => x.np3Sha256));
          applyStatus(res.snapshot);
          window.toast?.(`已确认导入 ${res.imported} 款 33³ 至「即刻」显影工作台`);
        };
        lowResBox.replaceChildren(text, rejectBtn, acceptBtn);
      } else {
        lowResBox.hidden = true;
        lowResBox.replaceChildren();
      }
    }
    const errBox = q('#np3lut-progress-errors');
    if (errBox) {
      if (Array.isArray(job.errors) && job.errors.length) {
        errBox.hidden = false;
        errBox.textContent = job.errors.map(e => `${e.fileName}: ${e.error}`).join('；');
      } else {
        errBox.hidden = true;
        errBox.textContent = '';
      }
    }
  }

  function dirnameSafe(filePath) {
    if (!filePath || typeof filePath !== 'string') return '';
    const idx = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
    return idx > 0 ? filePath.slice(0, idx) : '';
  }

  async function runExportPack(payload) {
    try {
      const size = Number(payload?.size) === 65 ? 65 : 33;
      const res = await window.flow.sdkLutExportPack({ ...payload, size });
      if (!res || res.canceled) return;
      window.toast?.(`已导出 ${res.count} 款同源 LUT 备份 (${res.size}³ · ${formatBytesLocal(res.bytes)})：${res.outputPath}`);
    } catch (err) {
      window.toast?.(err.message || String(err));
    }
  }

  async function runImportPack(kind) {
    try {
      const res = await window.flow.sdkLutImportPack({ kind });
      if (!res || res.canceled) return;
      const summary = kind === 'cube'
        ? `已手动绑定导入 ${res.entry?.np3Name || '.cube'} (${res.entry?.size || ''}³) 至「即刻」同源 LUT`
        : `同源 LUT 导入完成：新增 ${res.installed} · 覆盖 ${res.replaced} · 跳过 ${res.skipped}`;
      window.toast?.(summary + (res.errors?.length ? `（${res.errors[0]}）` : ''));
      refreshStatus();
    } catch (err) {
      window.toast?.(err.message || String(err));
    }
  }

  function renderHistory(history) {
    const host = q('#np3lut-results');
    const count = q('#np3lut-result-count');
    if (!host) return;
    const rows = Array.isArray(history) ? history : [];
    if (count) count.textContent = `${rows.length} 条记录`;
    if (!rows.length) {
      host.replaceChildren(el('p', '暂无已生成的 .cube 结果。同批转换的多个文件将自动保存在同一批次文件夹内，并严格沿用原 .NP3 文件名。', 'muted'));
      return;
    }
    const groups = [];
    const groupMap = new Map();
    for (const rec of rows) {
      const firstOut = rec.outputs?.[0]?.path || '';
      const dir = rec.batchDir || dirnameSafe(firstOut) || '默认输出目录';
      const key = `${rec.batchId || dir}::${dir.toLowerCase()}`;
      let g = groupMap.get(key);
      if (!g) {
        g = { key, batchDir: dir, items: [] };
        groupMap.set(key, g);
        groups.push(g);
      }
      g.items.push(rec);
    }

    const nodes = groups.map(group => {
      const wrap = el('div', null, 'np3lut-batch-group');
      const gHead = el('div', null, 'np3lut-batch-head');
      const gMeta = el('div', null, 'np3lut-batch-meta');
      gMeta.append(
        el('span', `批次文件夹 · ${group.items.length} 款`, 'badge'),
        el('code', group.batchDir, 'np3lut-output-path')
      );
      const openBatchBtn = el('button', '打开本批文件夹');
      openBatchBtn.type = 'button';
      openBatchBtn.onclick = () => window.flow.np3LutOpenDir('dir', group.batchDir).catch(err => window.toast?.(err.message));
      gHead.append(gMeta, openBatchBtn);
      wrap.append(gHead);

      for (const rec of group.items) {
        const item = el('div', null, 'np3lut-result-row');
        const info = el('div', null, 'np3lut-result-info');
        const head = el('div', null, 'np3lut-result-head');
        head.append(
          el('b', rec.fileName),
          el('span', 'SHA ' + (rec.shortSha || ''), 'badge'),
          el('span', rec.status === 'risk_done' ? '已生成 · 含风险提示' : (rec.hasUdc || rec.status === 'curve_done' ? '已生成 · 实验曲线' : '已生成'), 'np3lut-pill ' + ((rec.status === 'risk_done' || rec.hasUdc || rec.status === 'curve_done') ? 'is-yellow' : 'is-green'))
        );
        if (rec.hasUdc || rec.udcMode === 'y601-add') {
          head.append(el('span', '含曲线 · Rec.601 Y（NX 04 样组 ΔE=0.51）', 'np3lut-pill is-yellow'));
        }
        if (rec.registeredToInstant) head.append(el('span', '已自动接入即刻', 'np3lut-pill is-teal'));
        else if (rec.registerError) head.append(el('span', `未接入即刻：${rec.registerError}`, 'np3lut-pill is-yellow'));
        if (rec.elapsedSeconds) head.append(el('small', `耗时 ${formatDuration(rec.elapsedSeconds)}`, 'muted'));
        info.append(head);
        if (rec.riskNote) info.append(el('small', rec.riskNote, 'np3lut-warn-text'));

        const outList = el('div', null, 'np3lut-output-list');
        for (const out of rec.outputs || []) {
          const line = el('div', null, 'np3lut-output-line');
          const meta = el('div', null, 'np3lut-output-meta');
          meta.append(el('span', `${out.size}³ · ${formatBytesLocal(out.bytes)}`, 'badge'));
          const baseName = String(out.path || '').split(/[/\\]/).pop() || out.path;
          const pathCode = el('code', baseName, 'np3lut-output-path');
          pathCode.title = out.path;
          meta.append(pathCode);

          const acts = el('div', null, 'actions np3lut-output-actions');
          const revealBtn = el('button', '打开文件所在位置');
          revealBtn.type = 'button';
          revealBtn.onclick = () => window.flow.np3LutReveal(out.path).catch(err => window.toast?.(err.message));
          const copyBtn = el('button', '复制路径');
          copyBtn.type = 'button';
          copyBtn.onclick = () => navigator.clipboard.writeText(out.path).then(() => window.toast?.('已复制 .cube 路径')).catch(() => window.toast?.('复制失败'));
          const addBtn = el('button', '加入我的滤镜库', 'primary');
          addBtn.type = 'button';
          addBtn.onclick = async () => {
            try {
              await window.flow.np3LutAddToLibrary(out.path);
              window.toast?.(`已将 ${out.size}³ .cube 加入我的滤镜库`);
            } catch (err) {
              window.toast?.(err.message || String(err));
            }
          };
          acts.append(revealBtn, copyBtn, addBtn);
          line.append(meta, acts);
          outList.append(line);
        }
        info.append(outList);
        item.append(info);
        wrap.append(item);
      }
      return wrap;
    });
    host.replaceChildren(...nodes);
  }

  function applyStatus(next) {
    lutStatus = next;
    renderEnv(next?.env);
    renderProgress(next?.job, next?.running);
    renderHistory(next?.history);
    renderQueue();
  }

  function mergeInspected(newItems) {
    if (!Array.isArray(newItems) || !newItems.length) return;
    const byKey = new Map(inspectedItems.map(it => [it.sha256 || it.path.toLowerCase(), it]));
    for (const item of newItems) {
      const key = item.sha256 || item.path.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, item);
        if (item.defaultSelected) selectedPaths.add(item.path);
      }
    }
    inspectedItems = [...byKey.values()];
    renderQueue();
  }

  async function refreshStatus() {
    if (!window.flow?.np3LutStatus) return;
    try {
      applyStatus(await window.flow.np3LutStatus());
    } catch (err) {
      window.toast?.(err.message || String(err));
    }
  }

  async function handleDroppedFiles(fileList) {
    const paths = Array.from(fileList || []).map(f => window.flow.getPathForFile ? window.flow.getPathForFile(f) : f.path).filter(Boolean);
    if (!paths.length) {
      // Fallback: inspect via dedicated preload helper when available
      if (window.flow?.np3LutInspectFiles) {
        try {
          const items = await window.flow.np3LutInspectFiles(fileList, { sizes: selectedSizes() });
          mergeInspected(items);
        } catch (err) {
          window.toast?.(err.message || String(err));
        }
      }
      return;
    }
    try {
      const items = await window.flow.np3LutInspect(paths, { sizes: selectedSizes() });
      mergeInspected(items);
    } catch (err) {
      window.toast?.(err.message || String(err));
    }
  }

  function bindOnce() {
    if (initialized || !q('#np3lut-dropzone') || !window.flow?.np3LutStatus) return;
    initialized = true;

    q('#np3lut-load-library')?.addEventListener('click', async () => {
      try {
        const items = await window.flow.np3LutLoadLibrary({ sizes: selectedSizes() });
        mergeInspected(items);
        if (!items?.length) window.toast?.('当前滤镜库中暂无可读取的 .NP3 文件');
        else window.toast?.(`已载入本地滤镜库 ${items.length} 款 .NP3`);
      } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-filter-mode')?.addEventListener('change', () => renderQueue());
    q('#np3lut-filter-search')?.addEventListener('input', () => renderQueue());
    q('#np3lut-pick-files')?.addEventListener('click', async () => {
      try {
        const items = await window.flow.np3LutPickFiles({ sizes: selectedSizes() });
        mergeInspected(items);
      } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-pick-folder')?.addEventListener('click', async () => {
      try {
        const items = await window.flow.np3LutPickFolder({ sizes: selectedSizes() });
        mergeInspected(items);
      } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-pick-sample')?.addEventListener('click', async () => {
      try { applyStatus(await window.flow.np3LutPickDir('sample')); } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-pick-cache')?.addEventListener('click', async () => {
      try { applyStatus(await window.flow.np3LutPickDir('cache')); } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-auto-clean-cache')?.addEventListener('change', async e => {
      e.target.dataset.userTouched = '1';
      const checked = Boolean(e.target.checked);
      if (lutStatus?.env) lutStatus.env.autoCleanCache72h = checked;
      await window.flow.setSettings?.({ np3LutAutoCleanCache72h: checked }).catch(() => {});
      window.toast?.(checked ? '已开启过期中间缓存与孤儿临时文件自动清理（绝不删 .cube / .np3 / 在册 LUT）' : '已关闭过期中间缓存自动清理');
    });
    q('#np3lut-clean-cache-now')?.addEventListener('click', async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await window.flow.np3LutCleanCache?.();
        if (res?.skippedBusy) {
          window.toast?.('当前转换进行中，已跳过清理以保护任务');
        } else if (res) {
          window.toast?.(`已清理 ${res.deletedFiles || 0} 个过期缓存文件，释放 ${formatBytesLocal(res.freedBytes || 0)}`);
        }
        await refreshStatus();
      } catch (err) {
        window.toast?.(err.message || String(err));
      } finally {
        btn.disabled = false;
      }
    });
    q('#np3lut-pick-out')?.addEventListener('click', async () => {
      try { applyStatus(await window.flow.np3LutPickDir('out')); } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-open-out')?.addEventListener('click', () => {
      window.flow.np3LutOpenDir('out').catch(err => window.toast?.(err.message || String(err)));
    });
    q('#np3lut-refresh-env')?.addEventListener('click', async () => {
      try { applyStatus(await window.flow.np3LutStatus({ reprobe: true })); } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-clear-queue')?.addEventListener('click', () => {
      inspectedItems = [];
      selectedPaths.clear();
      renderQueue();
    });
    q('#np3lut-select-all')?.addEventListener('click', () => {
      const force = Boolean(q('#np3lut-force')?.checked);
      const allowCurve = allowCurveEnabled();
      let curveIncluded = 0;
      for (const it of inspectedItems) {
        if (isItemSelectable(it, force, allowCurve)) {
          selectedPaths.add(it.path);
          if (it.status === 'curve_pending') curveIncluded++;
        }
      }
      if (curveIncluded > 0) window.toast?.(`已含入 ${curveIncluded} 款实验性含曲线配方（Rec.601 Y · NX 04 ΔE=0.51）`);
      renderQueue();
    });
    q('#np3lut-force')?.addEventListener('change', () => renderQueue());
    q('#np3lut-allow-curve')?.addEventListener('change', async e => {
      e.target.dataset.userTouched = '1';
      const checked = Boolean(e.target.checked);
      await window.flow.setSettings?.({ np3LutAllowCurve: checked }).catch(() => {});
      if (!checked) {
        for (const it of inspectedItems) {
          if (it.status === 'curve_pending') selectedPaths.delete(it.path);
        }
      }
      renderQueue();
    });
    q('#np3lut-total-workers')?.addEventListener('change', async e => {
      e.target.dataset.userTouched = '1';
      const val = selectedWorkerMode();
      if (lutStatus?.env) {
        lutStatus.env.totalWorkersMode = val === 'auto' ? 'auto' : 'manual';
        lutStatus.env.totalWorkers = val === 'auto' ? lutStatus.env.hardware?.recommendedTotalWorkers : val;
      }
      renderHardwareControls(lutStatus?.env, true);
      renderEstimate();
      await window.flow.setSettings?.({ np3LutTotalWorkers: val }).catch(() => {});
    });
    q('#np3lut-parallel-presets')?.addEventListener('change', async e => {
      e.target.dataset.userTouched = '1';
      const val = selectedParallelMode();
      if (lutStatus?.env) {
        lutStatus.env.parallelPresetsMode = val === 'auto' ? 'auto' : 'manual';
        lutStatus.env.parallelPresets = val === 'auto' ? lutStatus.env.hardware?.recommendedParallelPresets : val;
      }
      renderHardwareControls(lutStatus?.env, true);
      renderEstimate();
      await window.flow.setSettings?.({ np3LutParallelPresets: val }).catch(() => {});
    });
    q('#np3lut-sample-count')?.addEventListener('input', () => renderEstimate());
    q('#np3lut-sample-count')?.addEventListener('change', () => renderEstimate());
    q('#np3lut-size-65')?.addEventListener('change', async () => {
      if (!q('#np3lut-size-65').checked && !q('#np3lut-size-33').checked) q('#np3lut-size-65').checked = true;
      await window.flow.setSettings?.({ np3LutSizes: selectedSizes() }).catch(() => {});
      if (inspectedItems.length) {
        const refreshed = await window.flow.np3LutInspect(inspectedItems.map(x => x.path), { sizes: selectedSizes() }).catch(() => null);
        if (refreshed) { inspectedItems = refreshed; renderQueue(); }
      }
    });
    q('#np3lut-size-33')?.addEventListener('change', async () => {
      if (!q('#np3lut-size-65').checked && !q('#np3lut-size-33').checked) q('#np3lut-size-65').checked = true;
      await window.flow.setSettings?.({ np3LutSizes: selectedSizes() }).catch(() => {});
      if (inspectedItems.length) {
        const refreshed = await window.flow.np3LutInspect(inspectedItems.map(x => x.path), { sizes: selectedSizes() }).catch(() => null);
        if (refreshed) { inspectedItems = refreshed; renderQueue(); }
      }
    });
    q('#np3lut-start')?.addEventListener('click', async () => {
      const force = Boolean(q('#np3lut-force')?.checked);
      const allowCurve = allowCurveEnabled();
      const chosen = inspectedItems.filter(it => selectedPaths.has(it.path) && isItemSelectable(it, force, allowCurve));
      if (!chosen.length) { window.toast?.('请先勾选至少一款可转换的 .NP3 文件'); return; }
      try {
        const next = await window.flow.np3LutStart({
          items: chosen.map(it => it.path),
          sizes: selectedSizes(),
          sampleCount: Math.max(5, Math.min(200, Number(q('#np3lut-sample-count')?.value) || 100)),
          resume: Boolean(q('#np3lut-resume')?.checked),
          force,
          allowCurve,
          totalWorkers: selectedWorkerMode(),
          parallelPresets: selectedParallelMode(),
          autoImportInstant: q('#np3lut-auto-import-instant') ? Boolean(q('#np3lut-auto-import-instant').checked) : true,
          autoExportPhonePack: false,
        });
        applyStatus(next);
      } catch (err) {
        window.toast?.(err.message || String(err));
      }
    });
    q('#np3lut-cancel')?.addEventListener('click', async () => {
      try { await window.flow.np3LutCancel(); } catch (err) { window.toast?.(err.message || String(err)); }
    });
    q('#np3lut-go-btn')?.addEventListener('click', () => {
      document.querySelector('[data-nav="np3lut"]')?.click();
    });
    q('#sdklut-import-pack')?.addEventListener('click', () => runImportPack('pack'));
    q('#sdklut-import-cube')?.addEventListener('click', () => runImportPack('cube'));
    q('#sdklut-export-all')?.addEventListener('click', () => runExportPack({ mode: 'all' }));

    const dz = q('#np3lut-dropzone');
    dz.addEventListener('dragover', event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      dz.classList.add('drag');
    });
    dz.addEventListener('dragleave', event => {
      if (!dz.contains(event.relatedTarget)) dz.classList.remove('drag');
    });
    dz.addEventListener('drop', event => {
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      event.stopPropagation();
      dz.classList.remove('drag');
      handleDroppedFiles(event.dataTransfer.files);
    });
    dz.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        q('#np3lut-pick-files')?.click();
      }
    });

    window.flow.onNp3LutUpdate?.(snapshot => applyStatus(snapshot));
    refreshStatus();
  }

  window.np3LutUi = {
    onEnter: () => { bindOnce(); refreshStatus(); },
    handleDrop: fileList => { bindOnce(); handleDroppedFiles(fileList); },
  };
  document.addEventListener('DOMContentLoaded', bindOnce);
  if (document.readyState !== 'loading') bindOnce();
})();
