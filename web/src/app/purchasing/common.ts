import { FEATURES } from '../core/features';
import { ApplicationRef, Component, ElementRef, Injectable, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { Paging } from '../core/pager';
import { Icon } from '../core/icon';
import { downloadCsv, tablesToCsv } from '../core/export-xls';

// A list already in the browser shown a page at a time: `all` keeps every row (totals, exports, running balances read it),
// `rows` is the page on screen. Under the table: <pager [paging]="x.paging" (changed)="x.show()" />.
// Built with a source (`new Sliced(() => this.card()?.lines)`, in a field so it has an injection context) it follows that
// list by itself, keeping the page it is on (clamped) when the list is read again.
export class Sliced<T = any> {
  constructor(source?: () => readonly T[] | null | undefined) {
    if (source) effect(() => { const all = source(); untracked(() => this.set(all, true)); });
  }
  paging = new Paging();
  all = signal<T[]>([]);
  private whole = signal(false);
  rows = computed(() => {
    const all = this.all();
    if (this.whole()) return all;
    const at = (this.paging.page() - 1) * this.paging.size();
    return all.slice(at, at + this.paging.size());
  });
  // a new list starts at the first page unless `keep` (a reload after an action keeps the page, clamped)
  set(all: readonly T[] | null | undefined, keep = false) { if (!keep) this.paging.reset(); this.all.set([...(all ?? [])]); this.show(); }
  // the count under the table and the page kept within the pages there are
  show() { this.paging.slice(this.all()); }
  // every row on screen for an export; the answer puts the page back
  full() { this.whole.set(true); return () => this.whole.set(false); }
}

// «تصدير Excel» for a paged screen: like <export-xls>, it writes the tables the window shows, but first `full` puts every
// row of the list on screen (a list read a page at a time fetches it whole, without page params) and its answer puts the
// page back, so the file holds the whole list and not only the page in view.
@Component({
  selector: 'export-all',
  imports: [Icon],
  template: `<button type="button" class="btn sm" [disabled]="busy()" [title]="'تصدير ' + name() + ' إلى Excel'" (click)="run()"><icon name="file-spreadsheet" />تصدير Excel</button>`,
  host: { style: 'display: contents' },
})
export class ExportAll {
  name = input('تقرير');
  full = input.required<() => (() => void) | Promise<() => void>>();
  busy = signal(false);
  private el = inject(ElementRef<HTMLElement>);
  private app = inject(ApplicationRef);
  async run() {
    this.busy.set(true);
    let back: (() => void) | null = null;
    try {
      back = await this.full()();
      this.app.tick();
      const root = this.el.nativeElement.closest('.win') ?? this.el.nativeElement.parentElement ?? document.body;
      const rows = tablesToCsv(root);
      if (rows.length) downloadCsv(this.name().replace(/[\\/:*?"<>|]/g, '-'), rows);
    } finally { back?.(); this.busy.set(false); }
  }
}

// What the purchasing screens (orders, invoices, shipments, supplier money) read about the company's cards.
// Loaded once per window and refreshed on demand; a screen never invents an option the server would refuse.
@Injectable({ providedIn: 'root' })
export class PurchasingCatalog {
  private api = inject(Api);
  lk = inject(Lookups);
  suppliers = signal<any[]>([]);
  fabrics = signal<any[]>([]);
  services = signal<any[]>([]);
  taxes = signal<any[]>([]);
  payment = signal<any[]>([]);
  currencies = signal<any[]>([]);
  private units = new Map<number, any>();
  private loaded: Promise<void> | null = null;
  // the company the lists were read for: another company (switch, logout then login) reads them again, never shows the old one's
  private loadedFor: number | null = null;

  load(force = false) {
    if (!this.loaded || force || this.loadedFor !== this.api.companyId) { this.loadedFor = this.api.companyId; this.loaded = this.fetch(); }
    return this.loaded;
  }
  private async fetch() {
    await this.lk.load();
    const [sup, prod, tax, cur] = await Promise.all([
      this.api.get('/parties', { kind: 'supplier' }, { quiet: true }).catch(() => []),
      this.api.get('/products', { status: 'active' }, { quiet: true }).catch(() => ({ rows: [] })),
      this.api.get('/tax/options', {}, { quiet: true }).catch(() => ({ definitions: [], accounts: { payment: [] } })),
      this.api.get('/currencies', { status: 'active' }, { quiet: true }).catch(() => ({ rows: [] })),
    ]);
    this.suppliers.set(sup);
    this.fabrics.set(prod.rows.filter((r: any) => r.kind !== 'service' && r.purchasable));
    this.services.set(prod.rows.filter((r: any) => r.kind === 'service' && r.purchasable));
    this.taxes.set(tax.definitions);
    this.payment.set(tax.accounts.payment);
    this.currencies.set([{ code: 'SAR', name_ar: 'ريال سعودي' }, ...(cur.rows ?? []).filter((c: any) => c.code !== 'SAR')]);
    this.units.clear();
  }
  // the units an item allows, from its unit profile
  async unitsOf(itemId: number) {
    if (!this.units.has(itemId)) {
      const p = await this.api.get(`/items/${itemId}/units`, {}, { quiet: true });
      this.units.set(itemId, { ...p, allowed: p.units.filter((u: any) => p.allowed_unit_ids.includes(u.id)) });
    }
    return this.units.get(itemId);
  }
  branchName(id: number | null | undefined) { return this.lk.branchName(id); }
  warehousesOf(branchId: number | null | undefined) { return this.lk.warehouses().filter((w) => !branchId || w.branch_id === branchId); }
  cashOf(branchId: number | null | undefined) { return this.lk.branches().find((b) => b.id === branchId)?.cash_account_id ?? null; }
}

// money text '1234.50' → '1,234.50'; blank stays '—'
export const fmt = (v: string | number | null | undefined) => {
  if (v == null || v === '') return '—';
  const n = Number(v);
  return isNaN(n) ? String(v) : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
export const fmtQty = (v: string | number | null | undefined) => {
  if (v == null || v === '') return '—';
  const n = Number(v);
  return isNaN(n) ? String(v) : n.toLocaleString('en-US', { maximumFractionDigits: 4 });
};

// Integer hundredths from typed text, for showing a live line value before the server computes it. Never posted.
export function cents(raw: string | null | undefined): bigint | null {
  const s = String(raw ?? '').trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
}
export function milli(raw: string | null | undefined): bigint | null {
  const s = String(raw ?? '').trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
  if (!/^\d+(\.\d{1,3})?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 1000n + BigInt((f + '000').slice(0, 3));
}
export const centsText = (h: bigint) => {
  const neg = h < 0n, a = neg ? -h : h;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
};
// round(quantity × price) − discount, half up, as the server does
export function lineNet(qty: string, price: string, discount: string) {
  const q = milli(qty), p = cents(price), d = cents(discount || '0');
  if (q == null || p == null || d == null) return null;
  const gross = (q * p + 500n) / 1000n;
  return gross - d;
}

export const DOC_KIND: Record<string, string> = {
  invoice: 'فاتورة مشتريات', receipt: 'استلام', grni_receipt: 'استلام غير مفوتر', grni_match: 'مطابقة غير مفوتر', payment: 'سداد', advance: 'دفعة مقدمة',
  apply_advance: 'تخصيص مقدم', supplier_return: 'مرتجع مشتريات', opening_payable: 'رصيد افتتاحي للمورد', opening_stock: 'رصيد مخزون افتتاحي', note: 'إشعار مورد', settlement: 'تسوية', cash_cost: 'تكلفة مدفوعة', reclass: 'إعادة تصنيف',
  writedown: 'انخفاض قيمة', issue: 'صرف', transfer: 'تحويل', late: 'تكلفة لاحقة',
  reversal: 'عكس فاتورة', shortage: 'تسوية نقص', amend: 'تعديل كمية', claim: 'مطالبة', claim_collect: 'تحصيل مطالبة', claim_write_off: 'شطب مطالبة',
  reallocation: 'فرق إعادة توزيع', supplier_credit_note: 'إشعار دائن', supplier_debit_note: 'إشعار مدين',
  supplier_advance: 'دفعة مقدمة للمورد', advance_cancel: 'استرداد مقدم', offset: 'مقاصة حق مع فاتورة', credit_collect: 'تحصيل حق من المورد',
  customs: 'بيان جمركي', roll_cut: 'قص لفة', fund_bank: 'تمويل حساب بعملة', revalue: 'إعادة تقييم عملة', transfer_send: 'إرسال تحويل',
  transfer_receive: 'استلام تحويل', cost_replay: 'إعادة احتساب التكلفة', estimate: 'تكلفة تقديرية', damage: 'إتلاف', source_return: 'مرتجع مصدر', residue: 'تحميل فروقات توزيع' };
export const ORDER_STATE: Record<string, string> = { draft: 'مسودة', approved: 'معتمد', cancelled: 'ملغى' };
export const BILLING: Record<string, string> = { unbilled: 'غير مفوتر', partial: 'مفوتر جزئيًا', billed: 'مفوتر بالكامل', closed: 'أُلغي متبقيه', unavailable: 'غير متاح' };
export const OWNERSHIP: Record<string, string> = FEATURES.control
  ? { before_control: 'قبل انتقال السيطرة', in_transit: 'في الطريق — انتقلت السيطرة', received: 'مستلمة' }
  : { before_control: 'في الطريق', in_transit: 'في الطريق', received: 'مستلمة' }; // control off: «before control» is not blocked, so it reads as in transit
export const LOGISTICS: Record<string, string> = { planned: 'مخطط', shipped: 'شُحنت', arrived: 'وصلت', cleared: 'فُسحت', delivered: 'سُلّمت' };

export const PAGE_STYLES = `
  .chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); } .chip.muted { background: var(--ro); color: var(--ink-3); }
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); font-size: 12.5px; }
  .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); }
  a.link { color: var(--accent); cursor: pointer; text-decoration: none; font-weight: 600; }
  a.link:hover { text-decoration: underline; }
  .fields { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .f { grid-template-columns: 120px minmax(0, 1fr); }
  .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .sub { grid-column: 1 / -1; font-weight: 600; margin-top: 6px; border-top: 1px solid var(--line-soft); padding-top: 8px; }
  .sum { display: flex; gap: 8px; flex-wrap: wrap; }
  .sum .chip { font-size: 13px; padding: 4px 12px; }
  .tabbar { display: flex; gap: 4px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .tabbar button { border: 0; background: none; padding: 9px 14px; cursor: pointer; font: inherit; color: var(--ink-2); border-bottom: 2px solid transparent; }
  .tabbar button[aria-selected=true] { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
  .row-actions { display: flex; gap: 4px; flex-wrap: wrap; }
  table.grid td.c-input input.n { text-align: left; direction: ltr; }
  @media (max-width: 1100px) { .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 760px) { .fields { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } }
`;
