import { Component, Injectable, OnInit, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Lookups } from '../core/lookups';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { SearchPick, itemOptions, customerOptions, type PickOption } from './search-pick';
export { SearchPick, itemOptions, customerOptions, type PickOption };
import { journalUrl } from '../core/urls';
import { PAGE_STYLES, fmt, fmtQty } from '../purchasing/common';

export { PAGE_STYLES, fmt, fmtQty };

// What the sales screens choose from (handoff 2026-10-21): sale treatments in force, sellable cards with their allowed
// units, customers, representatives and payment accounts. Loaded once per window; a screen never invents an option.
@Injectable({ providedIn: 'root' })
export class SalesCatalog {
  private api = inject(Api);
  lk = inject(Lookups);
  taxes = signal<any[]>([]);
  // the company's standard VAT: a new line's tax when its item names none
  defaultTax() { const t = this.taxes(); return (t.find((x: any) => x.code === 'VAT-S') ?? t.find((x: any) => Number(x.rate) === 15) ?? t[0])?.id ?? null; }
  items = signal<any[]>([]);
  customers = signal<any[]>([]);
  reps = signal<any[]>([]);
  payment = signal<any[]>([]);
  currencies = signal<string[]>(['SAR']);
  settings = signal<any>({});
  fabrics = computed(() => this.items().filter((i) => i.kind !== 'service'));
  services = computed(() => this.items().filter((i) => i.kind === 'service'));
  private loaded: Promise<void> | null = null;
  // the company the lists were read for: another company (switch, logout then login) reads them again, never shows the old one's
  private loadedFor: number | null = null;
  load(force = false) {
    if (!this.loaded || force || this.loadedFor !== this.api.companyId) { this.loadedFor = this.api.companyId; this.loaded = this.fetch(); }
    return this.loaded;
  }
  private async fetch() {
    await this.lk.load();
    const o = await this.api.get('/sales/options', {}, { quiet: true });
    this.taxes.set(o.taxes); this.items.set(o.items); this.customers.set(o.customers); this.reps.set(o.reps);
    this.payment.set(o.payment); this.currencies.set(o.currencies); this.settings.set(o.settings);
  }
  item(id: number | null | undefined) { return this.items().find((i) => i.id === id) ?? null; }
  customer(id: number | null | undefined) { return this.customers().find((x) => x.id === id) ?? null; }
  warehousesOf(branchId: number | null | undefined) { return this.lk.warehouses().filter((w) => !branchId || w.branch_id === branchId); }
  cashOf(branchId: number | null | undefined) { return this.lk.branches().find((b) => b.id === branchId)?.cash_account_id ?? null; }
  defaultBranch() { return this.lk.branches()[0]?.id ?? null; }
}

export const QUOTE_STATE: Record<string, string> = { saved: 'محفوظ', submitted: 'مقدم', accepted: 'مقبول', rejected: 'مرفوض', superseded: 'إصدار سابق', cancelled: 'ملغى', expired: 'منتهي' };
export const ORDER_STATE: Record<string, string> = { draft: 'مسودة', pending: 'بانتظار المراجعة', approved: 'معتمد', rejected: 'مرفوض', revision: 'إصدار معدل بانتظار الاعتماد' };
export const CREDIT: Record<string, string> = { accepted: 'مقبول', warning: 'تحذير', blocked: 'موقوف', override: 'تجاوز محدد مخول' };
export const EXEC: Record<string, string> = { none: 'غير منفذ', reserved: 'محجوز', partial: 'منفذ جزئيًا', done: 'منفذ', partially_dispatched: 'مصروف جزئيًا', dispatched: 'مصروف', partially_delivered: 'مسلم جزئيًا', delivered: 'مسلم' };
export const BILL: Record<string, string> = { none: 'غير مفوتر', partial: 'مفوتر جزئيًا', billed: 'مفوتر بالكامل' };
export const PATH: Record<string, string> = { direct: 'مع التسليم', before: 'قبل التسليم', after: 'عن تسليم سابق' };
export const DISPATCH: Record<string, string> = { in_transit: 'مصروف/في الطريق', partial: 'تسليم جزئي', partially_delivered: 'تسليم جزئي', delivered: 'تسليم مكتمل', partially_returned: 'إعادة غير المسلم جزئيًا',
  closed_delivered_returned: 'مغلق بتسليم وإعادة', cancelled_before_delivery: 'ملغى قبل التسليم', closed: 'مغلق' };
export const RES_STATE: Record<string, string> = { active: 'نشط', partial: 'نشط جزئيًا', consumed: 'مستهلك', released: 'محرر', expired: 'منتهي' };
export const CONDITION: Record<string, string> = { sound: 'سليم', quarantine: 'عزل للفحص', damaged: 'تالف' };
export const DOC: Record<string, string> = { quote: 'عرض سعر', order: 'أمر بيع', reservation: 'حجز', dispatch: 'سند صرف', delivery: 'دفعة تسليم', return: 'مرتجع', invoice: 'فاتورة',
  sale: 'فاتورة (الدورة السابقة)', credit_note: 'إشعار دائن', debit_note: 'إشعار مدين', collection: 'سند قبض', advance: 'مقدم', apply: 'تخصيص مقدم', allocation: 'تخصيص حق',
  refund: 'رد مبلغ', receipt_reversal: 'رد تحصيل', dispatch_return: 'إعادة غير المسلم', sample: 'عينة', commission: 'عمولة', commission_payment: 'سداد عمولة',
  custody_deposit: 'إيداع عهدة', custody_transfer: 'نقل عهدة', ecl: 'مخصص', writeoff: 'شطب', writeoff_recovery: 'تحصيل مشطوب', settlement: 'تسوية مزود', confirm: 'تأكيد قبض', opening_ar: 'رصيد افتتاحي', opening_credit: 'رصيد افتتاحي دائن' };
export const DOC_URL: Record<string, string> = { quote: '/sales/quotes/', order: '/sales/orders/', reservation: '/sales/reservations/', dispatch: '/sales/dispatch/',
  delivery: '/sales/deliveries/', return: '/sales/returns/', invoice: '/sales/invoices/', credit_note: '/sales/notes/', debit_note: '/sales/notes/' };
export const docUrlOf = (type: string, id: number) => (DOC_URL[type] ? DOC_URL[type] + id : null);
export const label = (map: Record<string, string>, k: string | null | undefined) => (k ? map[k] ?? k : '—');

// ---------------------------------------------------------------- a list with server filters

export type Col = { key: string; label: string; kind?: 'text' | 'money' | 'qty' | 'date' | 'chip'; map?: Record<string, string>; link?: (r: any) => string | null; ok?: string[]; bad?: string[];
  warn?: string[]; info?: string[]; muted?: string[]; sub?: (r: any) => string | null; icon?: Record<string, string> };
// a row's menu entry: hidden when it never applies to the row, disabled (with the reason as its tooltip) when not now
export type RowAction = { key: string; label: string; icon: string; danger?: boolean; hidden?: (r: any) => boolean; disabled?: (r: any) => string | null; run: (r: any, list: SalesList) => unknown };
export type Filter = { key: string; label: string; type: 'text' | 'select' | 'date' | 'customer'; options?: [string, string][] };

@Component({
  selector: 'sales-list',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES + `
    th.act, td.act { width: 1%; white-space: nowrap; text-align: center; }
    td.act .btn.ic { padding: 4px 7px; }
    tr.void td { color: var(--ink-3); }
    tr.void td:not(.act) { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--ink-3) 55%, transparent); }
    tr.void td .chip { text-decoration: none; }
    .chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
    .chip.info { background: var(--tone-info-bg); color: var(--tone-info-fg); }
    .chip.muted { background: var(--ro); color: var(--ink-3); }
    .chip-sub { font-size: 11.5px; color: var(--ink-3); margin-top: 3px; white-space: nowrap; }
    .row-menu-back { position: fixed; inset: 0; z-index: 40; }
    .row-menu { position: fixed; z-index: 41; min-width: 210px; background: var(--bg, #fff); border: 1px solid var(--line); border-radius: 10px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, .16); padding: 6px; display: flex; flex-direction: column; }
    .row-menu button { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; border: 0; background: none; font: inherit; text-align: start; padding: 8px 10px; border-radius: 7px; cursor: pointer; color: var(--ink); }
    .row-menu button:hover:not(:disabled), .row-menu button:focus-visible { background: var(--accent-soft); outline: none; }
    .row-menu button.danger { color: var(--danger); }
    .row-menu button.danger:hover:not(:disabled) { background: var(--danger-soft); }
    .row-menu button:disabled { color: var(--ink-3); cursor: not-allowed; }
    .row-menu button small { flex-basis: 100%; padding-inline-start: 25px; font-size: 11.5px; color: var(--ink-3); line-height: 1.4; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / {{ title() }}</div>
    <div class="head"><h1>{{ title() }}</h1><span style="flex:1"></span>
      @for (a of actions(); track a.label) { <button class="btn" [class.primary]="$first" (click)="tabs.go(a.url)"><icon [name]="a.icon ?? 'plus'" />{{ a.label }}</button> }
      @if (exportName() && rows().length) { <button class="btn" (click)="exportRows()"><icon name="download" />تصدير Excel</button> }</div>
    @if (intro()) { <div class="muted">{{ intro() }}</div> }
    <div class="filters" role="search">
      @for (f of filters(); track f.key) {
        @switch (f.type) {
          @case ('text') { <input class="inp" style="min-width:220px" [placeholder]="f.label" [attr.aria-label]="f.label" [value]="val(f.key)" (input)="set(f.key, v($event))" (keydown.enter)="search()" /> }
          @case ('date') { <label>{{ f.label }} <input class="inp" type="date" [value]="val(f.key)" (change)="set(f.key, v($event))" /></label> }
          @case ('customer') { <select class="inp" [attr.aria-label]="f.label" (change)="set(f.key, v($event))"><option value="">كل العملاء</option>
            @for (c of cat.customers(); track c.id) { <option [value]="c.id" [selected]="'' + c.id === val(f.key)">{{ c.name }}</option> }</select> }
          @default { <select class="inp" [attr.aria-label]="f.label" (change)="set(f.key, v($event))"><option value="">{{ f.label }}: الكل</option>
            @for (o of f.options ?? []; track o[0]) { <option [value]="o[0]" [selected]="o[0] === val(f.key)">{{ o[1] }}</option> }</select> }
        }
      }
      <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button>
      <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
    </div>
    @if (state() === 'loading') { <div class="state">جارٍ التحميل…</div> }
    @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (!rows().length) { <div class="state">لا توجد نتائج مطابقة. عدّل المرشحات أو أنشئ مستندًا جديدًا.</div> }
    @else {
      <div class="grid-wrap"><table class="grid">
        <thead><tr>@for (c of cols(); track c.key) { <th [class.n]="c.kind === 'money' || c.kind === 'qty'">{{ c.label }}</th> }@if (rowActions().length) { <th class="act">إجراءات</th> }</tr></thead>
        <tbody>@for (r of rows(); track $index) {
          <tr [class.void]="rowMuted()(r)">@for (c of cols(); track c.key) {
            <td [class.n]="c.kind === 'money' || c.kind === 'qty'">
              @switch (c.kind) {
                @case ('money') { {{ fmt(r[c.key]) }} }
                @case ('qty') { {{ fmtQty(r[c.key]) }} }
                @case ('date') { <span class="ltr">{{ r[c.key] ?? '—' }}</span> }
                @case ('chip') { <span class="chip" [class.ok]="c.ok?.includes(r[c.key])" [class.bad]="c.bad?.includes(r[c.key])" [class.warn]="c.warn?.includes(r[c.key])"
                  [class.info]="c.info?.includes(r[c.key])" [class.muted]="c.muted?.includes(r[c.key])">@if (c.icon?.[r[c.key]]; as ic) { <icon [name]="ic" /> }{{ c.map ? (c.map[r[c.key]] ?? r[c.key] ?? '—') : (r[c.key] ?? '—') }}</span>
                  @if (c.sub?.(r); as sb) { <div class="chip-sub">{{ sb }}</div> } }
                @default {
                  @if (c.link && c.link(r)) { <a class="link" (click)="tabs.go(c.link(r)!)">{{ r[c.key] ?? '—' }}</a> }
                  @else { {{ r[c.key] ?? '—' }} }
                }
              }
            </td>
          }
          @if (rowActions().length) { <td class="act">
            @if (quick(r); as q) { <button class="btn sm ic" [title]="q.label" [attr.aria-label]="q.label" (click)="runAction(q, r)"><icon [name]="q.icon" /></button> }
            <button class="btn sm ic" title="إجراءات الفاتورة" aria-label="إجراءات" aria-haspopup="menu" [attr.aria-expanded]="menuRow() === r" (click)="openMenu($event, r)"><icon name="more-horizontal" /></button>
          </td> }</tr>
        }</tbody>
      </table></div>
      <pager [paging]="paging" (changed)="load()" />
    }
    @if (menuRow(); as r) {
      <div class="row-menu-back" (click)="menuRow.set(null)"></div>
      <div class="row-menu" role="menu" [style.top.px]="menuAt().top" [style.left.px]="menuAt().left" (keydown.escape)="menuRow.set(null)">
        @for (a of rowActions(); track a.key) { @if (!a.hidden?.(r)) {
          <button role="menuitem" [class.danger]="a.danger" [disabled]="!!a.disabled?.(r)" [title]="a.disabled?.(r) ?? ''" (click)="runAction(a, r)"><icon [name]="a.icon" />{{ a.label }}
            @if (a.disabled?.(r); as why) { <small>{{ why }}</small> }</button>
        } }
      </div>
    }
  </div>
  <div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button><span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesList implements OnInit {
  tabId = input.required<number>();
  title = input('');
  intro = input('');
  url = input.required<string>();
  pick = input<(r: any) => any[]>((r) => r);
  cols = input<Col[]>([]);
  filters = input<Filter[]>([]);
  actions = input<{ label: string; url: string; icon?: string }[]>([]);
  rowActions = input<RowAction[]>([]);
  // the action shown as its own button beside the menu (the most common one for the row), if any
  quickAction = input<((r: any) => string | null) | null>(null);
  rowMuted = input<(r: any) => boolean>(() => false);
  exportName = input('');
  api = inject(Api); tabs = inject(Tabs); cat = inject(SalesCatalog); ui = inject(Ui);
  menuRow = signal<any>(null); menuAt = signal({ top: 0, left: 0 });
  quick(r: any) { const k = this.quickAction()?.(r); const a = k ? this.rowActions().find((x) => x.key === k) : null; return a && !a.hidden?.(r) && !a.disabled?.(r) ? a : null; }
  openMenu(e: MouseEvent, r: any) {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const h = this.rowActions().filter((a) => !a.hidden?.(r)).length * 44 + 16;
    const top = b.bottom + 4 + h > window.innerHeight ? Math.max(8, b.top - h - 4) : b.bottom + 4;
    // the page is right-to-left: the menu opens toward the inside, aligned to the button's left edge
    this.menuAt.set({ top, left: Math.max(8, Math.min(b.left, window.innerWidth - 230)) });
    this.menuRow.set(this.menuRow() === r ? null : r);
  }
  async runAction(a: RowAction, r: any) {
    this.menuRow.set(null);
    try { await a.run(r, this); } catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  // every row the filters select (not only this page), to a spreadsheet: chips by their label, formula-like text neutralised
  async exportRows() {
    let all: any[];
    try { const r = await this.api.get(this.url(), this.f(), { quiet: true }); all = Array.isArray(r) ? r : this.pick()(r); }
    catch (e) { this.ui.toast((e as Error).message, 'bad'); return; }
    const cell = (c: Col, r: any) => { const v = r[c.key]; const t = c.kind === 'chip' && c.map ? (c.map[v] ?? v ?? '') : (v ?? ''); return String(t); };
    const safe = (t: string) => (/^[=+\-@\t\r]/.test(t) && !/^-?\d/.test(t) ? "'" + t : t);
    const q = (t: string) => `"${safe(t).replace(/"/g, '""')}"`;
    const lines = [this.cols().map((c) => q(c.label)).join(','), ...all.map((r) => this.cols().map((c) => q(cell(c, r))).join(','))];
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${this.exportName()}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  }
  fmt = fmt; fmtQty = fmtQty;
  f = signal<Record<string, string>>({});
  rows = signal<any[]>([]); state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal('');
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.cat.load().catch(() => null); void this.load(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  val(k: string) { return this.f()[k] ?? ''; }
  set(k: string, v: string) { this.f.update((x) => ({ ...x, [k]: v })); }
  paging = new Paging();
  reset() { this.f.set({}); this.paging.reset(); void this.load(); }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try { this.rows.set(this.paging.take(await this.api.get(this.url(), { ...this.f(), ...this.paging.params() }, { quiet: true }), this.pick())); this.state.set('ready'); }
    catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
}

// ---------------------------------------------------------------- the entry a posting would make (dry run)

@Component({
  selector: 'entry-preview',
  styles: [PAGE_STYLES],
  template: `
  @if (rows().length && !shown()) {
    <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات بعدها. أعد المعاينة.</div>
  } @else if (rows().length) {
    <div class="grid-wrap"><table class="grid"><thead><tr><th>القيد</th><th>الحساب</th><th>الطرف</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
      <tbody>@for (r of rows(); track $index) { <tr><td>{{ r.description }}</td><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td>{{ r.party ?? '' }}</td>
        <td class="n">{{ r.debit ?? '' }}</td><td class="n">{{ r.credit ?? '' }}</td></tr> }</tbody></table></div>
  } @else if (shown()) { <div class="hint">لا قيد أستاذ لهذه العملية{{ empty() ? ' — ' + empty() : '' }}.</div> }`,
})
export class EntryPreview {
  rows = input<any[]>([]);
  shown = input(false);
  empty = input('');
}

// ---------------------------------------------------------------- commercial lines (quote, order, standalone invoice)

export type SalesLine = {
  id?: number | null; line_key?: number | null; item_id: number | null; unit_id: number | null; qty: string; price: string; price_source: any; price_label: string;
  discount_type: 'amount' | 'percent' | 'unit'; discount_value: string; tax_definition_id: number | null; tax_inclusive: boolean; planned: string; note: string;
  alternative_of: number | null; warehouse_id: number | null; rolls: string; quote_line_id?: number | null; order_line_id?: number | null; locked?: boolean;
};
export const emptySalesLine = (): SalesLine => ({ item_id: null, unit_id: null, qty: '', price: '', price_source: { type: 'manual' }, price_label: '', discount_type: 'percent',
  discount_value: '', tax_definition_id: null, tax_inclusive: false, planned: '', note: '', alternative_of: null, warehouse_id: null, rolls: '' });
// the payload a server line expects; rolls typed "id:metres, id:metres"
export function linePayload(l: SalesLine, withRolls = false) {
  return {
    id: l.id ?? undefined, line_key: l.line_key ?? undefined, item_id: l.item_id, unit_id: l.unit_id ?? undefined, qty: l.qty, price: l.price, price_source: l.price_source,
    discount_type: l.discount_type, discount_value: l.discount_value || '0', tax_definition_id: l.tax_definition_id, tax_inclusive: l.tax_inclusive,
    planned_lengths: l.planned.trim() ? l.planned.split(/[,،\s]+/).filter(Boolean) : undefined, note: l.note || undefined,
    alternative_of: l.alternative_of ?? undefined, warehouse_id: l.warehouse_id ?? undefined, quote_line_id: l.quote_line_id ?? undefined,
    rolls: withRolls && l.rolls.trim() ? l.rolls.split(/[,،]+/).map((p) => p.trim()).filter(Boolean).map((p) => { const [roll_id, metres] = p.split(':'); return { roll_id: Number(roll_id), metres }; }) : undefined,
  };
}

@Component({
  selector: 'sales-lines',
  imports: [Icon, SearchPick],
  styles: [PAGE_STYLES + `
    :host { display: flex; flex-direction: column; gap: 10px; }
    /* one line for every field in a row: cells align to the top, notes sit under their field, text cells take a field's height */
    table.grid td { padding: 8px 8px; height: auto; vertical-align: top; line-height: 34px; }
    table.grid td .hint, table.grid td label.incl, table.grid td .muted { line-height: 1.4; }
    table.grid td .pair, table.grid td .row-actions { min-height: 34px; align-items: center; }
    table.grid td input[type=checkbox] { vertical-align: middle; }
    table.grid td input.inp, table.grid td select.inp { min-width: 74px; height: 34px; }
    table.grid td.n { white-space: nowrap; }
    table.grid td .row-actions { flex-wrap: nowrap; }
    table.grid td .hint { margin-top: 3px; }
    table.grid td input.wide, table.grid td select.wide { min-width: 170px; }
    table.grid td input.num { width: 92px; min-width: 92px; }
    table.grid td.item { min-width: 230px; }
    table.grid td input.need { border-color: var(--req-line); background: var(--req); }
    table.grid td select.kind { width: 72px; min-width: 72px; }
    table.grid td select.tax { width: 110px; min-width: 110px; }
    .pair { display: flex; gap: 4px; align-items: center; }
    .btn.ic { padding: 4px 7px; }
    .ib { width: 30px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel, #fff); color: var(--ink-2); cursor: pointer; padding: 0; }
    .ib:hover { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-soft); }
    .ib.danger:hover { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-soft); }
    .ib:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    label.incl { display: flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--ink-2); margin-top: 5px; white-space: nowrap; cursor: pointer; }
    table.grid td .hint { margin-top: 5px; font-size: 11.5px; }
    th.fig, td.fig { background: color-mix(in srgb, var(--accent-soft) 45%, transparent); }
    .alt { background: var(--bg-soft, #f6f7f9); }
  `],
  template: `
  <div class="grid-wrap"><table class="grid">
    <thead><tr><th>#</th><th>الصنف / الخدمة</th><th>الوحدة</th><th class="n">الكمية</th><th class="n">سعر الوحدة</th><th class="n">الخصم</th><th>نسبة الضريبة</th>
      <th class="n fig">الصافي</th><th class="n fig">الضريبة</th><th class="n fig">الإجمالي</th>
      @if (stock()) { @if (rolls()) { <th>اللفات (معرف:طول)</th><th>المستودع</th> } @else { <th>أطوال اللفات</th> } }<th></th></tr></thead>
    <tbody>@for (l of lines(); track $index; let i = $index) {
      <tr [class.alt]="l.alternative_of !== null">
        <td>{{ i + 1 }}@if (l.alternative_of !== null) { <div class="hint">بديل {{ l.alternative_of + 1 }}</div> }</td>
        <td class="item"><search-pick [options]="itemOpts()" [value]="l.item_id" [disabled]="readonly() || !!l.locked" placeholder="ابحث عن صنف أو خدمة" (picked)="pickItem(i, $event)" /></td>
        <td>@if (cat.item(l.item_id)?.kind === 'service') { <span class="muted">{{ cat.item(l.item_id)?.service_unit }}</span> } @else {
          <select class="inp" [disabled]="readonly() || l.locked" (change)="upd(i, 'unit_id', +v($event) || null)"><option value="">—</option>
            @for (u of cat.item(l.item_id)?.units ?? []; track u.id) { <option [value]="u.id" [selected]="u.id === l.unit_id">{{ u.name_ar }}</option> }</select>
          @if (metresOf(l); as m) { <div class="hint ltr">{{ m }} م</div> } }</td>
        <td><input class="inp n num" inputmode="decimal" [readonly]="readonly()" [value]="l.qty" (focus)="sel($event)" (input)="upd(i, 'qty', v($event))" /></td>
        <td><div class="pair"><input class="inp n num" inputmode="decimal" [class.need]="!!l.item_id && l.price === ''" [placeholder]="l.item_id ? 'أدخل السعر' : ''" [readonly]="readonly() || l.locked" [value]="l.price" (focus)="sel($event)" (input)="manualPrice(i, v($event))" />
            @if (!readonly() && !l.locked && l.item_id) { <button class="btn sm ic" title="إعادة اقتراح السعر" (click)="suggest(i)"><icon name="refresh" /></button> }</div>
          @if (l.item_id) { <div class="hint">{{ l.price_label || (l.price_source?.type === 'manual' ? 'سعر يدوي' : l.price_source?.type) }}</div> }</td>
        <td><div class="pair"><input class="inp n num" [readonly]="readonly() || l.locked" [value]="l.discount_value" (input)="upd(i, 'discount_value', v($event))" />
          <select class="inp kind" title="نوع الخصم" [disabled]="readonly() || l.locked" (change)="upd(i, 'discount_type', v($event))">
            <option value="amount" [selected]="l.discount_type === 'amount'">مبلغ</option><option value="percent" [selected]="l.discount_type === 'percent'">%</option>
            @if (cat.settings().unit_discount) { <option value="unit" [selected]="l.discount_type === 'unit'">للوحدة</option> }</select></div></td>
        <td><select class="inp tax" [disabled]="readonly() || l.locked" (change)="upd(i, 'tax_definition_id', +v($event) || null)"><option value="">—</option>
            @for (t of cat.taxes(); track t.id) { <option [value]="t.id" [selected]="t.id === l.tax_definition_id">{{ t.rate }}%{{ +t.rate === 0 ? ' ' + t.code : '' }}</option> }</select>
          <label class="incl"><input type="checkbox" [disabled]="readonly() || l.locked" [checked]="l.tax_inclusive" (change)="upd(i, 'tax_inclusive', $any($event.target).checked)" />السعر شامل</label></td>
        @let x = row(i);
        <td class="n fig">{{ x ? fmt(x.net) : '—' }}</td><td class="n fig">{{ x ? fmt(x.vat) : '—' }}</td><td class="n fig"><b>{{ x ? fmt((+x.net + +x.vat).toFixed(2)) : '—' }}</b></td>
        @if (!stock()) {
        } @else if (rolls()) {
          <td><input class="inp wide ltr" placeholder="12:40, 13:25.5" [readonly]="readonly()" [value]="l.rolls" (input)="upd(i, 'rolls', v($event))" /></td>
          <td><select class="inp" [disabled]="readonly()" (change)="upd(i, 'warehouse_id', +v($event) || null); upd(i, 'rolls', '')"><option value="">الافتراضي</option>
            @for (w of cat.warehousesOf(branchId()); track w.id) { <option [value]="w.id" [selected]="w.id === l.warehouse_id">{{ w.name }}</option> }</select></td>
        } @else {
          <td>@if (isRoll(l)) { <input class="inp wide ltr" placeholder="40, 60" [readonly]="readonly()" [value]="l.planned" (input)="upd(i, 'planned', v($event))" /> } @else { <span class="muted">—</span> }</td>
        }
        <td>@if (!readonly() && !l.locked) { <div class="row-actions">
          @if (alternatives() && l.alternative_of === null) { <button class="ib" title="إضافة بديل للبند" aria-label="إضافة بديل للبند" (click)="addAlt(i)"><icon name="copy" /></button> }
          <button class="ib danger" title="حذف البند" aria-label="حذف البند" (click)="remove(i)"><icon name="trash" /></button></div> }</td>
      </tr>
    }</tbody>
  </table></div>
  @if (!readonly()) { <div class="row-actions"><button class="btn sm primary" (click)="add()"><icon name="plus" />إضافة بند</button></div> }`,
})
export class SalesLines {
  lines = model<SalesLine[]>([]);
  // the live net, tax and total of each line, when the page computes them (quote and invoice pages)
  calc = input<((i: number) => { net: string; vat: string } | null) | null>(null);
  // the stock columns (rolls, per-line warehouse, planned lengths); the invoice hides them: its warehouse is chosen once above
  stock = input(true);
  fmt = fmt;
  // without the page's figures, the table works out each line itself, so every line always shows its net, tax and total
  private own = computed(() => estimateLines(this.lines(), this.cat.taxes(), '0'));
  itemOpts = computed(() => itemOptions(this.cat.items()));
  // a number field selects its text on focus, so typing replaces it
  sel(e: Event) { (e.target as HTMLInputElement).select(); }
  row(i: number) { const c = this.calc(); return c ? c(i) : this.own().lines[i]; }
  readonly = input(false);
  alternatives = input(false);
  rolls = input(false);
  partyId = input<number | null>(null);
  branchId = input<number | null>(null);
  currency = input('SAR');
  date = input('');
  api = inject(Api); cat = inject(SalesCatalog);
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  unit(l: SalesLine) { return (this.cat.item(l.item_id)?.units ?? []).find((u: any) => u.id === l.unit_id) ?? null; }
  isRoll(l: SalesLine) { return this.unit(l)?.conversion === 'variable'; }
  metresOf(l: SalesLine) {
    const u = this.unit(l);
    if (!u || u.conversion === 'variable' || !u.factor || !l.qty) return null;
    const n = Number(l.qty) * Number(u.factor);
    return isNaN(n) || !n ? null : n.toLocaleString('en-US', { maximumFractionDigits: 8 });
  }
  upd(i: number, k: keyof SalesLine, val: any) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); }
  // a typed price is the user's own: no list update replaces it until "إعادة اقتراح السعر" is pressed
  manualPrice(i: number, val: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, price: val, price_source: { type: 'manual' }, price_label: 'يدوي' } : l))); }
  async pickItem(i: number, id: number | null) {
    const it = this.cat.item(id);
    const unit = it?.kind === 'service' ? null : (it?.units?.find((u: any) => u.key === 'metre') ?? it?.units?.[0] ?? null);
    this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, item_id: id, unit_id: unit?.id ?? null, tax_definition_id: it?.sale_tax_id ?? l.tax_definition_id ?? this.cat.defaultTax(), planned: '', price: '', price_label: '', rolls: '' } : l)));
    if (id) await this.suggest(i, true);
  }
  async suggest(i: number, silent = false) {
    const l = this.lines()[i];
    if (!l.item_id) return;
    try {
      const s = await this.api.get('/sales/price-suggest', { party_id: this.partyId(), branch_id: this.branchId(), item_id: l.item_id, unit_id: l.unit_id, currency: this.currency(),
        date: this.date() || undefined, qty: l.qty || undefined }, { quiet: true });
      if (s.price == null) { if (!silent) this.upd(i, 'price_label', `${s.label}: ${(s.reasons ?? []).join('، ')}`); return; }
      if (!silent && l.price && l.price_source?.type === 'manual' && !confirm(`استبدال السعر اليدوي ${l.price} بالمقترح ${s.price} (${s.label})؟`)) return;
      this.lines.update((ls) => ls.map((x, j) => (j === i ? { ...x, price: s.price, price_source: s.source, price_label: s.label, tax_inclusive: !!s.inclusive } : x)));
    } catch { /* the price stays as typed */ }
  }
  add() { this.lines.update((ls) => [...ls, emptySalesLine()]); }
  addAlt(i: number) { this.lines.update((ls) => [...ls, { ...ls[i], id: null, line_key: null, alternative_of: i, locked: false }]); }
  remove(i: number) { this.lines.update((ls) => ls.filter((_, j) => j !== i).map((l) => ({ ...l, alternative_of: l.alternative_of === i ? null : l.alternative_of != null && l.alternative_of > i ? l.alternative_of - 1 : l.alternative_of }))); }
}

export const journal = journalUrl;

// ---------------------------------------------------------------- live totals (quote and invoice pages, 2026-11-18)

export const lineComplete = (l: SalesLine) => !!l.item_id && Number(l.qty) > 0 && l.price !== '' && !isNaN(Number(l.price));

// The page's own arithmetic, shown the moment something is typed: line discount (amount, percent or per unit), the
// document discount shared by net, tax on the net (or taken out of an inclusive price). The server's figures replace it.
export function estimateLines(lines: SalesLine[], taxes: any[], headerDiscount: string) {
  const rate = (id: number | null) => Number(taxes.find((t: any) => t.id === id)?.rate ?? 0) / 100;
  const rows = lines.map((l) => {
    if (!lineComplete(l)) return null;
    const qty = Number(l.qty), gross = qty * Number(l.price), d = Number(l.discount_value) || 0;
    const disc = l.discount_type === 'percent' ? gross * d / 100 : l.discount_type === 'unit' ? qty * d : d;
    const base = gross - disc, r = rate(l.tax_definition_id);
    const net = l.tax_inclusive ? base / (1 + r) : base;
    return { gross, disc, net, vat: net * r, counted: l.alternative_of === null };
  });
  const c = rows.filter((x) => x && x.counted) as any[];
  const gross = c.reduce((a, x) => a + x.gross, 0), disc = c.reduce((a, x) => a + x.disc, 0), net0 = c.reduce((a, x) => a + x.net, 0), vat0 = c.reduce((a, x) => a + x.vat, 0);
  const header = Math.min(Number(headerDiscount) || 0, net0);
  const k = net0 > 0 ? (net0 - header) / net0 : 1;
  const f2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
  return { lines: rows.map((x) => (x ? { net: f2(x.net * k), vat: f2(x.vat * k) } : null)),
    totals: { gross: f2(gross), line_discounts: f2(disc), header_discount: f2(header), net: f2(net0 - header), vat: f2(vat0 * k), total: f2(net0 - header + vat0 * k) } };
}

// The live totals of a page: the estimate at once, then the server's exact line math (POST /sales/lines/preview) a moment
// after the last change. Construct it in a field initializer (it registers an effect).
export class LiveTotals {
  calc = signal<{ lines: any[]; totals: any } | null>(null);
  fresh = signal(true);
  error = signal('');
  private sent = new Map<number, number>();
  private timer: any; private seq = 0;
  constructor(private api: Api, private cat: SalesCatalog, private src: () => { lines: SalesLine[]; header: string; date: string; active: boolean }) {
    effect(() => { const s = this.src(); if (!s.active) return; untracked(() => { this.fresh.set(false); clearTimeout(this.timer); this.timer = setTimeout(() => void this.run(), 250); }); });
  }
  estimate = computed(() => { const s = this.src(); return estimateLines(s.lines, this.cat.taxes(), s.header); });
  partial = computed(() => this.src().lines.some((l) => (l.item_id || l.qty || l.price) && !lineComplete(l)));
  totals = computed(() => (this.fresh() && this.calc() ? this.calc()!.totals : this.estimate().totals));
  line(i: number) {
    const k = this.sent.get(i);
    const server = k == null ? null : this.calc()?.lines?.[k] ?? null;
    return this.fresh() && server ? server : this.estimate().lines[i];
  }
  async run() {
    const s = untracked(() => this.src());
    const keep = s.lines.map((l, i) => [l, i] as const).filter(([l]) => lineComplete(l));
    const at = new Map(keep.map(([, i], k) => [i, k]));
    if (!keep.length) { this.calc.set(null); this.sent = new Map(); this.fresh.set(true); this.error.set(''); return; }
    const n = ++this.seq;
    try {
      const r = await this.api.post('/sales/lines/preview', { date: s.date || undefined, header_discount: s.header || '0',
        lines: keep.map(([l]) => ({ ...linePayload(l), alternative_of: undefined })) }, { quiet: true });
      if (n !== this.seq) return;
      this.sent = at; this.calc.set({ lines: r.lines, totals: r.totals }); this.fresh.set(true); this.error.set('');
    } catch (e) { if (n === this.seq) this.error.set((e as Error).message); }
  }
}

export const TOTALS_BAR_STYLES = `
  .tbar { background: var(--bg-soft, #f7f8fa); border: 1px solid var(--line-soft); border-radius: 10px; padding: 10px 18px; display: flex; gap: 10px 32px; align-items: center; flex-wrap: wrap; }
  .tbar .t { display: flex; flex-direction: column; gap: 2px; } .tbar .t span { font-size: 12px; color: var(--ink-2); }
  .tbar .t b { font-size: 15px; direction: ltr; unicode-bidi: isolate; } .tbar .grand b { font-size: 20px; color: var(--accent); }
  .tbar .state { font-size: 12px; color: var(--ink-3); margin-inline-start: auto; display: flex; align-items: center; gap: 6px; } .tbar .state.err { color: var(--danger); }`;

