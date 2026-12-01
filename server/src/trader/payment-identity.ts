// The identity of an external payment (fix ledger 2026-10-22 A04): one bank transfer, card slip or cash receipt number
// on the account it reached, apart from the request key that only guards a retry of the same click. The same payment
// sent again from another screen or session finds its first receipt; a second real payment under a similar general
// reference needs its own sub-reference. Historic duplicates stay as they were posted.
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { fail } from '../core/errors.ts';

export function paymentIdentity(ref: unknown, sub: unknown, account: number | string | null) {
  const norm = (v: unknown) => String(v ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const r = norm(ref);
  if (!r) return null;
  const s = norm(sub);
  return `${account ?? 'provider'}:${r}${s ? `#${s}` : ''}`;
}

export type PriorPayment = { source: 'sale' | 'invoice'; id: number; document_id: number; number: number | null; party_id: number | null; amount: bigint; ref: string | null; entry_number: number | null };

// the earlier receipt of this identity, if any; the advisory lock makes two sessions sending it at once wait in turn
export async function priorPayment(tx: Tx, c: Ctx, identity: string): Promise<PriorPayment | null> {
  await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`pay:${c.companyId}:${identity}`]);
  const { rows: [s] } = await tx.query(
    `select p.id, p.document_id, d.number, d.party_id, p.amount::text, p.provider_ref, e.number as entry_number
     from sal_payments p join sal_documents d on d.id = p.document_id left join journal_entries e on e.id = d.entry_id
     where p.company_id = $1 and p.payment_identity = $2 and p.status <> 'failed' and p.amount > p.reversed order by p.id limit 1`, [c.companyId, identity]);
  if (s) return { source: 'sale', id: s.id, document_id: s.document_id, number: s.number, party_id: s.party_id, amount: BigInt(s.amount), ref: s.provider_ref, entry_number: s.entry_number };
  const { rows: [k] } = await tx.query(
    `select k.id, k.invoice_id, i.number, i.party_id, k.amount::text, k.ref, e.number as entry_number
     from invoice_collections k join invoices i on i.id = k.invoice_id left join journal_entries e on e.id = k.entry_id
     where k.company_id = $1 and k.payment_identity = $2 order by k.id limit 1`, [c.companyId, identity]);
  if (k) return { source: 'invoice', id: k.id, document_id: k.invoice_id, number: k.number, party_id: k.party_id, amount: BigInt(k.amount), ref: k.ref, entry_number: k.entry_number };
  // an advance receipt keeps its identity on its own document
  const { rows: [a] } = await tx.query(
    `select d.id, d.number, d.party_id, d.payload->>'gross' as gross, d.payload->>'ref' as ref, e.number as entry_number
     from sal_documents d left join journal_entries e on e.id = d.entry_id where d.company_id = $1 and d.kind = 'advance' and d.payload->>'payment_identity' = $2 order by d.id limit 1`,
    [c.companyId, identity]);
  if (a) return { source: 'sale', id: a.id, document_id: a.id, number: a.number, party_id: a.party_id, amount: BigInt(Math.round(Number(a.gross) * 100)), ref: a.ref, entry_number: a.entry_number };
  return null;
}

export function duplicatePayment(prior: PriorPayment): never {
  const where = prior.source === 'sale' ? `سند القبض ${prior.number ?? prior.document_id}` : `قبض الفاتورة ${prior.number ?? prior.document_id}`;
  fail(`مرجع الدفع ${prior.ref ?? ''} مسجل سابقًا في ${where}؛ دفعة حقيقية ثانية بالمرجع نفسه تحتاج مرجعًا فرعيًا مستقلًا`, 409,
    { code: 'duplicate', field: 'ref', previous: { source: prior.source, document_id: prior.document_id, number: prior.number, entry_number: prior.entry_number } });
}
