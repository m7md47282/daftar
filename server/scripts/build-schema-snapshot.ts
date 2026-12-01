// Regenerates the product section of db/schema.sql from db/migrations-product, in order.
// Everything above the marker is the audited core snapshot and is kept as is; below it, each product
// migration is copied verbatim, so a database built from the snapshot has the same catalogue as one
// built from the numbered migrations (handoff check E-11).
// Usage: node server/scripts/build-schema-snapshot.ts
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const MARKER = '-- ==== product pack — generated from db/migrations-product by server/scripts/build-schema-snapshot.ts; do not edit below ====';
const file = join(root, 'db/schema.sql');
const current = readFileSync(file, 'utf8');
const at = current.indexOf(MARKER);
const core = (at < 0 ? current : current.slice(0, at)).trimEnd();
const dir = join(root, 'db/migrations-product');
const parts = readdirSync(dir).filter((f) => /^\d{4}-[a-z0-9-]+\.sql$/.test(f)).sort()
  .map((f) => `-- ---- ${f}\n${readFileSync(join(dir, f), 'utf8').trimEnd()}\n`);
writeFileSync(file, `${core}\n\n${MARKER}\n\n${parts.join('\n')}`);
console.log(`db/schema.sql: core snapshot + ${parts.length} product migrations`);
