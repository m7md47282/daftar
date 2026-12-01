import { fail } from './errors.ts';

export type Via = 'web' | 'ai' | 'seed' | 'system';
export type Role = 'manager' | 'employee' | 'platform';

// Who is acting, in which company. Built fresh for every request from the database, so a
// membership that was stopped a second ago is already refused (§5.4).
// role 'platform' = a platform admin who explicitly selected this company (support access).
export type Ctx = {
  userId: number;
  userName: string;
  companyId: number;
  role: Role;
  branchId: number | null; // branch restriction for an employee (extension D2)
  via: Via;
  // null means the older membership: journal and invoices stay allowed, the fabric cycle does not.
  grants?: string[] | null;
};

export const isManager = (c: Ctx) => c.role === 'manager' || c.role === 'platform';
export const requireManager = (c: Ctx) => { if (!isManager(c)) fail('هذا الإجراء لمدير الشركة', 403); };

// journal stays as the older bundle: view, draft, post, reverse, and export.
// A null grant list is that bundle plus invoices. Chart, periods, approval, and fabric stay off until granted.
export const GRANTS = ['journal', 'invoice', 'fabric', 'view', 'draft', 'post', 'approve', 'reverse', 'export', 'chart', 'periods'] as const;
export type Grant = typeof GRANTS[number];
const JOURNAL_OPS = ['view', 'draft', 'post', 'reverse', 'export'] as const;
const LEGACY_OPS = ['view', 'draft', 'post', 'reverse', 'export', 'invoice', 'journal'] as const;
const OP_LABEL: Record<string, string> = {
  journal: 'القيود والسندات', invoice: 'فواتير البيع والشراء المباشرة', fabric: 'دورة الأقمشة',
  view: 'العرض', draft: 'إنشاء المسودة وتعديلها', post: 'الترحيل', approve: 'الاعتماد', reverse: 'العكس',
  export: 'التصدير والطباعة', chart: 'إدارة الدليل', periods: 'إدارة الفترات والإقفال',
};
export function hasGrant(c: Ctx, op: string) {
  if (isManager(c)) return true;
  if (c.grants == null) return (LEGACY_OPS as readonly string[]).includes(op);
  if (c.grants.includes(op)) return true;
  return c.grants.includes('journal') && (JOURNAL_OPS as readonly string[]).includes(op);
}
export function requireOp(c: Ctx, op: Grant | 'journal' | 'invoice' | 'fabric') {
  if (!hasGrant(c, op)) fail(`لا تملك صلاحية ${OP_LABEL[op] ?? op}`, 403);
}
export const branchScope = (c: Ctx): 'all' | number => (c.role === 'employee' && c.branchId ? c.branchId : 'all');

export type InvoiceKind = 'sale' | 'sale_return' | 'purchase' | 'purchase_return';
export type VoucherKind = 'receipt' | 'payment';

export const INVOICE_LABEL: Record<InvoiceKind, string> = {
  sale: 'فاتورة مبيعات', sale_return: 'فاتورة مرتجع مبيعات', purchase: 'فاتورة مشتريات', purchase_return: 'فاتورة مرتجع مشتريات',
};
export const VOUCHER_LABEL: Record<VoucherKind, string> = { receipt: 'سند قبض', payment: 'سند صرف' };
export const PURPOSE_LABEL: Record<string, string> = { normal: 'قيد عادي', adjustment: 'تسوية مراجعة', opening: 'افتتاح التأسيس', closing: 'إقفال نظامي' };
