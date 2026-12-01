import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { money, qty, today, monthStart } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { Whole, clientPage } from './filters';
import { invoiceRowUrl } from '../sales/invoices';

// Sales and product analytics, Qoyod parity (2026-11-22; docs/workflows/qoyod-reports-parity-sales-analytics.md):
// «تفاصيل الفاتورة وتقرير هامش الربح», «تقرير مبيعات / مشتريات المنتجات», «العملاء الجدد», «الفواتير الجديدة»,
// «حصص مبيعات المنتجات» and «تقرير تكلفة وهوامش المنتج». Steps, filters, columns and sums follow Qoyod; the look is
// daftar's. Charts are inline SVG drawn with the tokens of styles.css.
//
// Chart colours: four categorical tokens in a fixed order (teal accent, saffron brand, violet, rose) and «أخرى» in
// muted ink. They pass the colour-blind and normal-vision separation checks against the light surface; each series also
// has its own marker shape, a legend, and the table under it, so identity never rests on colour alone. A colour follows
// the product's place in the list, which is why a chart shows the four largest and folds the rest into «أخرى».
const SERIES = ['var(--accent)', 'var(--brand)', 'var(--tone-violet-fg)', 'var(--tone-rose-fg)'];
const OTHER = 'var(--ink-3)';
const SHAPES = ['circle', 'square', 'triangle', 'diamond', 'circle'] as const;
type Shape = typeof SHAPES[number];
type Series = { name: string; values: number[]; color: string; shape: Shape };

// the four largest by their total and the rest summed as «أخرى»
function topSeries(rows: { name: string; values: number[] }[]): Series[] {
  const sorted = [...rows].sort((a, b) => b.values.reduce((s, n) => s + n, 0) - a.values.reduce((s, n) => s + n, 0));
  const out: Series[] = sorted.slice(0, SERIES.length).map((r, i) => ({ name: r.name, values: r.values, color: SERIES[i], shape: SHAPES[i] }));
  const rest = sorted.slice(SERIES.length);
  if (rest.length) out.push({ name: `أخرى (${rest.length})`, values: rest[0].values.map((_, k) => rest.reduce((s, r) => s + r.values[k], 0)), color: OTHER, shape: 'circle' });
  return out;
}
// a round axis maximum and its four steps
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v))), f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
const short = (n: number) => (Math.abs(n) >= 1000 ? `${+(n / 1000).toFixed(1)}k` : `${+n.toFixed(2)}`);

const SHARED_STYLES = `
  .form-head { text-align: center; margin: 6px 0 10px; } .form-head b { display: block; font-size: 17px; }
  .form-head span { display: block; color: var(--ink-2); font-size: 13px; }
  .filters .inp { width: auto; min-width: 120px; }
  table.grid td.z { color: var(--ink-3); }
  table.grid tfoot td { font-weight: 700; background: var(--surface-2); }
  .note { margin-top: 6px; }
`;

// ---------------------------------------------------------------- the line chart

@Component({
  selector: 'trend-chart',
  styles: [`
    :host { display: block; position: relative; margin: 4px 0 12px; }
    svg { width: 100%; height: auto; display: block; direction: ltr; }
    .grid-l { stroke: var(--line-soft); stroke-width: 1; }
    .axis { fill: var(--ink-3); font: 11px var(--num); }
    .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
    .mark { stroke: var(--surface); stroke-width: 2; }
    .cross { stroke: var(--ink-3); stroke-width: 1; stroke-dasharray: 3 3; }
    .hit { fill: transparent; cursor: crosshair; }
    .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; justify-content: center; font-size: 12.5px; color: var(--ink-2); margin-top: 6px; }
    .legend span { display: inline-flex; align-items: center; gap: 6px; }
    .legend svg { width: 12px; height: 12px; }
    .tip { position: absolute; top: 8px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow);
      padding: 8px 10px; font-size: 12.5px; color: var(--ink); pointer-events: none; min-width: 150px; z-index: 2; }
    .tip b { display: block; margin-bottom: 4px; font-family: var(--num); }
    .tip div { display: flex; justify-content: space-between; gap: 12px; } .tip i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-inline-end: 6px; }
    .tip .v { font-family: var(--num); font-variant-numeric: tabular-nums; }
  `],
  template: `
  <svg [attr.viewBox]="'0 0 ' + W + ' ' + H" role="img" [attr.aria-label]="label()">
    @for (t of ticks(); track t.v) {
      <line class="grid-l" [attr.x1]="L" [attr.x2]="W - R" [attr.y1]="t.y" [attr.y2]="t.y" />
      <text class="axis" [attr.x]="L - 6" [attr.y]="t.y + 4" text-anchor="end">{{ t.label }}</text>
    }
    @for (c of columns(); track c; let k = $index) {
      <text class="axis" [attr.x]="x(k)" [attr.y]="H - 8" text-anchor="middle">{{ c }}</text>
    }
    @if (hover() !== null) { <line class="cross" [attr.x1]="x(hover()!)" [attr.x2]="x(hover()!)" [attr.y1]="T" [attr.y2]="H - B" /> }
    @for (s of series(); track s.name) {
      @if (columns().length > 1) { <polyline class="line" [attr.points]="points(s)" [attr.stroke]="s.color" /> }
      @for (v of s.values; track $index; let k = $index) {
        @switch (s.shape) {
          @case ('square') { <rect class="mark" [attr.x]="x(k) - 4.5" [attr.y]="y(v) - 4.5" width="9" height="9" rx="1.5" [attr.fill]="s.color" /> }
          @case ('triangle') { <polygon class="mark" [attr.points]="tri(x(k), y(v))" [attr.fill]="s.color" /> }
          @case ('diamond') { <polygon class="mark" [attr.points]="dia(x(k), y(v))" [attr.fill]="s.color" /> }
          @default { <circle class="mark" [attr.cx]="x(k)" [attr.cy]="y(v)" r="5" [attr.fill]="s.color" /> }
        }
      }
    }
    @for (c of columns(); track c; let k = $index) {
      <rect class="hit" [attr.x]="x(k) - band() / 2" [attr.y]="T" [attr.width]="band()" [attr.height]="H - T - B" (mouseenter)="hover.set(k)" (mouseleave)="hover.set(null)" />
    }
  </svg>
  @if (hover() !== null) {
    <div class="tip" [style.left.%]="tipAt()"><b>{{ columns()[hover()!] }}</b>
      @for (s of series(); track s.name) { <div><span><i [style.background]="s.color"></i>{{ s.name }}</span><span class="v">{{ fmt(s.values[hover()!]) }}</span></div> }
    </div>
  }
  @if (series().length > 1 || legend()) {
    <div class="legend">@for (s of series(); track s.name) {
      <span><svg viewBox="0 0 12 12">@switch (s.shape) {
        @case ('square') { <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" [attr.fill]="s.color" /> }
        @case ('triangle') { <polygon points="6,1 11,11 1,11" [attr.fill]="s.color" /> }
        @case ('diamond') { <polygon points="6,0.5 11.5,6 6,11.5 0.5,6" [attr.fill]="s.color" /> }
        @default { <circle cx="6" cy="6" r="5" [attr.fill]="s.color" /> } }</svg>{{ s.name }}</span> }
    </div>
  }`,
})
export class TrendChart {
  columns = input.required<string[]>();
  series = input.required<Series[]>();
  label = input('رسم بياني');
  legend = input(false);
  hover = signal<number | null>(null);
  W = 720; H = 260; L = 52; R = 20; T = 14; B = 28;
  max = computed(() => niceMax(Math.max(0, ...this.series().flatMap((s) => s.values))));
  ticks = computed(() => [0, 1, 2, 3, 4].map((i) => { const v = (this.max() * i) / 4; return { v, y: this.y(v), label: short(v) }; }));
  band = computed(() => (this.W - this.L - this.R) / Math.max(1, this.columns().length));
  x(k: number) { const n = this.columns().length; return n <= 1 ? (this.L + this.W - this.R) / 2 : this.L + this.band() / 2 + k * this.band(); }
  y(v: number) { return this.H - this.B - (v / this.max()) * (this.H - this.T - this.B); }
  points(s: Series) { return s.values.map((v, k) => `${this.x(k)},${this.y(v)}`).join(' '); }
  tri(cx: number, cy: number) { return `${cx},${cy - 5.5} ${cx + 5.5},${cy + 4.5} ${cx - 5.5},${cy + 4.5}`; }
  dia(cx: number, cy: number) { return `${cx},${cy - 6} ${cx + 6},${cy} ${cx},${cy + 6} ${cx - 6},${cy}`; }
  // the tooltip sits beside the crosshair, on the side with room
  tipAt() { const p = (this.x(this.hover()!) / this.W) * 100; return p > 60 ? p - 30 : p + 2; }
  fmt(v: number) { return qty(v); }
}

// ---------------------------------------------------------------- the donut chart

@Component({
  selector: 'share-chart',
  styles: [`
    :host { display: flex; gap: 18px 28px; align-items: center; justify-content: center; flex-wrap: wrap; margin: 4px 0 12px; }
    svg { width: 220px; height: 220px; flex: none; }
    path { stroke: var(--surface); stroke-width: 2; cursor: default; }
    path.dim { opacity: .35; }
    .mid { fill: var(--ink); font: 600 15px var(--num); } .mid2 { fill: var(--ink-2); font: 11.5px var(--font); }
    ul { list-style: none; margin: 0; padding: 0; font-size: 13px; min-width: 220px; }
    li { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: var(--radius); }
    li.on { background: var(--surface-2); }
    li i { width: 10px; height: 10px; border-radius: 2px; flex: none; }
    li span { flex: 1; } li b { font-family: var(--num); font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ink); }
    li em { font-style: normal; color: var(--ink-2); font-family: var(--num); min-width: 56px; text-align: left; }
  `],
  template: `
  <svg viewBox="-110 -110 220 220" role="img" [attr.aria-label]="label()">
    @for (s of arcs(); track s.name; let i = $index) {
      <path [attr.d]="s.d" [attr.fill]="s.color" [class.dim]="hover() !== null && hover() !== i" (mouseenter)="hover.set(i)" (mouseleave)="hover.set(null)"><title>{{ s.name }}: {{ fmt(s.value) }} ({{ s.share }}%)</title></path>
    }
    @if (hover() !== null) {
      <text class="mid" text-anchor="middle" y="0">{{ arcs()[hover()!].share }}%</text>
      <text class="mid2" text-anchor="middle" y="18">{{ fmt(arcs()[hover()!].value) }}</text>
    } @else {
      <text class="mid" text-anchor="middle" y="0">{{ fmt(total()) }}</text><text class="mid2" text-anchor="middle" y="18">الإجمالي</text>
    }
  </svg>
  <ul>@for (s of arcs(); track s.name; let i = $index) {
    <li [class.on]="hover() === i" (mouseenter)="hover.set(i)" (mouseleave)="hover.set(null)"><i [style.background]="s.color"></i><span>{{ s.name }}</span><b>{{ fmt(s.value) }}</b><em>{{ s.share }}%</em></li>
  }</ul>`,
})
export class ShareChart {
  slices = input.required<{ name: string; value: number }[]>();
  label = input('حصص');
  hover = signal<number | null>(null);
  total = computed(() => this.slices().reduce((s, x) => s + x.value, 0));
  arcs = computed(() => {
    const all = [...this.slices()].filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
    const top = all.slice(0, SERIES.length).map((x, i) => ({ ...x, color: SERIES[i] }));
    const rest = all.slice(SERIES.length);
    if (rest.length) top.push({ name: `أخرى (${rest.length})`, value: rest.reduce((s, x) => s + x.value, 0), color: OTHER });
    const total = this.total() || 1;
    let a = -Math.PI / 2;
    return top.map((x) => {
      const sweep = (x.value / total) * Math.PI * 2, b = a + sweep;
      const R = 100, r = 58, big = sweep > Math.PI ? 1 : 0;
      const p = (ang: number, rad: number) => `${(Math.cos(ang) * rad).toFixed(2)} ${(Math.sin(ang) * rad).toFixed(2)}`;
      // a whole circle is two halves (an arc cannot start and end on the same point)
      const d = sweep >= Math.PI * 2 - 1e-6
        ? `M ${p(a, R)} A ${R} ${R} 0 1 1 ${p(a + Math.PI, R)} A ${R} ${R} 0 1 1 ${p(a, R)} M ${p(a, r)} A ${r} ${r} 0 1 0 ${p(a + Math.PI, r)} A ${r} ${r} 0 1 0 ${p(a, r)} Z`
        : `M ${p(a, R)} A ${R} ${R} 0 ${big} 1 ${p(b, R)} L ${p(b, r)} A ${r} ${r} 0 ${big} 0 ${p(a, r)} Z`;
      a = b;
      return { ...x, d, share: ((x.value / total) * 100).toFixed(2) };
    });
  });
  fmt(v: number) { return qty(v); }
}

// ---------------------------------------------------------------- shared filter pieces

const COMPARE = [['', 'مقارنة بفترة سابقة'], ['year', 'السنة الماضية'], ['month', 'الشهر الماضي'], ['quarter', 'الربع السابق'], ['week', 'الأسبوع السابق']];
const PERIODS = Array.from({ length: 13 }, (_, i) => i + 1);
const periodLabel = (n: number) => (n === 1 ? 'فترة' : n === 2 ? 'فترتان' : n <= 10 ? `${n} فترات` : `${n} فترة`);

// ---------------------------------------------------------------- تقرير مبيعات / مشتريات المنتجات

@Component({
  selector: 'product-trend', imports: [Icon, TrendChart, Pager],
  styles: [SHARED_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        <input class="inp num" type="date" aria-label="التاريخ" [value]="date()" (change)="date.set($any($event.target).value); load()" />
        <select class="inp" aria-label="مقارنة بفترة سابقة" (change)="compare.set($any($event.target).value); load()">
          @for (o of compareOpts; track o[0]) { <option [value]="o[0]" [selected]="o[0] === compare()">{{ o[1] }}</option> }</select>
        <select class="inp" aria-label="عدد الفترات الزمنية" [disabled]="!compare()" (change)="periods.set(+$any($event.target).value); load()">
          @for (n of periodOpts; track n) { <option [value]="n" [selected]="n === periods()">{{ label(n) }}</option> }</select>
        <select class="inp" aria-label="صنف المنتج" (change)="category.set($any($event.target).value); load()">
          <option value="">صنف المنتج: الكل</option>
          @for (k of d()?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="'' + k.id === category()">{{ k.name }}</option> }</select>
        @if (auth.isOwner()) {
          <select class="inp" aria-label="الفرع" (change)="branch.set($any($event.target).value); load()"><option value="">جميع الفروع</option>
            @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === branch()">{{ b.name }}</option> }</select>
        }
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="form-head"><b>{{ title() }}</b><span>{{ d.company.name }}</span><span>في <span class="num">{{ d.date }}</span></span><span>{{ d.category ?? 'جميع الفئات' }}</span></div>
      @if (d.rows.length) {
        <trend-chart [columns]="d.columns" [series]="chart()" [label]="title()" [legend]="true" />
        <div class="grid-wrap" style="max-height:60vh"><table class="grid">
          <thead><tr><th>اسم المنتج</th><th>الوحدة</th>@for (c of d.columns; track c) { <th class="n num">{{ c }}</th> }@if (d.columns.length > 1) { <th class="n">الإجمالي</th> }</tr></thead>
          <tbody>@for (r of pageRows(); track r.item_id) {
            <tr><td>{{ r.name }} <span class="muted num">{{ r.code }}</span></td><td>{{ r.unit }}</td>
              @for (v of r.values; track $index) { <td class="n" [class.z]="!+v">{{ q(+v) }}</td> }@if (d.columns.length > 1) { <td class="n"><b>{{ q(+r.total) }}</b></td> }</tr>
          }</tbody>
        </table></div>
        @if (!whole.on()) { <pager [paging]="paging" /> }
      } @else { <div class="state">لا {{ side() === 'sales' ? 'مبيعات' : 'مشتريات' }} حتى هذا التاريخ.</div> }
      <div class="muted note">{{ side() === 'sales' ? 'الكمية المباعة في فواتير المبيعات' : 'الكمية المشتراة في فواتير المشتريات' }}: الأقمشة بالمتر{{ side() === 'purchases' ? '، وبند الخدمة بواحد لكل بند' : '' }}. بلا مقارنة: كل ما قبل التاريخ. مع المقارنة: كل عمود هو الفترة المنتهية في تاريخه. الرسم لأكبر أربعة أصناف والباقي «أخرى»؛ الجدول لكل الأصناف.</div>
    } @else if (!failed()) { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class ProductTrend implements OnInit {
  tabId = input.required<number>(); side = input.required<'sales' | 'purchases'>();
  api = inject(Api); tabs = inject(Tabs); auth = inject(Auth); lk = inject(Lookups); q = qty;
  compareOpts = COMPARE; periodOpts = PERIODS; label = periodLabel;
  title = computed(() => this.side() === 'sales' ? 'تقرير مبيعات المنتجات' : 'تقرير مشتريات المنتجات');
  date = signal(today()); compare = signal(''); periods = signal(1); category = signal(''); branch = signal('');
  d = signal<any>(null); failed = signal(false);
  list = computed<any[]>(() => this.d()?.rows ?? []);
  chart = computed(() => topSeries(this.list().map((r) => ({ name: r.name, values: r.values.map(Number) }))));
  paging = new Paging(); whole = new Whole();
  pageRows = clientPage(this.paging, this.list, this.whole);
  constructor() { void this.lk.ensure(); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  reset() { this.date.set(today()); this.compare.set(''); this.periods.set(1); this.category.set(''); this.branch.set(''); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get('/reports/product-trend', { side: this.side(), date: this.date(), compare: this.compare() || null, periods: this.compare() ? this.periods() : null,
        category_id: this.category() || null, branch_id: this.branch() || null }, { quiet: true }));
      this.paging.reset();
    } catch { this.failed.set(true); }
  }
}

// ---------------------------------------------------------------- العملاء الجدد / الفواتير الجديدة

@Component({
  selector: 'count-trend', imports: [Icon, TrendChart],
  styles: [SHARED_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        <input class="inp num" type="date" aria-label="التاريخ" [value]="date()" (change)="date.set($any($event.target).value); load()" />
        <select class="inp" aria-label="مقارنة بـ" (change)="compare.set($any($event.target).value); load()">
          @for (o of compareOpts; track o[0]) { <option [value]="o[0]" [selected]="o[0] === compare()">{{ o[0] ? o[1] : 'مقارنة بـ' }}</option> }</select>
        <select class="inp" aria-label="مقارنة الفترات الزمنية" [disabled]="!compare()" (change)="periods.set(+$any($event.target).value); load()">
          @for (n of periodOpts; track n) { <option [value]="n" [selected]="n === periods()">{{ label(n) }}</option> }</select>
        @if (auth.isOwner()) {
          <select class="inp" aria-label="الفرع" (change)="branch.set($any($event.target).value); load()"><option value="">جميع الفروع</option>
            @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === branch()">{{ b.name }}</option> }</select>
        }
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
        <button class="btn sm" (click)="print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="form-head"><b>{{ title() }}</b><span>{{ d.company.name }}</span><span>في <span class="num">{{ d.date }}</span></span></div>
      <trend-chart [columns]="d.columns" [series]="chart()" [label]="title()" [legend]="true" />
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الفترات</th>@for (c of d.columns; track c) { <th class="n num">{{ c }}</th> }</tr></thead>
        <tbody><tr><td>عدد</td>@for (v of d.values; track $index) { <td class="n" [class.z]="!v">{{ v }}</td> }</tr></tbody>
      </table></div>
      <div class="muted note">{{ what() === 'customers' ? 'عدد بطاقات العملاء المنشأة' : 'عدد فواتير المبيعات بتاريخ إصدارها (المحذوفة خارجها)' }}. بلا مقارنة: كل ما قبل التاريخ. مع المقارنة: كل عمود هو الفترة المنتهية في تاريخه.</div>
    } @else if (!failed()) { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class CountTrend implements OnInit {
  tabId = input.required<number>(); what = input.required<'customers' | 'invoices'>();
  api = inject(Api); tabs = inject(Tabs); auth = inject(Auth); lk = inject(Lookups);
  compareOpts = COMPARE; periodOpts = PERIODS; label = periodLabel;
  title = computed(() => this.what() === 'customers' ? 'العملاء الجدد' : 'الفواتير الجديدة');
  date = signal(today()); compare = signal(''); periods = signal(1); branch = signal('');
  d = signal<any>(null); failed = signal(false); whole = new Whole();
  chart = computed<Series[]>(() => { const d = this.d(); return d ? [{ name: d.series, values: d.values, color: SERIES[0], shape: 'circle' }] : []; });
  constructor() { void this.lk.ensure(); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  print() { window.print(); }
  reset() { this.date.set(today()); this.compare.set(''); this.periods.set(1); this.branch.set(''); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get(this.what() === 'customers' ? '/reports/new-customers' : '/reports/new-invoices',
        { date: this.date(), compare: this.compare() || null, periods: this.compare() ? this.periods() : null, branch_id: this.branch() || null }, { quiet: true }));
    } catch { this.failed.set(true); }
  }
}

// ---------------------------------------------------------------- حصص مبيعات المنتجات

const monthEnd = () => { const [y, m] = today().split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

@Component({
  selector: 'product-sales-share', imports: [Icon, ShareChart],
  styles: [SHARED_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>حصص مبيعات المنتجات</h2>
      <div class="filters">
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); load()" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); load()" />
        <select class="inp" aria-label="صنف المنتج" (change)="category.set($any($event.target).value); load()">
          <option value="">صنف المنتج: الكل</option>
          @for (k of d()?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="'' + k.id === category()">{{ k.name }}</option> }</select>
        @if (auth.isOwner()) {
          <select class="inp" aria-label="الفرع" (change)="branch.set($any($event.target).value); load()"><option value="">جميع الفروع</option>
            @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === branch()">{{ b.name }}</option> }</select>
        }
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
        <button class="btn sm" (click)="print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('حصص مبيعات المنتجات')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">{{ error() || 'تعذر تحميل التقرير.' }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="form-head"><b>حصص مبيعات المنتجات</b><span>{{ d.company.name }}</span><span>من <span class="num">{{ d.from }}</span> إلى <span class="num">{{ d.to }}</span></span><span>لـ {{ d.category ?? 'جميع الفئات' }}</span></div>
      @if (d.rows.length) {
        <share-chart [slices]="slices()" label="حصص مبيعات المنتجات" />
        <div class="grid-wrap" style="max-height:60vh"><table class="grid">
          <thead><tr><th>اسم المنتج</th><th>الوحدة</th><th class="n">كمية</th><th class="n">الحصة %</th></tr></thead>
          <tbody>@for (r of d.rows; track r.item_id) { <tr><td>{{ r.name }} <span class="muted num">{{ r.code }}</span></td><td>{{ r.unit }}</td><td class="n">{{ q(+r.qty) }}</td><td class="n">{{ r.share }}</td></tr> }</tbody>
          <tfoot><tr><td colspan="2">الإجمالي</td><td class="n">{{ q(+d.total) }}</td><td class="n">100.00</td></tr></tfoot>
        </table></div>
      } @else { <div class="state">لا مبيعات في هذه المدة.</div> }
      <div class="muted note">الكمية المباعة في فواتير المبيعات بين التاريخين: الأقمشة بالمتر، والخدمة بوحدتها. الرسم لأكبر أربعة أصناف والباقي «أخرى».</div>
    } @else if (!failed()) { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class ProductSalesShare implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); auth = inject(Auth); lk = inject(Lookups); q = qty;
  from = signal(monthStart()); to = signal(monthEnd()); category = signal(''); branch = signal('');
  d = signal<any>(null); failed = signal(false); error = signal(''); whole = new Whole();
  slices = computed(() => (this.d()?.rows ?? []).map((r: any) => ({ name: r.name, value: +r.qty })));
  constructor() { void this.lk.ensure(); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  print() { window.print(); }
  reset() { this.from.set(monthStart()); this.to.set(monthEnd()); this.category.set(''); this.branch.set(''); void this.load(); }
  async load() {
    this.failed.set(false); this.error.set('');
    try {
      this.d.set(await this.api.get('/reports/product-sales-share', { from: this.from(), to: this.to(), category_id: this.category() || null, branch_id: this.branch() || null }, { quiet: true }));
    } catch (e: any) { this.error.set(e?.message ?? ''); this.failed.set(true); }
  }
}

// ---------------------------------------------------------------- تفاصيل الفاتورة وتقرير هامش الربح

@Component({
  selector: 'invoice-margin', imports: [Icon, Pager],
  styles: [SHARED_STYLES + `
    .filters input[type=text] { min-width: 140px; }
    table.grid td.neg { color: var(--danger); }
    table.grid td.inv { font-weight: 700; }
    .src { font-size: 11px; color: var(--ink-3); margin-inline-start: 4px; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير تفاصيل الفاتورة وهامش الربح</h2>
      <div class="filters">
        <input class="inp num" type="text" placeholder="رقم الفاتورة" aria-label="رقم الفاتورة" [value]="number()" (change)="number.set($any($event.target).value); load()" />
        <input class="inp" type="text" placeholder="اسم العميل" aria-label="اسم العميل" [value]="customer()" (change)="customer.set($any($event.target).value); load()" />
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); load()" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); load()" />
        @if (auth.isOwner()) {
          <select class="inp" aria-label="الفرع" (change)="branch.set($any($event.target).value); load()"><option value="">جميع الفروع</option>
            @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === branch()">{{ b.name }}</option> }</select>
        }
        <button class="btn sm" (click)="load()"><icon name="search" />تصفية</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير تفاصيل الفاتورة وهامش الربح')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="kpis" style="margin-bottom:10px">
        <div class="kpi"><div class="l">صافي الإيرادات قبل الضريبة</div><div class="v">{{ m(+d.totals.net_revenue) }}</div><div class="s">{{ d.totals.invoices }} فاتورة · {{ d.totals.lines }} بند</div></div>
        <div class="kpi"><div class="l">تكلفة البضائع المباعة</div><div class="v">{{ m(+d.totals.cogs) }}</div></div>
        <div class="kpi"><div class="l">إجمالي هامش الربح</div><div class="v">{{ m(+d.totals.margin) }}</div><div class="s">{{ d.totals.margin_pct == null ? '' : 'نسبة الهامش ' + d.totals.margin_pct + '%' }}</div></div>
      </div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>رقم الفاتورة</th><th class="n">بنود الفاتورة</th><th>اسم المنتج</th><th>اسم العميل</th><th>تاريخ الإصدار</th><th class="n">الكمية</th><th>الوحدة</th>
          <th class="n">سعر الوحدة بدون ضريبة القيمة المضافة</th><th class="n">نسبة الخصم</th><th class="n">قيمة الخصم</th><th class="n">إجمالي الإيرادات قبل ضريبة القيمة المضافة</th>
          <th class="n" title="إشعارات دائنة (منها إشعارات المرتجعات) ناقص إشعارات مدينة على البند">المرتجعات والإشعارات</th>
          <th class="n" title="تكلفة البضاعة المصروفة للبند ناقص تكلفة المرتجع منها">تكلفة البضائع المباعة (COGS)</th><th class="n">نسبة هامش الربح</th><th class="n">إجمالي هامش الربح / الفاتورة</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.key) {
          <tr><td class="num"><a class="link" (click)="open(r)">{{ r.number }}</a>@if (r.source === 'legacy') { <span class="src">سابقة</span> }</td><td class="n">{{ r.line_no }}</td>
            <td>{{ r.item_name }}</td><td>{{ r.customer }}</td><td class="num">{{ r.date }}</td><td class="n">{{ q(+r.qty) }}</td><td>{{ r.unit }}</td>
            <td class="n">{{ m(+r.unit_price) }}</td><td class="n" [class.z]="!+r.discount_pct">{{ r.discount_pct }}%</td><td class="n" [class.z]="!+r.discount">{{ m(+r.discount) }}</td>
            <td class="n">{{ m(+r.revenue) }}</td><td class="n" [class.z]="!+r.adjustments">{{ m(+r.adjustments) }}</td><td class="n">{{ m(+r.cogs) }}</td>
            <td class="n" [class.neg]="+r.margin < 0">{{ r.margin_pct == null ? '-' : r.margin_pct + '%' }}</td>
            <td class="n inv" [class.neg]="r.invoice_margin != null && +r.invoice_margin < 0">{{ r.invoice_margin == null ? '' : m(+r.invoice_margin) }}</td></tr>
        } @empty { <tr><td colspan="15" class="muted">لا فواتير تطابق التصفية.</td></tr> }</tbody>
        @if (d.rows.length) {
          <tfoot><tr><td colspan="10">الإجمالي</td><td class="n">{{ m(+d.totals.revenue) }}</td><td class="n">{{ m(+d.totals.adjustments) }}</td><td class="n">{{ m(+d.totals.cogs) }}</td>
            <td class="n">{{ d.totals.margin_pct == null ? '-' : d.totals.margin_pct + '%' }}</td><td class="n">{{ m(+d.totals.margin) }}</td></tr></tfoot>
        }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted note">الهامش = صافي الإيرادات قبل الضريبة (بعد الخصم والمرتجعات والإشعارات) − تكلفة البضائع المباعة (بعد تكلفة المرتجع)؛ النسبة = الهامش ÷ صافي الإيرادات. هامش الفاتورة على أول بنودها. الفاتورة بعملة أجنبية بسعرها المسجل.</div>
    } @else if (!failed()) { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class InvoiceMargin implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); auth = inject(Auth); lk = inject(Lookups); m = money; q = qty;
  number = signal(''); customer = signal(''); from = signal(''); to = signal(''); branch = signal('');
  d = signal<any>(null); failed = signal(false);
  list = computed<any[]>(() => this.d()?.rows ?? []);
  paging = new Paging(); whole = new Whole();
  pageRows = clientPage(this.paging, this.list, this.whole);
  constructor() { void this.lk.ensure(); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  reset() { this.number.set(''); this.customer.set(''); this.from.set(''); this.to.set(''); this.branch.set(''); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get('/reports/invoice-margin', { number: this.number() || null, customer: this.customer() || null, from: this.from() || null, to: this.to() || null,
        branch_id: this.branch() || null }, { quiet: true }));
      this.paging.reset();
    } catch { this.failed.set(true); }
  }
  open(r: any) { this.tabs.go(invoiceRowUrl({ source: r.source, id: r.invoice_id, number: r.number })); }
}

// ---------------------------------------------------------------- تقرير تكلفة وهوامش المنتج

@Component({
  selector: 'product-cost-margin', imports: [Icon, Pager],
  styles: [SHARED_STYLES + `table.grid td.neg { color: var(--danger); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقرير تكلفة وهوامش المنتج</h2>
      <div class="filters">
        <select class="inp" aria-label="نوع المنتج" (change)="type.set($any($event.target).value); load()">
          <option value="" [selected]="!type()">نوع المنتج: الكل</option><option value="product" [selected]="type() === 'product'">منتج</option><option value="service" [selected]="type() === 'service'">خدمة</option></select>
        <select class="inp" aria-label="فئة المنتج" (change)="category.set($any($event.target).value); load()">
          <option value="">فئة المنتج: الكل</option>
          @for (k of d()?.categories ?? []; track k.id) { <option [value]="k.id" [selected]="'' + k.id === category()">{{ k.name }}</option> }</select>
        <input class="inp" type="text" placeholder="اسم المنتج" aria-label="اسم المنتج" [value]="name()" (change)="name.set($any($event.target).value); load()" />
        <select class="inp" aria-label="الموقع" (change)="warehouse.set($any($event.target).value); load()">
          <option value="">الموقع: الكل</option>
          @for (w of d()?.warehouses ?? []; track w.id) { <option [value]="w.id" [selected]="'' + w.id === warehouse()">{{ w.name }}</option> }</select>
        <select class="inp" aria-label="سعر البيع" (change)="tier.set($any($event.target).value); load()">
          <option value="retail" [selected]="tier() === 'retail'">سعر البيع: تجزئة</option><option value="wholesale" [selected]="tier() === 'wholesale'">سعر البيع: جملة</option></select>
        <button class="btn sm" (click)="load()"><icon name="search" />تصفية</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls('تقرير تكلفة وهوامش المنتج')"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead><tr><th>رمز المنتج</th><th>نوع المنتج</th><th>اسم المنتج</th><th>فئة المنتج</th><th>الموقع</th><th class="n">الكمية المتوفرة</th><th>الوحدة</th>
          <th class="n">سعر الشراء</th><th class="n">صافي سعر الشراء</th><th class="n">متوسط تكلفة الوحدة</th><th class="n">سعر البيع</th><th class="n">صافي سعر البيع</th>
          <th class="n">هامش الربح من متوسط تكلفة الوحدة</th><th class="n">% نسبة هامش الربح من متوسط تكلفة الوحدة</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.key) {
          <tr><td class="num">{{ r.code }}</td><td>{{ r.type_label }}</td><td>{{ r.name }}</td><td>{{ r.category }}</td><td>{{ r.location }}</td>
            <td class="n" [class.z]="!+r.qty">{{ q(+r.qty) }}</td><td>{{ r.unit }}</td>
            <td class="n">{{ mm(r.purchase_price) }}</td><td class="n">{{ mm(r.net_purchase_price) }}</td><td class="n">{{ mm(r.average_cost) }}</td>
            <td class="n">{{ mm(r.sale_price) }}</td><td class="n">{{ mm(r.net_sale_price) }}</td>
            <td class="n" [class.neg]="r.margin != null && +r.margin < 0">{{ mm(r.margin) }}</td><td class="n">{{ r.margin_pct == null ? '-' : r.margin_pct + '%' }}</td></tr>
        } @empty { <tr><td colspan="14" class="muted">لا منتجات تطابق التصفية.</td></tr> }</tbody>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="muted note">الأسعار من بطاقة المنتج لكل متر (الخدمة بسعر بطاقتها)، مع الضريبة وبدونها حسب ضريبة البطاقة. متوسط التكلفة لكل متر من محرك المخزون. الهامش = صافي سعر البيع − متوسط تكلفة الوحدة؛ النسبة = الهامش ÷ صافي سعر البيع.</div>
    } @else if (!failed()) { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class ProductCostMargin implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); q = qty;
  type = signal(''); category = signal(''); name = signal(''); warehouse = signal(''); tier = signal<'retail' | 'wholesale'>('retail');
  d = signal<any>(null); failed = signal(false);
  list = computed<any[]>(() => this.d()?.rows ?? []);
  paging = new Paging(); whole = new Whole();
  pageRows = clientPage(this.paging, this.list, this.whole);
  mm(v: string | null) { return v == null ? '-' : money(+v); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  reset() { this.type.set(''); this.category.set(''); this.name.set(''); this.warehouse.set(''); this.tier.set('retail'); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get('/reports/product-cost-margin', { type: this.type() || null, category_id: this.category() || null, q: this.name() || null,
        warehouse_id: this.warehouse() || null, tier: this.tier() }, { quiet: true }));
      this.paging.reset();
    } catch { this.failed.set(true); }
  }
}
