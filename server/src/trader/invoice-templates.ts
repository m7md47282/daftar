import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { requireManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit } from '../core/audit.ts';
import { DEFAULT_SHELL, readBrand, type InvoiceBrand } from '../pdf/template.ts';

const brief = (r: any) => ({ id: r.id, name: r.name, is_default: r.is_default });

export async function list(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(
    `select id, name, is_default, updated_at, (logo is not null) as has_logo, (signature is not null) as has_signature
     from invoice_templates where company_id = $1 order by id`, [c.companyId]);
  return { templates: rows, starter: DEFAULT_SHELL };
}

export async function get(tx: Tx, c: Ctx, id: number) {
  const { rows: [r] } = await tx.query('select * from invoice_templates where id = $1 and company_id = $2', [id, c.companyId]);
  if (!r) fail('القالب غير موجود', 404);
  return r;
}

export async function active(tx: Tx, c: Ctx): Promise<InvoiceBrand | null> {
  const { rows: [r] } = await tx.query(
    `select html, header_html, footer_html, logo, signature from invoice_templates
     where company_id = $1 and is_default order by id desc limit 1`, [c.companyId]);
  return r ?? null;
}

async function clearDefaults(tx: Tx, c: Ctx) {
  await tx.query('update invoice_templates set is_default = false where company_id = $1 and is_default', [c.companyId]);
}

export async function save(tx: Tx, c: Ctx, input: Record<string, unknown>, id?: number) {
  requireManager(c);
  const name = String(input.name ?? '').trim();
  if (!name) fail('اسم القالب مطلوب');
  if (name.length > 80) fail('اسم القالب أطول من الحد');
  const brand = readBrand(input as Partial<InvoiceBrand>);
  const { rows: [n] } = await tx.query('select count(*)::int as n from invoice_templates where company_id = $1', [c.companyId]);
  const isDefault = input.is_default === true || (!id && n.n === 0);
  const before = id ? await get(tx, c, id) : null;
  if (isDefault) await clearDefaults(tx, c);
  if (id) {
    const { rows: [r] } = await tx.query(
      `update invoice_templates set name = $3, html = $4, header_html = $5, footer_html = $6, logo = $7, signature = $8,
         is_default = $9, updated_at = now()
       where id = $1 and company_id = $2 returning id, name, is_default`,
      [id, c.companyId, name, brand.html, brand.header_html, brand.footer_html, brand.logo, brand.signature, isDefault]);
    if (!r) fail('القالب غير موجود', 404);
    await audit(tx, c, 'invoice_template.update', 'invoice_template', r.id, { before: brief(before), after: brief({ ...r, is_default: isDefault }) });
    return get(tx, c, r.id);
  }
  const { rows: [r] } = await tx.query(
    `insert into invoice_templates(company_id, name, html, header_html, footer_html, logo, signature, is_default)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [c.companyId, name, brand.html, brand.header_html, brand.footer_html, brand.logo, brand.signature, isDefault]);
  await audit(tx, c, 'invoice_template.create', 'invoice_template', r.id, { after: { name, is_default: isDefault } });
  return get(tx, c, r.id);
}

export async function makeDefault(tx: Tx, c: Ctx, id: number) {
  requireManager(c);
  const row = await get(tx, c, id);
  await clearDefaults(tx, c);
  await tx.query('update invoice_templates set is_default = true, updated_at = now() where id = $1 and company_id = $2', [id, c.companyId]);
  await audit(tx, c, 'invoice_template.default', 'invoice_template', id, { after: { name: row.name } });
  return get(tx, c, id);
}

export async function remove(tx: Tx, c: Ctx, id: number) {
  requireManager(c);
  const row = await get(tx, c, id);
  await tx.query('delete from invoice_templates where id = $1 and company_id = $2', [id, c.companyId]);
  await audit(tx, c, 'invoice_template.delete', 'invoice_template', id, { before: brief(row) });
  return { ok: true };
}
