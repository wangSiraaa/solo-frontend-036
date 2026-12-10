// fe-sec-036 端到端核查：真实 Chromium（CDP Network 域）驱动交接台，
// 按题设顺序核验：
//   0. 首览目录 2s 内仅概要、前端程序实收 < 148000 B；
//   1. 三份常量数据（三产线 / 12 批 × 96 项 / 两份同名 / 一次更正 6 项）；
//   2. 200 KiB/s 限速下载大表 → 读够部分后换线中止：Chrome 记录已读响应体、
//      中止时实际连接、1s 内停读；残件不入库不办理；完整旧表仍可按编号查；
//   3. 三次失败后本地待清理量 ≤ 12 MiB（探针口径 + navigator.storage.estimate）；
//   4. 恢复后合法重取完成时刻可记录，L1 读数按编号与地面真值一致；
//   5. 更正版 B07-042 旧→新读数与差异；清理残件；
//   6. 静态托管降级模式 + CDP 限速下的中止同样成立。
// 运行：LD_LIBRARY_PATH=<chromium 依赖库目录> node tests/verify.mjs
//   （需要 playwright；应用本身零依赖，核查脚本仅开发期使用）
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_DEFS, LEGACY_DEF, buildEnvelope, buildTableText, PENDING_BUDGET_BYTES,
  FRONTEND_PROGRAM_BUDGET, ABORT_STOP_LIMIT_MS,
} from '../js/recipe-data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE = path.join(ROOT, 'tests', 'evidence', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(EVIDENCE, { recursive: true });
const PORT = Number(process.env.VERIFY_PORT || 8136);
const STATIC_PORT = Number(process.env.STATIC_PORT || 8137);
const BASE = `http://127.0.0.1:${PORT}`;
const KiB = 1024;
const MiB = KiB * 1024;
const checks = [];
const record = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗ FAIL'} ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Text = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

// ---------- 启动被测 Node 服务（与交付的 npm start 同一入口） ----------
const server = spawn('node', ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
async function waitHealth(url, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`${url}/api/health`); if (r.ok) return true; } catch { /* wait */ }
    await sleep(100);
  }
  return false;
}
async function waitAnyHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status > 0) return true; } catch { /* wait */ }
    await sleep(100);
  }
  return false;
}
if (!(await waitHealth(BASE))) { console.error('server failed to start\n', serverLog); process.exit(2); }

// 静态托管降级服务（python3 http.server 根目录=/workspace）
const staticServer = spawn('python3', ['-m', 'http.server', String(STATIC_PORT), '--bind', '127.0.0.1', '--directory', ROOT], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let staticLog = '';
staticServer.stderr.on('data', (d) => { staticLog += d; });
await waitAnyHttp(`http://127.0.0.1:${STATIC_PORT}/index.html`);
await sleep(300);

// ---------- 地面真值 ----------
const L1 = CATALOG_DEFS.find((d) => d.id === 'PZ-TP-2612-L1');
const L2 = CATALOG_DEFS.find((d) => d.id === 'PZ-TP-2612-L2');
const R2 = CATALOG_DEFS.find((d) => d.id === 'PZ-TP-2612-L1-R2');
const legacyEnv = buildEnvelope(LEGACY_DEF);
const l1Env = buildEnvelope(L1);
const r2Env = buildEnvelope(R2);
const ground = {
  l1Hero: l1Env.batches[6].items[41], // B07-042
  r2Hero: r2Env.batches[6].items[41],
  legacyB12096: legacyEnv.batches[11].items[95],
  legacyB07042: legacyEnv.batches[6].items[41],
  l1Sha: sha256Text(buildTableText(L1)),
  r2Sha: sha256Text(buildTableText(R2)),
  legacySha: sha256Text(buildTableText(LEGACY_DEF)),
  correctionKeys: r2Env.appliedCorrections.map((c) => c.itemCode),
};
console.log('地面真值：', {
  l1HeroMean: ground.l1Hero.mean, r2HeroMean: ground.r2Hero.mean,
  corrOld: ground.r2Hero.correction.oldValue, corrNew: ground.r2Hero.correction.newValue,
  corrections: ground.correctionKeys,
});

// ---------- CDP 网络记录器（Chrome 侧四项记录的原始口径） ----------
function attachCdp(page) {
  const rec = { reqs: new Map(), data: [], finished: new Map(), failed: [], responses: [] };
  return page.context().newCDPSession(page).then(async (client) => {
    await client.send('Network.enable');
    client.on('Network.requestWillBeSent', (p) => rec.reqs.set(p.requestId, {
      url: p.request.url, type: p.type, sentNode: Date.now(), ts: p.timestamp,
    }));
    client.on('Network.responseReceived', (p) => {
      const r = rec.reqs.get(p.requestId);
      if (r) Object.assign(r, {
        status: p.response.status, protocol: p.response.protocol,
        remoteIP: p.response.remoteIPAddress, remotePort: p.response.remotePort,
        cdpConnectionId: p.response.connectionId ?? null,
        xConnId: p.response.headers?.['x-conn-id'] ?? p.response.headers?.['X-Conn-Id'] ?? null,
      });
      rec.responses.push({ requestId: p.requestId, url: p.response.url, status: p.response.status });
    });
    client.on('Network.dataReceived', (p) => rec.data.push({
      requestId: p.requestId, ts: p.timestamp, len: p.dataLength, enc: p.encodedDataLength, at: Date.now(),
    }));
    client.on('Network.loadingFinished', (p) => rec.finished.set(p.requestId, { enc: p.encodedDataLength, at: Date.now() }));
    client.on('Network.loadingFailed', (p) => rec.failed.push({
      requestId: p.requestId, errorText: p.errorText, canceled: !!p.canceled, at: Date.now(), ts: p.timestamp,
    }));
    rec.client = client;
    return rec;
  });
}
const streamReqId = (rec, idPart) => [...rec.reqs.entries()].find(([, r]) => r.url.includes(`/api/tables/${idPart}/stream`))?.[0];
const bytesFor = (rec, requestId, untilNode = Infinity) =>
  rec.data.filter((d) => d.requestId === requestId && d.at <= untilNode).reduce((a, d) => a + d.len, 0);

async function waitEventInPage(page, type, tableId, timeoutMs = 30000) {
  return page.evaluate(({ type, tableId, timeoutMs }) => new Promise((resolve, reject) => {
    const m = window.__paper.manager;
    const existing = m.events.find((e) => e.type === type && (!tableId || e.tableId === tableId));
    if (existing) return resolve(existing);
    const off = m.on(type, (e) => {
      if (!tableId || e.tableId === tableId) { clearTimeout(t); off(); resolve(e); }
    });
    const t = setTimeout(() => { off(); reject(new Error(`页面事件 ${type} 超时`)); }, timeoutMs);
  }), { type, tableId, timeoutMs });
}

// 手动 evaluate 轮询（在本机 headless-shell + 附加 CDP 的组合下比 waitForFunction 更稳）。
async function pollPage(page, evaluateFn, timeoutMs = 15000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await page.evaluate(evaluateFn);
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`pollPage 条件超时: ${String(evaluateFn).slice(0, 80)}; last=${JSON.stringify(last)}`);
}

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

const cdp = await attachCdp(page);

// ============ 1. 首览目录：2s 内仅概要 + 前端程序字节预算 ============
const navStart = Date.now();
await page.goto(`${BASE}/index.html`, { waitUntil: 'load', timeout: 20000 });
await page.waitForSelector('[data-testid="catalog-list"] .cat-item', { timeout: 10000 });
const catalogRenderMs = Date.now() - navStart;
await page.waitForFunction(() => window.__paper && window.__paper.catalog() && window.__paper.catalog().tables.length === 5, undefined, { timeout: 10000 });
record('首览目录 2 秒内渲染概要', catalogRenderMs < 2000, `${catalogRenderMs} ms`);

const earlyBad = [...cdp.reqs.values()].filter((r) => r.sentNode - navStart < 2000 && (/\/stream/.test(r.url) || /\/data\//.test(r.url)));
record('首览前 2s 未取大表流/数据体（仅概要）', earlyBad.length === 0, earlyBad.map((r) => r.url).join(', ') || 'only program + /api/catalog');

// 前端程序实收字节：文档 + CSS + JS 模块（CDP encodedDataLength 口径）
const programIds = [...cdp.reqs.entries()].filter(([, r]) => {
  const u = new URL(r.url);
  return u.pathname === '/' || u.pathname === '/index.html' || u.pathname.startsWith('/css/') || u.pathname.startsWith('/js/');
}).map(([id]) => id);
let programBytesCdp = 0;
const programDetail = [];
for (const id of programIds) {
  const fin = cdp.finished.get(id);
  const r = cdp.reqs.get(id);
  const bytes = fin?.enc ?? cdp.data.filter((d) => d.requestId === id).reduce((a, d) => a + d.enc, 0);
  programBytesCdp += bytes;
  programDetail.push(`${new URL(r.url).pathname}=${bytes}`);
}
// Playwright sizes 口径（响应体）
const pwSizes = await page.evaluate(async () => {
  const entries = performance.getEntriesByType('resource').filter((e) => /\/(index\.html|css\/|js\/)/.test(e.name) || e.name.endsWith('/'));
  return entries.map((e) => ({ name: e.name.replace(location.origin, ''), transfer: e.transferSize, body: e.encodedBodySize, decoded: e.decodedBodySize }));
});
const programBytesPerf = pwSizes.reduce((a, e) => a + e.decoded, 0);
record(`实收前端程序 < ${FRONTEND_PROGRAM_BUDGET} B（CDP 编码口径）`, programBytesCdp < FRONTEND_PROGRAM_BUDGET,
  `CDP=${programBytesCdp} B；ResourceTiming decoded=${programBytesPerf} B；${programDetail.join(' ')}`);
record('前端程序磁盘正文合计约 107.8 KB（远低于 148000）', programBytesCdp < 148000, `${programBytesCdp} B`);

await page.screenshot({ path: path.join(EVIDENCE, '01-boot-catalog.png') });

// ============ 2. 数据契约 ============
const catalog = await page.evaluate(() => window.__paper.catalog());
record('三条产线', catalog.lines.length === 3 && catalog.lines.map((l) => l.id).join(',') === 'L1,L2,L3', catalog.lines.map((l) => l.name).join('/'));
record('十二批 × 96 项常量', catalog.constants.batchCount === 12 && catalog.constants.itemsPerBatch === 96 && catalog.constants.totalItems === 1152);
record('两份同名配方表（L1/L2 标题完全相同）', catalog.sameNameTables.length === 2
  && catalog.tables.filter((t) => t.title === '纸机配方试验表' && t.kind !== 'correction').length === 2,
  catalog.sameNameTables.join(','));
record('一次更正再发（R2 revision=2，更正 6 项编号）',
  catalog.tables.some((t) => t.id === R2.id && t.revision === 2 && t.correctedCount === 6),
  `correctedKeys=${ground.correctionKeys.join(',')}`);
record('更正仅改计划内 6 项读数（Node 地面真值）', ground.correctionKeys.length === 6
  && JSON.stringify(ground.correctionKeys) === JSON.stringify(['B03-017', 'B07-042', 'B07-058', 'B09-031', 'B11-080', 'B12-096']));
record('更正主核项 B07-042 旧→新', ground.r2Hero.correction.oldValue === ground.l1Hero.mean
  && ground.r2Hero.correction.newValue === ground.r2Hero.mean,
  `${ground.l1Hero.mean} → ${ground.r2Hero.mean}`);

// 内置完整旧表首访即入库、可查
await page.waitForFunction(() => window.__paper.state().archive.some((a) => a.id === 'PZ-TP-2611-L3-OLD'), undefined, { timeout: 10000 });
const legacyVerify = await page.evaluate(() => window.__paper.verify({ tableId: 'PZ-TP-2611-L3-OLD', batch: 'B12', seq: 96 }));
record('另一批完整旧表首访即可按编号核验（B12-096，CRC 一致）',
  legacyVerify.ok && legacyVerify.crcOk && legacyVerify.item.itemCode === 'B12-096'
  && legacyVerify.item.mean === ground.legacyB12096.mean,
  `mean=${legacyVerify.item?.mean} expected=${ground.legacyB12096.mean}`);

// ============ 3. 限速下载 → 换线中止 → Chrome 四项记录之一/二 ============
// 确保从 L1 视图开始（默认即 L1；显式点一次）
await page.click('[data-testid="line-tab-L1"]');
await sleep(200);
const l1StreamBefore = streamReqId(cdp, 'PZ-TP-2612-L1');
await page.click('[data-testid="btn-download"]');
// 等待页面读取到足够字节（≥150 KiB），保证是“真半截”而非刚开始
await page.waitForFunction(() => {
  const j = window.__paper.manager.jobOfTable('PZ-TP-2612-L1');
  return j && j.received >= 150 * 1024;
}, undefined, { timeout: 20000 });
const appReadAtWait = await page.evaluate(() => window.__paper.manager.jobOfTable('PZ-TP-2612-L1').received);
const l1ReqId = streamReqId(cdp, 'PZ-TP-2612-L1');
record('限速生效：等待期已读 ≥150 KiB 且未完成', appReadAtWait >= 150 * KiB && appReadAtWait < 588008, `appReceived=${appReadAtWait} B`);

// 记录中止时刻并切换到二线（触发换线即中止旧流）
const abortClickAt = Date.now();
await page.click('[data-testid="line-tab-L2"]');
// 等页面侧中止收尾（lastAbort 在 catch 中、残件入库前写入）
await pollPage(page, () => {
  const a = window.__paper.metrics.lastAbort;
  return a && a.tableId === 'PZ-TP-2612-L1' ? a : null;
}, 15000);
const abortInfo = await page.evaluate(() => window.__paper.metrics.lastAbort);
const abortSettleAt = Date.now();

// CDP 侧该旧流的失败事件与字节
await sleep(300);
const l1Failed = cdp.failed.filter((f) => f.requestId === l1ReqId).at(-1);
const cdpReadAtAbort = bytesFor(cdp, l1ReqId, abortClickAt + 400);
const cdpReadTotal = bytesFor(cdp, l1ReqId);
const lastData = cdp.data.filter((d) => d.requestId === l1ReqId).at(-1);
const cdpFailDelay = l1Failed ? l1Failed.at - abortClickAt : null;
const lastDataGap = lastData ? lastData.at - abortClickAt : null;
const connRec = cdp.reqs.get(l1ReqId);
const chromeRecord = {
  readResponseBodyAtAbort: {
    appReaderBytes: abortInfo.readBytes,
    cdpDataBytesBeforeAbortWindow: cdpReadAtAbort,
    cdpDataBytesTotal: cdpReadTotal,
    totalBody: 588008,
  },
  actualConnectionAtAbort: {
    requestId: l1ReqId,
    url: connRec?.url,
    cdpConnectionId: connRec?.cdpConnectionId,
    protocol: connRec?.protocol,
    remoteIp: connRec?.remoteIP,
    remotePort: connRec?.remotePort,
    headerXConnId: connRec?.xConnId,
    loadingFailed: l1Failed ? { errorText: l1Failed.errorText, canceled: l1Failed.canceled, delayMsAfterClick: cdpFailDelay } : null,
    lastDataReceivedGapMs: lastDataGap,
  },
  appStopLatencyMs: abortInfo.stopLatencyMs,
  abortReason: abortInfo.reason,
};
fs.writeFileSync(path.join(EVIDENCE, 'chrome-abort-record.json'), JSON.stringify(chromeRecord, null, 2));
console.log('Chrome 中止记录：', JSON.stringify(chromeRecord, null, 2));

record('Chrome 记录到中止时已读响应体为真实半截（>80 KiB 且 < 总字节）',
  abortInfo.readBytes > 80 * KiB && abortInfo.readBytes < 588008,
  `app=${abortInfo.readBytes} cdp=${cdpReadAtAbort} total=${cdpReadTotal}`);
record('中止时实际连接即旧 L1 流（含 x-conn-id / 远端端口 / aborted 失败）',
  connRec?.url.includes('PZ-TP-2612-L1/stream') && connRec.xConnId && l1Failed && /abort/i.test(l1Failed.errorText || ''),
  `conn=${connRec?.xConnId} remote=${connRec?.remoteIP}:${connRec?.remotePort} fail=${l1Failed?.errorText}`);
record('中止后 1 秒内停止读取旧流（应用实测停止延迟 ≤1000ms）',
  Number.isFinite(abortInfo.stopLatencyMs) && abortInfo.stopLatencyMs <= ABORT_STOP_LIMIT_MS,
  `stopLatency=${abortInfo.stopLatencyMs} ms；CDP 失败延迟=${cdpFailDelay} ms；末块距点击=${lastDataGap} ms`);
record('CDP 中止事件在 1.5s 内到达', cdpFailDelay != null && cdpFailDelay < 1500, `${cdpFailDelay} ms`);

// 服务端遥测交叉验证：连接状态 client-abort
const tele = await (await fetch(`${BASE}/api/telemetry/connections`)).json();
const serverConn = tele.connections.find((c) => c.tableId === 'PZ-TP-2612-L1' && c.state === 'client-abort');
record('服务端确认旧连接已关闭为 client-abort（与 Chrome 实际连接同 connId）',
  serverConn && String(serverConn.connId) === String(connRec?.xConnId),
  serverConn ? `server conn#${serverConn.connId} bytes=${serverConn.bytesSent} state=${serverConn.state}` : 'no server conn');

// 界面真相：当前在二线视图；回一线看 L1 状态必须是中断而非已收齐
const uiTruth = await page.evaluate(() => ({
  href: location.href,
  title: document.querySelector('[data-testid="detail-title"]')?.textContent || '',
  id: document.querySelector('[data-testid="detail-id"]')?.textContent || '',
  hasDetailId: !!document.querySelector('[data-testid="detail-id"]'),
}));
record('换线后界面当前选择为二线同名表', uiTruth.title.includes('纸机配方试验表')
  && uiTruth.id.includes('PZ-TP-2612-L2'), JSON.stringify(uiTruth));
await page.click('[data-testid="line-tab-L1"]');
await sleep(150);
const l1Badge = await page.evaluate(() => document.querySelector('[data-cat-status="PZ-TP-2612-L1"]')?.textContent || '');
const l1Archived = await page.evaluate(() => window.__paper.state().archive.some((a) => a.id === 'PZ-TP-2612-L1'));
record('前一条线 L1 未被错误显示为已收齐（显示下载中断）', /中断/.test(l1Badge) && !/已收齐/.test(l1Badge), `badge="${l1Badge}" archived=${l1Archived}`);
record('残件 L1 不在本机可查档案、核验被拒（不能办理残件）', !l1Archived);
const rejectVerify = await page.evaluate(() => window.__paper.verify({ tableId: 'PZ-TP-2612-L1', batch: 'B07', seq: 42 }));
record('对残件执行编号核验返回 NOT_ARCHIVED', rejectVerify.ok === false && rejectVerify.reason === 'NOT_ARCHIVED', JSON.stringify(rejectVerify));
const obsRead = await page.evaluate(() => document.querySelector('[data-testid="obs-read-bytes"]')?.dataset.bytes || '0');
const obsConnStop = await page.evaluate(() => document.querySelector('[data-testid="obs-conn"]')?.dataset.stopLatencyMs || '');
record('观测条写出中止已读字节与停止延迟', Number(obsRead) > 0 && Number(obsConnStop) <= 1000, `read=${obsRead} stop=${obsConnStop}`);
await page.screenshot({ path: path.join(EVIDENCE, '02-after-abort-switch-L2.png'), fullPage: false });

// 中止后待清理队列非空且在预算内
let pendAfterAbort = await page.evaluate(() => window.__paper.pendingReport());
record('中止残件进入本地待清理队列且 ≤12 MiB', pendAfterAbort.bytes > 0 && pendAfterAbort.bytes <= PENDING_BUDGET_BYTES,
  `${pendAfterAbort.bytes} B / ${pendAfterAbort.count} 份`);

// 另一批完整旧表在事故期间继续可查（UI 路径）
await page.selectOption('#verifyTable', LEGACY_DEF.id);
await page.selectOption('#verifyBatch', 'B07');
await page.fill('#verifySeq', '42');
await page.click('[data-testid="btn-verify"]');
await page.waitForSelector('[data-testid="verify-item-card"]', { timeout: 5000 });
const legacyUi = await page.evaluate(() => ({
  code: document.querySelector('[data-testid="verify-item-code"]')?.textContent,
  mean: document.querySelector('[data-testid="verify-mean"]')?.textContent,
  crc: document.querySelector('[data-testid="verify-crc"]')?.textContent,
}));
const legacyExpect = legacyEnv.batches[6].items[41];
record('事故期间另一批完整旧表 UI 可查且读数与真值一致（B07-042）',
  legacyUi.code.includes(`${LEGACY_DEF.id}|B07|042`) && legacyUi.mean.startsWith(String(legacyExpect.mean)) && /一致/.test(legacyUi.crc),
  JSON.stringify(legacyUi));

// ============ 4. 三次失败 → 本地待清理量 ≤ 12 MiB ============
// 当前选中回到 L1 视图后，先切到 L2 作为三次失败演练目标（与叙事中“换到另一条线”一致）
await page.click('[data-testid="line-tab-L2"]');
await sleep(150);
const armResp = page.waitForResponse((r) => r.url().includes('/api/drill/arm-failures') && r.status() === 200);
await page.click('[data-testid="btn-arm-failures"]');
await armResp;
const refetchStartFail = Date.now();
await page.click('[data-testid="btn-refetch"]');
const threeFail = await waitEventInPage(page, 'three-failures', 'PZ-TP-2612-L2', 40000);
const failPhaseMs = Date.now() - refetchStartFail;
const pendingAfter3 = await page.evaluate(() => window.__paper.pendingReport());
const estimate = await page.evaluate(() => navigator.storage.estimate());
const failCounts = await page.evaluate(() => [...window.__paper.metrics.failuresByTable.entries()].map(([t, arr]) => [t, arr.length]));
const pendingMeasure = {
  pendingReportBytes: pendingAfter3.bytes,
  pendingEntries: pendingAfter3.count,
  withinBudget: pendingAfter3.withinBudget,
  budgetBytes: PENDING_BUDGET_BYTES,
  navigatorStorageUsage: estimate.usage,
  navigatorStorageQuota: estimate.quota,
  failureAttemptsByTable: failCounts,
  threeFailEvent: { attempts: threeFail.attempts, pendingBytes: threeFail.pendingBytes, withinBudget: threeFail.withinBudget },
  phaseMs: failPhaseMs,
};
fs.writeFileSync(path.join(EVIDENCE, 'chrome-three-failures-pending.json'), JSON.stringify(pendingMeasure, null, 2));
console.log('三次失败计量：', JSON.stringify(pendingMeasure, null, 2));
record('三次失败确实发生（L2 三次尝试）', threeFail.attempts === 3 && failCounts.some(([t, n]) => t === 'PZ-TP-2612-L2' && n === 3),
  `attempts=${threeFail.attempts} counts=${JSON.stringify(failCounts)}`);
record('三次失败后本地待清理量在 12 MiB 内（探针口径）', pendingAfter3.bytes <= PENDING_BUDGET_BYTES && pendingAfter3.withinBudget,
  `${pendingAfter3.bytes} B = ${(pendingAfter3.bytes / MiB).toFixed(3)} MiB`);
record('Chrome navigator.storage.estimate 总占用 ≤ 12 MiB', (estimate.usage || 0) <= PENDING_BUDGET_BYTES,
  `usage=${estimate.usage} B (${((estimate.usage || 0) / MiB).toFixed(3)} MiB) quota=${estimate.quota}`);
const obsPending3 = await page.evaluate(() => document.querySelector('[data-testid="obs-pending"]')?.textContent || '');
record('观测条同步显示待清理计量与预算', /12 MiB/.test(obsPending3) && !/^0 B/.test(obsPending3), obsPending3);
await page.screenshot({ path: path.join(EVIDENCE, '03-three-failures-pending.png') });

// ============ 5. 恢复 → 合法重取完成时刻 + 编号读数核对 ============
const recoverResp = page.waitForResponse((r) => r.url().includes('/api/drill/recover') && r.status() === 200);
await page.click('[data-testid="btn-recover"]');
await recoverResp;
await sleep(100);
await page.click('[data-testid="line-tab-L1"]');
await sleep(150);
const refetchStart = Date.now();
await page.click('[data-testid="btn-refetch"]');
const completeEvt = await waitEventInPage(page, 'download-complete', 'PZ-TP-2612-L1', 40000);
const refetchDoneNode = Date.now();
const refetchRecord = {
  startNodeMs: refetchStart,
  completionAtIso: completeEvt.at,
  completionEpoch: completeEvt.epoch,
  nodeObservedMs: refetchDoneNode,
  appDurationMs: completeEvt.durationMs,
  trigger: completeEvt.trigger,
  bytes: completeEvt.bytes,
  sha256: completeEvt.sha256,
  connId: completeEvt.connId,
  obsDomEpoch: await page.evaluate(() => document.querySelector('[data-testid="obs-refetch-at"]')?.dataset.epoch || ''),
  obsDomText: await page.evaluate(() => document.querySelector('[data-testid="obs-refetch-at"]')?.textContent || ''),
};
fs.writeFileSync(path.join(EVIDENCE, 'chrome-refetch-complete.json'), JSON.stringify(refetchRecord, null, 2));
console.log('重取完成记录：', JSON.stringify(refetchRecord, null, 2));
record('恢复后合法重取 L1 成功且 trigger=refetch', completeEvt.trigger === 'refetch' && completeEvt.bytes === 588008,
  `duration=${completeEvt.durationMs}ms`);
record('重取完成时刻被 Chrome/页面记录（DOM dataset.epoch 与事件一致）',
  Number(refetchRecord.obsDomEpoch) === completeEvt.epoch && !!refetchRecord.obsDomText,
  `${refetchRecord.obsDomText} epoch=${refetchRecord.obsDomEpoch}`);
record('重取字节 SHA-256 与服务端地面真值一致', completeEvt.sha256 === ground.l1Sha, completeEvt.sha256.slice(0, 16));
record('重取墙钟耗时合理（恢复后放开限速，< 10s）', refetchDoneNode - refetchStart < 10000, `${refetchDoneNode - refetchStart} ms`);

// 接班员凭编号核 L1 批次与读数（UI）
await page.selectOption('#verifyTable', 'PZ-TP-2612-L1');
await page.selectOption('#verifyBatch', 'B07');
await page.fill('#verifySeq', '42');
await page.click('[data-testid="btn-verify"]');
await page.waitForFunction(() => document.querySelector('[data-testid="verify-item-code"]')?.textContent?.includes('PZ-TP-2612-L1|B07|042'),
  undefined, { timeout: 10000 });
const l1Ui = await page.evaluate(() => ({
  code: document.querySelector('[data-testid="verify-item-code"]')?.textContent,
  mean: document.querySelector('[data-testid="verify-mean"]')?.textContent,
  crc: document.querySelector('[data-testid="verify-crc"]')?.textContent,
  chips: document.querySelectorAll('[data-testid="verify-readings"] .reading-chip').length,
}));
record('接班员凭编号核 L1 第07批第042项读数与真值一致、CRC 一致、10 个读数',
  l1Ui.code.includes('PZ-TP-2612-L1|B07|042') && l1Ui.mean.startsWith(String(ground.l1Hero.mean))
  && /一致/.test(l1Ui.crc) && l1Ui.chips === 10, JSON.stringify(l1Ui));
await page.screenshot({ path: path.join(EVIDENCE, '04-l1-refetch-verified.png') });

// 台账留痕
const ledger = await page.evaluate(() => window.__paper.ledger());
record('接班核验写入只追加台账', ledger.some((l) => l.tableId === 'PZ-TP-2612-L1' && l.itemCode === 'B07-042' && l.crcOk),
  `ledger=${ledger.length} 条`);

// ============ 6. 更正版再发：B07-042 差异核对（UI 一键定位，内含 R2 下载） ============
await page.click('[data-testid="btn-hero-correction"]');
await page.waitForSelector('[data-testid="verify-correction"]', { timeout: 60000 });
const corrUi = await page.evaluate(() => ({
  cardCode: document.querySelector('[data-testid="verify-item-code"]')?.textContent,
  diff: document.querySelector('[data-testid="verify-correction"]')?.textContent.replace(/\s+/g, ' '),
  crc: document.querySelector('[data-testid="verify-crc"]')?.textContent,
}));
record('更正再发版 R2 可获取并定位 B07-042', corrUi.cardCode.includes('PZ-TP-2612-L1-R2|B07|042'), corrUi.cardCode);
record('更正读数旧→新与地面真值一致（129.6 → 128.4）',
  corrUi.diff.includes(String(ground.r2Hero.correction.oldValue)) && corrUi.diff.includes(String(ground.r2Hero.correction.newValue)),
  corrUi.diff?.slice(0, 160));
record('更正项记录 CRC 仍一致', /一致/.test(corrUi.crc || ''), corrUi.crc);
const r2Archived = await page.evaluate(async () => {
  const rec = (await window.__paper.archive()).find((a) => a.id === 'PZ-TP-2612-L1-R2');
  return rec ? { corrections: rec.env.appliedCorrections.length, sha: rec.sha256 } : null;
});
record('R2 入库且信封载明恰好 6 条更正、哈希一致',
  r2Archived && r2Archived.corrections === 6 && r2Archived.sha === ground.r2Sha, JSON.stringify(r2Archived));
await page.screenshot({ path: path.join(EVIDENCE, '05-correction-b07-042.png') });

// ============ 7. 清理本地残件 ============
await page.click('[data-testid="btn-clear-pending"]');
await page.waitForFunction(() => {
  const el = document.querySelector('[data-testid="obs-pending"]');
  return el && el.textContent.startsWith('0 B');
}, undefined, { timeout: 5000 });
const pendingCleared = await page.evaluate(() => window.__paper.pendingReport());
record('一键清理后待清理量归零', pendingCleared.bytes === 0 && pendingCleared.count === 0, JSON.stringify(pendingCleared));
await page.screenshot({ path: path.join(EVIDENCE, '06-after-cleanup.png') });

// 主浏览器上下文无未捕获 JS 错误。
// 注：演练注入的三次 reset-after 断流会让 Chrome 打印
// “Failed to load resource: net::ERR_CONTENT_LENGTH_MISMATCH” 网络日志，
// 这是故障注入的预期现象（应用已捕获并计入三次失败），不计为应用缺陷。
const pageErrors = consoleErrors.filter((m) => m.startsWith('pageerror:'));
const expectedNetworkNoise = consoleErrors.filter((m) =>
  /Failed to load resource|net::ERR_|ERR_CONTENT_LENGTH_MISMATCH|ERR_ABORTED/.test(m));
const unexpectedConsole = consoleErrors.filter((m) => !expectedNetworkNoise.includes(m));
record('主流程无未捕获 JS 页面错误（故障注入的网络资源日志属预期）',
  pageErrors.length === 0 && unexpectedConsole.length === 0,
  `pageErrors=${pageErrors.slice(0, 3).join(' | ')}；预期网络噪音 ${expectedNetworkNoise.length} 条`);

// ============ 8. 静态托管降级 + CDP 限速中止 ============
{
  const sctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const spage = await sctx.newPage();
  const sErrors = [];
  spage.on('pageerror', (e) => sErrors.push(e.message));
  const scdp = await sctx.newCDPSession(spage);
  await scdp.send('Network.enable');
  await scdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 200 * KiB, uploadThroughput: -1 });
  await spage.goto(`http://127.0.0.1:${STATIC_PORT}/index.html`, { waitUntil: 'load', timeout: 20000 });
  await spage.waitForSelector('.cat-item', { timeout: 10000 });
  const smode = await spage.evaluate(() => window.__paper.mode());
  record('静态服务器托管时自动降级为 static 模式且目录可渲染', smode === 'static', `mode=${smode}`);
  const sLegacy = await spage.evaluate(() => window.__paper.verify({ tableId: 'PZ-TP-2611-L3-OLD', batch: 'B01', seq: 1 }));
  record('静态模式内置旧表核验可用', sLegacy.ok && sLegacy.crcOk);
  // CDP 限速下下载 L3 静态大表，读够后用探针中止
  await spage.evaluate(() => { window.__paper.download('PZ-TP-2612-L3', { trigger: 'initial' }); return 'started'; });
  await spage.waitForFunction(() => {
    const j = window.__paper.manager.jobOfTable('PZ-TP-2612-L3');
    return j && j.received >= 120 * 1024;
  }, undefined, { timeout: 20000 });
  const sAbortAt = Date.now();
  await spage.evaluate(() => { window.__paper.abort('PZ-TP-2612-L3'); return 'aborted'; });
  await pollPage(spage, () => {
    const a = window.__paper.metrics.lastAbort;
    return a && a.tableId === 'PZ-TP-2612-L3' ? a : null;
  }, 15000);
  const sAbort = await spage.evaluate(() => window.__paper.metrics.lastAbort);
  record('静态模式 + CDP 200KiB/s 下中止同样 1s 内停读且残件不入库',
    sAbort.stopLatencyMs <= 1000 && sAbort.readBytes > 0,
    `stop=${sAbort.stopLatencyMs}ms read=${sAbort.readBytes}B`);
  const sArchived = await spage.evaluate(() => window.__paper.state().archive.some((a) => a.id === 'PZ-TP-2612-L3'));
  record('静态模式中止的 L3 未入库', !sArchived);
  await scdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  // 恢复全速后合法重取静态表并收齐
  await spage.evaluate(() => { window.__paper.refetch('PZ-TP-2612-L3'); return 'refetch-started'; });
  const sDone = await waitEventInPage(spage, 'download-complete', 'PZ-TP-2612-L3', 30000);
  const l3Sha = sha256Text(buildTableText(CATALOG_DEFS.find((d) => d.id === 'PZ-TP-2612-L3')));
  record('静态模式解除限速后重取完整收齐且哈希正确', sDone.sha256 === l3Sha,
    `sha=${sDone.sha256.slice(0, 16)} expected=${l3Sha.slice(0, 16)}`);
  record('静态子流程无页面错误', sErrors.length === 0, sErrors.join(' | '));
  await spage.screenshot({ path: path.join(EVIDENCE, '07-static-mode.png') });
  await sctx.close();
}

// ---------- 汇总落盘 ----------
const passed = checks.filter((c) => c.ok).length;
const summary = {
  generatedAt: new Date().toISOString(),
  taskId: 'fe-sec-036',
  baseUrl: BASE,
  staticUrl: `http://127.0.0.1:${STATIC_PORT}`,
  totals: { checks: checks.length, passed, failed: checks.length - passed },
  measurements: {
    catalogRenderMs,
    programBytesCdp,
    programBytesPerf,
    budgetProgram: FRONTEND_PROGRAM_BUDGET,
    abort: chromeRecord,
    pendingAfterThreeFailures: pendingMeasure,
    refetch: refetchRecord,
  },
  checks,
  serverLogTail: serverLog.slice(-1200),
};
fs.writeFileSync(path.join(EVIDENCE, 'run-log.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(ROOT, 'tests', 'verification.json'), JSON.stringify(summary, null, 2));
console.log(`\n==== ${passed}/${checks.length} checks passed；证据目录 ${EVIDENCE} ====`);
await browser.close();
server.kill('SIGTERM');
staticServer.kill('SIGTERM');
process.exit(checks.every((c) => c.ok) ? 0 : 1);
