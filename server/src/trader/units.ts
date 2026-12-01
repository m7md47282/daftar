import { randomUUID } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { pageRows, type PageQuery } from '../core/paging.ts';
import { audit } from '../core/audit.ts';

// Products and costs → units and pricing units (handoff step 1 of 4). One catalog per company; an item chooses the
// units it allows and its defaults. Conversions are exact decimals on integers, never binary floating point.
// Saving a unit or an item's unit profile posts nothing, moves no stock and touches no account.

const bad = (field: string, msg: string): never => fail(msg, 400, { field });
const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// A decimal as typed → [digits as bigint, places]. Arabic/Persian digits and the Arabic decimal mark are read;
// thousands separators, signs and exponents are refused rather than guessed.
export function readDecimal(raw: unknown, field: string, label: string, opts: { places: number; positive?: boolean; integerDigits?: number }) {
  const s = DIGITS(String(raw ?? '').replace(/[\s‎‏]/g, '')).replace('٫', '.');
  if (s === '') bad(field, `أدخل ${label}`);
  if (!/^\d+(\.\d+)?$/.test(s)) bad(field, `${label}: رقم واضح بلا فواصل آلاف أو صيغة أسية`);
  const [i, f = ''] = s.split('.');
  if (f.length > opts.places) bad(field, opts.places === 0 ? `${label}: عدد صحيح` : `${label}: حتى ${opts.places} منازل عشرية`);
  if (i.replace(/^0+(?=\d)/, '').length > (opts.integerDigits ?? 12)) bad(field, `${label}: حتى ${opts.integerDigits ?? 12} رقمًا في الجزء الصحيح`);
  const value = BigInt(i + f);
  if (opts.positive !== false && value === 0n) bad(field, `${label} أكبر من صفر`);
  return { value, places: f.length, text: `${BigInt(i)}${f ? '.' + f : ''}` };
}

// quantity × factor, exact: 100 × 0.9144 = 91.44, 1 × 0.9144 = 0.9144. Trailing zeros are dropped, nothing is rounded.
export function toMetres(quantity: string, factor: string): string {
  const q = readDecimal(quantity, 'quantity', 'الكمية', { places: 3 });
  const f = readDecimal(factor, 'factor', 'المعامل', { places: 8 });
  const scale = q.places + f.places;
  const digits = (q.value * f.value).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale) || '0';
  const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

// Writing units and item unit profiles follows the inventory (fabric cycle) right; reading follows view.
const canManage = (c: Ctx) => hasGrant(c, 'fabric');
const requireManage = (c: Ctx) => { if (!canManage(c)) fail('لا تملك صلاحية إدارة الوحدات', 403); };

const DEFAULTS = [
  { key: 'metre', code: 'M', name_ar: 'متر', conversion: 'base', dimension: 'length', factor: '1', decimals: 3, description: 'مرجع مخزون الأقمشة وتكلفتها.' },
  { key: 'yard', code: 'YD', name_ar: 'ياردة', conversion: 'fixed', dimension: 'length', factor: '0.9144', decimals: 3, description: 'كل ياردة تساوي 0.9144 متر.' },
  { key: 'roll', code: 'ROLL', name_ar: 'لفة / طاقة', conversion: 'variable', dimension: 'count', factor: null, decimals: 0, description: 'عدد لفات؛ لكل لفة طول فعلي يسجل عند الاستلام.' },
];

// The company's starting units, added when missing (a company created after the units release). Existing units,
// their names, states and identities are never touched.
export async function ensureUnits(tx: Tx, c: Ctx) {
  for (const u of DEFAULTS) {
    await tx.query(
      `insert into units(company_id, key, code, name_ar, conversion, dimension, factor, decimals, description)
       select $1,$2,$3,$4,$5,$6,$7,$8,$9
       where not exists (select 1 from units where company_id = $1 and (key = $2 or upper(code) = upper($3) or ($5 = 'base' and conversion = 'base')))`,
      [c.companyId, u.key, u.code, u.name_ar, u.conversion, u.dimension, u.factor, u.decimals, u.description]);
  }
}

const COLS = `u.id, u.key, u.code, u.name_ar, u.conversion, u.dimension, u.factor::text as factor, u.decimals, u.active, u.description, u.version, u.used,
  u.created_at, u.updated_at, cu.full_name as created_by_name, uu.full_name as updated_by_name`;
const shape = (u: any) => ({ ...u, factor: u.factor == null ? null : trim(u.factor) });
const trim = (s: string) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

// How many item profiles allow the unit and how many purchase lines used it (by snapshot, or the engine's own
// metre/roll pricing unit on older lines). Derived on the server, never taken from the browser.
async function usage(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(
    `select u.id,
       (select count(*) from item_unit_profiles p where p.company_id = $1 and u.id = any(p.allowed_unit_ids))::int as items,
       (select count(*) from purchasing_document_lines l where l.company_id = $1 and (
          (l.unit_snapshot->'unit'->>'id')::int = u.id or (l.unit_snapshot is null and l.item_id is not null and l.pricing_unit = u.key)))::int as documents
     from units u where u.company_id = $1`, [c.companyId]);
  return new Map(rows.map((r) => [r.id as number, { items: r.items as number, documents: r.documents as number }]));
}

export async function listUnits(tx: Tx, c: Ctx, query: { q?: string; conversion?: string; status?: string } & PageQuery = {}) {
  requireOp(c, 'view');
  await ensureUnits(tx, c);
  const { rows } = await tx.query(`select ${COLS} from units u left join users cu on cu.id = u.created_by left join users uu on uu.id = u.updated_by
    where u.company_id = $1 order by case u.conversion when 'base' then 0 when 'fixed' then 1 else 2 end, u.id`, [c.companyId]);
  const use = await usage(tx, c);
  const fold = (s: unknown) => DIGITS(String(s ?? '')).toLowerCase().replace(/\s+/g, ' ').trim();
  const q = fold(query.q);
  const all = rows.map((u) => ({ ...shape(u), usage: use.get(u.id) ?? { items: 0, documents: 0 } }));
  const filtered = all.filter((u) => (!q || fold(u.code).includes(q) || fold(u.name_ar).includes(q)) &&
    (!['base', 'fixed', 'variable'].includes(String(query.conversion)) || u.conversion === query.conversion) &&
    (query.status !== 'active' || u.active) && (query.status !== 'stopped' || !u.active));
  return {
    ...pageRows(filtered, query),
    stats: { units: all.length, base: all.find((u) => u.conversion === 'base') ?? null, yard: all.find((u) => u.key === 'yard') ?? null, roll: all.find((u) => u.key === 'roll') ?? null },
    can: { manage: canManage(c) },
  };
}

async function load(tx: Tx, c: Ctx, id: number, lock = false) {
  const { rows: [u] } = await tx.query(`select ${COLS} from units u left join users cu on cu.id = u.created_by left join users uu on uu.id = u.updated_by
    where u.id = $1 and u.company_id = $2${lock ? ' for update of u' : ''}`, [id, c.companyId]);
  if (!u) fail('الوحدة غير موجودة', 404);
  return shape(u);
}

export async function readUnit(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'view');
  await ensureUnits(tx, c);
  const u = await load(tx, c, id);
  const use = (await usage(tx, c)).get(id) ?? { items: 0, documents: 0 };
  return { unit: u, usage: use, protected: u.used || use.items > 0 || use.documents > 0, can: { manage: canManage(c) } };
}

type UnitInput = { code?: string; name_ar?: string; conversion?: string; decimals?: unknown; factor?: unknown; active?: boolean; description?: string; version?: number };

function common(input: UnitInput) {
  const name = String(input.name_ar ?? '').trim();
  if (!name) bad('name_ar', 'أدخل اسم الوحدة بالعربية');
  if (name.length > 100) bad('name_ar', 'اسم الوحدة حتى 100 حرف');
  const description = String(input.description ?? '').trim();
  if (description.length > 500) bad('description', 'الوصف حتى 500 حرف');
  return { name, description: description || null };
}

function structure(input: UnitInput) {
  const conversion = String(input.conversion ?? 'fixed');
  if (conversion === 'base') bad('conversion', 'المتر هو الوحدة المرجعية الوحيدة؛ لا تنشأ وحدة مرجعية ثانية');
  if (!['fixed', 'variable'].includes(conversion)) bad('conversion', 'طريقة القياس: طول بتحويل ثابت إلى المتر أو لفة بطول فعلي متغير');
  if (conversion === 'variable') return { conversion, dimension: 'count', factor: null as string | null, decimals: 0 };
  const decimals = Number(DIGITS(String(input.decimals ?? '3')));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) bad('decimals', 'دقة الكمية 0 أو 1 أو 2 أو 3');
  const factor = readDecimal(input.factor, 'factor', 'عدد الأمتار في الوحدة', { places: 8 }).text;
  return { conversion, dimension: 'length', factor, decimals };
}

export async function createUnit(tx: Tx, c: Ctx, input: UnitInput) {
  requireManage(c);
  await ensureUnits(tx, c);
  const code = String(input.code ?? '').trim();
  if (!code) bad('code', 'أدخل رمز الوحدة');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/.test(code)) bad('code', 'الرمز حتى 30 خانة لاتينية أو رقمية مع _ أو -، ويبدأ بحرف أو رقم');
  const { rows: [dup] } = await tx.query('select id from units where company_id = $1 and upper(code) = upper($2)', [c.companyId, code]);
  if (dup) fail('رمز الوحدة مستخدم لوحدة أخرى', 409, { field: 'code', id: dup.id });
  const k = common(input), s = structure(input);
  const { rows: [u] } = await tx.query(
    `insert into units(company_id, key, code, name_ar, conversion, dimension, factor, decimals, active, description, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
    [c.companyId, `unit-${randomUUID()}`, code, k.name, s.conversion, s.dimension, s.factor, s.decimals, input.active !== false, k.description, c.userId]);
  await audit(tx, c, 'unit.create', 'unit', u.id, { after: { code, ...k, ...s, active: input.active !== false } });
  return readUnit(tx, c, u.id);
}

// The code and identity never change. The metre stays factor 1, three places and active; the yard stays 0.9144.
// Once used, the structure (kind, factor, places) is fixed; name, description and status remain editable.
export async function updateUnit(tx: Tx, c: Ctx, id: number, input: UnitInput) {
  requireManage(c);
  const before = await load(tx, c, id, true);
  if (input.version == null || Number(input.version) !== before.version) fail('تغيرت الوحدة من جلسة أخرى؛ أعد قراءة النسخة المحفوظة قبل الحفظ', 409);
  if (input.code !== undefined && String(input.code).trim().toUpperCase() !== String(before.code).toUpperCase()) bad('code', 'رمز الوحدة المحفوظة ثابت؛ أنشئ وحدة جديدة لرمز مختلف');
  const k = common({ ...input, name_ar: input.name_ar ?? before.name_ar, description: input.description ?? before.description ?? '' });
  const active = input.active === undefined ? before.active : input.active === true;
  const use = (await usage(tx, c)).get(id) ?? { items: 0, documents: 0 };
  const used = before.used || use.items > 0 || use.documents > 0;
  let s = { conversion: before.conversion, dimension: before.dimension, factor: before.factor as string | null, decimals: before.decimals as number };
  const wants = (k2: 'conversion' | 'decimals' | 'factor') => input[k2] !== undefined && String(input[k2]) !== String(before[k2] ?? '');
  const factorChange = input.factor !== undefined && input.factor !== null && String(input.factor) !== '' &&
    (before.factor == null || trim(DIGITS(String(input.factor)).replace('٫', '.')) !== before.factor);
  const structural = wants('conversion') || (wants('decimals') && before.conversion !== 'variable') || (factorChange && before.conversion !== 'variable');
  if (before.conversion === 'base') {
    if (structural) bad('conversion', 'المتر مرجع ثابت: المعامل 1 والدقة 3 منازل');
    if (!active) bad('active', 'المتر يبقى نشطًا دائمًا');
  } else if (structural) {
    if (before.key === 'yard') bad('factor', 'معامل الياردة ثابت 0.9144 متر');
    if (used) bad('conversion', 'الوحدة مستخدمة؛ لا تتغير طريقة قياسها أو معاملها أو دقتها. أنشئ وحدة جديدة');
    s = structure({ conversion: input.conversion ?? before.conversion, decimals: input.decimals ?? before.decimals, factor: input.factor ?? before.factor });
  }
  await tx.query(
    `update units set name_ar = $2, description = $3, active = $4, conversion = $5, dimension = $6, factor = $7, decimals = $8,
       version = version + 1, updated_by = $9, updated_at = now() where id = $1`,
    [id, k.name, k.description, active, s.conversion, s.dimension, s.factor, s.decimals, c.userId]);
  await audit(tx, c, 'unit.update', 'unit', id, {
    before: { name_ar: before.name_ar, description: before.description, active: before.active, conversion: before.conversion, factor: before.factor, decimals: before.decimals },
    after: { name_ar: k.name, description: k.description, active, ...s } });
  return readUnit(tx, c, id);
}

// ---------------------------------------------------------------- an item's fabric unit profile

async function unitsById(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(`select id, key, code, name_ar, conversion, dimension, factor::text as factor, decimals, active from units where company_id = $1`, [c.companyId]);
  return new Map(rows.map((u) => [u.id as number, shape(u)]));
}

export async function itemUnitProfile(tx: Tx, c: Ctx, itemId: number) {
  requireOp(c, 'view');
  await ensureUnits(tx, c);
  const { rows: [item] } = await tx.query('select id from items where id = $1 and company_id = $2', [itemId, c.companyId]);
  if (!item) fail('الصنف غير موجود', 404);
  const units = await unitsById(tx, c);
  const { rows: [p] } = await tx.query('select * from item_unit_profiles where item_id = $1 and company_id = $2', [itemId, c.companyId]);
  const byKey = (k: string) => [...units.values()].find((u) => u.key === k);
  const metre = byKey('metre')!, yard = byKey('yard'), roll = byKey('roll');
  if (!p) {
    // not set up yet: suggest metre, yard and roll (active ones); the yard default falls back to the metre
    const allowed = [metre, yard, roll].filter((u) => u && u.active).map((u) => u!.id);
    const wholesale = yard?.active ? yard.id : metre.id;
    return { saved: false, version: 0, allowed_unit_ids: allowed, purchase_unit_id: wholesale, wholesale_unit_id: wholesale, retail_unit_id: metre.id,
      stopped: [], units: [...units.values()], can: { manage: canManage(c) } };
  }
  return { saved: true, version: p.version, allowed_unit_ids: p.allowed_unit_ids, purchase_unit_id: p.purchase_unit_id, wholesale_unit_id: p.wholesale_unit_id,
    retail_unit_id: p.retail_unit_id, stopped: p.allowed_unit_ids.filter((id: number) => !units.get(id)?.active),
    units: [...units.values()], can: { manage: canManage(c) } };
}

export async function saveItemUnitProfile(tx: Tx, c: Ctx, itemId: number, input: { allowed_unit_ids?: number[]; purchase_unit_id?: number; wholesale_unit_id?: number; retail_unit_id?: number; version?: number }) {
  requireManage(c);
  await ensureUnits(tx, c);
  const { rows: [item] } = await tx.query('select id from items where id = $1 and company_id = $2 for update', [itemId, c.companyId]);
  if (!item) fail('الصنف غير موجود', 404);
  const { rows: [p] } = await tx.query('select version from item_unit_profiles where item_id = $1', [itemId]);
  if ((p?.version ?? 0) !== Number(input.version ?? 0)) fail('تغير إعداد وحدات الصنف من جلسة أخرى؛ أعد القراءة قبل الحفظ', 409);
  const units = await unitsById(tx, c);
  const allowed = [...new Set((input.allowed_unit_ids ?? []).map(Number))];
  const metre = [...units.values()].find((u) => u.conversion === 'base')!;
  if (!allowed.includes(metre.id)) bad('allowed_unit_ids', 'المتر مرجع القماش ويجب أن يكون ضمن الوحدات المسموحة');
  for (const id of allowed) {
    const u = units.get(id);
    if (!u) bad('allowed_unit_ids', 'وحدة غير موجودة في هذه المنشأة');
    if (!u!.active) bad('allowed_unit_ids', `الوحدة «${u!.name_ar}» موقوفة؛ أزلها من المسموح قبل الحفظ`);
    if (u!.dimension !== 'length' && u!.conversion !== 'variable') bad('allowed_unit_ids', `الوحدة «${u!.name_ar}» لا تتحول إلى طول ولا تصلح للقماش`);
  }
  for (const [field, label] of [['purchase_unit_id', 'وحدة الشراء'], ['wholesale_unit_id', 'وحدة بيع الجملة'], ['retail_unit_id', 'وحدة بيع التجزئة']] as const) {
    const id = Number(input[field]);
    if (!allowed.includes(id)) bad(field, `${label} الافتراضية من الوحدات المسموحة النشطة`);
  }
  const { rows: [saved] } = await tx.query(
    `insert into item_unit_profiles(company_id, item_id, allowed_unit_ids, purchase_unit_id, wholesale_unit_id, retail_unit_id, version, updated_by)
     values ($1,$2,$3,$4,$5,$6,1,$7)
     on conflict (item_id) do update set allowed_unit_ids = excluded.allowed_unit_ids, purchase_unit_id = excluded.purchase_unit_id,
       wholesale_unit_id = excluded.wholesale_unit_id, retail_unit_id = excluded.retail_unit_id, version = item_unit_profiles.version + 1,
       updated_by = excluded.updated_by, updated_at = now()
     returning version`,
    [c.companyId, itemId, allowed, Number(input.purchase_unit_id), Number(input.wholesale_unit_id), Number(input.retail_unit_id), c.userId]);
  // an allowed unit counts as used from now on, even if it is removed from the item later
  await tx.query('update units set used = true where company_id = $1 and id = any($2::int[]) and not used', [c.companyId, allowed]);
  await audit(tx, c, 'item.units', 'item', itemId, { after: { ...input, version: saved.version } });
  return itemUnitProfile(tx, c, itemId);
}

// ---------------------------------------------------------------- for documents

// The unit a document line uses: allowed and active for the item, quantity at the unit's precision. Returns the
// snapshot the line keeps, the exact metres for a fixed unit, and the roll count for a variable one.
export async function lineUnit(tx: Tx, c: Ctx, itemId: number, unitId: unknown, quantity: unknown) {
  const profile = await itemUnitProfile(tx, c, itemId);
  const id = Number(unitId);
  const u = profile.units.find((x: any) => x.id === id);
  if (!u) bad('unit_id', 'الوحدة غير موجودة');
  if (!profile.allowed_unit_ids.includes(id)) bad('unit_id', `الوحدة «${u!.name_ar}» غير مسموحة لهذا الصنف`);
  if (!u!.active) bad('unit_id', `الوحدة «${u!.name_ar}» موقوفة للاستخدام الجديد`);
  const q = readDecimal(quantity, 'quantity', 'الكمية', { places: u!.decimals });
  const metres = u!.conversion === 'variable' ? null : toMetres(q.text, u!.factor!);
  await tx.query('update units set used = true where id = $1 and not used', [id]);
  return {
    unit: u!, quantity: q.text, metres,
    snapshot: { unit: { id: u!.id, key: u!.key, code: u!.code, name_ar: u!.name_ar, conversion: u!.conversion, factor: u!.factor, decimals: u!.decimals },
      profile: { version: profile.version, saved: profile.saved, allowed_unit_ids: profile.allowed_unit_ids, purchase_unit_id: profile.purchase_unit_id },
      quantity: q.text, metres },
  };
}
