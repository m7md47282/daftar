import { tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { branchScope } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import { lockCompanyWrite } from '../core/write-lock.ts';
import { TOOLS, toolByName, jsonSchema, addPending, takePending, canonicalToolValue } from './tools.ts';

// The tool layer (MCP-shaped: list, call, confirm). The only way the AI touches a company: in-process,
// with the person's own company context, so row-level security and every core rule apply unchanged.
// Reads run directly. Writes run inside a rolled-back transaction for an exact preview; saved only on confirm.
export type CallResult =
  | { status: 'result'; result: unknown }
  | { status: 'preview_not_saved'; pending_id: string; summary: string; preview: any };

const scopeOf = (c: Ctx) => ({ companyId: c.companyId, branchScope: branchScope(c), userId: c.userId });


// A context passed to this internal layer remains trusted, but confirmation
// checks its current identity/membership again and holds the relevant rows until
// the financial transaction ends. A changed scope requires a fresh preview.
async function assertLiveActor(t: Tx, c: Ctx) {
  await lockCompanyWrite(t, c.companyId);
  const { rows: [u] } = await t.query('select active,is_platform_admin from users where id=$1 for share', [c.userId]);
  if (!u?.active) fail('الهوية غير نشطة — أعد تسجيل الدخول', 403);
  const { rows: [co] } = await t.query('select status,expires_at from companies where id=$1', [c.companyId]);
  if (c.role === 'platform') {
    if (!u.is_platform_admin || !co) fail('صلاحية دعم المنصة تغيرت — أعد المعاينة', 403);
    return;
  }
  const { rows: [m] } = await t.query('select role,branch_id,status from memberships where company_id=$1 and user_id=$2 for share', [c.companyId, c.userId]);
  if (!co || co.status !== 'active' || (co.expires_at && new Date(co.expires_at) <= new Date()) || !m || m.status !== 'active' ||
      m.role !== c.role || (m.role === 'employee' ? m.branch_id : null) !== c.branchId) fail('صلاحية الشركة أو نطاق الفرع تغير — أعد المعاينة', 403);
}
const previewScope = (c: Ctx) => ({ company_id: c.companyId, user_id: c.userId, role: c.role, branch_id: c.branchId });
const GENERATED_FIELDS = new Set(['id', 'number', 'entry_id', 'entry_number', 'void_entry_number', 'created_at', 'updated_at', 'posted_at', 'uploaded_at',
  'zatca', 'qr', 'construction_xid']);
function previewValue(value: any): any {
  if (Array.isArray(value)) return value.map(previewValue);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).filter((key) => !GENERATED_FIELDS.has(key)).sort().map((key) => [key, previewValue(value[key])]));
  return value;
}
// Read the real just-built journal inside the same transaction. The exact
// numeric text and dimensions supplement document display amounts; allocation,
// valuation, tax, or account changes can never hide behind a rounded total.
async function effectFingerprint(t: Tx, c: Ctx, name: string, result: any): Promise<string> {
  let entryId: number | null = null;
  if (['create_invoice', 'create_voucher'].includes(name)) entryId = result.entry_id;
  if (['create_journal_entry', 'post_draft'].includes(name)) entryId = result.id;
  if (name === 'void_voucher') {
    const { rows: [v] } = await t.query('select void_entry_id from vouchers where company_id=$1 and id=$2', [c.companyId, result.id]);
    entryId = v?.void_entry_id ?? null;
  }
  let journal = null;
  if (entryId) {
    const { rows: [head] } = await t.query(`select date,year_id,purpose,batch_id,reference,equity_class,source_entry_id,reverses_entry_id,branch_id,origin
      from journal_entries where company_id=$1 and id=$2`, [c.companyId, entryId]);
    const { rows: lines } = await t.query(`select line_no,account_id,account_code,account_name,description,debit::text,credit::text,date,purpose,batch_id,branch_id,party_id,cost_center_id
      from journal_lines where company_id=$1 and entry_id=$2 order by line_no`, [c.companyId, entryId]);
    journal = { head, lines };
  }
  return createHash('sha256').update(JSON.stringify(canonicalToolValue({ result: previewValue(result), journal }))).digest('hex');
}

export const listTools = () => TOOLS.map((t) => ({ name: t.name, description: t.description, write: t.write, inputSchema: jsonSchema(t) }));

export async function callTool(c: Ctx, name: string, rawInput: unknown): Promise<CallResult> {
  const tool = toolByName(name);
  if (!tool) fail(`أداة غير معروفة: ${name}`, 404);
  const input = tool!.input.parse(rawInput ?? {});
  if (!tool!.write) return { status: 'result', result: await tx(scopeOf(c), (t) => tool!.run(t, c, input)) };
  if (['create_invoice', 'create_voucher', 'create_journal_entry', 'save_journal_draft'].includes(name) && !input.request_id) input.request_id = `ai:${randomUUID()}`;
  const outcome = await tx(scopeOf(c), async (t) => {
    await assertLiveActor(t, c);
    const preview: any = await tool!.run(t, c, input);
    return { preview, fingerprint: await effectFingerprint(t, c, tool!.name, preview) };
  }, { rollback: true });
  const summary = tool!.summarize?.(outcome.preview) ?? tool!.name;
  const envelope = { contract_version: 's3b-preview-1', input, preview_fingerprint: outcome.fingerprint, scope: previewScope(c) };
  const pending_id = await tx(scopeOf(c), async (t) => { await assertLiveActor(t, c); return addPending(t, c, { tool: tool!.name, input: envelope, summary }); });
  return { status: 'preview_not_saved', pending_id, summary, preview: outcome.preview };
}

export async function confirmTool(c: Ctx, pendingId: string, onDone?: (t: any, r: { tool: string; result: any; summary: string }) => Promise<void>) {
  return tx(scopeOf(c), async (t) => {
    await assertLiveActor(t, c);
    const p = await takePending(t, c, pendingId);
    const envelope = p.input;
    if (envelope?.contract_version !== 's3b-preview-1' || !/^[0-9a-f]{64}$/.test(envelope.preview_fingerprint ?? '') ||
        JSON.stringify(canonicalToolValue(envelope.scope)) !== JSON.stringify(canonicalToolValue(previewScope(c)))) fail('المعاينة قديمة أو تغير نطاقها — أعد المعاينة قبل التأكيد', 409);
    const tool = toolByName(p.tool);
    if (!tool?.write) fail('أداة التأكيد غير متاحة — أعد المعاينة', 409);
    const input = tool.input.parse(envelope.input);
    const result: any = await tool.run(t, c, input);
    if ((await effectFingerprint(t, c, p.tool, result)) !== envelope.preview_fingerprint) fail('تغير الأثر المحاسبي عن المعاينة — لم يُحفظ شيء؛ أعد المعاينة ثم أكد القيم الجديدة', 409);
    const out = { tool: p.tool, result, summary: tool.summarize?.(result) ?? p.tool };
    if (onDone) await onDone(t, out);
    return out;
  });
}

export async function rejectTool(c: Ctx, pendingId: string) {
  return tx(scopeOf(c), async (t) => (await t.query('delete from ai_pending where id = $1 and company_id = $2 and user_id = $3 returning summary', [pendingId, c.companyId, c.userId])).rows[0] ?? null);
}
