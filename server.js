// 纸厂配方离线试验交接台 · 零依赖 Node 服务（fe-sec-036）
// 职责：
//  1) 托管根目录原生前端（index.html / js / css / catalog.json / data）；
//  2) /api/catalog 仅返回目录概要（不含读数体）；
//  3) /api/tables/:id/stream 以每秒 200 KiB 默认限速流式发送大表，
//     客户端中止时立即感知断连并停止推送（一秒内）；
//  4) 演练控制：限速调整、三次失败注入（先发若干字节再断 / 直接 500）、恢复；
//  5) 连接与事件遥测，供 Chrome/CDP 核查“中止时实际连接”。
// 运行：npm start  （默认 http://127.0.0.1:8000 ，PORT/HOST 可覆盖）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  TASK_ID,
  DEFAULT_RATE_BPS,
  ALL_DEFS,
  buildCatalogSummary,
  buildTableText,
} from './js/recipe-data.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const CHUNK_BYTES = 16 * 1024; // 16 KiB / 80ms ≈ 200 KiB/s

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.sha256': 'text/plain; charset=utf-8',
};

// ---------- 运行态：限速 / 故障注入 / 连接遥测 / 事件环 ----------
const drill = {
  rateBps: DEFAULT_RATE_BPS, // 默认即题设 200 KiB/s，保证中途可中止
  fault: null, // { kind:'http-500'|'reset-after', remaining, afterBytes, armedAt }
  recoverAt: null,
};
const connections = new Map(); // connId -> rec（保留最近 100 条）
let connSeq = 0;
const eventRing = [];
const EVENT_RING_MAX = 200;
function serverEvent(type, detail = {}) {
  const rec = { at: new Date().toISOString(), epoch: Date.now(), type, ...detail };
  eventRing.push(rec);
  if (eventRing.length > EVENT_RING_MAX) eventRing.shift();
  console.log(`[drill] ${type} ${JSON.stringify(detail)}`);
  return rec;
}

const payloadCache = new Map();
function getPayload(tableId) {
  if (payloadCache.has(tableId)) return payloadCache.get(tableId);
  const def = ALL_DEFS.find((d) => d.id === tableId);
  if (!def) return null;
  const text = buildTableText(def);
  const buf = Buffer.from(text, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const entry = { def, text, buf, sha256, bytes: buf.length };
  payloadCache.set(tableId, entry);
  return entry;
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ---------- 静态文件 ----------
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    return json(res, 403, { error: 'FORBIDDEN' });
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'NOT_FOUND', path: rel });
    fs.readFile(filePath, (readErr, buf) => {
      if (readErr) return json(res, 500, { error: 'READ_ERROR' });
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    });
  });
}

// ---------- 限速流式发送（中止感知） ----------
function handleStream(req, res, tableId, url) {
  const entry = getPayload(tableId);
  if (!entry) return json(res, 404, { error: 'TABLE_NOT_FOUND', tableId });

  const connId = ++connSeq;
  const rec = {
    connId,
    tableId,
    url: url.pathname + url.search,
    localPort: req.socket.localPort,
    remotePort: req.socket.remotePort,
    remoteAddress: req.socket.remoteAddress,
    startedAt: new Date().toISOString(),
    startedEpoch: Date.now(),
    state: 'open', // open | completed | client-abort | fault-reset | error
    bytesSent: 0,
    totalBytes: entry.bytes,
    chunks: 0,
    rateBps: drill.rateBps,
    lastChunkEpoch: null,
    closedAt: null,
    stopLatencyMs: null,
  };
  connections.set(connId, rec);
  while (connections.size > 100) {
    const firstKey = connections.keys().next().value;
    connections.delete(firstKey);
  }
  serverEvent('stream-open', { connId, tableId, remotePort: rec.remotePort, bytes: entry.bytes });

  // 故障注入：消耗一次配额。
  let activeFault = null;
  if (drill.fault && drill.fault.remaining > 0) {
    drill.fault.remaining -= 1;
    activeFault = { ...drill.fault };
    if (drill.fault.remaining <= 0) drill.fault = null;
    serverEvent('fault-consume', { connId, tableId, kind: activeFault.kind, remaining: drill.fault ? drill.fault.remaining : 0 });
    if (activeFault.kind === 'http-500') {
      rec.state = 'fault-500';
      rec.closedAt = new Date().toISOString();
      return json(res, 500, {
        error: 'DRILL_FAULT',
        kind: 'http-500',
        tableId,
        connId,
        message: '演练注入：服务端三次失败之一（HTTP 500）',
      }, { 'X-Drill-Fault': '1', 'X-Conn-Id': String(connId) });
    }
  }

  const qRate = url.searchParams.get('rate');
  const rateBps = qRate !== null && Number.isFinite(Number(qRate)) ? Math.max(0, Number(qRate)) : drill.rateBps;
  rec.rateBps = rateBps;

  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': entry.buf.length,
    'X-Table-Id': tableId,
    'X-Sha256': entry.sha256,
    'X-Bytes': String(entry.bytes),
    'X-Rate-Bps': String(rateBps),
    'X-Conn-Id': String(connId),
    'Cache-Control': 'no-store',
  });

  let offset = 0;
  let timer = null;
  let settled = false;
  const finish = (state) => {
    if (settled) return;
    settled = true;
    if (timer) clearInterval(timer);
    rec.state = state;
    rec.closedAt = new Date().toISOString();
    rec.stopLatencyMs = rec.lastChunkEpoch ? Date.now() - rec.lastChunkEpoch : 0;
    serverEvent('stream-close', {
      connId, tableId, state, bytesSent: rec.bytesSent,
      total: entry.bytes, chunks: rec.chunks,
      stopLatencyMs: rec.stopLatencyMs,
    });
  };

  // 客户端中止：req/res 关闭立即触发，绝不继续推字节。
  req.on('close', () => {
    if (!res.writableEnded) finish('client-abort');
    else finish('completed');
  });
  res.on('error', () => finish('error'));

  const pump = () => {
    if (settled || req.destroyed || res.destroyed) {
      return finish(req.destroyed ? 'client-abort' : rec.state === 'fault-reset' ? 'fault-reset' : 'error');
    }
    if (offset >= entry.buf.length) {
      try { res.end(); } catch { /* already gone */ }
      return finish('completed');
    }
    const end = Math.min(offset + CHUNK_BYTES, entry.buf.length);
    const slice = entry.buf.subarray(offset, end);
    offset = end;
    rec.bytesSent += slice.length;
    rec.chunks += 1;
    rec.lastChunkEpoch = Date.now();

    const ok = res.write(slice);
    if (!ok) {
      // 背压：drain 后继续（节拍定时器仍在，write 缓冲由 Node 处理）。
      res.once('drain', () => {});
    }
    // reset-after：把达到阈值的这一块也发出后再粗暴断连，模拟中途失败。
    if (activeFault && activeFault.kind === 'reset-after' && rec.bytesSent >= activeFault.afterBytes) {
      finish('fault-reset');
      try { res.socket.destroy(); } catch { /* noop */ }
      return;
    }
  };

  if (rateBps > 0) {
    const intervalMs = Math.max(1, Math.round((CHUNK_BYTES * 1000) / rateBps));
    pump(); // 首块立即发出，便于测试很快读到响应体
    timer = setInterval(pump, intervalMs);
    // 兜底：若事件循环异常，定时器也会在请求关闭时被清掉。
  } else {
    // 不限速：尽快分块发送（仍按块让出事件循环）。
    pump();
    timer = setInterval(pump, 1);
  }
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = url.pathname;

  try {
    if (p === '/api/health') {
      return json(res, 200, { ok: true, taskId: TASK_ID, service: 'paper-recipe-desk-036', ts: new Date().toISOString() });
    }

    if (p === '/api/catalog') {
      const catalog = buildCatalogSummary();
      for (const t of catalog.tables) {
        const entry = getPayload(t.id);
        if (entry) { t.sha256 = entry.sha256; t.bytes = entry.bytes; }
      }
      return json(res, 200, { ...catalog, drill: { rateBps: drill.rateBps, fault: drill.fault ? { ...drill.fault } : null } });
    }

    const streamMatch = p.match(/^\/api\/tables\/([^/]+)\/stream$/);
    if (streamMatch && req.method === 'GET') {
      return handleStream(req, res, decodeURIComponent(streamMatch[1]), url);
    }

    const recordMatch = p.match(/^\/api\/tables\/([^/]+)\/record$/);
    if (recordMatch && req.method === 'GET') {
      const tableId = decodeURIComponent(recordMatch[1]);
      const entry = getPayload(tableId);
      if (!entry) return json(res, 404, { error: 'TABLE_NOT_FOUND', tableId });
      const env = JSON.parse(entry.text);
      const batchRef = url.searchParams.get('batch') || 'B07';
      const seqRef = url.searchParams.get('seq') || '42';
      const { findItem } = await import('./js/recipe-data.js');
      const found = findItem(env, batchRef, seqRef);
      if (found.error) return json(res, 404, { error: found.error });
      return json(res, 200, {
        tableId, title: env.title, revision: env.revision, sha256: entry.sha256, bytes: entry.bytes,
        batch: { batchId: found.batch.batchId, batchCode: found.batch.batchCode, batchName: found.batch.batchName },
        item: found.item,
      });
    }

    if (p === '/api/drill/state' && req.method === 'GET') {
      return json(res, 200, {
        drill: { rateBps: drill.rateBps, fault: drill.fault ? { ...drill.fault } : null, recoverAt: drill.recoverAt },
        connections: [...connections.values()].slice(-30).reverse(),
        events: eventRing.slice(-60).reverse(),
      });
    }

    if (p === '/api/telemetry/connections' && req.method === 'GET') {
      return json(res, 200, { connections: [...connections.values()].reverse() });
    }

    if (p === '/api/drill/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.rateBps !== undefined) {
        const r = Number(body.rateBps);
        if (!Number.isFinite(r) || r < 0 || r > 100 * 1024 * 1024) return json(res, 400, { error: 'BAD_RATE' });
        drill.rateBps = Math.floor(r);
      }
      if (body.fault === null) drill.fault = null;
      if (body.fault && typeof body.fault === 'object') {
        const kind = body.fault.kind === 'http-500' ? 'http-500' : 'reset-after';
        const count = Math.min(10, Math.max(1, Number(body.fault.count || 3)));
        const afterBytes = Math.min(4 * 1024 * 1024, Math.max(0, Number(body.fault.afterBytes || 64 * 1024)));
        drill.fault = { kind, remaining: count, count, afterBytes, armedAt: new Date().toISOString() };
      }
      if (body.recover === true) {
        drill.fault = null;
        drill.rateBps = body.rateBps !== undefined ? Math.floor(Number(body.rateBps)) : 0; // 恢复后默认放开限速，合法重取快速完成
        drill.recoverAt = new Date().toISOString();
        serverEvent('drill-recover', { rateBps: drill.rateBps });
      }
      serverEvent('drill-config', { rateBps: drill.rateBps, fault: drill.fault ? { ...drill.fault } : null });
      return json(res, 200, { ok: true, drill: { rateBps: drill.rateBps, fault: drill.fault ? { ...drill.fault } : null } });
    }

    if (p === '/api/drill/arm-failures' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const count = Math.min(10, Math.max(1, Number(body.count || 3)));
      const kind = body.kind === 'http-500' ? 'http-500' : 'reset-after';
      const afterBytes = Math.min(4 * 1024 * 1024, Math.max(0, Number(body.afterBytes ?? 64 * 1024)));
      drill.fault = { kind, remaining: count, count, afterBytes, armedAt: new Date().toISOString() };
      serverEvent('arm-failures', { count, kind, afterBytes });
      return json(res, 200, { ok: true, fault: { ...drill.fault } });
    }

    if (p === '/api/drill/recover' && req.method === 'POST') {
      drill.fault = null;
      drill.rateBps = 0;
      drill.recoverAt = new Date().toISOString();
      serverEvent('drill-recover', { rateBps: 0 });
      return json(res, 200, { ok: true, drill: { rateBps: 0, fault: null, recoverAt: drill.recoverAt } });
    }

    if (p === '/api/drill/rate' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = Number(body.rateBps ?? DEFAULT_RATE_BPS);
      if (!Number.isFinite(r) || r < 0) return json(res, 400, { error: 'BAD_RATE' });
      drill.rateBps = Math.floor(r);
      serverEvent('drill-rate', { rateBps: drill.rateBps });
      return json(res, 200, { ok: true, rateBps: drill.rateBps });
    }

    if (p.startsWith('/api/')) return json(res, 404, { error: 'API_NOT_FOUND', path: p });

    return serveStatic(req, res, p);
  } catch (err) {
    if (err.message === 'BODY_TOO_LARGE') return json(res, 413, { error: 'BODY_TOO_LARGE' });
    console.error('[server]', err);
    if (!res.headersSent) return json(res, 500, { error: 'INTERNAL', message: String(err?.message || err) });
    try { res.destroy(); } catch { /* noop */ }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`paper-recipe-desk ${TASK_ID} on http://127.0.0.1:${PORT}/  (HOST=${HOST})`);
  console.log(`  目录概要: http://127.0.0.1:${PORT}/index.html`);
  console.log(`  流式默认限速: ${DEFAULT_RATE_BPS} B/s (200 KiB/s)；演练控制见页面“演练控制台”`);
});

// 优雅退出（测试脚本 spawn 后 kill 时不留句柄问题）。
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
