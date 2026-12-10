// 本机存储：已收齐并校验通过的完整表（tables）、失败/中止留下的待清理残件（pending）、
// 元数据与交接台账（meta/ledger）。全部使用 IndexedDB，无第三方依赖。
// 待清理残件按 tableId 只保留最近若干份并受总预算约束，确保“三次失败后本地待清理量 ≤ 12 MiB”。
import { PENDING_BUDGET_BYTES } from './recipe-data.js';

const DB_NAME = 'paper-recipe-desk-036';
const DB_VERSION = 1;
const STORE_TABLES = 'tables'; // keyPath id ：完整已入库表
const STORE_PENDING = 'pending'; // keyPath key ：残件片段
const STORE_META = 'meta'; // keyPath key ：种子标记 / 计数
const STORE_LEDGER = 'ledger'; // keyPath id ：交接核验台账（只追加）

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TABLES)) db.createObjectStore(STORE_TABLES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_PENDING)) db.createObjectStore(STORE_PENDING, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(STORE_LEDGER)) {
        const s = db.createObjectStore(STORE_LEDGER, { keyPath: 'id' });
        s.createIndex('at', 'at');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, store, mode = 'readonly') {
  return db.transaction(store, mode).objectStore(store);
}
function reqAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

class DeskStorage {
  constructor() { this.dbp = openDb(); }

  async putTable(record) {
    const db = await this.dbp;
    await reqAsPromise(tx(db, STORE_TABLES, 'readwrite').put(record));
    return record;
  }
  async getTable(id) {
    const db = await this.dbp;
    return reqAsPromise(tx(db, STORE_TABLES).get(id));
  }
  async listTables() {
    const db = await this.dbp;
    return reqAsPromise(tx(db, STORE_TABLES).getAll());
  }
  async deleteTable(id) {
    const db = await this.dbp;
    await reqAsPromise(tx(db, STORE_TABLES, 'readwrite').delete(id));
  }

  // 记录一份残件（保留每次失败/中止的真实字节，供“三次失败后待清理量”核查）。
  // 约束：同一表最多保留最近 6 份；全局总量受 12 MiB 硬预算保护，超量先丢最旧。
  async putPending(entry) {
    const db = await this.dbp;
    const store = tx(db, STORE_PENDING, 'readwrite');
    await reqAsPromise(store.put(entry));
    let all = await reqAsPromise(store.getAll());
    const byTable = new Map();
    for (const r of all) {
      if (!byTable.has(r.tableId)) byTable.set(r.tableId, []);
      byTable.get(r.tableId).push(r);
    }
    for (const [tableId, rows] of byTable) {
      rows.sort((a, b) => (a.createdEpoch || 0) - (b.createdEpoch || 0));
      while (rows.length > 6) {
        const old = rows.shift();
        await reqAsPromise(store.delete(old.key));
      }
    }
    all = await reqAsPromise(store.getAll());
    all.sort((a, b) => (a.createdEpoch || 0) - (b.createdEpoch || 0));
    let total = all.reduce((a, r) => a + (r.bytes || 0), 0);
    for (const old of all) {
      if (total <= PENDING_BUDGET_BYTES) break;
      await reqAsPromise(store.delete(old.key));
      total -= old.bytes || 0;
    }
    return this.pendingReport();
  }

  // 某表完整表入库后，其残件已被取代，清除该表的待清理片段。
  async clearPendingForTable(tableId) {
    const db = await this.dbp;
    const store = tx(db, STORE_PENDING, 'readwrite');
    const all = await reqAsPromise(store.getAll());
    let freed = 0;
    for (const r of all) {
      if (r.tableId === tableId) {
        freed += r.bytes || 0;
        await reqAsPromise(store.delete(r.key));
      }
    }
    return { freedBytes: freed, report: await this.pendingReport() };
  }

  async listPending() {
    const db = await this.dbp;
    return reqAsPromise(tx(db, STORE_PENDING).getAll());
  }

  async pendingReport() {
    const entries = await this.listPending();
    const bytes = entries.reduce((a, e) => a + (e.bytes || 0), 0);
    return {
      bytes,
      budgetBytes: PENDING_BUDGET_BYTES,
      withinBudget: bytes <= PENDING_BUDGET_BYTES,
      count: entries.length,
      entries: entries.map((e) => ({
        key: e.key, tableId: e.tableId, attempt: e.attempt, reason: e.reason,
        bytes: e.bytes, createdAt: e.createdAt,
      })),
    };
  }

  async clearPending() {
    const db = await this.dbp;
    const store = tx(db, STORE_PENDING, 'readwrite');
    const all = await reqAsPromise(store.getAll());
    const freed = all.reduce((a, e) => a + (e.bytes || 0), 0);
    await reqAsPromise(store.clear());
    return { cleared: all.length, freedBytes: freed, report: await this.pendingReport() };
  }

  async getMeta(key, fallback = null) {
    const db = await this.dbp;
    const row = await reqAsPromise(tx(db, STORE_META).get(key));
    return row ? row.value : fallback;
  }
  async setMeta(key, value) {
    const db = await this.dbp;
    await reqAsPromise(tx(db, STORE_META, 'readwrite').put({ key, value }));
  }

  async appendLedger(entry) {
    const db = await this.dbp;
    await reqAsPromise(tx(db, STORE_LEDGER, 'readwrite').put(entry));
    return entry;
  }
  async listLedger() {
    const db = await this.dbp;
    return reqAsPromise(tx(db, STORE_LEDGER).getAll());
  }

  // 估算浏览器侧总占用（含已入库表 + 残件），供 Chrome 核查口径对照。
  async estimate() {
    if (navigator.storage?.estimate) {
      try { return await navigator.storage.estimate(); } catch { /* fallthrough */ }
    }
    const [tables, pending] = await Promise.all([this.listTables(), this.listPending()]);
    const usage = tables.reduce((a, t) => a + (t.storedBytes || 0), 0)
      + pending.reduce((a, e) => a + (e.bytes || 0), 0);
    return { usage, quota: null };
  }
}

export const deskStorage = new DeskStorage();
