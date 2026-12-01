// The address of every screen that is opened from inside another screen (a document, an account, a party).
// Menu screens use their path from shell/menus.ts. Kept free of component imports so any screen can use it.

export type DocKind = 'sale' | 'sale_return' | 'purchase' | 'purchase_return' | 'receipt' | 'payment';

export const DOC_PATH: Record<DocKind, string> = {
  sale: 'sales/invoice', sale_return: 'sales/return', receipt: 'sales/receipt',
  purchase: 'purchases/invoice', purchase_return: 'purchases/return', payment: 'purchases/payment',
};

const qs = (q: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== null && v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const docUrl = (kind: string, number?: number | null) => `/${DOC_PATH[kind as DocKind]}${number ? `/${number}` : ''}`;
export const journalUrl = (number?: number | null) => `/accounting/journal${number ? `/${number}` : ''}`;
export const draftUrl = (id: number) => `/accounting/drafts/${id}`;
export const shipmentsUrl = (direction: 'sale' | 'purchase', id?: number | 'new', number?: number | string) =>
  `/${direction === 'sale' ? 'sales' : 'purchases'}/shipments${id ? `/${id}` : ''}${qs({ no: number })}`;
export const ledgerUrl = (accountId: number, range: { from?: string; to?: string; mode?: string; cycle?: number | null; branch?: number | 'company' | null } = {}) =>
  `/accounting/ledger/${accountId}${qs(range)}`;
export const accountUrl = (accountId: number) => `/accounting/accounts${qs({ account: accountId })}`;
export const partyStatementUrl = (kind: 'customer' | 'supplier', partyId: number, name: string) =>
  `/${kind === 'customer' ? 'sales' : 'purchases'}/reports/statement/${partyId}${qs({ name })}`;
