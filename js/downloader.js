// 流式下载管理器：
//  - fetch + ReadableStream 逐块读取，进度/速率可观测；
//  - AbortController 中止后立即停止读取旧流，并实测停止延迟（题设 ≤1s）；
//  - 只有“完整字节 + SHA-256 相符 + 12×96 结构校验通过”才写入已收齐档案；
//  - 中止/失败的残件进入 pending 待清理队列（有 12 MiB 硬预算），绝不办理；
//  - 瞬时失败最多自动重试到第 3 次；用户中止不重试；
//  - 所有关键动作进入事件环，供界面与 window.__paper 探针 / Chrome 核查。
import { deskStorage } from './storage.js';
import { sha256Hex } from './hash.js';
import { validateEnvelope } from './recipe-data.js';

const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [250, 500];
const PROGRESS_EMIT_MS = 80;

let jobSeq = 0;

class Emitter {
  constructor() { this.listeners = new Map(); this.events = []; }
  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }
  emit(type, data = {}) {
    const rec = { type, at: new Date().toISOString(), epoch: Date.now(), ...data };
    this.events.push(rec);
    if (this.events.length > 300) this.events.shift();
    for (const fn of this.listeners.get(type) || []) {
      try { fn(rec); } catch (e) { console.error('listener error', e); }
    }
    for (const fn of this.listeners.get('*') || []) {
      try { fn(rec); } catch { /* noop */ }
    }
    return rec;
  }
  async waitFor(type, { timeoutMs = 30000, predicate = () => true } = {}) {
    return new Promise((resolve, reject) => {
      const hit = this.events.find((e) => e.type === type && predicate(e));
      if (hit) return resolve(hit);
      const off = this.on(type, (e) => {
        if (predicate(e)) { clearTimeout(t); off(); resolve(e); }
      });
      const t = setTimeout(() => { off(); reject(new Error(`waitFor ${type} 超时`)); }, timeoutMs);
    });
  }
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength || c.length; }
  return out;
}

export class DownloadManager extends Emitter {
  constructor() {
    super();
    this.jobs = new Map(); // jobId -> job
    this.activeByTable = new Map(); // tableId -> jobId
    this.metrics = {
      readBytesAtAbort: null,
      lastAbort: null,
      lastCompletion: null,
      lastRefetchComplete: null,
      pending: { bytes: 0, count: 0, withinBudget: true },
      failuresByTable: new Map(),
    };
    this.pendingReport = null;
  }

  jobOfTable(tableId) {
    const id = this.activeByTable.get(tableId);
    return id ? this.jobs.get(id) : null;
  }
  activeJobs() {
    return [...this.jobs.values()].filter((j) => j.state === 'downloading' || j.state === 'retrying' || j.state === 'queued');
  }

  // 启动一次下载。trigger: 'initial' | 'refetch' | 'manual'
  async start(summary, { mode = 'api', trigger = 'initial', operator = '值班员' } = {}) {
    // 任一时刻只允许一条与当前选择相关的前景流：启动新目标前，中止所有其他活动旧流
    // （包括同表的旧尝试），杜绝“换了选择，后台还在读无关字节”。
    for (const j of this.activeJobs()) {
      this.abort(j.id, j.tableId === summary.id ? 'replace' : 'switch-table');
    }

    const jobId = `job-${++jobSeq}-${Date.now().toString(36)}`;
    const job = {
      id: jobId,
      tableId: summary.id,
      title: summary.title,
      lineId: summary.lineId,
      revision: summary.revision,
      mode,
      trigger,
      operator,
      url: mode === 'api' ? summary.streamPath : summary.staticPath,
      expectedSha: summary.sha256 || null,
      expectedBytes: summary.bytes || null,
      state: 'queued',
      attempts: 0,
      received: 0,
      total: summary.bytes || 0,
      rateBps: 0,
      startedEpoch: Date.now(),
      finishedEpoch: null,
      controller: new AbortController(),
      conn: null,
      abortInfo: null,
      completion: null,
      failures: [],
      cancelled: false,
      cancelReason: null,
      chunks: [],
      lastProgressEmit: 0,
      lastChunkEpoch: null,
      rateSamples: [],
    };
    this.jobs.set(jobId, job);
    this.activeByTable.set(summary.id, jobId);
    this.emit('job-start', { jobId, tableId: summary.id, trigger, url: job.url, mode });
    this.#run(job, summary);
    return job;
  }

  // 中止任务（默认当前表的活动任务）。reason: 'user' | 'switch-line' | 'switch-table' | 'replace'
  abort(jobIdOrTableId, reason = 'user') {
    let job = this.jobs.get(jobIdOrTableId);
    if (!job) {
      const jid = this.activeByTable.get(jobIdOrTableId);
      job = jid ? this.jobs.get(jid) : null;
    }
    if (!job || job.finished) return null;
    job.cancelReason = reason;
    job.cancelled = true;
    job.abortCalledEpoch = performance.now();
    try { job.controller.abort(); } catch { /* noop */ }
    this.emit('abort-called', { jobId: job.id, tableId: job.tableId, reason, received: job.received });
    return job;
  }

  // 切换产线/选别的表时，中止所有与当前选择无关的活动旧流。
  abortAllExcept(tableId, reason = 'switch') {
    const stopped = [];
    for (const job of this.activeJobs()) {
      if (tableId && job.tableId === tableId) continue;
      this.abort(job.id, reason);
      stopped.push({ jobId: job.id, tableId: job.tableId });
    }
    return stopped;
  }

  async #stagePending(job, { reason, attempt, partialBytes, data, extra = {} }) {
    try {
      const key = `${job.tableId}:${job.id}:a${attempt}:${reason}`;
      const entry = {
        key,
        tableId: job.tableId,
        jobId: job.id,
        attempt,
        reason, // 'aborted' | 'failed' | 'invalid'
        bytes: partialBytes || 0,
        data: data || new Uint8Array(0),
        createdAt: new Date().toISOString(),
        createdEpoch: Date.now(),
        connId: job.conn?.connId || null,
        url: job.url,
        ...extra,
      };
      this.pendingReport = await deskStorage.putPending(entry);
      this.metrics.pending = {
        bytes: this.pendingReport.bytes,
        count: this.pendingReport.count,
        withinBudget: this.pendingReport.withinBudget,
      };
      this.emit('pending-updated', { report: this.pendingReport });
      return this.pendingReport;
    } catch (e) {
      console.warn('stage pending failed', e);
      return null;
    }
  }

  async refreshPending() {
    this.pendingReport = await deskStorage.pendingReport();
    this.metrics.pending = {
      bytes: this.pendingReport.bytes,
      count: this.pendingReport.count,
      withinBudget: this.pendingReport.withinBudget,
    };
    this.emit('pending-updated', { report: this.pendingReport });
    return this.pendingReport;
  }

  async clearPending() {
    const r = await deskStorage.clearPending();
    this.pendingReport = r.report;
    this.metrics.pending = { bytes: r.report.bytes, count: r.report.count, withinBudget: r.report.withinBudget };
    this.emit('pending-cleared', r);
    return r;
  }

  #recordFailure(job, attempt, detail) {
    job.failures.push({ attempt, at: new Date().toISOString(), ...detail });
    const arr = this.metrics.failuresByTable.get(job.tableId) || [];
    arr.push({ attempt, ...detail, at: Date.now() });
    this.metrics.failuresByTable.set(job.tableId, arr);
    this.emit('attempt-failed', { jobId: job.id, tableId: job.tableId, attempt, ...detail });
  }

  async #run(job, summary) {
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (job.cancelled) break;
      job.attempts = attempt;
      job.state = attempt === 1 ? 'downloading' : 'retrying';
      job.chunks = [];
      job.received = 0;
      job.rateSamples = [];
      this.emit('attempt-start', { jobId: job.id, tableId: job.tableId, attempt });

      let response = null;
      let reader = null;
      try {
        response = await fetch(job.url, {
          signal: job.controller.signal,
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        job.conn = {
          connId: response.headers.get('x-conn-id'),
          sha: response.headers.get('x-sha256'),
          rateBps: response.headers.get('x-rate-bps'),
          url: response.url || job.url,
          status: response.status,
        };
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          const err = new Error(`HTTP ${response.status} ${errText.slice(0, 160)}`);
          err.kind = 'http'; err.status = response.status;
          throw err;
        }
        if (!response.body) throw new Error('响应没有可读流');

        reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (job.cancelled) { try { await reader.cancel(); } catch { /* noop */ } break; }
          const now = performance.now();
          if (job.lastChunkEpoch) {
            const dt = Math.max(1, now - job.lastChunkEpoch);
            job.rateSamples.push(value.byteLength / (dt / 1000));
            if (job.rateSamples.length > 20) job.rateSamples.shift();
            job.rateBps = job.rateSamples.reduce((a, b) => a + b, 0) / job.rateSamples.length;
          }
          job.lastChunkEpoch = now;
          job.chunks.push(value);
          job.received += value.byteLength || value.length;
          if (now - job.lastProgressEmit >= PROGRESS_EMIT_MS) {
            job.lastProgressEmit = now;
            this.emit('progress', {
              jobId: job.id, tableId: job.tableId, attempt,
              received: job.received, total: job.total || job.received,
              rateBps: Math.round(job.rateBps),
            });
          }
        }

        if (job.cancelled) {
          // 取消发生在读取循环中（abort 通常以 AbortError 抛出，走到 catch）。
          throw new DOMException('Aborted', 'AbortError');
        }

        // 正常读完：组装字节并做完整性校验。
        const bytes = concatBytes(job.chunks, job.received);
        const sha = await sha256Hex(bytes);
        const shaOk = !job.expectedSha || sha === job.expectedSha;
        let env = null; let parseError = null;
        try { env = JSON.parse(new TextDecoder().decode(bytes)); }
        catch (e) { parseError = String(e.message || e); }
        const validation = env ? validateEnvelope(env, { tableId: job.tableId }) : { ok: false, problems: ['JSON 解析失败：' + parseError] };

        if (!shaOk || !validation.ok) {
          const reason = !shaOk ? 'sha256-mismatch' : 'structure-invalid';
          this.#recordFailure(job, attempt, { kind: 'invalid', reason, shaOk, problems: validation.problems, received: job.received });
          await this.#stagePending(job, { reason: 'invalid', attempt, partialBytes: job.received, data: bytes, extra: { problems: validation.problems } });
          // 残件不可办理；完整性失败不做无意义重试（同一字节必然再次失败）。
          job.state = 'invalid';
          job.finishedEpoch = Date.now();
          job.completion = null;
          this.emit('download-invalid', { jobId: job.id, tableId: job.tableId, shaOk, problems: validation.problems, received: job.received });
          this.#finishJob(job);
          return job;
        }

        // 全部通过 → 原子入库为“已收齐完整表”。
        const stored = {
          id: job.tableId,
          tableId: job.tableId,
          title: env.title,
          lineId: env.lineId,
          lineName: env.lineName,
          revision: env.revision,
          kind: env.kind,
          role: env.role,
          issuedAt: env.issuedAt,
          completedAt: new Date().toISOString(),
          completedEpoch: Date.now(),
          trigger: job.trigger,
          operator: job.operator,
          source: 'download',
          sha256: sha,
          bytes: bytes.length,
          storedBytes: bytes.length,
          durationMs: Date.now() - job.startedEpoch,
          env,
        };
        await deskStorage.putTable(stored);
        await deskStorage.clearPendingForTable(job.tableId);
        const completion = {
          tableId: job.tableId,
          title: job.title,
          revision: job.revision,
          at: stored.completedAt,
          epoch: stored.completedEpoch,
          durationMs: stored.durationMs,
          bytes: bytes.length,
          sha256: sha,
          attempt,
          trigger: job.trigger,
          connId: job.conn?.connId || null,
        };
        job.state = 'complete';
        job.finishedEpoch = Date.now();
        job.completion = completion;
        this.metrics.lastCompletion = completion;
        if (job.trigger === 'refetch') this.metrics.lastRefetchComplete = completion;
        this.emit('download-complete', { jobId: job.id, ...completion });
        this.#finishJob(job);
        return job;
      } catch (err) {
        const aborted = job.cancelled || err?.name === 'AbortError' || err?.name === 'AbortError';
        if (aborted) {
          // 用户/换线中止：立刻收尾，残件入待清理但不办理；不重试。
          const stopLatencyMs = job.abortCalledEpoch ? Math.round(performance.now() - job.abortCalledEpoch) : null;
          const partial = job.chunks.length ? concatBytes(job.chunks, job.received) : new Uint8Array(0);
          job.state = 'aborted';
          job.finishedEpoch = Date.now();
          job.abortInfo = {
            jobId: job.id,
            tableId: job.tableId,
            title: job.title,
            reason: job.cancelReason,
            at: new Date().toISOString(),
            epoch: Date.now(),
            readBytes: job.received,
            totalBytes: job.total || null,
            stopLatencyMs,
            lastChunkEpoch: job.lastChunkEpoch,
            conn: job.conn ? { ...job.conn } : null,
            url: job.url,
          };
          this.metrics.readBytesAtAbort = { tableId: job.tableId, jobId: job.id, readBytes: job.received, totalBytes: job.total || null, at: job.abortInfo.at };
          this.metrics.lastAbort = job.abortInfo;
          await this.#stagePending(job, { reason: 'aborted', attempt, partialBytes: job.received, data: partial, extra: { stopLatencyMs, abortReason: job.cancelReason } });
          this.emit('stream-stopped', { jobId: job.id, ...job.abortInfo });
          this.#finishJob(job);
          return job;
        }

        // 瞬时失败（网络中断 / 5xx / 断流）：记录并按策略重试。
        const kind = err.kind || (err.status ? 'http' : 'network');
        this.#recordFailure(job, attempt, { kind, status: err.status || null, message: String(err.message || err).slice(0, 200), received: job.received });
        const partial = job.chunks.length ? concatBytes(job.chunks, job.received) : new Uint8Array(0);
        await this.#stagePending(job, { reason: 'failed', attempt, partialBytes: job.received, data: partial, extra: { error: String(err.message || err).slice(0, 200) } });
        lastError = err;
        if (attempt < MAX_ATTEMPTS && !job.cancelled) {
          job.state = 'retrying';
          const backoff = RETRY_BACKOFF_MS[attempt - 1] ?? 500;
          this.emit('retry-scheduled', { jobId: job.id, tableId: job.tableId, nextAttempt: attempt + 1, backoffMs: backoff });
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        break;
      } finally {
        try { reader?.releaseLock?.(); } catch { /* noop */ }
      }
    }

    // 三次失败仍未成功。
    job.state = 'failed-strikes';
    job.finishedEpoch = Date.now();
    job.completion = null;
    const report = await this.refreshPending();
    this.emit('three-failures', {
      jobId: job.id, tableId: job.tableId, attempts: job.attempts,
      failures: job.failures, pending: report,
      pendingBytes: report.bytes, withinBudget: report.withinBudget,
      budgetBytes: report.budgetBytes,
    });
    this.#finishJob(job);
    return job;
  }

  #finishJob(job) {
    if (this.activeByTable.get(job.tableId) === job.id) this.activeByTable.delete(job.tableId);
    this.emit('job-finished', { jobId: job.id, tableId: job.tableId, state: job.state });
  }
}

export const downloadManager = new DownloadManager();
