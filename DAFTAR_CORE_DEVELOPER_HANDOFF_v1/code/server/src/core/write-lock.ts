import type { Tx } from '../db/pools.ts';
import { fail } from './errors.ts';

// Acquire before any company write checks or more specific row locks. The row
// lock lasts until the caller's transaction commits/rolls back and is the same
// lock used by bumpBook. Re-entering it within a transaction is safe. Writes to
// different companies do not share a lock; no throughput guarantee is implied.
export async function lockCompanyWrite(tx: Tx, companyId: number): Promise<void> {
  const { rows } = await tx.query('select id from companies where id = $1 for update', [companyId]);
  if (!rows.length) fail('الشركة غير موجودة في النطاق المسموح', 404);
}
