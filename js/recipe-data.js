// 纸厂配方离线试验台 · 确定性数据引擎（浏览器与 Node 共用，零依赖）
// 场景常量严格对应任务描述：三条产线、十二批、每批 96 项、两份同名表、一次更正再发。
export const TASK_ID = 'fe-sec-036';
export const BATCH_COUNT = 12;
export const ITEMS_PER_BATCH = 96;
export const TOTAL_ITEMS = BATCH_COUNT * ITEMS_PER_BATCH; // 1152
export const DEFAULT_RATE_BPS = 200 * 1024; // 限速每秒 200 KiB = 204800 B/s
export const PENDING_BUDGET_BYTES = 12 * 1024 * 1024; // 三次失败后本地待清理量上限 12 MiB
export const ABORT_STOP_LIMIT_MS = 1000; // 中止后一秒内停止读取旧流
export const CATALOG_SUMMARY_LIMIT_MS = 2000; // 首览目录两秒内仅取概要
export const FRONTEND_PROGRAM_BUDGET = 148000; // 实收前端程序字节上限

export const LINES = [
  { id: 'L1', name: '1#生产线', short: '一线', machine: '1#纸机 · 夹网成形' },
  { id: 'L2', name: '2#生产线', short: '二线', machine: '2#纸机 · 长网成形' },
  { id: 'L3', name: '3#生产线', short: '三线', machine: '3#纸机 · 新月型成形器' },
];

// 两份同名配方表使用完全相同的名称；更正再发沿用同一名称并标 revision=2。
export const SAME_TITLE = '纸机配方试验表';

export const CATALOG_DEFS = [
  {
    id: 'PZ-TP-2612-L1',
    title: SAME_TITLE,
    lineId: 'L1',
    revision: 1,
    kind: 'primary',
    role: '同名表·一线初发',
    issuedAt: '2026-12-10T08:30:00+08:00',
    issuedBy: '纸厂工艺科',
    note: '十二批 × 96 项练习主表；值班员中途换线时下载的大表',
    seed: 261201,
  },
  {
    id: 'PZ-TP-2612-L2',
    title: SAME_TITLE,
    lineId: 'L2',
    revision: 1,
    kind: 'same-name',
    role: '同名表·二线发放',
    issuedAt: '2026-12-10T08:35:00+08:00',
    issuedBy: '纸厂工艺科',
    note: '与一线表同名不同号、不同读数；凭表号/产线/编号区分',
    seed: 261202,
  },
  {
    id: 'PZ-TP-2612-L1-R2',
    title: SAME_TITLE,
    lineId: 'L1',
    revision: 2,
    kind: 'correction',
    corrects: 'PZ-TP-2612-L1',
    role: '更正再发·一线第 2 版',
    issuedAt: '2026-12-10T16:20:00+08:00',
    issuedBy: '纸厂工艺科（更正再发）',
    note: '更正一次：按编号更正 6 处读数，其余字节与初发一致',
    seed: 261201,
    correction: true,
  },
  {
    id: 'PZ-TP-2612-L3',
    title: '三线成型配方试验表',
    lineId: 'L3',
    revision: 1,
    kind: 'normal',
    role: '三线专用表',
    issuedAt: '2026-12-10T08:40:00+08:00',
    issuedBy: '纸厂工艺科',
    note: '名称与一线/二线同名表不同，同样为十二批 × 96 项',
    seed: 261203,
  },
];

// 接班员仍可查询的“另一批完整旧表”：首访即由本机确定性生成并入库，不依赖网络。
export const LEGACY_DEF = {
  id: 'PZ-TP-2611-L3-OLD',
  title: '三线旧批配方试验表',
  lineId: 'L3',
  revision: 3,
  kind: 'legacy',
  role: '上月完整旧表·本机已收齐',
  issuedAt: '2026-11-20T10:00:00+08:00',
  issuedBy: '纸厂工艺科',
  note: '2026-11 批次完整旧表，已校验入库；换线/中止事故后仍须可查',
  seed: 261103,
};

export const ALL_DEFS = [...CATALOG_DEFS, LEGACY_DEF];

// 更正计划：全部用“批次 + 批内项号”定位，接班员凭编号核到具体读数。
export const CORRECTION_PLAN = [
  { batch: 'B03', seq: 17, field: 'mean', delta: 0.6, reason: '第03批第017项取样点编号错位，均值更正' },
  { batch: 'B07', seq: 42, field: 'mean', delta: -1.2, reason: '第07批第042项车速读数录入口径错误，均值更正（主核项）' },
  { batch: 'B07', seq: 58, field: 'mean', delta: 0.8, reason: '第07批第058项烘缸温度传感器偏差，均值更正' },
  { batch: 'B09', seq: 31, field: 'mean', delta: -0.4, reason: '第09批第031项施胶度誊写错误，均值更正' },
  { batch: 'B11', seq: 80, field: 'mean', delta: 1.1, reason: '第11批第080项定量目标值修订，均值更正' },
  { batch: 'B12', seq: 96, field: 'mean', delta: -0.7, reason: '第12批第096项末点读数复核后更正' },
];

const SECTIONS = ['备浆工段', '网部工段', '压榨工段', '干燥工段'];
const SHIFTS = ['甲班', '乙班', '丙班'];
const LEADERS = ['王建国', '李慧敏', '张志强', '陈海燕', '刘德海', '赵晓东'];

// 24 类工艺读数项 × 4 工段 = 每批 96 项。
const KINDS = [
  { key: 'basisWeight', name: '成纸定量', unit: 'g/m²', min: 68, max: 86, p: 1 },
  { key: 'moisture', name: '成品水分', unit: '%', min: 5.2, max: 7.4, p: 2 },
  { key: 'thickness', name: '纸张厚度', unit: 'μm', min: 78, max: 104, p: 1 },
  { key: 'bulk', name: '松厚度', unit: 'cm³/g', min: 1.35, max: 1.85, p: 2 },
  { key: 'breakingLength', name: '裂断长', unit: 'km', min: 3.8, max: 5.6, p: 2 },
  { key: 'burstIndex', name: '耐破指数', unit: 'kPa·m²/g', min: 2.1, max: 3.4, p: 2 },
  { key: 'tearIndex', name: '撕裂指数', unit: 'mN·m²/g', min: 5.2, max: 8.6, p: 2 },
  { key: 'brightness', name: '白度', unit: '%ISO', min: 78, max: 88, p: 1 },
  { key: 'opacity', name: '不透明度', unit: '%', min: 88, max: 96, p: 1 },
  { key: 'smoothness', name: '平滑度', unit: 's', min: 42, max: 96, p: 0 },
  { key: 'sizingDegree', name: '施胶度', unit: 's', min: 28, max: 64, p: 0 },
  { key: 'ph', name: '浆料 pH', unit: '', min: 6.6, max: 7.4, p: 2 },
  { key: 'consistency', name: '上网浆浓', unit: '%', min: 0.72, max: 1.18, p: 3 },
  { key: 'machineSpeed', name: '车速', unit: 'm/min', min: 720, max: 920, p: 0 },
  { key: 'beatingDegree', name: '打浆度', unit: '°SR', min: 32, max: 48, p: 0 },
  { key: 'wetWeight', name: '湿重', unit: 'g', min: 36, max: 52, p: 1 },
  { key: 'fillerRetention', name: '填料留着率', unit: '%', min: 72, max: 89, p: 1 },
  { key: 'dryerTemp', name: '烘缸表面温度', unit: '°C', min: 118, max: 138, p: 1 },
  { key: 'steamPressure', name: '蒸汽压力', unit: 'MPa', min: 0.42, max: 0.68, p: 2 },
  { key: 'vacuum', name: '真空箱真空度', unit: 'kPa', min: 42, max: 68, p: 0 },
  { key: 'lineLoad', name: '压榨线压', unit: 'kN/m', min: 120, max: 210, p: 0 },
  { key: 'flow', name: '浆料流量', unit: 'L/min', min: 2400, max: 3600, p: 0 },
  { key: 'level', name: '浆池液位', unit: '%', min: 55, max: 92, p: 1 },
  { key: 'yieldRate', name: '批次良品率', unit: '%', min: 95.2, max: 99.4, p: 2 },
];

const REMARK_TEMPLATES = [
  (c, k, b) => `${c}巡检记录：${k.name}（${k.unit || '无量纲'}）按编号 ${b} 复核，读数在允许带内，交接时以本编号为准。`,
  (c, k, b) => `${c}试验注记：${k.name}采样 10 次取均值，${b} 与批次台账一致；如需追溯请凭表号+批次+项号核对。`,
  (c, k, b) => `${c}值班复核：${k.name}测点编号 ${b}，仪表已校准，异常波动未超过公差；残件或中断表不得办理本项。`,
  (c, k, b) => `${c}配方试验：${k.name}目标区间 ${k.min}–${k.max} ${k.unit}，实测序列见 readings；编号 ${b} 为接班核验锚点。`,
  (c, k, b) => `${c}交接班注：本项读数已双人复核，更正只走更正再发版本；同名表须先核对表号与产线，禁止只按名称取数。`,
  (c, k, b) => `${c}离线试验表条目：${k.name}（${b}）随大表流式发放，接收完成且哈希校验通过后方可入库办理。`,
];

// 确定性 PRNG（mulberry32）
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rnd() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 纯 JS 32 位 FNV-1a，用于单条记录的 itemCrc（浏览器/Node 同结果）。
export function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function pad2(n) { return String(n).padStart(2, '0'); }
export function pad3(n) { return String(n).padStart(3, '0'); }

export function lineOf(lineId) { return LINES.find((l) => l.id === lineId) || LINES[0]; }
export function defOf(tableId) { return ALL_DEFS.find((d) => d.id === tableId); }

function roundTo(v, p) {
  const f = 10 ** p;
  return Math.round(v * f) / f;
}

// 生成单个“项”（96 项之一）。correction 仅在更正版命中计划时改写读数。
function buildItem(def, batchIndex, seq, rnd, correctionsByKey) {
  const batchId = `B${pad2(batchIndex + 1)}`;
  const kind = KINDS[(seq - 1) % KINDS.length];
  const section = SECTIONS[Math.floor((seq - 1) / KINDS.length) % SECTIONS.length];
  const itemCode = `${batchId}-${pad3(seq)}`;
  const fullCode = `${def.id}|${batchId}|${pad3(seq)}`;
  const target = roundTo((kind.min + kind.max) / 2, kind.p);
  const band = (kind.max - kind.min) * 0.18;
  const sampleCount = 10;
  const samples = [];
  let sum = 0;
  for (let i = 0; i < sampleCount; i++) {
    const v = target + (rnd() * 2 - 1) * band + (rnd() * 2 - 1) * band * 0.25;
    const rv = roundTo(v, kind.p);
    samples.push(rv);
    sum += rv;
  }
  let mean = roundTo(sum / sampleCount, kind.p);
  const corrKey = `${batchId}:${pad3(seq)}`;
  const corr = correctionsByKey.get(corrKey);
  let corrected = false;
  const correctionRecord = null;
  if (corr) {
    const oldValue = mean;
    mean = roundTo(mean + corr.delta, kind.p);
    samples[sampleCount - 1] = roundTo(samples[sampleCount - 1] + corr.delta, kind.p);
    corrected = true;
    return {
      seq, code: pad3(seq), itemCode, fullCode,
      section, point: `${kind.name}·${section}`,
      kindKey: kind.key, kindName: kind.name, unit: kind.unit,
      target, tolerance: roundTo(band * 1.6, kind.p),
      samples, mean,
      crc: itemCrc({ def, batchId, seq, kindKey: kind.key, samples, mean }),
      remark: REMARK_TEMPLATES[Math.floor(rnd() * REMARK_TEMPLATES.length)](section, kind, itemCode),
      corrected: true,
      correction: { plan: corr.reason, field: corr.field, oldValue, newValue: mean, at: def.issuedAt },
    };
  }
  return {
    seq, code: pad3(seq), itemCode, fullCode,
    section, point: `${kind.name}·${section}`,
    kindKey: kind.key, kindName: kind.name, unit: kind.unit,
    target, tolerance: roundTo(band * 1.6, kind.p),
    samples, mean,
    crc: itemCrc({ def, batchId, seq, kindKey: kind.key, samples, mean }),
    remark: REMARK_TEMPLATES[Math.floor(rnd() * REMARK_TEMPLATES.length)](section, kind, itemCode),
    corrected: false,
    correction: correctionRecord,
  };
}

function itemCrc({ def, batchId, seq, kindKey, samples, mean }) {
  // 只对读数内核取 CRC；编号/名称不参与，保证展示层改动不影响核验。
  return fnv1aHex(JSON.stringify([def.id, batchId, seq, kindKey, samples, mean]));
}

// 生成整份配方表信封（确定性：同 def 永远得到同一份字节）。
// 更正再发版沿用被更正表的随机基线，保证除计划内 6 项外读数/备注逐字节一致。
export function buildEnvelope(def) {
  const baseDef = def.correction ? (ALL_DEFS.find((d) => d.id === def.corrects) || def) : def;
  const rnd = mulberry32(baseDef.seed * 7919 + baseDef.id.length * 131 + (baseDef.revision || 1) * 17);
  const correctionsByKey = new Map();
  const appliedCorrections = [];
  if (def.correction) {
    for (const c of CORRECTION_PLAN) {
      correctionsByKey.set(`${c.batch}:${pad3(c.seq)}`, c);
    }
  }
  const batches = [];
  for (let b = 0; b < BATCH_COUNT; b++) {
    const batchId = `B${pad2(b + 1)}`;
    const month = '2026-12';
    const day = pad2(((b * 2 + 1) % 28) + 1);
    const items = [];
    for (let s = 1; s <= ITEMS_PER_BATCH; s++) {
      const item = buildItem(def, b, s, rnd, correctionsByKey);
      items.push(item);
      if (item.corrected) {
        appliedCorrections.push({
          batchId, seq: s, itemCode: item.itemCode, fullCode: item.fullCode,
          point: item.point, field: item.correction.field,
          oldValue: item.correction.oldValue, newValue: item.correction.newValue,
          unit: item.unit, reason: item.correction.plan,
        });
      }
    }
    const means = items.map((i) => i.mean);
    batches.push({
      batchId,
      batchCode: `PZ-B2612-${pad2(b + 1)}`,
      batchName: `第${pad2(b + 1)}批`,
      date: `${month}-${day}`,
      shift: SHIFTS[b % SHIFTS.length],
      leader: LEADERS[b % LEADERS.length],
      crew: `试验组 ${pad2((b % 6) + 1)}`,
      workshop: lineOf(def.lineId).name,
      environment: {
        temperatureC: roundTo(22 + rnd() * 4, 1),
        humidityPct: roundTo(52 + rnd() * 12, 1),
      },
      summary: {
        itemCount: ITEMS_PER_BATCH,
        meanOfMeans: roundTo(means.reduce((a, x) => a + x, 0) / means.length, 3),
        correctedCount: items.filter((i) => i.corrected).length,
      },
      items,
    });
  }
  const line = lineOf(def.lineId);
  return {
    format: 'paper-mill-recipe-table',
    formatVersion: 1,
    taskId: TASK_ID,
    tableId: def.id,
    title: def.title,
    lineId: def.lineId,
    lineName: line.name,
    lineMachine: line.machine,
    revision: def.revision,
    kind: def.kind,
    role: def.role,
    issuedAt: def.issuedAt,
    issuedBy: def.issuedBy,
    correctionOf: def.corrects || null,
    reissueNote: def.note,
    practice: {
      name: '十二批 × 96 项离线试验练习',
      batchCount: BATCH_COUNT,
      itemsPerBatch: ITEMS_PER_BATCH,
      totalItems: TOTAL_ITEMS,
    },
    correctionPlan: def.correction ? CORRECTION_PLAN : [],
    appliedCorrections,
    batches,
  };
}

// 紧凑序列化；服务端据此计字节与 SHA-256，客户端收到的字节必须与此一致。
export function serializeEnvelope(env) {
  return JSON.stringify(env);
}

export function buildTableText(def) {
  return serializeEnvelope(buildEnvelope(def));
}

// 目录概要：只含元数据与计数，绝不含 96 项读数体。
export function buildCatalogSummary() {
  return {
    taskId: TASK_ID,
    generatedAt: '2026-12-10T06:30:00+08:00',
    title: '纸厂配方离线试验目录（概要）',
    lines: LINES.map((l) => ({ ...l })),
    constants: {
      batchCount: BATCH_COUNT,
      itemsPerBatch: ITEMS_PER_BATCH,
      totalItems: TOTAL_ITEMS,
      defaultRateBps: DEFAULT_RATE_BPS,
      pendingBudgetBytes: PENDING_BUDGET_BYTES,
      abortStopLimitMs: ABORT_STOP_LIMIT_MS,
      catalogSummaryLimitMs: CATALOG_SUMMARY_LIMIT_MS,
      frontendProgramBudget: FRONTEND_PROGRAM_BUDGET,
    },
    sameTitle: SAME_TITLE,
    sameNameTables: CATALOG_DEFS.filter((d) => d.title === SAME_TITLE && d.kind !== 'correction').map((d) => d.id),
    tables: ALL_DEFS.map((d) => {
      const text = buildTableText(d);
      return {
        id: d.id,
        title: d.title,
        lineId: d.lineId,
        lineName: lineOf(d.lineId).name,
        revision: d.revision,
        kind: d.kind,
        role: d.role,
        issuedAt: d.issuedAt,
        issuedBy: d.issuedBy,
        corrects: d.corrects || null,
        note: d.note,
        seed: d.seed,
        bytes: BufferSafe_byteLength(text),
        batchCount: BATCH_COUNT,
        itemsPerBatch: ITEMS_PER_BATCH,
        totalItems: TOTAL_ITEMS,
        correctedCount: d.correction ? CORRECTION_PLAN.length : 0,
        correctedKeys: d.correction
          ? CORRECTION_PLAN.map((c) => ({ batch: c.batch, seq: c.seq, itemCode: `${c.batch}-${pad3(c.seq)}` }))
          : [],
        streamPath: `/api/tables/${d.id}/stream`,
        staticPath: `/data/${d.id}.json`,
        recordPath: `/api/tables/${d.id}/record`,
      };
    }),
  };
}

// 浏览器没有 Buffer；用 TextEncoder 计 UTF-8 字节，Node 下也一致。
export function BufferSafe_byteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return Buffer.byteLength(text, 'utf8');
}

// 按编号定位条目：tableId + batchId（B07）+ seq（42 或 042 或 B07-042）。
export function findItem(env, batchRef, seqRef) {
  const batchId = normalizeBatch(batchRef);
  const seq = normalizeSeq(seqRef);
  const batch = env.batches.find((b) => b.batchId === batchId);
  if (!batch) return { error: `批次编号不存在：${batchRef}（应为 B01–B12）` };
  const item = batch.items.find((i) => i.seq === seq);
  if (!item) return { error: `项号不存在：${seqRef}（应为 1–96）` };
  return { batch, item };
}

export function normalizeBatch(ref) {
  if (ref == null) return '';
  const m = String(ref).trim().toUpperCase().match(/B?0*(\d{1,2})$/);
  if (!m) return String(ref).trim().toUpperCase();
  const n = Number(m[1]);
  return n >= 1 && n <= BATCH_COUNT ? `B${pad2(n)}` : `B${pad2(n)}`;
}

export function normalizeSeq(ref) {
  if (ref == null) return NaN;
  const m = String(ref).trim().match(/(\d{1,3})$/);
  return m ? Number(m[1]) : Number(ref);
}

// 校验一份已接收信封的结构完整性（残件在此被拦下）。
export function validateEnvelope(env, expected) {
  const problems = [];
  if (!env || typeof env !== 'object') problems.push('响应体不是 JSON 对象');
  if (env?.format !== 'paper-mill-recipe-table') problems.push('format 标记不符');
  if (expected?.tableId && env?.tableId !== expected.tableId) problems.push(`表号不符：${env?.tableId} ≠ ${expected.tableId}`);
  if (!Array.isArray(env?.batches) || env.batches.length !== BATCH_COUNT) {
    problems.push(`批次数应为 ${BATCH_COUNT}，实际 ${env?.batches?.length ?? 0}`);
  } else {
    env.batches.forEach((b, bi) => {
      if (b.batchId !== `B${pad2(bi + 1)}`) problems.push(`第 ${bi + 1} 批编号异常：${b.batchId}`);
      if (!Array.isArray(b.items) || b.items.length !== ITEMS_PER_BATCH) {
        problems.push(`${b.batchId} 项数应为 ${ITEMS_PER_BATCH}，实际 ${b.items?.length ?? 0}`);
      } else {
        b.items.forEach((it, ii) => {
          if (it.seq !== ii + 1) problems.push(`${b.batchId} 第 ${ii + 1} 项序号异常：${it.seq}`);
          if (!Array.isArray(it.samples) || it.samples.length !== 10) problems.push(`${it.itemCode} 读数序列不完整`);
        });
      }
    });
  }
  return { ok: problems.length === 0, problems };
}
