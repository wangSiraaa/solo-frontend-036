// 纸厂配方离线试验交接台 · 前端主控（原生 ES Module，零依赖）
import {
  LINES, BATCH_COUNT, ITEMS_PER_BATCH, PENDING_BUDGET_BYTES, FRONTEND_PROGRAM_BUDGET,
  LEGACY_DEF, SAME_TITLE, findItem, fnv1aHex, buildEnvelope, pad2,
} from './recipe-data.js';
import { deskStorage } from './storage.js';
import { downloadManager } from './downloader.js';
import { sha256Hex } from './hash.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const KiB = 1024;
const MiB = 1024 * 1024;
function formatBytes(n) {
  if (n == null || Number.isNaN(n)) return '—';
  if (n >= MiB) return `${(n / MiB).toFixed(2)} MiB`;
  if (n >= KiB) return `${(n / KiB).toFixed(1)} KiB`;
  return `${Math.round(n)} B`;
}
function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const state = {
  mode: 'unknown', // 'api' | 'static'
  catalog: null,
  selectedLine: 'L1',
  selectedTableId: 'PZ-TP-2612-L1',
  archive: [],
  session: new Map(), // tableId -> {state, detail?}
  logCount: 0,
};

// ---------------- 日志 ----------------
function log(type, message, cls = '') {
  const panel = $('#logPanel');
  const line = document.createElement('div');
  line.className = `log-line ev-${type} ${cls}`;
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0');
  line.innerHTML = `<span class="lt">${t}</span> ${escapeHtml(message)}`;
  panel.appendChild(line);
  while (panel.children.length > 220) panel.removeChild(panel.firstChild);
  panel.scrollTop = panel.scrollHeight;
  state.logCount += 1;
}

function notice(el, kind, html) {
  el.className = `notice ${kind}`;
  el.innerHTML = html;
  el.style.display = '';
}
function clearNotice(el) { el.style.display = 'none'; el.innerHTML = ''; }

// ---------------- 数据加载 / 种子旧表 ----------------
async function loadCatalog() {
  try {
    const r = await fetch('/api/catalog', { signal: AbortSignal.timeout(2500), cache: 'no-store' });
    if (r.ok) {
      state.mode = 'api';
      state.catalog = await r.json();
      return;
    }
  } catch { /* 落到静态目录 */ }
  const r2 = await fetch('/catalog.json', { cache: 'no-store' });
  if (!r2.ok) throw new Error('目录与静态 catalog.json 均不可用');
  state.mode = 'static';
  state.catalog = await r2.json();
}

async function seedLegacy(force = false) {
  const existing = await deskStorage.getTable(LEGACY_DEF.id);
  if (existing && !force) return existing;
  const env = buildEnvelope(LEGACY_DEF);
  const text = JSON.stringify(env);
  const bytes = new TextEncoder().encode(text);
  const sha = await sha256Hex(bytes);
  const record = {
    id: LEGACY_DEF.id,
    tableId: LEGACY_DEF.id,
    title: env.title,
    lineId: env.lineId,
    lineName: env.lineName,
    revision: env.revision,
    kind: 'legacy',
    role: LEGACY_DEF.role,
    issuedAt: LEGACY_DEF.issuedAt,
    completedAt: new Date().toISOString(),
    completedEpoch: Date.now(),
    trigger: 'seed',
    operator: '系统预置',
    source: 'seed',
    sha256: sha,
    bytes: bytes.length,
    storedBytes: bytes.length,
    durationMs: 0,
    env,
  };
  await deskStorage.putTable(record);
  return record;
}

async function refreshArchive() {
  state.archive = await deskStorage.listTables();
  state.archive.sort((a, b) => (b.completedEpoch || 0) - (a.completedEpoch || 0));
  renderArchive();
  renderVerifyOptions();
  renderCatalogStatuses();
  renderDetail();
  return state.archive;
}

async function refreshPending() {
  const report = await downloadManager.refreshPending();
  renderPending(report);
  renderObsPending(report);
  return report;
}

// ---------------- 渲染：产线标签 ----------------
function renderLineTabs() {
  const wrap = $('#lineTabs');
  const tabs = [{ id: 'ALL', name: '全部', short: '总览' }, ...LINES];
  wrap.innerHTML = tabs.map((l) => {
    const active = state.selectedLine === l.id ? 'active' : '';
    const n = state.catalog ? state.catalog.tables.filter((t) => l.id === 'ALL' || t.lineId === l.id).length : 0;
    return `<button class="line-tab ${active}" role="tab" aria-selected="${state.selectedLine === l.id}" data-line="${l.id}" data-testid="line-tab-${l.id}">
      <b>${escapeHtml(l.name)}</b><small>${escapeHtml(l.short || '')}</small><span class="count">${n} 表</span>
    </button>`;
  }).join('');
  wrap.querySelectorAll('.line-tab').forEach((btn) => {
    btn.addEventListener('click', () => selectLine(btn.dataset.line));
  });
}

// ---------------- 渲染：目录 ----------------
function kindBadge(t) {
  if (t.kind === 'correction') return `<span class="badge corr">更正再发 v${t.revision}</span>`;
  if (t.kind === 'legacy') return `<span class="badge legacy">完整旧表</span>`;
  if (t.title === SAME_TITLE) return `<span class="badge name">同名表</span>`;
  return `<span class="badge rev">v${t.revision}</span>`;
}

function tableStatusInfo(id) {
  const archived = state.archive.find((a) => a.id === id || a.tableId === id);
  if (archived) return ['st-complete', archived.source === 'seed' ? '本机已收齐·旧表' : '已收齐·已校验'];
  const job = downloadManager.jobOfTable(id);
  if (job) {
    const pct = job.total ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0;
    const map = { downloading: ['st-downloading', `下载中 ${pct}%`], retrying: ['st-retrying', `重试 ${job.attempts}/3`], queued: ['st-queued', '排队中'] };
    return map[job.state] || ['st-downloading', '下载中'];
  }
  const sess = state.session.get(id);
  if (sess) {
    if (sess.state === 'aborted') return ['st-aborted', `下载中断·残件未入库`];
    if (sess.state === 'failed-strikes') return ['st-failed', '三次失败·待清理'];
    if (sess.state === 'invalid') return ['st-invalid', '残件校验失败'];
    if (sess.state === 'complete') return ['st-complete', '已收齐·已校验'];
  }
  return ['st-queued', '未获取'];
}

function renderCatalog() {
  const list = $('#catalogList');
  const tables = state.catalog.tables.filter((t) => state.selectedLine === 'ALL' || t.lineId === state.selectedLine);
  list.innerHTML = tables.map((t) => {
    const [cls, text] = tableStatusInfo(t.id);
    const selected = t.id === state.selectedTableId ? 'selected' : '';
    return `<button class="cat-item ${selected}" data-table="${escapeHtml(t.id)}" data-testid="cat-item-${escapeHtml(t.id)}">
      <div class="t">${escapeHtml(t.title)} ${kindBadge(t)}</div>
      <div class="meta">${escapeHtml(t.id)} · ${escapeHtml(t.lineName)} · rev${t.revision}</div>
      <div class="row2">
        <span class="meta">${t.batchCount} 批 × ${t.itemsPerBatch} 项 · ${formatBytes(t.bytes)}</span>
        <span class="cat-status badge ${cls}" data-cat-status="${escapeHtml(t.id)}">${escapeHtml(text)}</span>
      </div>
    </button>`;
  }).join('');
  list.querySelectorAll('.cat-item').forEach((btn) => {
    btn.addEventListener('click', () => selectTable(btn.dataset.table));
  });
  $('#catalogMeta').textContent = `${tables.length} 份概要 · 不含读数体`;
}

function renderCatalogStatuses() {
  for (const t of state.catalog?.tables || []) {
    const el = document.querySelector(`[data-cat-status="${CSS.escape(t.id)}"]`);
    if (!el) continue;
    const [cls, text] = tableStatusInfo(t.id);
    el.className = `cat-status badge ${cls}`;
    el.textContent = text;
  }
}

// ---------------- 渲染：详情 ----------------
function renderDetail() {
  const t = state.catalog?.tables.find((x) => x.id === state.selectedTableId);
  if (!t) { $('#detailTitle').textContent = '请选择目录中的配方表'; return; }
  $('#detailTitle').textContent = t.title;
  $('#detailId').textContent = `${t.id} ｜ ${t.role} ｜ 发放 ${formatTime(t.issuedAt)} ｜ ${t.issuedBy}`;
  $('#detailBadges').innerHTML = `${kindBadge(t)}<span class="badge rev">${escapeHtml(t.lineName)}</span>
    ${t.correctedCount ? `<span class="badge corr">更正 ${t.correctedCount} 项编号读数</span>` : ''}`;
  $('#detailGrid').innerHTML = [
    ['表号', t.id],
    ['产线', `${t.lineName}（${t.lineId}）`],
    ['版本', `revision ${t.revision}${t.corrects ? `，更正自 ${t.corrects}` : ''}`],
    ['练习规模', `${t.batchCount} 批 × ${t.itemsPerBatch} 项 = ${t.totalItems} 项`],
    ['概要字节', `${t.bytes} B（${formatBytes(t.bytes)}）`],
    ['SHA-256', t.sha256 ? `<span class="mono" title="${t.sha256}">${t.sha256.slice(0, 20)}…</span>` : '（流式响应头/档案校验）'],
    ['读取口径', state.mode === 'api' ? 'Node 流式接口（默认 200 KiB/s 限速）' : '静态 JSON 直取（可由 CDP 限速）'],
  ].map(([k, v]) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('');
  updateDetailStatus();
  updateActionButtons();
}

function updateDetailStatus() {
  const t = state.catalog?.tables.find((x) => x.id === state.selectedTableId);
  if (!t) return;
  const badge = $('#detailStateBadge');
  const [cls, text] = tableStatusInfo(t.id);
  badge.className = `badge ${cls}`;
  badge.textContent = text;
  const job = downloadManager.jobOfTable(t.id);
  const fill = $('#progressFill');
  const bar = $('#progressBar');
  if (job) {
    const pct = job.total ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0;
    fill.style.width = `${pct}%`;
    fill.className = 'progress-fill';
    bar.setAttribute('aria-valuenow', String(pct));
    $('#progressBytes').textContent = `${job.received} / ${job.total || '?'} B`;
    $('#progressRate').textContent = `${formatBytes(job.rateBps)}/s`;
    $('#progressPct').textContent = `${pct}%（第 ${job.attempts}/3 次尝试）`;
  } else {
    const sess = state.session.get(t.id);
    const archived = state.archive.find((a) => a.id === t.id);
    if (archived) {
      fill.style.width = '100%'; fill.className = 'progress-fill';
      bar.setAttribute('aria-valuenow', '100');
      $('#progressBytes').textContent = `${archived.bytes} B 已入库`;
      $('#progressRate').textContent = '—';
      $('#progressPct').textContent = '100%';
    } else if (sess?.state === 'aborted') {
      fill.style.width = `${sess.pct ?? 0}%`; fill.className = 'progress-fill abort';
      $('#progressBytes').textContent = `${sess.readBytes ?? 0} / ${t.bytes} B（中止）`;
      $('#progressRate').textContent = '已停止';
      $('#progressPct').textContent = `${sess.pct ?? 0}%`;
    } else if (sess?.state === 'failed-strikes' || sess?.state === 'invalid') {
      fill.style.width = `${sess.pct ?? 0}%`; fill.className = 'progress-fill fail';
      $('#progressBytes').textContent = `${sess.readBytes ?? 0} / ${t.bytes} B`;
      $('#progressRate').textContent = sess.state === 'invalid' ? '校验失败' : '三次失败';
      $('#progressPct').textContent = '未收齐';
    } else {
      fill.style.width = '0%'; fill.className = 'progress-fill';
      bar.setAttribute('aria-valuenow', '0');
      $('#progressBytes').textContent = `0 / ${t.bytes} B`;
      $('#progressRate').textContent = '0 B/s';
      $('#progressPct').textContent = '0%';
    }
  }
}

function updateActionButtons() {
  const t = state.catalog?.tables.find((x) => x.id === state.selectedTableId);
  const job = t ? downloadManager.jobOfTable(t.id) : null;
  const active = !!job;
  $('#btnDownload').disabled = active;
  $('#btnRefetch').disabled = active;
  $('#btnAbort').disabled = !active;
}

// ---------------- 渲染：档案 / 核验下拉 / 待清理 ----------------
function renderArchive() {
  const wrap = $('#archiveList');
  if (!state.archive.length) {
    wrap.innerHTML = `<div class="notice warn" style="margin:0">本机暂无已收齐完整表。</div>`;
    return;
  }
  wrap.innerHTML = state.archive.map((a) => `
    <div class="archive-row" data-archive="${escapeHtml(a.id)}">
      <div class="a-main">
        <div class="a-title">${escapeHtml(a.title)} ${a.source === 'seed' ? '<span class="badge legacy">内置完整旧表</span>' : '<span class="badge st-complete">下载收齐</span>'}
          ${a.revision > 1 ? `<span class="badge corr">v${a.revision}</span>` : ''}</div>
        <div class="a-meta">${escapeHtml(a.tableId)} · ${escapeHtml(a.lineName)} · ${formatBytes(a.bytes)} · ${a.sha256.slice(0, 12)}… · ${formatTime(a.completedAt)}</div>
      </div>
      <button class="btn secondary sm" data-archive-verify="${escapeHtml(a.id)}" data-testid="archive-verify-${escapeHtml(a.id)}">按编号核验</button>
    </div>`).join('');
  wrap.querySelectorAll('[data-archive-verify]').forEach((b) => {
    b.addEventListener('click', () => {
      $('#verifyTable').value = b.dataset.archiveVerify;
      runVerify();
      $('#verifyCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });
}

function renderVerifyOptions() {
  const sel = $('#verifyTable');
  const current = sel.value || state.selectedTableId;
  sel.innerHTML = state.archive.map((a) =>
    `<option value="${escapeHtml(a.id)}">${escapeHtml(a.title)}｜${escapeHtml(a.tableId)}｜v${a.revision}｜${a.source === 'seed' ? '内置旧表' : '下载收齐'}</option>`
  ).join('');
  if (state.archive.some((a) => a.id === current)) sel.value = current;
  else if (state.archive.some((a) => a.id === state.selectedTableId)) sel.value = state.selectedTableId;
}

function renderPending(report) {
  const tbody = $('#pendingTable tbody');
  const badge = $('#pendingSummaryBadge');
  badge.textContent = `待清理 ${formatBytes(report.bytes)}（${report.count} 份）`;
  badge.className = `badge ${report.withinBudget ? 'st-complete' : 'st-failed'}`;
  tbody.innerHTML = report.entries.length ? report.entries.slice().reverse().map((e) => `
    <tr>
      <td title="${escapeHtml(e.key)}">${escapeHtml(e.tableId)}<br><span style="color:#8a8372">${escapeHtml(e.key.slice(-22))}</span></td>
      <td>${escapeHtml(e.tableId)}</td>
      <td>第 ${e.attempt} 次</td>
      <td>${{ aborted: '中止', failed: '失败', invalid: '校验失败' }[e.reason] || e.reason}</td>
      <td>${e.bytes} B</td>
      <td>${formatTime(e.createdAt)}</td>
    </tr>`).join('') : `<tr><td colspan="6" style="text-align:center;color:#8a8372;padding:12px">无待清理残件</td></tr>`;
  renderObsPending(report);
}

function renderObsPending(report) {
  const el = $('#obsPending');
  el.textContent = `${formatBytes(report.bytes)} / 12 MiB`;
  el.dataset.bytes = String(report.bytes);
  el.dataset.budget = String(PENDING_BUDGET_BYTES);
  el.dataset.withinBudget = String(report.withinBudget);
  el.className = `v ${report.withinBudget ? 'ok' : 'bad'}`;
}

// ---------------- 编号核验 ----------------
function renderItemResult({ tableRecord, found, sourceLabel, crcOk, serverMeta }) {
  const { batch, item } = found;
  const box = $('#verifyResult');
  const corrected = !!item.corrected;
  const chips = item.samples.map((v, i) =>
    `<span class="reading-chip ${corrected && i === item.samples.length - 1 ? 'changed' : ''}">${escapeHtml(v)}${escapeHtml(item.unit || '')}</span>`).join('');
  box.innerHTML = `
    <div class="item-card ${corrected ? 'corrected' : ''}" data-testid="verify-item-card">
      <div class="item-head">
        <span class="item-code" data-testid="verify-item-code">${escapeHtml(item.fullCode || `${tableRecord?.tableId || serverMeta?.tableId}|${batch.batchId}|${String(item.seq).padStart(3, '0')}`)}</span>
        <span style="display:flex;gap:6px;flex-wrap:wrap">
          ${corrected ? '<span class="badge corr">更正读数</span>' : ''}
          <span class="badge ${crcOk ? 'st-complete' : 'st-failed'}" data-testid="verify-crc">${crcOk ? '记录 CRC 一致' : '记录 CRC 不符'}</span>
          <span class="badge name">${escapeHtml(sourceLabel)}</span>
        </span>
      </div>
      <div class="kvline"><span class="k">批次</span>${escapeHtml(batch.batchName)}（${escapeHtml(batch.batchCode)}）· ${escapeHtml(batch.date)} · ${escapeHtml(batch.shift)} · 班长 ${escapeHtml(batch.leader)}</div>
      <div class="kvline"><span class="k">检测项</span>${escapeHtml(item.point)}（${escapeHtml(item.section)}）· 目标 ${item.target} ± 容差 ${item.tolerance} ${escapeHtml(item.unit || '')}</div>
      <div class="kvline"><span class="k">读数序列</span></div>
      <div class="readings" data-testid="verify-readings">${chips}</div>
      <div class="kvline"><span class="k">均值读数</span><b data-testid="verify-mean">${item.mean} ${escapeHtml(item.unit || '')}</b>（10 次采样）</div>
      ${corrected ? `<div class="corr-diff" data-testid="verify-correction">更正依据：${escapeHtml(item.correction.plan || item.correction.reason)}<br>
        更正前 <b>${item.correction.oldValue} ${escapeHtml(item.unit || '')}</b> → 更正后 <b>${item.correction.newValue} ${escapeHtml(item.unit || '')}</b>（${escapeHtml(item.correction.at)}）</div>` : ''}
      <div class="kvline" style="margin-top:6px;color:var(--ink-soft)">${escapeHtml(item.remark)}</div>
    </div>`;
}

async function runVerify(opts = {}) {
  const tableId = opts.tableId || $('#verifyTable').value;
  const batchRef = opts.batch ?? $('#verifyBatch').value;
  const seqRef = opts.seq ?? $('#verifySeq').value;
  const record = await deskStorage.getTable(tableId);
  if (!record) {
    $('#verifyResult').innerHTML = `<div class="notice danger" style="margin-top:0">表 <b>${escapeHtml(tableId)}</b> 不在本机已收齐档案中：
      中断/失败残件未通过完整性校验，<b>不能办理核验</b>。请先完整合法重取。</div>`;
    return { ok: false, reason: 'NOT_ARCHIVED', tableId };
  }
  const found = findItem(record.env, batchRef, seqRef);
  if (found.error) {
    $('#verifyResult').innerHTML = `<div class="notice danger" style="margin-top:0">${escapeHtml(found.error)}</div>`;
    return { ok: false, reason: 'BAD_CODE', error: found.error };
  }
  const canonical = JSON.stringify([record.env.tableId, found.batch.batchId, found.item.seq, found.item.kindKey, found.item.samples, found.item.mean]);
  const crcOk = fnv1aHex(canonical) === found.item.crc;
  renderItemResult({ tableRecord: record, found, sourceLabel: '本机已收齐档案', crcOk });
  await deskStorage.appendLedger({
    id: `led-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(), epoch: Date.now(),
    operator: $('#operatorName').value || '接班员',
    tableId, tableTitle: record.title, revision: record.revision,
    batchId: found.batch.batchId, seq: found.item.seq, itemCode: found.item.itemCode,
    mean: found.item.mean, unit: found.item.unit, crcOk, corrected: !!found.item.corrected,
  });
  log('verify', `接班核验留痕：${tableId} ${found.item.itemCode} 均值 ${found.item.mean}${found.item.unit || ''}（CRC ${crcOk ? '一致' : '不符'}${found.item.corrected ? '，更正项' : ''}）`);
  return { ok: true, tableId, batch: found.batch, item: found.item, crcOk };
}

async function runServerRecord() {
  const tableId = $('#verifyTable').value || state.selectedTableId;
  const batch = $('#verifyBatch').value;
  const seq = $('#verifySeq').value;
  try {
    if (state.mode === 'api') {
      const r = await fetch(`/api/tables/${encodeURIComponent(tableId)}/record?batch=${encodeURIComponent(batch)}&seq=${encodeURIComponent(seq)}`, { cache: 'no-store' });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      const found = { batch: data.batch, item: data.item };
      const crcOk = fnv1aHex(JSON.stringify([data.tableId, data.batch.batchId, data.item.seq, data.item.kindKey, data.item.samples, data.item.mean])) === data.item.crc;
      renderItemResult({ serverMeta: data, found, sourceLabel: '服务器权威单条记录', crcOk });
      log('verify', `服务器编号核对：${tableId} ${data.item.itemCode} → ${data.item.mean}${data.item.unit || ''}（sha ${data.sha256.slice(0, 12)}…）`);
      return { ok: true, ...data };
    }
    const r = await fetch(`/data/${encodeURIComponent(tableId)}.json`, { cache: 'no-store' });
    const env = await r.json();
    const found = findItem(env, batch, seq);
    if (found.error) throw new Error(found.error);
    const crcOk = fnv1aHex(JSON.stringify([env.tableId, found.batch.batchId, found.item.seq, found.item.kindKey, found.item.samples, found.item.mean])) === found.item.crc;
    renderItemResult({ tableRecord: { tableId: env.tableId }, found, sourceLabel: '静态数据文件', crcOk });
    return { ok: true, found };
  } catch (e) {
    $('#verifyResult').innerHTML = `<div class="notice danger" style="margin-top:0">服务器/数据核对失败：${escapeHtml(String(e.message || e))}</div>`;
    return { ok: false, error: String(e.message || e) };
  }
}

async function locateHeroCorrection() {
  const R2 = 'PZ-TP-2612-L1-R2';
  let rec = state.archive.find((a) => a.id === R2);
  if (!rec) {
    const t = state.catalog.tables.find((x) => x.id === R2);
    selectTable(R2, { silent: true });
    log('action', `更正主核项需要更正版表，先合法下载 ${R2}…`);
    const job = downloadManager.start(t, { mode: state.mode, trigger: 'manual', operator: $('#operatorName').value });
    try {
      await downloadManager.waitFor('download-complete', { timeoutMs: 90000, predicate: (e) => e.tableId === R2 });
      await refreshArchive();
    } catch (e) {
      notice($('#detailNotice'), 'danger', `更正版下载未完成：${escapeHtml(e.message)}；可在演练控制台恢复后点「重新获取」。`);
      return;
    }
  }
  $('#verifyTable').value = R2;
  $('#verifyBatch').value = 'B07';
  $('#verifySeq').value = '42';
  await runVerify({ tableId: R2, batch: 'B07', seq: 42 });
  $('#verifyCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------------- 选择动作 ----------------
function selectLine(lineId) {
  state.selectedLine = lineId;
  let stoppedCount = 0;
  if (lineId !== 'ALL') {
    // 换产线：立即中止所有属于其他产线的活动旧流（一秒内停读）。
    const stopped = downloadManager.activeJobs().filter((j) => j.lineId !== lineId);
    stoppedCount = stopped.length;
    for (const j of stopped) downloadManager.abort(j.id, 'switch-line');
    const first = state.catalog.tables.find((t) => t.lineId === lineId && t.kind !== 'legacy')
      || state.catalog.tables.find((t) => t.lineId === lineId);
    if (first) state.selectedTableId = first.id;
  }
  renderLineTabs();
  renderCatalog();
  renderDetail();
  updateActionButtons();
  if (lineId !== 'ALL') log('action', `切换到 ${lineId} 产线视图；已中止 ${stoppedCount} 条无关旧流`);
}

function selectTable(tableId, { silent = false } = {}) {
  if (state.selectedTableId !== tableId) {
    // 选中目标变化：中止其他表的活动流。
    downloadManager.abortAllExcept(tableId, 'switch-table');
  }
  state.selectedTableId = tableId;
  const t = state.catalog.tables.find((x) => x.id === tableId);
  if (t && state.selectedLine !== 'ALL' && t.lineId !== state.selectedLine) {
    state.selectedLine = t.lineId;
    renderLineTabs();
  }
  renderCatalog();
  renderDetail();
  updateActionButtons();
  if (!silent) log('action', `选中配方表 ${tableId}（${t?.title || ''}）`);
}

// ---------------- 演练控制 ----------------
async function drillPost(path, body) {
  if (state.mode !== 'api') {
    log('drill', '当前为静态托管模式，演练接口不可用；请用 CDP 限速 / Playwright route 注入条件。', 'warn');
    return null;
  }
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  renderDrillState(data.drill ? { drill: data.drill } : data);
  return data;
}
function renderDrillState(payload) {
  const el = $('#drillState');
  try {
    const drill = payload.drill || payload;
    const lines = [
      `rateBps = ${drill.rateBps ?? '?'}（${drill.rateBps ? (drill.rateBps / KiB).toFixed(1) + ' KiB/s' : '不限速'}）`,
      `fault   = ${drill.fault ? `${drill.fault.kind} ×${drill.fault.remaining}（afterBytes=${drill.fault.afterBytes}）` : '无'}`,
      `recoverAt = ${drill.recoverAt || '—'}`,
    ];
    if (payload.connections) lines.push(`connections = ${payload.connections.length} 条（最近）`);
    if (payload.events) lines.push('recent events: ' + payload.events.slice(0, 5).map((e) => e.type).join(', '));
    el.textContent = lines.join('\n');
  } catch { el.textContent = JSON.stringify(payload, null, 2).slice(0, 800); }
}

// ---------------- 观测条更新 ----------------
function renderObsAbort(info) {
  const rb = $('#obsReadBytes');
  rb.textContent = `${formatBytes(info.readBytes)}（中止时已读）`;
  rb.dataset.bytes = String(info.readBytes);
  rb.dataset.total = String(info.totalBytes || '');
  rb.className = 'v warn';
  const conn = $('#obsConn');
  if (info.conn?.connId) {
    conn.textContent = `#${info.conn.connId} ${info.reason} · 停止 ${info.stopLatencyMs}ms`;
    conn.dataset.connId = info.conn.connId;
    conn.dataset.stopLatencyMs = String(info.stopLatencyMs);
    conn.className = `v ${info.stopLatencyMs <= 1000 ? 'ok' : 'bad'}`;
  } else {
    conn.textContent = `${info.reason} · 停止 ${info.stopLatencyMs ?? '?'}ms（静态模式无 connId）`;
    conn.dataset.stopLatencyMs = String(info.stopLatencyMs ?? '');
    conn.className = `v ${(info.stopLatencyMs ?? 0) <= 1000 ? 'ok' : 'bad'}`;
  }
}

// ---------------- 事件订阅 ----------------
downloadManager.on('progress', (e) => {
  const job = downloadManager.jobs.get(e.jobId);
  if (e.tableId === state.selectedTableId) updateDetailStatus();
  const rb = $('#obsReadBytes');
  if (!downloadManager.metrics.lastAbort || Date.now() - new Date(downloadManager.metrics.lastAbort.epoch || 0).getTime() > 5000) {
    rb.textContent = `${formatBytes(e.received)} / ${formatBytes(e.total)}（读取中）`;
    rb.dataset.bytes = String(e.received);
    rb.className = 'v';
  }
  const conn = $('#obsConn');
  if (job?.conn?.connId) {
    conn.textContent = `#${job.conn.connId} 流式连接中`;
    conn.dataset.connId = job.conn.connId;
    conn.className = 'v';
  }
});

downloadManager.on('job-start', (e) => {
  state.session.set(e.tableId, { state: 'downloading', pct: 0, readBytes: 0 });
  renderCatalogStatuses(); updateDetailStatus(); updateActionButtons();
  clearNotice($('#detailNotice'));
});

downloadManager.on('attempt-start', (e) => {
  state.session.set(e.tableId, { state: 'downloading', attempt: e.attempt });
  renderCatalogStatuses(); updateDetailStatus();
});

downloadManager.on('attempt-failed', (e) => {
  state.session.set(e.tableId, { state: 'retrying', attempt: e.attempt, readBytes: e.received });
  renderCatalogStatuses(); updateDetailStatus();
});

downloadManager.on('stream-stopped', (e) => {
  state.session.set(e.tableId, { state: 'aborted', pct: e.totalBytes ? Math.round((e.readBytes / e.totalBytes) * 100) : 0, readBytes: e.readBytes });
  renderObsAbort(e);
  renderCatalogStatuses(); updateDetailStatus(); updateActionButtons(); renderLineTabs();
  notice($('#detailNotice'), 'danger',
    `<b>旧流已在 ${e.stopLatencyMs} ms 内停止读取</b>（题设上限 1000 ms）。表 ${escapeHtml(e.tableId)} 仅收到 ${formatBytes(e.readBytes)}${e.totalBytes ? ` / ${formatBytes(e.totalBytes)}` : ''}，
     残件已转入本地待清理队列，<b>不入库、不办理</b>。其他完整旧表（如 ${LEGACY_DEF.id}）仍可在下方档案中按编号查询。`);
  refreshPending();
});

downloadManager.on('download-complete', async (e) => {
  state.session.set(e.tableId, { state: 'complete' });
  // 重取完成时刻在事件当下同步落到观测条（先于任何异步档案刷新），供 Chrome/CDP 对照。
  if (e.trigger === 'refetch') {
    const el = $('#obsRefetchAt');
    el.textContent = `${e.at}（${e.epoch}）`;
    el.dataset.epoch = String(e.epoch);
    el.dataset.tableId = e.tableId;
    el.className = 'v ok';
  }
  await refreshArchive();
  updateActionButtons();
  const isRefetch = e.trigger === 'refetch';
  notice($('#detailNotice'), 'ok',
    `<b>${isRefetch ? '合法重取完成' : '下载完成并收齐入库'}</b>：${escapeHtml(e.tableId)}，${formatBytes(e.bytes)}，SHA-256 ${escapeHtml(e.sha256.slice(0, 24))}…，
     用时 ${e.durationMs} ms，第 ${e.attempt} 次尝试成功。现在可在「接班核验」中凭编号核批次与读数。`);
  refreshPending();
});

downloadManager.on('download-invalid', (e) => {
  state.session.set(e.tableId, { state: 'invalid', problems: e.problems, readBytes: e.received });
  renderCatalogStatuses(); updateDetailStatus(); updateActionButtons();
  notice($('#detailNotice'), 'danger', `<b>残件未通过完整性校验，不能办理</b>：${escapeHtml((e.problems || []).join('；'))}`);
  refreshPending();
});

downloadManager.on('three-failures', async (e) => {
  state.session.set(e.tableId, { state: 'failed-strikes', readBytes: e.pendingBytes });
  renderCatalogStatuses(); updateDetailStatus(); updateActionButtons();
  notice($('#detailNotice'), 'warn',
    `<b>连续三次失败，已停止自动重试</b>。本地待清理残件共 <b>${formatBytes(e.pendingBytes)}</b>（${e.pendingCount || e.report?.count || 0} 份），
     ${e.withinBudget ? `在 12 MiB 预算内（${formatBytes(e.budgetBytes)}）` : '超出 12 MiB 预算！'}。
     可在演练控制台「恢复服务」后点「重新获取」进行合法重取，或先「清理本地残件」。`);
  await refreshPending();
});

downloadManager.on('pending-updated', (e) => renderPending(e.report));
downloadManager.on('pending-cleared', (e) => renderPending(e.report));

// 全事件 → 日志（progress/job-finished 已由界面处理，跳过噪音）
downloadManager.on('*', (rec) => {
  if (['progress', 'job-finished', 'pending-updated'].includes(rec.type)) return;
  const fmt = {
    'job-start': `开始下载 ${rec.tableId}（触发=${rec.trigger}，模式=${rec.mode}）`,
    'attempt-start': `${rec.tableId} 第 ${rec.attempt}/3 次读取尝试`,
    'attempt-failed': `${rec.tableId} 第 ${rec.attempt} 次失败：${rec.kind}${rec.status ? ' ' + rec.status : ''} ${rec.message || ''}（已读 ${rec.received} B）`,
    'retry-scheduled': `${rec.tableId} ${rec.backoffMs}ms 后进行第 ${rec.nextAttempt} 次尝试`,
    'abort-called': `${rec.tableId} 收到中止指令（原因=${rec.reason}），当时已读 ${rec.received} B`,
    'stream-stopped': `${rec.tableId} 旧流停止：已读 ${rec.readBytes}/${rec.totalBytes} B，停止延迟 ${rec.stopLatencyMs}ms，连接=${rec.conn?.connId || '—'}`,
    'download-complete': `${rec.tableId} 收齐：${rec.bytes} B，sha256=${rec.sha256.slice(0, 16)}…，耗时 ${rec.durationMs}ms，trigger=${rec.trigger}`,
    'download-invalid': `${rec.tableId} 残件无效：${(rec.problems || []).join('；')}`,
    'three-failures': `${rec.tableId} 三次失败；待清理 ${rec.pendingBytes} B / 预算 ${rec.budgetBytes}，within=${rec.withinBudget}`,
    'pending-cleared': `清理残件 ${rec.freedBytes} B`,
  }[rec.type];
  if (fmt) log(rec.type, fmt);
});

// ---------------- DOM 动作绑定 ----------------
function bindActions() {
  $('#btnDownload').addEventListener('click', () => {
    const t = state.catalog.tables.find((x) => x.id === state.selectedTableId);
    if (!t) return;
    const op = $('#operatorName').value || '值班员';
    log('action', `值班员发起下载：${t.id}《${t.title}》（${state.mode} 模式）`);
    downloadManager.start(t, { mode: state.mode, trigger: 'initial', operator: op });
  });
  $('#btnAbort').addEventListener('click', () => {
    const job = downloadManager.jobOfTable(state.selectedTableId);
    if (job) downloadManager.abort(job.id, 'user');
    else downloadManager.abortAllExcept(undefined, 'user');
  });
  $('#btnRefetch').addEventListener('click', () => {
    const t = state.catalog.tables.find((x) => x.id === state.selectedTableId);
    if (!t) return;
    const op = $('#operatorName').value || '接班员';
    log('action', `合法重取：${t.id}（trigger=refetch）`);
    downloadManager.start(t, { mode: state.mode, trigger: 'refetch', operator: op });
  });
  $('#btnVerify').addEventListener('click', () => runVerify());
  $('#btnVerifyCurrent').addEventListener('click', async () => {
    $('#verifyTable').value = state.selectedTableId;
    await runVerify({ tableId: state.selectedTableId });
    $('#verifyCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('#btnHeroCorrection').addEventListener('click', locateHeroCorrection);
  $('#btnServerRecord').addEventListener('click', runServerRecord);
  $('#btnClearPending').addEventListener('click', async () => {
    const r = await downloadManager.clearPending();
    log('action', `手动清理本地残件：删除 ${r.cleared} 份，释放 ${formatBytes(r.freedBytes)}`);
  });
  $('#btnRefreshPending').addEventListener('click', refreshPending);
  $('#btnReseed').addEventListener('click', async () => {
    await deskStorage.deleteTable(LEGACY_DEF.id);
    await seedLegacy(true);
    await refreshArchive();
    await refreshPending();
    log('action', `已重置内置完整旧表 ${LEGACY_DEF.id}（12 批 × 96 项，确定性生成）`);
  });
  $('#refreshCatalog').addEventListener('click', async () => {
    await loadCatalog();
    renderLineTabs(); renderCatalog(); renderDetail();
    log('action', '目录概要已刷新（仍只取概要）');
  });
  $('#btnClearLog').addEventListener('click', () => { $('#logPanel').innerHTML = ''; });

  $('#btnApplyRate').addEventListener('click', async () => {
    const bps = Number($('#rateInput').value);
    try { await drillPost('/api/drill/rate', { rateBps: bps }); log('drill', `服务端限速已设为 ${bps} B/s（${(bps / KiB).toFixed(1)} KiB/s）`); }
    catch (e) { log('drill', `限速设置失败：${e.message}`); }
  });
  $('#btnClearRate').addEventListener('click', async () => {
    $('#rateInput').value = '0';
    try { await drillPost('/api/drill/rate', { rateBps: 0 }); log('drill', '已解除服务端限速，后续重取全速'); }
    catch (e) { log('drill', `解除限速失败：${e.message}`); }
  });
  $('#btnArmFailures').addEventListener('click', async () => {
    try { await drillPost('/api/drill/arm-failures', { count: 3, kind: 'reset-after', afterBytes: 64 * 1024 });
      log('drill', '已注入三次失败：后续 3 个流各发送 64 KiB 后断连'); }
    catch (e) { log('drill', `故障注入失败：${e.message}`); }
  });
  $('#btnArm500').addEventListener('click', async () => {
    try { await drillPost('/api/drill/arm-failures', { count: 3, kind: 'http-500' });
      log('drill', '已注入三次 HTTP 500 失败'); }
    catch (e) { log('drill', `故障注入失败：${e.message}`); }
  });
  $('#btnRecover').addEventListener('click', async () => {
    $('#rateInput').value = '0';
    try { const d = await drillPost('/api/drill/recover', {}); log('drill', '服务已恢复：故障清除、限速放开，允许合法重取'); if (d) renderDrillState(d); }
    catch (e) { log('drill', `恢复失败：${e.message}`); }
  });
  $('#btnDrillState').addEventListener('click', async () => {
    if (state.mode !== 'api') { renderDrillState({ note: '静态模式无演练接口' }); return; }
    try { const r = await fetch('/api/drill/state', { cache: 'no-store' }); renderDrillState(await r.json()); }
    catch (e) { renderDrillState({ error: String(e.message) }); }
  });

  // 批次下拉
  $('#verifyBatch').innerHTML = Array.from({ length: BATCH_COUNT }, (_, i) =>
    `<option value="B${pad2(i + 1)}">第${pad2(i + 1)}批（B${pad2(i + 1)}）</option>`).join('');
  $('#verifySeq').addEventListener('keydown', (e) => { if (e.key === 'Enter') runVerify(); });
}

// ---------------- 探针（供真实 Chrome / CDP 核查与自动化） ----------------
function installProbe() {
  window.__paper = {
    taskId: 'fe-sec-036',
    budget: { frontendProgramBytes: FRONTEND_PROGRAM_BUDGET, pendingBytes: PENDING_BUDGET_BYTES, abortStopLimitMs: 1000, catalogSummaryLimitMs: 2000, rateBps: 200 * KiB },
    mode: () => state.mode,
    catalog: () => state.catalog,
    lines: LINES,
    state: () => ({
      mode: state.mode,
      selectedLine: state.selectedLine,
      selectedTableId: state.selectedTableId,
      archive: state.archive.map((a) => ({ id: a.id, title: a.title, revision: a.revision, source: a.source, bytes: a.bytes, completedAt: a.completedAt })),
      session: Object.fromEntries(state.session),
      metrics: downloadManager.metrics,
    }),
    async selectLine(id) { selectLine(id); return this.state(); },
    async selectTable(id) { selectTable(id); return this.state(); },
    async download(id = state.selectedTableId, opts = {}) {
      const t = state.catalog.tables.find((x) => x.id === id);
      if (!t) throw new Error(`unknown table ${id}`);
      return downloadManager.start(t, { mode: state.mode, trigger: opts.trigger || 'initial', operator: opts.operator || '探针' });
    },
    async refetch(id = state.selectedTableId) {
      const t = state.catalog.tables.find((x) => x.id === id);
      return downloadManager.start(t, { mode: state.mode, trigger: 'refetch', operator: '探针' });
    },
    abort(id) { return downloadManager.abort(id || state.selectedTableId, 'probe'); },
    abortAll() { return downloadManager.abortAllExcept(undefined, 'probe'); },
    manager: downloadManager,
    metrics: downloadManager.metrics,
    events: () => downloadManager.events,
    waitFor: (type, opts) => downloadManager.waitFor(type, opts),
    archive: () => deskStorage.listTables(),
    storage: deskStorage,
    pendingReport: () => deskStorage.pendingReport(),
    cleanupPending: () => downloadManager.clearPending(),
    clearPending: () => downloadManager.clearPending(),
    ledger: () => deskStorage.listLedger(),
    verify: (args = {}) => runVerify(args),
    serverRecord: (tableId, batch, seq) => runServerRecord(),
    drill: {
      state: async () => (await fetch('/api/drill/state').then((r) => r.json())),
      setRate: (rateBps) => fetch('/api/drill/rate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rateBps }) }).then((r) => r.json()),
      armFailures: (args = {}) => fetch('/api/drill/arm-failures', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: 3, kind: 'reset-after', afterBytes: 65536, ...args }) }).then((r) => r.json()),
      arm500: (count = 3) => fetch('/api/drill/arm-failures', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count, kind: 'http-500' }) }).then((r) => r.json()),
      recover: () => fetch('/api/drill/recover', { method: 'POST' }).then((r) => r.json()),
    },
    storageEstimate: () => deskStorage.estimate(),
  };
}

// ---------------- 启动 ----------------
async function boot() {
  bindActions();
  installProbe();
  try {
    await loadCatalog();
    $('#connDot').className = `dot ${state.mode === 'api' ? 'ok' : 'warn'}`;
    $('#connStatus').textContent = state.mode === 'api'
      ? '服务在线 · 流式接口 + 演练控制可用'
      : '静态托管模式 · 数据文件直取（可用 CDP 限速）';
    if (state.catalog?.drill) renderDrillState(state.catalog.drill);
    renderLineTabs();
    renderCatalog();
    renderDetail();
    renderVerifyOptions();
    await seedLegacy(false);
    await refreshArchive();
    await refreshPending();
    log('boot', `目录概要已加载（${state.catalog.tables.length} 份表，模式=${state.mode}）；内置完整旧表 ${LEGACY_DEF.id} 已在本机档案可查`);
    log('boot', `常量：12 批 × 96 项；默认限速 200 KiB/s；中止停止上限 1000ms；前端程序预算 ${FRONTEND_PROGRAM_BUDGET} B；待清理预算 ${PENDING_BUDGET_BYTES} B`);
  } catch (e) {
    $('#connDot').className = 'dot bad';
    $('#connStatus').textContent = '启动失败：' + (e.message || e);
    log('boot', `启动失败：${e.stack || e}`, 'bad');
    notice($('#detailNotice'), 'danger', `应用启动失败：${escapeHtml(e.message || e)}`);
  }
}

boot();
