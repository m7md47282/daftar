import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { fail } from './errors.ts';

// Validate commands at the service boundary as well as at HTTP/AI boundaries.
// These helpers never derive a company or actor from an input object.
export function commandObject(value: unknown, fields: readonly string[], label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}: كائن إدخال مطلوب`);
  for (const key of Object.keys(value)) if (!fields.includes(key)) fail(`${label}: حقل غير مسموح ${key}`);
}

export function optionalId(value: unknown, label: string): void {
  if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 2147483647)) {
    fail(`${label}: معرّف موجب صحيح مطلوب`);
  }
}

export function optionalText(value: unknown, max: number, label: string): void {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > max)) fail(`${label}: نص حتى ${max} حرف`);
}

export async function assertOwnedDimension(tx: Tx, c: Ctx, table: 'branches' | 'parties' | 'cost_centers', id: number | null | undefined): Promise<void> {
  if (id === undefined || id === null) return;
  optionalId(id, 'البعد');
  // table is a closed internal union; the query still binds all input values.
  const { rows } = await tx.query(`select id from ${table} where id = $1 and company_id = $2`, [id, c.companyId]);
  if (!rows.length) fail('البعد غير موجود أو غير مخول في هذه الشركة', 403);
}

// Preserve the existing policy: managers may select all/one branch; an employee
// assigned to a branch can only use that branch. Null means their effective scope.
export async function resolveBranch(tx: Tx, c: Ctx, branchId?: number | null): Promise<number | null> {
  optionalId(branchId, 'الفرع');
  if (c.role === 'employee' && c.branchId) {
    if (branchId !== undefined && branchId !== null && branchId !== c.branchId) fail('لا تملك صلاحية على هذا الفرع', 403);
    await assertOwnedDimension(tx, c, 'branches', c.branchId);
    return c.branchId;
  }
  await assertOwnedDimension(tx, c, 'branches', branchId);
  return branchId ?? null;
}
