// 生成静态目录与各表完整 JSON（供任意静态服务器托管 / 离线复核）。
// 运行：npm run build:data  →  catalog.json, data/<tableId>.json, data/<tableId>.sha256
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ALL_DEFS, buildCatalogSummary, buildTableText } from '../js/recipe-data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const catalog = buildCatalogSummary();
// 静态目录补上 sha256（Node 侧口径，与 /api/catalog 动态接口一致）。
for (const t of catalog.tables) {
  const text = buildTableText(ALL_DEFS.find((d) => d.id === t.id));
  t.sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const file = path.join(DATA_DIR, `${t.id}.json`);
  fs.writeFileSync(file, text, 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, `${t.id}.sha256`), `${t.sha256}  ${t.id}.json\n`, 'utf8');
  console.log(`  ${t.id}  ${t.bytes} B  sha256:${t.sha256.slice(0, 16)}…`);
}
fs.writeFileSync(path.join(ROOT, 'catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');
console.log(`catalog.json written (${fs.statSync(path.join(ROOT, 'catalog.json')).size} B)`);
