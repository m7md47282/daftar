// Customer and supplier control accounts. Local or foreign is the party's classification, not its currency.
// New documents post to the account of the party's scope; settlements follow the account their source used.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { fail } from '../core/errors.ts';

export type PartyKind = 'customer' | 'supplier';
export type PartyScope = 'local' | 'foreign';

export const CONTROL_KEY: Record<PartyKind, Record<PartyScope, string>> = {
  customer: { local: 'customers', foreign: 'customers_foreign' },
  supplier: { local: 'suppliers', foreign: 'suppliers_foreign' },
};
// Charts set up before the split post local parties to these codes when no link is saved.
const LEGACY: Record<PartyKind, string> = { customer: '11201', supplier: '21101' };
const LABEL: Record<PartyKind, Record<PartyScope, string>> = {
  customer: { local: 'العملاء المحليين', foreign: 'العملاء الخارجيين' },
  supplier: { local: 'الموردين المحليين', foreign: 'الموردين الخارجيين' },
};

async function pack(tx: Tx, c: Ctx): Promise<Record<string, number>> {
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  return co?.pack_accounts ?? {};
}

// A posting account by its current code, or null. A group under that code is not a posting account.
export async function postingCode(tx: Tx, c: Ctx, code: string): Promise<number | null> {
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`, [c.companyId, code]);
  return r ? (r.id as number) : null;
}

const legacy = (tx: Tx, c: Ctx, kind: PartyKind) => postingCode(tx, c, LEGACY[kind]);

// Every control account a party of this kind may carry a balance on.
export async function controlAccounts(tx: Tx, c: Ctx, kind: PartyKind): Promise<number[]> {
  const p = await pack(tx, c);
  const ids = [p[CONTROL_KEY[kind].local] ?? await legacy(tx, c, kind), p[CONTROL_KEY[kind].foreign]];
  return [...new Set(ids.filter((x): x is number => !!x))];
}

// The control account for a party. A source account (the one an open item was posted to) wins.
// A foreign party without a linked foreign account is refused; it never falls back to the local account.
export async function partyControl(tx: Tx, c: Ctx, partyId: number, source?: number | null): Promise<number> {
  if (source) return source;
  const { rows: [party] } = await tx.query('select kind, scope, name from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
  if (!party) return fail('الطرف غير موجود');
  const kind = party.kind as PartyKind, scope = (party.scope ?? 'local') as PartyScope;
  const p = await pack(tx, c);
  const linked = p[CONTROL_KEY[kind][scope]];
  if (linked) return linked;
  if (scope === 'local') {
    const old = await legacy(tx, c, kind);
    if (old) return old;
  }
  return fail(scope === 'foreign'
    ? `«${party.name}» مصنف ${kind === 'customer' ? 'عميلًا خارجيًا' : 'موردًا خارجيًا'} — فعّل حساب ${LABEL[kind].foreign} من ربط الحسابات قبل الترحيل`
    : `اربط حساب ${LABEL[kind].local} من ربط الحسابات قبل الترحيل`);
}

// The control account a posted entry used for this party, so a return or settlement follows its source.
export async function entryControl(tx: Tx, c: Ctx, entryId: number | null | undefined, partyId: number, kind: PartyKind): Promise<number | null> {
  if (!entryId) return null;
  const ids = await controlAccounts(tx, c, kind);
  const { rows: [r] } = await tx.query(
    `select account_id from journal_lines where company_id = $1 and entry_id = $2 and party_id = $3 and account_id = any($4::int[]) order by line_no limit 1`,
    [c.companyId, entryId, partyId, ids]);
  return r ? (r.account_id as number) : null;
}
