import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { fail } from '../core/errors.ts';

// The agent's only door into a company: an in-process request to the same API route a screen would call,
// carrying the person's own session. Whatever the route refuses that person (role, grant, branch, closed period,
// any business rule), it refuses the agent. Nothing here knows accounting.
//
// Every request runs in one of three modes, honoured by the route wrapper T() in http/app.ts:
//   read    — the transaction always rolls back, so a read can never leave a trace
//   preview — the write runs in full and rolls back; its accounting effect is recorded and fingerprinted
//   commit  — the write runs again and commits only if its effect has the fingerprint the person confirmed
// The secret below never leaves this process, so no outside client can claim a mode.

const SECRET = randomBytes(32).toString('hex');
export type Mode = 'read' | 'preview' | 'commit';
export type JournalLine = { entry: number; date: string; account: string; name: string; debit: string; credit: string; party: string | null; description: string | null };
export type Effect = { fingerprint: string; journal: JournalLine[] };
type Call = { mode: Mode; expect: string[] | null; effects: Effect[] };
const calls = new Map<string, Call>();
let app: FastifyInstance | null = null;
export const bindGateway = (a: FastifyInstance) => { app = a; };

export function aiCallOf(headers: Record<string, unknown>): Call | null {
  if (headers['x-daftar-ai'] !== SECRET) return null;
  return calls.get(String(headers['x-daftar-ai-call'] ?? '')) ?? null;
}

export type Session = { token: string; companyId: number };
export type Invoked = { status: number; body: any; effects: Effect[] };

export async function invoke(s: Session, method: string, url: string, body: unknown, mode: Mode, expect: string[] | null = null): Promise<Invoked> {
  if (!app) fail('بوابة المحاسب الذكي غير جاهزة', 503);
  if (!url.startsWith('/api/')) fail('مسار غير مسموح', 400);
  const nonce = randomBytes(12).toString('hex');
  const call: Call = { mode, expect, effects: [] };
  calls.set(nonce, call);
  try {
    // a DELETE carries no body, so it carries no JSON content type either (Fastify refuses an empty JSON body)
    const bodyless = method === 'GET' || method === 'DELETE';
    const res = await app!.inject({
      method: method as any, url,
      ...(bodyless ? {} : { payload: JSON.stringify(body ?? {}) }),
      headers: {
        cookie: `daftar_session=${s.token}`, 'x-company-id': String(s.companyId), ...(bodyless ? {} : { 'content-type': 'application/json' }),
        'x-daftar-ai': SECRET, 'x-daftar-ai-call': nonce,
      },
    });
    const type = String(res.headers['content-type'] ?? '');
    const parsed = type.includes('application/json') ? safeJson(res.body) : res.body;
    return { status: res.statusCode, body: parsed, effects: call.effects };
  } finally { calls.delete(nonce); }
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

// ---------------------------------------------------------------- inside the route's transaction (called by T)
export async function markBefore(t: Tx, c: Ctx) {
  const { rows: [m] } = await t.query('select coalesce(max(id), 0)::bigint as id from journal_entries where company_id = $1', [c.companyId]);
  return Number(m.id);
}

// Keys whose value is assigned by the system on each run (ids, numbers, clocks, sequences, tokens). They are left out
// of the fingerprint so the same input gives the same fingerprint; the journal lines carry the accounting effect.
// References to existing master data are kept: they are part of what the person confirmed.
// The e-invoice record of a sale (sales_tax_documents) is one of them: its uuid is random, its hash chains that uuid and
// its counter (icv) is the next free one, so a confirmed sales invoice never matched its own preview before `hash` and
// `icv` were listed here. A value shaped like a UUID or a clock is left out whatever its key.
const GENERATED = /^(id|number|no|doc_no|code|uuid|token|qr|zatca|version|book_version|revision|request_hash|construction_xid|link|url|issued_at|hash|icv|pih|signature|signed_xml|xml|stamp|timestamp)$|(_id|_ids|_at|_number|_no|_seq|_hash|_token|_xid|_version|_uuid|_stamp)$/;
const KEEP_IDS = new Set(['account_id', 'party_id', 'item_id', 'branch_id', 'warehouse_id', 'cost_center_id', 'unit_id', 'currency_id', 'tax_id']);
const RANDOM_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/i;
function stableResult(value: any): any {
  if (Array.isArray(value)) return value.map(stableResult);
  if (value instanceof Date) return null;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).filter((k) => KEEP_IDS.has(k) || !GENERATED.test(k)).sort().map((k) => [k, KEEP_IDS.has(k) ? value[k] : stableResult(value[k])]));
  }
  if (typeof value === 'string' && RANDOM_VALUE.test(value)) return null;
  return value;
}

export async function recordEffect(t: Tx, c: Ctx, call: Call, before: number, result: unknown) {
  const { rows } = await t.query(
    `select e.id as entry_id, e.date::text as date, l.line_no, d.code as account, d.name, l.debit::text as debit, l.credit::text as credit,
            l.party_id, p.name as party, l.description, l.branch_id, l.cost_center_id
       from journal_entries e join journal_lines l on l.entry_id = e.id
       join account_definitions d on d.account_id = l.account_id and d.valid_to is null
       left join parties p on p.id = l.party_id
      where e.company_id = $1 and e.id > $2 order by e.id, l.line_no`, [c.companyId, before]);
  const order = [...new Set(rows.map((r) => r.entry_id))];
  const journal: JournalLine[] = rows.map((r) => ({ entry: order.indexOf(r.entry_id) + 1, date: r.date, account: r.account, name: r.name,
    debit: r.debit === '0.00' || r.debit === '0' ? '' : r.debit, credit: r.credit === '0.00' || r.credit === '0' ? '' : r.credit, party: r.party, description: r.description }));
  const accounting = rows.map((r) => [order.indexOf(r.entry_id), r.date, r.line_no, r.account, r.debit, r.credit, r.party_id, r.branch_id, r.cost_center_id]);
  const fingerprint = createHash('sha256').update(JSON.stringify({ accounting, result: stableResult(result) })).digest('hex');
  const index = call.effects.length;
  call.effects.push({ fingerprint, journal });
  if (call.mode === 'commit' && call.expect && call.expect[index] !== fingerprint) {
    fail('تغيّر الأثر عن المعاينة التي أكدتها — لم يُحفظ شيء. اطلب معاينة جديدة ثم أكّد القيم الجديدة', 409);
  }
}
