import { Component, Directive, OnInit, computed, inject, input, signal, type WritableSignal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { monthStart, today, yearStart } from '../core/fmt';
import { fmt, fmtQty } from '../purchasing/common';
import { Tabs } from '../shell/tabs';
import { Whole, clientPage } from './filters';
import { StockReport } from './reports';

// Qoyod-parity operational reports (2026-11-22): the steps, filters, columns and figures follow Qoyod; the look is
// daftar's own (styles.css tokens). Each screen runs its search on «بحث» / «تصفية», keeps the last reading on screen
// while a new one loads, and prints / exports every row (Whole). Server: trader/reports-ops.ts.
// Parity table and inferences: docs/workflows/qoyod-reports-parity-operational.md.

type State = 'idle' | 'loading' | 'ready' | 'failed';
const STYLES = `
  .rep-title { text-align: center; margin: 6px 0 10px; } .rep-title b { display: block; font-size: 16px; } .rep-title span { display: block; color: var(--ink-2); font-size: 13px; }
  table.grid tr.total td, table.grid tfoot td { font-weight: 700; background: var(--surface-2); }
  table.grid th.grp { text-align: center; background: var(--grid-head); }
  table.grid td.z { color: var(--ink-3); }
  table.grid tr.doc td { font-size: 12.5px; color: var(--ink-2); background: var(--surface-2); }
  table.grid td .cnt { color: var(--ink-3); font-size: 12px; margin-inline-start: 4px; }
  .multi { position: relative; } .multi summary { list-style: none; cursor: pointer; min-width: 160px; }
  .multi summary::-webkit-details-marker { display: none; }
  .multi .box { position: absolute; z-index: 20; inset-inline-start: 0; top: 100%; margin-top: 4px; background: var(--panel); border: 1px solid var(--line);
    border-radius: var(--radius); box-shadow: var(--shadow-sm); padding: 6px; max-height: 260px; overflow: auto; min-width: 220px; }
  .multi .box label { display: flex; gap: 6px; align-items: center; padding: 4px 6px; white-space: nowrap; color: var(--ink); }
  .chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
  a.link { color: var(--accent); cursor: pointer; text-decoration: none; font-weight: 600; } a.link:hover { text-decoration: underline; }
  .tabbar { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 10px; }
  .tabbar button { border: 0; background: none; padding: 9px 14px; cursor: pointer; font: inherit; color: var(--ink-2); border-bottom: 2px solid transparent; }
  .tabbar button[aria-selected=true] { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
`;
const LOAD_STATE = `
  @if (state() === 'loading' && !d()) { <div class="muted" role="status">جارٍ التحميل…</div> }
  @if (state() === 'loading' && d()) { <div class="banner info" role="status">جارٍ تحديث البيانات — المعروض قراءة سابقة</div> }
  @if (state() === 'failed') { <div class="banner bad" role="alert">تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }`;
const v = (e: Event) => (e.target as HTMLInputElement).value;
const checked = (e: Event) => (e.target as HTMLInputElement).checked;

// the common reading loop: a query, the answer, its state; the last reading stays while the next loads
@Directive()
abstract class Reading implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); lk = inject(Lookups); auth = inject(Auth);
  m = fmt; fq = fmtQty; v = v; checked = checked;
  d = signal<any>(null); state = signal<State>('idle'); error = signal('');
  paging = new Paging(); whole = new Whole();
  abstract endpoint(): string;
  abstract query(): Record<string, unknown>;
  private seq = 0;
  ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() });
    void this.lk.ensure();
    void this.load();
  }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    const mine = ++this.seq;
    this.state.set('loading');
    try {
      const d = await this.api.get(this.endpoint(), this.query(), { quiet: true });
      if (mine === this.seq) { this.d.set(d); this.state.set('ready'); }
    } catch (e) { if (mine === this.seq) { this.error.set((e as Error).message); this.state.set('failed'); } }
  }
  ids(list: number[]) { return list.length ? list.join(',') : null; }
  toggle(list: WritableSignal<number[]>, id: number, on: boolean) { list.update((l) => (on ? [...new Set([...l, id])] : l.filter((x) => x !== id))); }
}

// ================================================================ ملخص المبيعات والمشتريات

@Component({
  selector: 'ops-sales-purchases', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>ملخص المبيعات والمشتريات</h2>
      <div class="filters">
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set(v($event))" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set(v($event))" />
        <details class="multi"><summary class="inp">{{ branches().length ? branches().length + ' من المواقع' : 'كل المواقع' }}</summary><div class="box">
          @for (b of lk.branches(); track b.id) { <label><input type="checkbox" [checked]="branches().includes(b.id)" (change)="toggle(branches, b.id, checked($event))" />{{ b.name }}</label> }</div></details>
        <select class="inp" aria-label="الجهة" (change)="party.set(+v($event) || null)"><option value="">كل الجهات</option>
          @for (p of d()?.options?.parties ?? []; track p.id) { <option [value]="p.id" [selected]="p.id === party()">{{ p.name }}{{ p.reference ? ' — ' + p.reference : '' }}</option> }</select>
        <select class="inp" aria-label="النوع" (change)="type.set(v($event))">
          <option value="both" [selected]="type() === 'both'">المشتريات والمبيعات</option><option value="sales" [selected]="type() === 'sales'">المبيعات</option>
          <option value="purchases" [selected]="type() === 'purchases'">المشتريات</option></select>
        <label><input type="checkbox" [checked]="services()" (change)="services.set(checked($event))" /> إظهار المنتجات الغير مخزونة</label>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('ملخص المبيعات والمشتريات')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="rep-title"><b>ملخص المبيعات والمشتريات</b><span>{{ d.company.name }}</span><span class="num">من {{ d.from }} إلى {{ d.to }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th class="grp">تفاصيل المنتج</th>@if (showBuy()) { <th class="grp" colspan="5">المشتريات</th> }@if (showSell()) { <th class="grp" colspan="5">المبيعات</th> }</tr>
          <tr><th>اسم المنتج</th>
            @if (showBuy()) { <th class="n">متوسط سعر الشراء</th><th class="n">الكمية</th><th class="n">متوسط قيمة المرتجعات</th><th class="n">الكمية</th><th class="n">المجموع</th> }
            @if (showSell()) { <th class="n">متوسط سعر البيع</th><th class="n">الكمية</th><th class="n">متوسط قيمة المرتجعات</th><th class="n">الكمية</th><th class="n">المجموع</th> }</tr></thead>
        <tbody>@for (r of rows(); track r.item_id) {
          <tr><td><span class="num">{{ r.code }}</span> - {{ r.name }}</td>
            @if (showBuy()) { <td class="n">{{ m(r.purchases.average_price) }}</td><td class="n">{{ fq(r.purchases.qty) }}</td><td class="n">{{ m(r.purchases.average_return) }}</td><td class="n">{{ fq(r.purchases.return_qty) }}</td><td class="n"><b>{{ m(r.purchases.total) }}</b></td> }
            @if (showSell()) { <td class="n">{{ m(r.sales.average_price) }}</td><td class="n">{{ fq(r.sales.qty) }}</td><td class="n">{{ m(r.sales.average_return) }}</td><td class="n">{{ fq(r.sales.return_qty) }}</td><td class="n"><b>{{ m(r.sales.total) }}</b></td> }</tr>
        } @empty { <tr><td [attr.colspan]="1 + (showBuy() ? 5 : 0) + (showSell() ? 5 : 0)" class="muted">لا توجد بيانات</td></tr> }</tbody>
        <tfoot><tr><td>المجموع</td>@if (showBuy()) { <td>-</td><td>-</td><td>-</td><td>-</td><td class="n">{{ m(d.totals.purchases) }}</td> }
          @if (showSell()) { <td>-</td><td>-</td><td>-</td><td>-</td><td class="n">{{ m(d.totals.sales) }}</td> }</tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">المتوسط = القيمة ÷ الكمية، قبل الضريبة وبالريال. المجموع = قيمة الشراء (البيع) − قيمة المرتجعات. الكمية بوحدة الصنف الأساسية (المتر للأقمشة).</div>
    }
  </div></div>`,
})
export class SalesPurchasesSummary extends Reading {
  endpoint() { return '/reports/sales-purchases-summary'; }
  from = signal(monthStart()); to = signal(today()); branches = signal<number[]>([]); party = signal<number | null>(null); type = signal('both'); services = signal(false);
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  showBuy = computed(() => (this.d()?.type ?? 'both') !== 'sales');
  showSell = computed(() => (this.d()?.type ?? 'both') !== 'purchases');
  query() { return { from: this.from(), to: this.to(), branch_ids: this.ids(this.branches()), party_id: this.party(), type: this.type(), services: this.services() ? '1' : null }; }
  reset() { this.from.set(monthStart()); this.to.set(today()); this.branches.set([]); this.party.set(null); this.type.set('both'); this.services.set(false); this.search(); }
}

// ================================================================ أعمار عروض الأسعار / أوامر الشراء المفتوحة

@Component({
  selector: 'ops-open-aging', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        <label>في تاريخ</label><input class="inp num" type="date" [value]="date()" (change)="date.set(v($event))" />
        <select class="inp" aria-label="مقارنة بفترة سابقة" (change)="compare.set(v($event))">
          <option value="" [selected]="!compare()">مقارنة بفترة سابقة</option><option value="year" [selected]="compare() === 'year'">السنة الماضية</option>
          <option value="month" [selected]="compare() === 'month'">الشهر الماضي</option><option value="quarter" [selected]="compare() === 'quarter'">الربع السابق</option>
          <option value="week" [selected]="compare() === 'week'">الأسبوع السابق</option></select>
        <select class="inp" aria-label="عدد الفترات الزمنية" [disabled]="!compare()" (change)="periods.set(+v($event))">
          @for (n of periodChoices; track n) { <option [value]="n" [selected]="n === periods()">{{ n === 1 ? 'فترة' : n === 2 ? 'فترتان' : n === 11 || n === 12 ? n + ' فترة' : n + ' فترات' }}</option> }</select>
        @if (auth.isOwner()) {
          <select class="inp" aria-label="الفرع" (change)="branch.set(+v($event) || null)"><option value="">جميع الفروع</option>
            @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }</select>
        }
        <label><input type="checkbox" [checked]="detail()" (change)="detail.set(checked($event))" /> التفاصيل</label>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="rep-title"><b>{{ short() }}</b><span>{{ d.company.name }}</span><span class="num">في {{ d.date }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>اتصال</th><th>الرقم المرجعي</th>@for (c of d.columns; track c; let k = $index) { <th class="n" [title]="colTitle(k)">{{ c }}</th> }<th class="n">المجموع</th></tr></thead>
        <tbody>@for (r of rows(); track r.party_id ?? r.name) {
          <tr><td>{{ r.name }}</td><td class="num">{{ r.reference ?? '' }}</td>
            @for (c of r.cells; track $index) { <td class="n" [class.z]="!c.count">{{ m(c.amount) }}<span class="cnt">({{ c.count }})</span></td> }
            <td class="n"><b>{{ m(r.total.amount) }}</b><span class="cnt">({{ r.total.count }})</span></td></tr>
          @if (detail()) { @for (x of r.documents; track x.id) {
            <tr class="doc"><td><a class="link" (click)="open(x)">{{ x.number }}</a>@if (x.version > 1) { <span class="muted"> إصدار {{ x.version }}</span> }@if (x.expired) { <span class="chip warn">منتهي</span> }</td>
              <td class="num">{{ x.date }}</td>
              @for (c of d.columns; track $index; let k = $index) { <td class="n">{{ x.column === k ? m(x.amount) : '' }}</td> }<td class="n">{{ m(x.amount) }}</td></tr>
          } }
        } @empty { <tr><td [attr.colspan]="3 + d.columns.length" class="muted">لا توجد بيانات</td></tr> }</tbody>
        @if (d.rows.length) {
          <tfoot><tr><td colspan="2">المجموع</td>@for (c of d.totals.cells; track $index) { <td class="n">{{ m(c.amount) }}<span class="cnt">({{ c.count }})</span></td> }
            <td class="n">{{ m(d.totals.total.amount) }}<span class="cnt">({{ d.totals.total.count }})</span></td></tr></tfoot>
        }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">{{ note() }}</div>
    }
  </div></div>`,
})
export class OpenAging extends Reading {
  kind = input.required<'quotes' | 'po'>();
  endpoint() { return this.kind() === 'po' ? '/reports/po-aging' : '/reports/quote-aging'; }
  date = signal(today()); compare = signal(''); periods = signal(1); branch = signal<number | null>(null); detail = signal(false);
  periodChoices = Array.from({ length: 12 }, (_, i) => i + 1);
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  title = computed(() => (this.kind() === 'po' ? 'أعمار أوامر الشراء المفتوحة' : 'أعمار عروض الأسعار المفتوحة'));
  short = computed(() => (this.kind() === 'po' ? 'أعمار أوامر الشراء' : 'أعمار عروض الأسعار'));
  note = computed(() => (this.kind() === 'po'
    ? 'أمر الشراء مفتوح ما دام معتمدًا وبقيت منه كمية لم تُفوتر حتى التاريخ؛ المبلغ قيمة غير المفوتر قبل الضريبة بالريال. «(العدد)» عدد الأوامر.'
    : 'عرض السعر مفتوح ما دام أحدث إصدار محفوظًا أو مقدمًا أو مقبولًا، وبقيت منه كمية لم تُحوّل، ولم تصدر منه فاتورة حتى التاريخ؛ المبلغ إجمالي العرض شاملًا الضريبة بالريال.')
    + ' مع المقارنة توزع المستندات على الأعمدة بتاريخها: العمود الأول ما بعد التاريخ السابق حتى تاريخ التقرير، والأخير كل ما هو أقدم؛ «المجموع» حاصل الأعمدة.');
  colTitle(k: number) { const c = this.d()?.columns ?? []; return k === c.length - 1 ? `حتى ${c[k]}` : `بعد ${c[k + 1]} حتى ${c[k]}`; }
  query() { return { date: this.date(), compare: this.compare() || null, periods: this.compare() ? this.periods() : null, branch_id: this.branch() }; }
  reset() { this.date.set(today()); this.compare.set(''); this.periods.set(1); this.branch.set(null); this.search(); }
  open(x: any) { this.tabs.go(this.kind() === 'po' ? `/purchases/orders/${x.id}` : `/sales/quotes/${x.id}`); }
}

// ================================================================ تقرير مواقع المنتجات

@Component({
  selector: 'ops-stock-locations', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير مواقع المنتجات</h2>
      <div class="filters">
        <details class="multi"><summary class="inp">{{ places().length ? places().length + ' من المواقع' : 'إظهار الكل' }}</summary><div class="box">
          <label><input type="checkbox" [checked]="!places().length" (change)="places.set([])" />إظهار الكل</label>
          @for (w of d()?.options?.warehouses ?? []; track w.id) { <label><input type="checkbox" [checked]="places().includes(w.id)" (change)="toggle(places, w.id, checked($event))" />{{ w.name }} <span class="muted">— {{ w.branch_name }}</span></label> }</div></details>
        <label>التاريخ</label><input class="inp num" type="date" [value]="date()" (change)="date.set(v($event))" />
        <select class="inp" aria-label="فئة المنتج" (change)="category.set(+v($event) || null)"><option value="">كل الفئات</option>
          @for (k of d()?.options?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="k.id === category()">{{ k.name }}</option> }</select>
        <input class="inp" placeholder="بحث منتج" [value]="q()" (change)="q.set(v($event))" />
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير مواقع المنتجات')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="rep-title"><b>تقرير مواقع المنتجات</b><span>{{ d.company.name }}</span><span class="num">في {{ d.date }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>الرقم التسلسلي</th><th>اسم المنتج</th>@for (w of d.locations; track w.id) { <th class="n">{{ w.name }}</th> }<th class="n">المجموع</th></tr></thead>
        <tbody>@for (r of rows(); track r.item_id) {
          <tr><td class="num">{{ r.code }}</td><td>{{ r.name }}</td>@for (w of d.locations; track w.id) { <td class="n" [class.z]="!+r.qty[w.id]">{{ fq(r.qty[w.id]) }}</td> }<td class="n"><b>{{ fq(r.total) }}</b> {{ r.unit }}</td></tr>
        } @empty { <tr><td [attr.colspan]="3 + d.locations.length" class="muted">لا توجد بيانات</td></tr> }</tbody>
        @if (d.rows.length) { <tfoot><tr><td colspan="2">المجموع</td>@for (w of d.locations; track w.id) { <td class="n">{{ fq(d.totals.qty[w.id]) }}</td> }<td class="n">{{ fq(d.totals.total) }}</td></tr></tfoot> }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">الموقع في ترينازا هو المستودع (تحت فرعه). رصيد اليوم كما هو؛ والتاريخ السابق يعاد من حركات المخزون المؤرخة حتى نهاية ذلك اليوم.</div>
    }
  </div></div>`,
})
export class StockLocations extends Reading {
  endpoint() { return '/reports/stock-locations'; }
  places = signal<number[]>([]); date = signal(today()); category = signal<number | null>(null); q = signal('');
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  query() { return { warehouse_ids: this.ids(this.places()), date: this.date(), category_id: this.category(), q: this.q() || null }; }
  reset() { this.places.set([]); this.date.set(today()); this.category.set(null); this.q.set(''); this.search(); }
}

// ================================================================ تقرير معدل دوران المخزون

@Component({
  selector: 'ops-stock-turnover', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير معدل دوران المخزون</h2>
      <div class="filters">
        <select class="inp" aria-label="الموقع" (change)="place.set(+v($event) || null)"><option value="">كل المواقع</option>
          @for (w of d()?.options?.warehouses ?? []; track w.id) { <option [value]="w.id" [selected]="w.id === place()">{{ w.name }} — {{ w.branch_name }}</option> }</select>
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set(v($event))" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set(v($event))" />
        <select class="inp" aria-label="فئة المنتج" (change)="category.set(+v($event) || null)"><option value="">كل الفئات</option>
          @for (k of d()?.options?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="k.id === category()">{{ k.name }}</option> }</select>
        <button class="btn sm primary" (click)="search()"><icon name="search" />تصفية</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير معدل دوران المخزون')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="rep-title"><b>تقرير معدل دوران المخزون</b><span>{{ d.company.name }}</span><span class="num">من {{ d.from }} إلى {{ d.to }} — {{ d.days }} يومًا</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>رمز المنتج</th><th>أسم المنتج</th><th>فئة المنتج</th><th class="n">المخزون الابتدائي</th><th class="n">المخزون النهائي</th><th class="n">المخزون المتوسط</th>
          <th class="n">تكلفة البضائع المباعة (COGS)</th><th class="n">معدل دوران المخزون</th><th class="n">الأيام في المخزون</th></tr></thead>
        <tbody>@for (r of rows(); track r.item_id) {
          <tr><td class="num">{{ r.code }}</td><td>{{ r.name }}</td><td class="muted">{{ r.category }}</td><td class="n" [title]="fq(r.opening_qty) + ' م'">{{ m(r.opening) }}</td>
            <td class="n" [title]="fq(r.closing_qty) + ' م'">{{ m(r.closing) }}</td><td class="n">{{ m(r.average) }}</td><td class="n">{{ m(r.cogs) }}</td>
            <td class="n"><b>{{ r.turnover ?? '—' }}</b></td><td class="n">{{ r.days ?? '—' }}</td></tr>
        } @empty { <tr><td colspan="9" class="muted">لا توجد بيانات</td></tr> }</tbody>
        @if (d.rows.length) {
          <tfoot><tr><td colspan="3">المجموع</td><td class="n">{{ m(d.totals.opening) }}</td><td class="n">{{ m(d.totals.closing) }}</td><td class="n">{{ m(d.totals.average) }}</td>
            <td class="n">{{ m(d.totals.cogs) }}</td><td class="n">{{ d.totals.turnover ?? '—' }}</td><td class="n">{{ d.totals.days ?? '—' }}</td></tr></tfoot>
        }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">المخزون الابتدائي قيمة المخزون في نهاية اليوم السابق للفترة، والنهائي في نهاية آخر يوم فيها؛ المتوسط = (الابتدائي + النهائي) ÷ 2. تكلفة البضائع المباعة تكلفة المبيعات بمتوسط التكلفة ناقص مرتجعات العملاء (التلف خسارة لا تدخل فيها). معدل الدوران = التكلفة ÷ المتوسط، والأيام في المخزون = أيام الفترة ÷ معدل الدوران.</div>
    }
  </div></div>`,
})
export class StockTurnover extends Reading {
  endpoint() { return '/reports/stock-turnover'; }
  place = signal<number | null>(null); from = signal(yearStart()); to = signal(today()); category = signal<number | null>(null);
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  query() { return { warehouse_id: this.place(), from: this.from(), to: this.to(), category_id: this.category() }; }
  reset() { this.place.set(null); this.from.set(yearStart()); this.to.set(today()); this.category.set(null); this.search(); }
}

// ================================================================ تقرير حركة المخزون

@Component({
  selector: 'ops-stock-movement', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير حركة المخزون</h2>
      <div class="filters">
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set(v($event))" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set(v($event))" />
        <select class="inp" aria-label="فئة المنتج" (change)="category.set(+v($event) || null)"><option value="">كل الفئات</option>
          @for (k of d()?.options?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="k.id === category()">{{ k.name }}</option> }</select>
        <select class="inp" aria-label="الموقع" (change)="place.set(+v($event) || null)"><option value="">كل المواقع</option>
          @for (w of d()?.options?.warehouses ?? []; track w.id) { <option [value]="w.id" [selected]="w.id === place()">{{ w.name }}</option> }</select>
        <select class="inp" aria-label="المنتج" (change)="item.set(+v($event) || null)"><option value="">كل المنتجات</option>
          @for (i of d()?.options?.items ?? []; track i.id) { <option [value]="i.id" [selected]="i.id === item()">{{ i.code }} — {{ i.name }}</option> }</select>
        <button class="btn sm primary" (click)="search()"><icon name="search" />تصفية</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير حركة المخزون')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>تاريخ الحركة</th><th>المستند التجاري</th><th>رمز المنتج</th><th>أسم المنتج</th><th>إلى الموقع</th><th>من الموقع</th><th class="n">الكمية</th>
          <th class="n">تكلفة الحركة</th><th class="n">متوسط التكلفة</th><th class="n">الكمية المتوفرة</th><th class="n">تقييم المخزون</th></tr></thead>
        <tbody>@for (r of rows(); track r.key) {
          <tr><td class="num">{{ r.date }}</td><td>@if (link(r.doc)) { <a class="link" (click)="tabs.go(link(r.doc)!)">{{ r.doc.label }} {{ r.doc.number ?? '' }}</a> } @else { {{ r.doc.label }} {{ r.doc.number ?? '' }} }</td>
            <td class="num">{{ r.code }}</td><td>{{ r.name }}</td><td>{{ r.to ?? '' }}</td><td>{{ r.from ?? '' }}</td>
            <td class="n" [class.neg]="+r.qty < 0" [class.pos]="+r.qty > 0">{{ fq(r.qty) }}</td><td class="n">{{ m(r.cost) }}</td><td class="n">{{ m(r.average) }}</td>
            <td class="n">{{ fq(r.on_hand) }}</td><td class="n">{{ m(r.valuation) }}</td></tr>
        } @empty { <tr><td colspan="11" class="muted">لا توجد بيانات</td></tr> }</tbody>
        @if (d.rows.length) {
          <tfoot><tr><td colspan="6">الوارد / الصادر</td><td class="n">{{ fq(d.totals.qty_in) }} / {{ fq(d.totals.qty_out) }}</td><td class="n">{{ m(d.totals.cost_in) }} / {{ m(d.totals.cost_out) }}</td><td colspan="3"></td></tr></tfoot>
        }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">تكلفة الحركة ما أضافته الحركة إلى قيمة المخزون أو أخذته منها بمتوسط التكلفة الجاري؛ متوسط التكلفة والكمية المتوفرة وتقييم المخزون للصنف كله بعد الحركة. نقل المخزون بين المستودعات يغير الموقع ولا يغير القيمة.</div>
    }
  </div></div>`,
})
export class StockMovement extends Reading {
  endpoint() { return '/reports/stock-movement'; }
  from = signal(monthStart()); to = signal(today()); category = signal<number | null>(null); place = signal<number | null>(null); item = signal<number | null>(null);
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  query() { return { from: this.from(), to: this.to(), category_id: this.category(), warehouse_id: this.place(), item_id: this.item() }; }
  reset() { this.from.set(monthStart()); this.to.set(today()); this.category.set(null); this.place.set(null); this.item.set(null); this.search(); }
  link(doc: any): string | null {
    if (!doc?.id) return null;
    if (doc.source === 'pur') return `/purchases/invoices/${doc.id}`;
    if (doc.source === 'sal' && doc.kind === 'invoice') return `/sales/invoices/${doc.id}`;
    if (doc.source === 'transfer') return `/products/transfers/${doc.id}`;
    return null;
  }
}

// «أرصدة وحركة الأصناف»: the balances screen and Qoyod's movement report side by side; the view is kept in the address
// (?view=movement) so a refresh lands on it
@Component({
  selector: 'ops-stock-balances-movement', imports: [StockReport, StockMovement], styles: [STYLES],
  template: `
  <div class="tabbar" role="tablist">
    <button role="tab" [attr.aria-selected]="view() === 'balances'" (click)="show('balances')">أرصدة المخزون</button>
    <button role="tab" [attr.aria-selected]="view() === 'movement'" (click)="show('movement')">تقرير حركة المخزون</button></div>
  @if (view() === 'movement') { <ops-stock-movement [tabId]="tabId()" /> } @else { <stock-report [tabId]="tabId()" /> }`,
})
export class StockBalancesMovement {
  tabId = input.required<number>();
  view = signal<'balances' | 'movement'>(new URLSearchParams(location.search).get('view') === 'movement' ? 'movement' : 'balances');
  show(x: 'balances' | 'movement') {
    this.view.set(x);
    const u = new URL(location.href);
    if (x === 'movement') u.searchParams.set('view', 'movement'); else u.searchParams.delete('view');
    history.replaceState(history.state, '', u.pathname + u.search);
  }
}

// ================================================================ تقرير السندات

const STATUS: Record<string, [string, string]> = { used: ['مستعمل', 'ok'], partial: ['مستعمل جزئيا', 'warn'], unused: ['غير مستعمل', ''], cancelled: ['ملغى', 'bad'] };
@Component({
  selector: 'ops-cash-vouchers', imports: [Icon, Pager], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير السندات</h2>
      <div class="filters">
        <input class="inp" placeholder="مرجع السند" [value]="f().reference" (change)="set('reference', v($event))" />
        <select class="inp" aria-label="النوع" (change)="set('contact_type', v($event))"><option value="">النوع</option>
          <option value="customer" [selected]="f().contact_type === 'customer'">عميل</option><option value="supplier" [selected]="f().contact_type === 'supplier'">مورد</option></select>
        <details class="multi"><summary class="inp">{{ parties().length ? parties().length + ' جهة' : 'جهة الاتصال' }}</summary><div class="box">
          @for (p of d()?.options?.parties ?? []; track p.id) { <label><input type="checkbox" [checked]="parties().includes(p.id)" (change)="toggle(parties, p.id, checked($event))" />{{ p.name }}</label> }
          @empty { <span class="muted">لا جهات</span> }</div></details>
        <input class="inp" placeholder="المستندات المرتبطة" [value]="f().linked" (change)="set('linked', v($event))" />
        <label>من</label><input class="inp num" type="date" [value]="f().from" (change)="set('from', v($event))" />
        <label>إلى</label><input class="inp num" type="date" [value]="f().to" (change)="set('to', v($event))" />
        <select class="inp" aria-label="نوع العملية" (change)="set('kind', v($event))"><option value="">نوع العملية</option>
          <option value="receipt" [selected]="f().kind === 'receipt'">قبض</option><option value="payment" [selected]="f().kind === 'payment'">صرف</option></select>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير السندات')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="rep-title"><b>تقرير السندات</b><span>{{ d.company.name }}</span></div>
      <div class="kpis">
        <div class="kpi"><div class="l">إجمالي القبض</div><div class="v">{{ m(d.totals.receipts) }}</div></div>
        <div class="kpi"><div class="l">إجمالي الصرف</div><div class="v">{{ m(d.totals.payments) }}</div></div>
        <div class="kpi"><div class="l">المبلغ المتبقي غير المخصص</div><div class="v">{{ m(d.totals.remaining) }}</div></div>
        <div class="kpi"><div class="l">عدد السندات</div><div class="v">{{ d.totals.count }}</div></div></div>
      <div class="grid-wrap" style="max-height:56vh;margin-top:10px"><table class="grid">
        <thead><tr><th>مرجع السند</th><th>النوع</th><th>جهة الاتصال</th><th>المستندات المرتبطة</th><th>تاريخ السند</th><th>تاريخ التخصيص</th><th class="n">المبلغ</th>
          <th class="n">المبلغ المتبقي</th><th>نوع العملية</th><th>الموقع</th><th>المشروع</th><th>منشئ السند</th><th>الحالة</th></tr></thead>
        <tbody>@for (r of rows(); track r.key) {
          <tr><td class="num">@if (link(r)) { <a class="link" (click)="tabs.go(link(r)!)">{{ r.reference }}</a> } @else { {{ r.reference }} }</td>
            <td>{{ r.contact_type === 'customer' ? 'عميل' : r.contact_type === 'supplier' ? 'مورد' : '—' }}</td><td>{{ r.party }}</td>
            <td class="num">{{ r.linked.join(', ') }}</td><td class="num">{{ r.date }}</td><td class="num">{{ r.alloc_date ?? '' }}</td>
            <td class="n">{{ m(r.amount) }}</td><td class="n" [class.z]="!+r.remaining">{{ m(r.remaining) }}</td><td>{{ r.kind === 'receipt' ? 'قبض' : 'صرف' }}</td>
            <td>{{ r.branch ?? '' }}</td><td>{{ r.project ?? '' }}</td><td>{{ r.creator ?? '' }}</td><td><span class="chip" [class]="'chip ' + st(r.status)[1]">{{ st(r.status)[0] }}</span></td></tr>
        } @empty { <tr><td colspan="13" class="muted">لا توجد بيانات</td></tr> }</tbody>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted" style="margin-top:6px">المبلغ المتبقي ما لم يُخصص بعد من السند (مقدم أو قبض غير موزع). الحالة: مستعمل = مخصص كله، مستعمل جزئيا، غير مستعمل. الموقع فرع السند، والمشروع مركز التكلفة.</div>
    }
  </div></div>`,
})
export class CashVouchers extends Reading {
  endpoint() { return '/reports/cash-vouchers'; }
  blank = { reference: '', contact_type: '', linked: '', from: '', to: '', kind: '' };
  f = signal({ ...this.blank }); parties = signal<number[]>([]);
  rows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  set(k: keyof CashVouchers['blank'], val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  st(s: string) { return STATUS[s] ?? [s, '']; }
  query() { const f = this.f(); return { ...Object.fromEntries(Object.entries(f).filter(([, x]) => x)), party_ids: this.ids(this.parties()) }; }
  reset() { this.f.set({ ...this.blank }); this.parties.set([]); this.search(); }
  link(r: any): string | null {
    if (r.source === 'sal' && r.doc_kind === 'collection') return `/sales/receipts/${r.id}`;
    if (r.source === 'pur') return `/purchases/invoices/${r.id}`;
    return null;
  }
}

// ================================================================ تقرير عمليات المستخدمين

@Component({
  selector: 'ops-user-activity', imports: [Icon, Pager, DatePipe], styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير عمليات المستخدمين</h2>
      <div class="filters">
        <select class="inp" aria-label="المستند" (change)="set('doc', v($event))"><option value="">المستند</option>
          @for (o of d()?.options?.docs ?? []; track o.value) { <option [value]="o.value" [selected]="o.value === f().doc">{{ o.label }}</option> }</select>
        <select class="inp" aria-label="المستخدم" (change)="set('user_id', v($event))"><option value="">المستخدم</option>
          @for (u of d()?.options?.users ?? []; track u.id) { <option [value]="u.id" [selected]="'' + u.id === f().user_id">{{ u.name }}</option> }</select>
        <select class="inp" aria-label="العملية" (change)="set('op', v($event))"><option value="">العملية</option>
          @for (o of d()?.options?.ops ?? []; track o.value) { <option [value]="o.value" [selected]="o.value === f().op">{{ o.label }}</option> }</select>
        <label>من</label><input class="inp num" type="date" [value]="f().from" (change)="set('from', v($event))" />
        <label>إلى</label><input class="inp num" type="date" [value]="f().to" (change)="set('to', v($event))" />
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><button class="btn sm" (click)="reset()">إعادة تعيين</button>
        <button class="btn sm" (click)="all.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="all.xls('تقرير عمليات المستخدمين')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    ${LOAD_STATE}
    @if (d(); as d) {
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead><tr><th>التاريخ</th><th>المستخدم</th><th>المستند</th><th>العملية</th><th>التفاصيل</th></tr></thead>
        <tbody>@for (r of every() ?? d.rows; track r.id) {
          <tr><td class="num">{{ r.at | date: 'yyyy-MM-dd HH:mm' }}</td><td>{{ r.user }}</td><td>{{ r.doc_label }}</td><td>{{ r.op_label }}</td><td class="muted" style="white-space:normal">{{ r.details }}</td></tr>
        } @empty { <tr><td colspan="5" class="muted">لا توجد بيانات</td></tr> }</tbody>
      </table></div>
      @if (!all.on()) { <pager [paging]="paging" (changed)="load()" /> }
    }
  </div></div>`,
})
export class UserActivity extends Reading {
  endpoint() { return '/reports/user-activity'; }
  blank = { doc: '', user_id: '', op: '', from: '', to: '' };
  f = signal({ ...this.blank });
  // the log is read a page at a time; printing and Excel read every page of the search first
  every = signal<any[] | null>(null);
  all = new Whole(async () => {
    const out: any[] = [];
    for (let page = 1; page <= 100; page++) {
      const r = await this.api.get(this.endpoint(), { ...this.filters(), page, page_size: 200 }, { quiet: true });
      out.push(...r.rows);
      if (out.length >= r.total || !r.rows.length) break;
    }
    this.every.set(out);
  }, () => this.every.set(null));
  set(k: keyof UserActivity['blank'], val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  filters() { return Object.fromEntries(Object.entries(this.f()).filter(([, x]) => x)); }
  query() { return { ...this.filters(), ...this.paging.params() }; }
  reset() { this.f.set({ ...this.blank }); this.search(); }
  override async load() { await super.load(); const d = this.d(); if (d) this.paging.take(d); }
}
