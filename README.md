# 纸厂配方离线试验交接台（fe-sec-036）

纸厂向 **三条产线** 发放离线配方试验表：值班员下载十二批 × 每批 96 项的大表时中途换线，
旧流必须在一秒内停止、半截残件不得办理；此前已收齐的完整旧表仍须可按编号查询；
故障三次后的本地待清理量不得超过 12 MiB；恢复后允许合法重取，接班员凭「表号 + 批次 + 项号」核批次与读数。

本项目是一个**零运行时依赖、零构建**的原生 ES Module 前端 + 零依赖 Node 服务，
用确定性合成数据完整复现并核验上述全部约束。

## 运行

```bash
npm start            # = node server.js，默认 http://127.0.0.1:8000/
                     # 可用 PORT=8080 HOST=0.0.0.0 覆盖
# 也可以直接用任意静态服务器托管根目录（前端会自动降级为 static 模式，
# 目录读 /catalog.json、大表读 /data/<表号>.json，限速/故障可由 CDP/Playwright 注入）：
python3 -m http.server 8000
```

打开 `http://127.0.0.1:8000/index.html`。

端到端自查（真实 Chromium + CDP，46 项断言全过）：

```bash
npm install          # 仅核查脚本需要 playwright（应用本身无依赖）
npx playwright install chromium
npm run verify       # 产出 tests/evidence/<时间戳>/run-log.json 与 tests/verification.json
```

> ARM64 无 root 环境若 Chromium 缺系统库，可把 Debian arm64 的
> `libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2
> libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libgbm1 libasound2 libxfixes3
> libdbus-1-3 libwayland-server0 …` 用 `apt-get download` + `dpkg-deb -x` 解到
> 本地目录，再 `LD_LIBRARY_PATH=<解包目录>/usr/lib/aarch64-linux-gnu:<解包目录>/lib/aarch64-linux-gnu`
> 运行 `npm run verify`。

最近一次本机核查：**46/46 通过**（Chromium 159 headless-shell / arm64），关键实测：

| 题设约束 | 实测 |
| --- | --- |
| 首览目录 2 s 内仅取概要 | 目录渲染 105–157 ms；前 2 s 无 `/stream`、`/data/` 请求，仅程序资源 + `/api/catalog` |
| 实收前端程序 < 148 000 B | CDP 编码口径 **110 385 B**（HTML+CSS+5 个 JS 模块，磁盘正文约 108 KB） |
| 限速 200 KiB/s | 服务端按 16 KiB/80 ms 分块（=204 800 B/s）；1.2 s 实发 229 376 B |
| 中止后 1 s 内停止旧流 | 应用实测停止延迟 **1–2 ms**；CDP `loadingFailed=net::ERR_ABORTED` 延迟 ~50 ms；服务端连接即时记为 `client-abort`，connId 与响应头 `X-Conn-Id` 一致 |
| Chrome 记录已读响应体 / 实际连接 / 重取完成时刻 / 待清理量 | 证据见 `tests/evidence/<最新>/chrome-abort-record.json`、`chrome-refetch-complete.json`、`chrome-three-failures-pending.json` |
| 残件不能办理 | 仅「完整字节 + SHA-256 相符 + 12×96 结构校验通过」才写入 IndexedDB `tables`；中断/失败片段入 `pending`，对残件执行核验返回 `NOT_ARCHIVED` |
| 另一批完整旧表继续可查 | 首访即确定性生成并入库 `PZ-TP-2611-L3-OLD`（三线 2026-11 旧表，12×96），事故期间 UI/探针均可按编号核验，CRC 一致 |
| 三次失败后本地待清理 ≤ 12 MiB | 注入 3 次断流后待清理 **311 296 B（0.297 MiB）/ 4 份**；`navigator.storage.estimate().usage` 0.254 MiB；存储层有 12 MiB 硬预算与每表 6 份裁剪 |
| 恢复后合法重取 | 「恢复服务」清故障并放开限速；L1 重取 50 ms 完成，完成时刻写入 `#obs-refetch-at` 的 `dataset.epoch` 且与事件一致，SHA-256 与地面真值一致 |
| 凭编号核批次与读数 | L1 `B07-042` 均值 129.6 °C、10 个读数、记录 CRC 一致；更正版 R2 同项 `129.6 → 128.4 °C`，差异与原因逐字可见 |
| 静态托管 + CDP 限速降级 | `python3 -m http.server` 下自动 static 模式；CDP 限速 200 KiB/s 中止 stop=0 ms；解除后重取哈希一致 |

## 数据模型（固定种子，可复现）

- 三条产线：`L1 1#生产线`、`L2 2#生产线`、`L3 3#生产线`。
- 每份练习表含 **12 批（`B01…B12`）× 96 项（批内 `001…096`）= 1152 个编号读数项**；
  每项含检测点（24 类工艺读数 × 4 工段）、目标/容差、10 次采样、均值、FNV-1a 记录 CRC 与中文试验注记。
- **两份同名配方表**（标题逐字相同 `纸机配方试验表`）：
  - `PZ-TP-2612-L1`（一线，初发 v1，值班员中途换线的大表，588 008 B，sha256 `f67a76c9…`）
  - `PZ-TP-2612-L2`（二线，同名不同号、读数不同，587 114 B）
- **再发一次更正**：`PZ-TP-2612-L1-R2`（一线 v2，沿用被更正表的随机基线，仅 6 个编号项读数变化：
  `B03-017、B07-042、B07-058、B09-031、B11-080、B12-096`；主核项 `B07-042` 129.6→128.4 °C）。
- 完整旧表：`PZ-TP-2611-L3-OLD`（三线 2026-11 旧批，首访由前端确定性生成并入库）。
- 数据引擎 `js/recipe-data.js` 为浏览器/Node 同构 ESM；`scripts/build-data.mjs` 生成
  `catalog.json` 与 `data/<表号>.json(.sha256)` 静态产物（`npm run build:data`）。

## 服务端接口（`server.js`，零依赖）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查 |
| `GET /api/catalog` | **目录概要**：产线、表元数据、计数、字节、SHA-256、更正清单、演练配置；不含读数体 |
| `GET /api/tables/:id/stream` | 大表流式发送；默认 200 KiB/s 分块限速（`?rate=0` 不限速）；响应头 `X-Conn-Id / X-Sha256 / X-Bytes / X-Rate-Bps`；客户端断连立即停推并记录 `client-abort` |
| `GET /api/tables/:id/record?batch=B07&seq=42` | 按编号返回单条权威读数（接班核验的服务器口径） |
| `POST /api/drill/rate` | `{rateBps}` 调整/解除限速 |
| `POST /api/drill/arm-failures` | `{count:3,kind:'reset-after'|'http-500',afterBytes:65536}` 注入后续 N 次失败 |
| `POST /api/drill/recover` | 清故障并放开限速，记录恢复时刻 |
| `GET /api/drill/state`、`GET /api/telemetry/connections` | 演练状态、连接遥测（connId/四元组/字节/状态/停止延迟）、事件环 |

## 前端结构

```
index.html            应用外壳：产线切换、目录概要、详情/下载、编号核验、档案、待清理、演练控制台、事件日志、四项核查读数条
css/app.css           紧凑响应式样式（≤980px 两栏转单栏，≤560px 观测条单列）
js/recipe-data.js     确定性数据引擎 + 常量 + 编号归一化 + 信封结构校验（浏览器/Node 共用）
js/hash.js            SHA-256（WebCrypto 优先，非安全上下文回退纯 JS 实现）
js/storage.js         IndexedDB：tables（完整表）/ pending（残件，12 MiB 硬预算+裁剪）/ meta / ledger（交接台账）
js/downloader.js      流式下载管理器：AbortController、逐块读取、进度/速率、3 次自动重试、
                      哈希+结构校验后原子入库、中止/失败残件留痕、事件环与 waitFor
js/app.js             UI 渲染与接线、换线/选表即停无关旧流、编号核验、演练面板、window.__paper 探针
catalog.json data/    构建生成的静态目录与完整表（静态托管降级用）
tests/verify.mjs      Playwright + CDP 46 项端到端核查（本仓库的自查脚本，非应用依赖）
tests/evidence/       最近一次绿跑的截图、Chrome 记录 JSON、run-log.json、verification.json
scripts/build-data.mjs  重新生成静态数据
```

### 关键正确性设计

1. **单前景流不变量**：切换产线、选择别的表、或启动新下载时，立即 `abort()` 所有无关活动流；
   中止后读取循环与服务端定时器都在毫秒级停止，绝不继续处理与当前选择无关的字节。
2. **残件不办理**：下载字节先组装并校验 SHA-256（对比目录/响应头）与 `12×96` 结构，
   任一不符只写 `pending` 残件；只有完整校验通过才写 `tables` 档案，核验面板只列出完整表。
3. **旧表可查与事故隔离**：内置完整旧表在首访时确定性入库，不依赖网络；
   中止/失败只影响对应表的状态，其他档案、目录、核验全程可用。
4. **待清理量有界**：残件按次保留、同表最多 6 份、全局超过 12 MiB 先丢最旧；
   完整表入库后自动清除该表残件；可一键清理并即时归零。
5. **可观测/可核查**：页内观测条与 `window.__paper` 探针暴露题设四项记录的同一口径；
   服务端连接遥测用 `X-Conn-Id` 与 Chrome CDP 的实际连接对应。

### 可编程探针 `window.__paper`

```js
__paper.mode()                         // 'api' | 'static'
__paper.catalog()                      // 目录概要（含 sha256）
__paper.state()                        // 选择、档案摘要、会话状态、metrics
__paper.selectLine('L2')               // 换线（自动中止其他产线旧流）
__paper.selectTable('PZ-TP-2612-L1')
__paper.download('PZ-TP-2612-L1', { trigger: 'initial' })
__paper.refetch('PZ-TP-2612-L1')       // 恢复后的合法重取（trigger='refetch' 记完成时刻）
__paper.abort('PZ-TP-2612-L1')
__paper.verify({ tableId, batch: 'B07', seq: 42 })   // 凭编号核验，返回 {ok,crcOk,item}
__paper.archive()                      // IndexedDB 中全部完整表
__paper.pendingReport()                // {bytes,count,withinBudget,entries}（12 MiB 预算）
__paper.cleanupPending()               // 清理残件
__paper.ledger()                       // 只追加交接核验台账
__paper.events() / __paper.waitFor(type, opts)
__paper.metrics.lastAbort              // {tableId,reason,readBytes,totalBytes,stopLatencyMs,conn}
__paper.metrics.lastRefetchComplete    // 重取完成时刻记录
__paper.drill.setRate(204800) / armFailures({count:3}) / recover()
__paper.storageEstimate()              // navigator.storage.estimate()
```

## 说明

所有单位与阈值（200 KiB/s = 204 800 B/s、12 MiB = 12 582 912 B、148 000 B、1000 ms、2000 ms）
均为固定常量，集中在 `js/recipe-data.js` 与 `tests/verify.mjs`。数据为虚构的确定性合成数据，
种子固定，不涉及真实纸厂数据。
