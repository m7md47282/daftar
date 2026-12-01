import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { money, qty, yearStart, monthStart, today, viaLabel } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { ReportFilters, Whole, clientPage } from './filters';
import { partyStatementUrl, journalUrl } from '../core/urls';
import { ItemPicker } from '../docs/pickers';
import { openDoc } from './open-doc';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

// نموذج الإقرار الضريبي (2026-11-19): the authority's VAT return form — a monthly or quarterly period, sales and purchases
// by tax category with credit/debit notes as the «التعديل» column, and the net due. Every engine's documents count.
@Component({
  selector: 'vat-report', imports: [ReportFilters, Icon],
  styles: [`
    .period { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .period .seg { display: inline-flex; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
    .period .seg button { border: 0; background: var(--panel); padding: 6px 14px; cursor: pointer; font: inherit; color: var(--ink-2); }
    .period .seg button.on { background: var(--accent); color: #fff; }
    .period select, .period input { width: auto; min-width: 110px; }
    h3.blk { margin: 14px 0 6px; font-size: 15px; }
    table.grid td.lbl { white-space: normal; }
    table.grid tr.total td { font-weight: 700; background: var(--surface-2); }
    .due { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 12px; }
    .due .box { flex: 1; min-width: 200px; border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 12px 16px; background: var(--panel); }
    .due .box span { display: block; font-size: 12.5px; color: var(--ink-2); } .due .box b { font-size: 20px; direction: ltr; unicode-bidi: isolate; }
    .due .box.net b { color: var(--accent); }
    .adj { display: block; font-size: 12.5px; color: var(--ink-2); white-space: nowrap; }
    .form-head { text-align: center; margin: 4px 0 10px; } .form-head b { display: block; font-size: 16px; } .form-head span { display: block; color: var(--ink-2); font-size: 13px; }
    table.grid.settle td.lbl { width: 70%; } table.grid.settle input { width: 140px; text-align: left; direction: ltr; }
    table.grid.settle tr.net td { font-weight: 700; background: var(--surface-2); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>نموذج الإقرار الضريبي — ضريبة القيمة المضافة</h2>
      <div class="period">
        <div class="seg" role="group" aria-label="نوع الفترة"><button [class.on]="kind() === 'quarter'" (click)="setKind('quarter')">ربع سنوي</button><button [class.on]="kind() === 'month'" (click)="setKind('month')">شهري</button></div>
        <select class="inp" aria-label="الفترة" (change)="setPeriod(+$any($event.target).value)">
          @for (p of periods(); track p[0]) { <option [value]="p[0]" [selected]="p[0] === period()">{{ p[1] }}</option> }</select>
        <input class="inp num" type="number" aria-label="السنة" [value]="year()" (change)="setYear(+$any($event.target).value)" />
      </div>
      <report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" (changed)="load()">
        <button class="btn sm" [disabled]="!d()" (click)="exportCsv()"><icon name="download" />تصدير Excel</button>
      </report-filters></div>
    @if (d(); as d) {
      <div class="form-head"><b>{{ d.company?.name }}</b><span>{{ periodLabel() }} — من {{ d.from }} إلى {{ d.to }}</span>
        @if (d.company?.vat_number) { <span>الرقم الضريبي: <span class="num">{{ d.company.vat_number }}</span></span> }</div>
      <h3 class="blk">المبيعات</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>البند</th><th class="n">المبيعات (بدون الضريبة)</th><th class="n">التعديل (إشعارات دائنة ومدينة)</th><th class="n">الضريبة المستحقة</th></tr></thead>
        <tbody>@for (l of d.return.sales; track l.category) { <tr><td class="lbl">المبيعات {{ l.label }} <span class="muted">({{ l.count }} مستند)</span></td>
          <td class="n">{{ m(l.amount) }}</td><td class="n">{{ m(l.adjustment) }}@if (l.adjustment_count) { <span class="muted"> ({{ l.adjustment_count }})</span> }
            <span class="adj">إشعار دائن: {{ m(l.credit_notes ?? 0) }}</span><span class="adj">إشعار مدين للمبيعات: {{ m(l.debit_notes ?? 0) }}</span></td><td class="n">{{ m(l.vat) }}</td></tr> }
          <tr class="total"><td>إجمالي ضريبة المبيعات المستحقة عن الفترة</td><td class="n">{{ m(sumOf(d.return.sales, 'amount')) }}</td><td class="n">{{ m(sumOf(d.return.sales, 'adjustment')) }}</td><td class="n">{{ m(d.return.output_vat) }}</td></tr></tbody>
      </table></div>
      <h3 class="blk">المشتريات</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>البند</th><th class="n">المشتريات (بدون الضريبة)</th><th class="n">التعديل (مرتجعات وإشعارات)</th><th class="n">الضريبة القابلة للخصم</th></tr></thead>
        <tbody>@for (l of d.return.purchases; track l.category) { <tr><td class="lbl">{{ l.label }} <span class="muted">({{ l.count }} مستند)</span></td>
          <td class="n">{{ m(l.amount) }}</td><td class="n">{{ m(l.adjustment) }}@if (l.adjustment_count) { <span class="muted"> ({{ l.adjustment_count }})</span> }</td><td class="n">{{ m(l.vat) }}</td></tr> }
          <tr class="total"><td>إجمالي الضريبة القابلة للخصم عن الفترة</td><td class="n">{{ m(sumOf(d.return.purchases, 'amount')) }}</td><td class="n">{{ m(sumOf(d.return.purchases, 'adjustment')) }}</td><td class="n">{{ m(d.return.input_vat) }}</td></tr></tbody>
      </table></div>
      <h3 class="blk">صافي الإقرار</h3>
      <div class="grid-wrap"><table class="grid settle"><tbody>
        <tr><td class="lbl">إجمالي ضريبة القيمة المضافة المستحقة عن الفترة الضريبية</td><td class="n">{{ m(d.return.net) }}</td></tr>
        <tr><td class="lbl">ضريبة القيمة المضافة التي تم ترحيلها من الفترة/الفترات السابقة</td>
          <td class="n"><input class="inp num" type="number" min="0" step="0.01" aria-label="الضريبة المرحلة" [value]="carried()" (change)="setCarried($any($event.target).value)" /></td></tr>
        <tr><td class="lbl">التصحيحات من الفترات السابقة (-5000 إلى 5000)</td>
          <td class="n"><input class="inp num" type="number" min="-5000" max="5000" step="0.01" aria-label="التصحيحات" [value]="correction()" (change)="setCorrection($any($event.target).value)" /></td></tr>
        <tr class="net"><td class="lbl">صافي القيمة المستحقة (أو المستردة)</td><td class="n">{{ m(d.return.net_due) }}</td></tr>
      </tbody></table></div>
      @if (inputError()) { <div class="banner bad" role="alert">{{ inputError() }}</div> }
      <div class="due">
        <div class="box"><span>ضريبة المخرجات</span><b>{{ m(d.return.output_vat) }}</b></div>
        <div class="box"><span>ضريبة المدخلات</span><b>{{ m(d.return.input_vat) }}</b></div>
        <div class="box net"><span>{{ d.return.net_due >= 0 ? 'صافي الضريبة المستحقة للهيئة' : 'صافي الضريبة المستردة من الهيئة' }}</span><b>{{ m(d.return.net_due) }}</b></div>
      </div>
      <div class="muted">الفترة من {{ d.from }} إلى {{ d.to }}. تشمل الأرقام كل الفواتير والإشعارات والمرتجعات المعتمدة؛ الفواتير المحذوفة والمعكوسة مستبعدة.</div>
    }
  </div></div>`,
})
export class VatReport implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); m = money;
  kind = signal<'quarter' | 'month'>('quarter');
  year = signal(+today().slice(0, 4));
  period = signal(Math.floor((+today().slice(5, 7) - 1) / 3) + 1);
  from = signal(''); to = signal(''); branch = signal<number | null>(null); d = signal<any>(null);
  // Qoyod's closing lines: the VAT credit carried from earlier periods and the corrections from earlier periods
  carried = signal(''); correction = signal(''); inputError = signal('');
  setCarried(v: string) {
    if (v !== '' && !(+v >= 0)) { this.inputError.set('الضريبة المرحّلة من الفترات السابقة لا تكون سالبة'); return; }
    this.inputError.set(''); this.carried.set(v); void this.load();
  }
  setCorrection(v: string) {
    if (v !== '' && !(+v >= -5000 && +v <= 5000)) { this.inputError.set('التصحيحات من الفترات السابقة بين -5000 و5000'); return; }
    this.inputError.set(''); this.correction.set(v); void this.load();
  }
  periodLabel() { const p = this.periods().find((x) => x[0] === this.period()); return `${p ? p[1].replace(/ \(.*\)$/, '') : ''} ${this.year()}`; }
  periods = computed(() => this.kind() === 'quarter'
    ? [[1, 'الربع الأول (يناير–مارس)'], [2, 'الربع الثاني (أبريل–يونيو)'], [3, 'الربع الثالث (يوليو–سبتمبر)'], [4, 'الربع الرابع (أكتوبر–ديسمبر)']] as [number, string][]
    : ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'].map((n, i) => [i + 1, n] as [number, string]));
  ngOnInit() { this.apply(); }
  setKind(k: 'quarter' | 'month') {
    if (k === this.kind()) return;
    const month = this.kind() === 'quarter' ? (this.period() - 1) * 3 + 1 : this.period();
    this.kind.set(k); this.period.set(k === 'quarter' ? Math.floor((month - 1) / 3) + 1 : month); this.apply();
  }
  setPeriod(p: number) { this.period.set(p); this.apply(); }
  setYear(y: number) { if (y > 1999 && y < 2200) { this.year.set(y); this.apply(); } }
  // the period's first and last day, then the figures
  private apply() {
    const y = this.year(), first = this.kind() === 'quarter' ? (this.period() - 1) * 3 + 1 : this.period(), last = this.kind() === 'quarter' ? first + 2 : first;
    const end = new Date(Date.UTC(y, last, 0)).getUTCDate();
    this.from.set(`${y}-${String(first).padStart(2, '0')}-01`); this.to.set(`${y}-${String(last).padStart(2, '0')}-${String(end).padStart(2, '0')}`);
    void this.load();
  }
  sumOf(rows: any[], k: string) { return rows.reduce((s, r) => s + Number(r[k] || 0), 0); }
  async load() { this.d.set(await this.api.get('/reports/vat', { from: this.from(), to: this.to(), branch_id: this.branch(), carried: this.carried() || null, correction: this.correction() || null })); }
  exportCsv() {
    const d = this.d(); if (!d) return;
    const rows: unknown[][] = [['نموذج الإقرار الضريبي', `${d.from} — ${d.to}`], [], ['المبيعات', 'المبلغ', 'التعديل', 'الضريبة'],
      ...d.return.sales.map((l: any) => [`المبيعات ${l.label}`, l.amount, l.adjustment, l.vat, `إشعار دائن: ${l.credit_notes ?? 0}`, `إشعار مدين للمبيعات: ${l.debit_notes ?? 0}`]), [], ['المشتريات', 'المبلغ', 'التعديل', 'الضريبة'],
      ...d.return.purchases.map((l: any) => [l.label, l.amount, l.adjustment, l.vat]), [], ['ضريبة المخرجات', d.return.output_vat], ['ضريبة المدخلات', d.return.input_vat],
      ['إجمالي ضريبة القيمة المضافة المستحقة عن الفترة الضريبية', d.return.net], ['ضريبة القيمة المضافة التي تم ترحيلها من الفترات السابقة', d.return.carried_forward],
      ['التصحيحات من الفترات السابقة', d.return.corrections], ['صافي القيمة المستحقة (أو المستردة)', d.return.net_due]];
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const blob = new Blob(['\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `الإقرار-الضريبي-${d.from}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  }
}

// أرصدة المخزون
@Component({
  selector: 'stock-report', imports: [ReportFilters, Icon, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>أرصدة المخزون</h2>
      <report-filters [showFrom]="false" [(to)]="to" [(branch)]="branch" [printer]="printAll" (changed)="search()">
        <input class="inp" placeholder="بحث صنف" (change)="q.set($any($event.target).value); search()" />
        <label><input type="checkbox" (change)="low.set($any($event.target).checked); search()" /> تحت حد الطلب فقط</label>
        <button class="btn sm" [disabled]="state() === 'loading'" (click)="load()"><icon name="refresh" />تحديث</button>
      </report-filters><button type="button" class="btn sm" title="تصدير أرصدة المخزون إلى Excel" (click)="whole.xls('أرصدة المخزون')"><icon name="file-spreadsheet" />تصدير Excel</button></div>
    @if (state() === 'loading' && !d()) { <div class="muted" role="status">جارٍ تحميل الأرصدة…</div> }
    @if (state() === 'failed') { <div class="banner bad" role="alert">تعذر تحميل الأرصدة: {{ error() }} @if (d()) { — المعروض قراءة سابقة } <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (state() === 'loading' && d()) { <div class="banner info" role="status">جارٍ تحديث البيانات — المعروض قراءة سابقة</div> }
    @if (d(); as d) {
      @if (d.as_of) { <div class="muted" role="status">الأرصدة كما كانت في نهاية {{ d.as_of }} — من الحركات المؤرخة حتى ذلك اليوم</div> }
      <div class="grid-wrap" style="max-height:64vh"><table class="grid">
        <thead><tr><th>رقم الصنف</th><th>الصنف</th><th>التصنيف</th><th>المستودع</th><th class="n">الكمية</th><th>الوحدة</th><th class="n">متوسط التكلفة</th><th class="n">القيمة</th></tr></thead>
        <tbody>
          @for (l of all() ?? lines(); track $index) {
            <tr><td class="num">{{ l.code }}</td><td>{{ l.name }} @if (l.below_reorder) { <span class="chip bad">تحت حد الطلب</span> }</td><td class="muted">{{ l.category }}</td>
              <td>{{ l.warehouse_name }}</td><td class="n">{{ q2(l.qty) }}</td><td>{{ l.unit }}</td><td class="n">{{ m(l.avg_cost) }}</td><td class="n">{{ m(l.value) }}</td></tr>
          }
        </tbody>
        <tfoot><tr><td colspan="7">إجمالي قيمة المخزون</td><td class="n">{{ m(d.total_value) }}</td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
    }
  </div></div>`,
})
export class StockReport implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); m = money; q2 = qty;
  to = signal(today()); branch = signal<number | null>(null); q = signal(''); low = signal(false); d = signal<any>(null);
  state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal('');
  // the page of lines the server sent (the «below reorder» filter is applied there, before the page is cut);
  // printing and Excel read every line into `all` first
  lines = signal<any[]>([]); all = signal<any[] | null>(null); paging = new Paging();
  whole = new Whole(async () => this.all.set((await this.api.get('/reports/stock', this.query())).lines ?? []), () => this.all.set(null));
  printAll = () => this.whole.print();
  query() { return { branch_id: this.branch(), q: this.q(), to: this.to(), low: this.low() ? '1' : null }; }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  search() { this.paging.reset(); void this.load(); }
  // the previous reading stays on screen while a new one loads, marked as such; a failure never shows as no stock
  private seq = 0;
  async load() {
    const mine = ++this.seq;
    this.state.set('loading');
    try {
      const d = await this.api.get('/reports/stock', { ...this.query(), ...this.paging.params() }, { quiet: true });
      if (mine === this.seq) { this.lines.set(this.paging.take(d, (r) => r.lines ?? [])); this.d.set(d); this.state.set('ready'); }
    } catch (e) { if (mine === this.seq) { this.error.set((e as Error).message); this.state.set('failed'); } }
  }
}

// حركة صنف
@Component({
  selector: 'item-movement', imports: [ReportFilters, ItemPicker, Icon, Pager],
  styles: [`item-picker input { height: 32px; border: 1px solid var(--line); border-radius: 3px; padding: 0 8px; width: 280px; }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><div style="display:flex;gap:10px;align-items:center"><h2>حركة صنف</h2><item-picker [text]="item()?.name_ar ?? ''" (picked)="item.set($event); search()" placeholder="اختر الصنف…" /></div>
      <report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" [printer]="printAll" (changed)="search()" />
      <button type="button" class="btn sm" title="تصدير حركة صنف إلى Excel" (click)="whole.xls('حركة صنف')"><icon name="file-spreadsheet" />تصدير Excel</button></div>
    <div class="grid-wrap" style="max-height:64vh"><table class="grid">
      <thead><tr><th>التاريخ</th><th>المستند</th><th>الطرف</th><th>المستودع</th><th>الوحدة</th><th class="n">الكمية</th><th class="n">السعر</th><th class="n">وارد ({{ item()?.base_unit ?? 'متر' }})</th><th class="n">صادر</th></tr></thead>
      <tbody>
        @for (r of all() ?? rows(); track $index) {
          <tr><td class="num">{{ r.date }}</td><td>{{ r.doc }}</td><td>{{ r.party }}</td><td>{{ r.warehouse }}</td><td>{{ r.unit }}</td><td class="n">{{ q2(r.qty) }}</td><td class="n">{{ m(r.price) }}</td>
            <td class="n pos">{{ r.in ? q2(r.in) : '' }}</td><td class="n neg">{{ r.out ? q2(r.out) : '' }}</td></tr>
        } @empty { <tr><td colspan="9" class="muted">اختر صنفاً</td></tr> }
      </tbody>
    </table></div>
    @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
  </div></div>`,
})
export class ItemMovement {
  tabId = input.required<number>();
  api = inject(Api); m = money; q2 = qty;
  item = signal<any>(null); from = signal(yearStart()); to = signal(today()); branch = signal<number | null>(null); rows = signal<any[]>([]);
  // the server sends a page; printing and Excel read every movement first
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => { if (this.item()) this.all.set(await this.api.get('/reports/item-movement', this.query())); }, () => this.all.set(null));
  printAll = () => this.whole.print();
  query() { return { item_id: this.item()?.id, from: this.from(), to: this.to(), branch_id: this.branch() }; }
  search() { this.paging.reset(); void this.load(); }
  async load() { if (this.item()) this.rows.set(this.paging.take(await this.api.get('/reports/item-movement', { ...this.query(), ...this.paging.params() }))); }
}

const DOC_TITLES: Record<string, string> = { sale: 'تقارير المبيعات', sale_return: 'تقارير مردودات المبيعات', purchase: 'تقارير المشتريات', purchase_return: 'تقارير مردودات المشتريات' };
// تقارير المبيعات / المشتريات / المردودات
@Component({
  selector: 'doc-list', imports: [ReportFilters, Icon, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ T[kind()] }}</h2><report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" [printer]="printAll" (changed)="load()" />
      <button type="button" class="btn sm" [title]="'تصدير ' + T[kind()] + ' إلى Excel'" (click)="whole.xls(T[kind()])"><icon name="file-spreadsheet" />تصدير Excel</button></div>
    <div class="kpis">
      <div class="kpi"><div class="l">عدد الفواتير</div><div class="v">{{ rows().length }}</div></div>
      <div class="kpi"><div class="l">الصافي قبل الضريبة</div><div class="v">{{ m(sum('net')) }}</div></div>
      <div class="kpi"><div class="l">الضريبة</div><div class="v">{{ m(sum('vat')) }}</div></div>
      <div class="kpi"><div class="l">الإجمالي</div><div class="v">{{ m(sum('total')) }}</div></div>
      @if (kind() === 'sale' && sum('cost_total')) { <div class="kpi"><div class="l">مجمل الربح</div><div class="v">{{ m(sum('net') - sum('cost_total')) }}</div></div> }
    </div>
    <div class="grid-wrap" style="max-height:56vh"><table class="grid">
      <thead><tr><th>الرقم</th><th>التاريخ</th><th>الطرف</th><th>الفرع</th><th>الدفع</th><th class="n">الصافي</th><th class="n">الضريبة</th><th class="n">الإجمالي</th><th class="n">المتبقي</th><th>أعدّها</th></tr></thead>
      <tbody>
        @for (r of pageRows(); track r.id) {
          <tr class="click" (dblclick)="open(r)"><td class="num"><a (click)="open(r)">{{ r.number }}</a></td><td class="num">{{ r.date }}</td><td>{{ r.party_name }}</td><td class="muted">{{ r.branch_name }}</td>
            <td>{{ r.payment_method === 'cash' ? 'نقد' : 'آجل' }}</td><td class="n">{{ m(r.net) }}</td><td class="n">{{ m(r.vat) }}</td><td class="n">{{ m(r.total) }}</td>
            <td class="n">{{ r.remaining ? m(r.remaining) : '' }}</td><td>{{ r.created_by_name }} @if (via(r.via)) { <span class="chip ai">{{ via(r.via) }}</span> }</td></tr>
        }
      </tbody>
    </table></div>
    @if (!whole.on()) { <pager [paging]="paging" /> }
  </div></div>`,
})
export class DocList implements OnInit {
  tabId = input.required<number>(); kind = input.required<string>();
  api = inject(Api); tabs = inject(Tabs); m = money; T = DOC_TITLES;
  via = (v: string) => viaLabel[v];
  from = signal(monthStart()); to = signal(today()); branch = signal<number | null>(null); rows = signal<any[]>([]);
  // the KPIs sum every invoice of the period, so the list is read whole and only the table is shown a page at a time
  sum = (k: string) => Math.round(this.rows().reduce((s, r) => s + r[k] * 100, 0)) / 100;
  paging = new Paging(); whole = new Whole(); printAll = () => this.whole.print();
  pageRows = clientPage(this.paging, this.rows, this.whole);
  ngOnInit() { this.load(); }
  async load() { this.paging.reset(); this.rows.set(await this.api.get('/invoices', { kind: this.kind(), from: this.from(), to: this.to(), branch_id: this.branch() })); }
  open(r: any) { openDoc(this.tabs, 'invoice', r.kind, r.number); }
}

// حسابات العملاء المدينون / حسابات الموردين الدائنين (Qoyod ar_by_customers / ap_by_vendors, 2026-11-22): each party's
// net due as of a date, split into open invoices, open sales debit notes, open credit notes, receipts (payments) not
// applied yet and the rest of the ledger balance (opening balances, manual journal lines, older screens), so the row
// adds up to the ledger. «الموردين برصيد مستحقات فقط» / «إخفاء الأرصدة الصفرية» narrow the list. Click a row for its statement.
@Component({
  imports: [Icon, Pager],
  selector: 'party-balances',
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        <label>التاريخ <input class="inp num" type="date" [value]="date()" (change)="date.set($any($event.target).value); load()" /></label>
        <select class="inp" aria-label="الأطراف" (change)="show.set($any($event.target).value); paging.reset()">
          <option value="nonzero" [selected]="show() === 'nonzero'">إخفاء الأرصدة الصفرية</option>
          <option value="due" [selected]="show() === 'due'">{{ kind() === 'customer' ? 'العملاء' : 'الموردين' }} برصيد مستحقات فقط</option>
          <option value="all" [selected]="show() === 'all'">جميع {{ kind() === 'customer' ? 'العملاء' : 'الموردين' }}</option>
        </select>
        <button class="btn sm" (click)="load()"><icon name="refresh" />تحديث</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    <div class="grid-wrap" style="max-height:64vh"><table class="grid">
      <thead><tr><th>الاسم</th><th>الرقم المرجعي</th><th>اسم المنشأة</th><th>رقم الاتصال</th><th>البريد الإلكتروني</th>
        <th class="n">مبالغ فواتير معلقة</th>
        @if (kind() === 'customer') { <th class="n">مبالغ إشعارات مدين المبيعات معلقة</th><th class="n">مبالغ إشعارات دائنة معلقة</th><th class="n">مبالغ سندات قبض لم تستخدم</th> }
        @else { <th class="n">مبالغ إشعارات مدينة معلقة</th><th class="n">مبالغ سندات صرف لم تستخدم</th> }
        <th class="n" title="أرصدة افتتاحية وقيود يدوية وفواتير الشاشات السابقة">أرصدة وقيود أخرى</th><th class="n">صافي المبلغ المستحق</th></tr></thead>
      <tbody>
        @for (p of pageRows(); track p.id) {
          <tr class="click" (dblclick)="stmt(p)"><td><a (click)="stmt(p)">{{ p.name }}</a></td><td class="num">{{ p.reference }}</td><td>{{ p.legal_name }}</td><td class="num">{{ p.phone }}</td><td>{{ p.email }}</td>
            <td class="n">{{ m(+p.invoices) }}</td><td class="n">{{ m(+p.debit_notes) }}</td>
            @if (kind() === 'customer') { <td class="n">{{ m(+p.credit_notes) }}</td> }
            <td class="n">{{ m(+p.unapplied) }}</td><td class="n">{{ m(+p.other) }}</td><td class="n"><b>{{ m(+p.net) }}</b></td></tr>
        } @empty { <tr><td [attr.colspan]="kind() === 'customer' ? 11 : 10" class="muted">{{ d() ? 'لا أرصدة.' : 'جارٍ التحميل…' }}</td></tr> }
      </tbody>
      @if (d(); as d) {
        <tfoot><tr><td colspan="5">المجموع</td><td class="n">{{ m(sum('invoices')) }}</td><td class="n">{{ m(sum('debit_notes')) }}</td>
          @if (kind() === 'customer') { <td class="n">{{ m(sum('credit_notes')) }}</td> }
          <td class="n">{{ m(sum('unapplied')) }}</td><td class="n">{{ m(sum('other')) }}</td><td class="n"><b>{{ m(sum('net')) }}</b></td></tr></tfoot>
      }
    </table></div>
    @if (!whole.on()) { <pager [paging]="paging" /> }
    <div class="muted" style="margin-top:6px">صافي المبلغ المستحق = الفواتير + إشعارات المدين − إشعارات الدائن − السندات غير المستخدمة + الأرصدة والقيود الأخرى، ويساوي رصيد {{ kind() === 'customer' ? 'العميل' : 'المورد' }} في الدفتر في التاريخ المحدد.</div>
  </div></div>`,
})
export class PartyBalances implements OnInit {
  tabId = input.required<number>(); kind = input.required<'customer' | 'supplier'>();
  api = inject(Api); tabs = inject(Tabs); m = money;
  title = computed(() => this.kind() === 'customer' ? 'حسابات العملاء المدينون' : 'حسابات الموردين الدائنين');
  date = signal(today()); show = signal<'nonzero' | 'due' | 'all'>('nonzero'); d = signal<any>(null); failed = signal(false);
  shown = computed<any[]>(() => (this.d()?.rows ?? []).filter((p: any) => this.show() === 'all' || (this.show() === 'due' ? +p.net > 0 : Math.abs(+p.net) > 0.001
    || +p.invoices || +p.debit_notes || +(p.credit_notes ?? 0) || +p.unapplied)));
  // the footer sums every row shown, not only this page's
  sum = (k: string) => Math.round(this.shown().reduce((s: number, p: any) => s + +(p[k] ?? 0) * 100, 0)) / 100;
  paging = new Paging(); whole = new Whole();
  pageRows = clientPage(this.paging, this.shown, this.whole);
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  async load() {
    this.failed.set(false);
    try { this.d.set(await this.api.get('/reports/party-dues', { kind: this.kind(), date: this.date() }, { quiet: true })); this.paging.reset(); }
    catch { this.failed.set(true); }
  }
  stmt(p: any) { this.tabs.go(partyStatementUrl(this.kind(), p.id, p.name)); }
}

@Component({
  selector: 'trading-account', imports: [ReportFilters],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>حساب المتاجرة</h2>
      <report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" (changed)="load()" /></div>
    @if (d(); as d) {
      @if (d.missing.length) { <div class="banner warn">الربط ناقص: {{ d.missing.join('، ') }}. لا يُعرض ربح بدون تكلفة.</div> }
      <div class="kpis">
        <div class="kpi"><div class="l">المبيعات</div><div class="v">{{ m(d.sales) }}</div></div>
        <div class="kpi"><div class="l">المردودات والخصومات</div><div class="v">{{ m(d.returns) }}</div></div>
        <div class="kpi"><div class="l">صافي المبيعات</div><div class="v">{{ m(d.net_sales) }}</div></div>
        <div class="kpi"><div class="l">تكلفة المباع</div><div class="v">{{ d.cogs === null ? '—' : m(d.cogs) }}</div></div>
        <div class="kpi"><div class="l">مجمل الربح</div><div class="v">{{ d.gross_profit === null ? 'غير متاح' : m(d.gross_profit) }}</div></div>
        <div class="kpi"><div class="l">هامش مجمل الربح</div><div class="v">{{ d.margin === null ? 'غير متاح' : d.margin + '%' }}</div></div>
      </div>
      @if (d.inventory_movement !== null) { <div class="banner info">حركة حساب المخزون في المدة (مدين − دائن): {{ m(d.inventory_movement) }}. تكلفة المباع تُؤخذ من حساب التكلفة المربوط، لا من فرق المخزون كله.</div> }
    }
  </div></div>`,
})
export class TradingAccount implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); m = money;
  from = signal(yearStart()); to = signal(today()); branch = signal<number | null>(null); d = signal<any>(null);
  ngOnInit() { this.load(); }
  async load() { this.d.set(await this.api.get('/reports/trading', { from: this.from(), to: this.to(), branch_id: this.branch() })); }
}

// أعمار الذمم (2026-11-19): every customer (or supplier) with a balance, aged by due date — not due yet, 1–30, 31–60,
// 61–90 and over 90 days late. The total is the ledger balance; «غير موزع» holds what open invoices do not explain
// (advances and credits not applied yet, older-screen invoices, opening balances). Click a row for its statement.
// Qoyod parity (2026-11-22): the balance is as of the chosen date; «مقارنة بـ» (week, month, quarter, year) with a
// number of periods adds the balance at each earlier date; «التفاصيل» lists each party's open documents with their
// age; kind 'all' is «تقرير أعمار الديون» — customers and suppliers together, filtered by party type and amount.
@Component({
  selector: 'aging-report', imports: [Icon, Pager],
  styles: [`
    .kpis .kpi.late .v { color: var(--danger); }
    table.grid td.late { color: var(--danger); font-weight: 600; }
    table.grid td.z { color: var(--ink-3); }
    table.grid tr.doc td { font-size: 12.5px; color: var(--ink-2); background: var(--surface-2); }
    .bar { display: flex; height: 8px; border-radius: 99px; overflow: hidden; background: var(--ro); min-width: 90px; }
    .bar i { display: block; height: 100%; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        @if (kind() === 'all') {
          <select class="inp" aria-label="نوع الجهة" (change)="party.set($any($event.target).value); search()">
            <option value="all">العملاء والموردون</option><option value="customer">العملاء</option><option value="supplier">الموردون</option></select>
        }
        <label>في تاريخ <input class="inp num" type="date" [value]="date()" (change)="date.set($any($event.target).value); search()" /></label>
        <select class="inp" aria-label="مقارنة بـ" (change)="compare.set($any($event.target).value); search()">
          <option value="">بدون مقارنة</option><option value="year">السنة الماضية</option><option value="month">الشهر الماضي</option>
          <option value="quarter">الربع السابق</option><option value="week">الأسبوع السابق</option></select>
        @if (compare()) {
          <select class="inp" aria-label="عدد الفترات" (change)="periods.set(+$any($event.target).value); search()">
            @for (n of periodChoices; track n) { <option [value]="n" [selected]="n === periods()">{{ n === 1 ? 'فترة' : n === 2 ? 'فترتان' : n + ' فترات' }}</option> }</select>
        }
        <select class="inp" aria-label="نوع التقرير" (change)="detail.set($any($event.target).value === '1'); search()">
          <option value="">الملخص</option><option value="1">التفاصيل</option></select>
        @if (kind() === 'all') { <input class="inp num" type="number" min="0" step="0.01" placeholder="المبلغ" aria-label="الحد الأدنى للرصيد" style="width:110px" (change)="minAmount.set($any($event.target).value); search()" /> }
        <label><input type="checkbox" [checked]="lateOnly()" (change)="lateOnly.set($any($event.target).checked); search()" /> المتأخر فقط</label>
        <button class="btn sm" (click)="load()"><icon name="refresh" />تحديث</button>
        <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></div></div>
    @if (d(); as d) {
      @if (d.totals) {
        <div class="kpis">
          <div class="kpi"><div class="l">{{ kind() === 'customer' ? 'إجمالي المستحق لنا' : 'إجمالي المستحق علينا' }}</div><div class="v">{{ m(+d.totals.balance) }}</div></div>
          <div class="kpi"><div class="l">غير مستحق بعد</div><div class="v">{{ m(+d.totals.current) }}</div></div>
          <div class="kpi late"><div class="l">متأخر</div><div class="v">{{ m(+d.totals.d30 + +d.totals.d60 + +d.totals.d90 + +d.totals.over90) }}</div></div>
          <div class="kpi late"><div class="l">متأخر أكثر من 90 يومًا</div><div class="v">{{ m(+d.totals.over90) }}</div></div>
        </div>
      }
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr>@if (kind() === 'all') { <th>#</th> }<th>{{ kind() === 'customer' ? 'العميل' : kind() === 'supplier' ? 'المورد' : 'اسم جهة الاتصال' }}</th>
          @if (kind() === 'all') { <th>جهة الاتصال</th> }<th>الرقم المرجعي</th><th class="n">فواتير مفتوحة</th><th>أقدم استحقاق</th>
          <th class="n">غير مستحق</th><th class="n">1 إلى 30 يوم</th><th class="n">31 إلى 60 يوم</th><th class="n">61 إلى 90 يوم</th><th class="n">أكثر من 90 يوم</th>
          <th class="n" title="مقدمات وإشعارات دائنة غير مخصصة، فواتير الشاشات السابقة، أرصدة افتتاحية">غير موزع</th><th class="n">الرصيد {{ d.date }}</th>
          @for (c of earlier(); track c) { <th class="n">{{ c }}</th> }
          <th class="no-export">التوزيع</th></tr></thead>
        <tbody>@for (r of all() ?? rows(); track r.kind + r.id; let i = $index) {
          <tr class="click" (click)="stmt(r)">@if (kind() === 'all') { <td class="num">{{ i + 1 + offset() }}</td> }<td>{{ r.name }}</td>
            @if (kind() === 'all') { <td>{{ r.kind === 'supplier' ? 'مورد' : 'عميل' }}</td> }
            <td class="num">{{ r.reference ?? '' }}</td><td class="n">{{ r.open_invoices || '' }}</td><td class="num">{{ r.oldest_due ?? '' }}</td>
            <td class="n" [class.z]="!+r.current">{{ m(+r.current) }}</td><td class="n" [class.late]="+r.d30" [class.z]="!+r.d30">{{ m(+r.d30) }}</td>
            <td class="n" [class.late]="+r.d60" [class.z]="!+r.d60">{{ m(+r.d60) }}</td><td class="n" [class.late]="+r.d90" [class.z]="!+r.d90">{{ m(+r.d90) }}</td>
            <td class="n" [class.late]="+r.over90" [class.z]="!+r.over90">{{ m(+r.over90) }}</td><td class="n" [class.z]="!+r.other">{{ m(+r.other) }}</td>
            <td class="n"><b>{{ m(+r.balance) }}</b></td>
            @for (c of earlier(); track c; let j = $index) { <td class="n">{{ m(+(r.at?.[j + 1] ?? 0)) }}</td> }
            <td class="no-export"><div class="bar" [title]="'متأخر ' + m(+r.overdue)">@for (b of bars(r); track b.k) { <i [style.width.%]="b.w" [style.background]="b.c"></i> }</div></td></tr>
          @for (x of r.documents ?? []; track $index) {
            <tr class="doc">@if (kind() === 'all') { <td></td> }<td>{{ docLabel(x) }} <span class="num">{{ x.number }}</span> — {{ x.date }}</td>@if (kind() === 'all') { <td></td> }
              <td></td><td class="n">{{ x.days_late ? x.days_late + ' يوم' : '' }}</td><td class="num">{{ x.due }}</td>
              @for (k of bucketKeys; track k) { <td class="n">{{ x.bucket === k ? m(+x.amount) : '' }}</td> }
              <td></td><td class="n">{{ m(+x.amount) }}</td>@for (c of earlier(); track c) { <td></td> }<td class="no-export"></td></tr>
          }
        } @empty { <tr><td [attr.colspan]="12 + earlier().length + (kind() === 'all' ? 2 : 0)" class="muted">{{ lateOnly() ? 'لا أرصدة متأخرة.' : 'لا أرصدة.' }}</td></tr> }</tbody>
        @if (d.totals) {
          <tfoot><tr><td colspan="4">الإجمالي</td><td class="n">{{ m(+d.totals.current) }}</td><td class="n">{{ m(+d.totals.d30) }}</td><td class="n">{{ m(+d.totals.d60) }}</td>
            <td class="n">{{ m(+d.totals.d90) }}</td><td class="n">{{ m(+d.totals.over90) }}</td><td class="n">{{ m(+d.totals.other) }}</td><td class="n"><b>{{ m(+d.totals.balance) }}</b></td>
            @for (c of earlier(); track c; let j = $index) { <td class="n">{{ m(+(d.column_totals?.[j + 1] ?? 0)) }}</td> }<td class="no-export"></td></tr></tfoot>
        }
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
      <div class="muted" style="margin-top:6px">الأعمار تُحسب من تاريخ استحقاق كل فاتورة مفتوحة حتى التاريخ المحدد. «غير موزع»: مقدمات وإشعارات لم تُخصص بعد، وفواتير الشاشات السابقة، والأرصدة الافتتاحية — يبقى مجموع الصف مساويًا للرصيد في الدفتر في ذلك التاريخ.@if (earlier().length) { أعمدة المقارنة رصيد الدفتر في كل تاريخ سابق. }</div>
    } @else { <div class="state">جارٍ التحميل…</div> }
  </div></div>`,
})
export class AgingReport implements OnInit {
  tabId = input.required<number>(); kind = input.required<'customer' | 'supplier' | 'all'>();
  api = inject(Api); tabs = inject(Tabs); m = money;
  date = signal(today()); lateOnly = signal(false); d = signal<any>(null);
  compare = signal(''); periods = signal(1); detail = signal(false); party = signal<'all' | 'customer' | 'supplier'>('all'); minAmount = signal('');
  periodChoices = Array.from({ length: 12 }, (_, i) => i + 1);
  bucketKeys = ['current', 'd30', 'd60', 'd90', 'over90'];
  title = computed(() => this.kind() === 'customer' ? 'أعمار ديون العملاء' : this.kind() === 'supplier' ? 'أعمار ديون الموردين' : 'تقرير أعمار الديون');
  earlier = computed<string[]>(() => (this.d()?.columns ?? []).slice(1));
  offset = computed(() => this.all() ? 0 : (this.paging.page() - 1) * this.paging.size());
  // the server filters «late only», the party type and the amount, and cuts the page; the totals it sends are over
  // every balance. Print and Excel read every row into `all` first.
  rows = signal<any[]>([]); all = signal<any[] | null>(null); paging = new Paging();
  whole = new Whole(async () => this.all.set((await this.api.get('/reports/aging', this.query())).rows ?? []), () => this.all.set(null));
  query() {
    return { kind: this.kind() === 'all' ? this.party() : this.kind(), date: this.date(), late_only: this.lateOnly() ? '1' : null,
      compare: this.compare() || null, periods: this.compare() ? this.periods() : null, detail: this.detail() ? '1' : null,
      min_amount: this.kind() === 'all' && this.minAmount() ? this.minAmount() : null };
  }
  search() { this.paging.reset(); void this.load(); }
  docLabel(x: any) { return x.source === 'debit_note' ? 'إشعار مدين' : 'فاتورة'; }
  bars(r: any) {
    const parts = [['current', 'var(--accent)'], ['d30', '#d9a441'], ['d60', '#d07a2c'], ['d90', '#c2502e'], ['over90', 'var(--danger)']] as const;
    const total = parts.reduce((s, [k]) => s + Math.max(0, +r[k]), 0);
    return total > 0 ? parts.map(([k, c]) => ({ k, c, w: (Math.max(0, +r[k]) / total) * 100 })).filter((b) => b.w > 0) : [];
  }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  async load() { const d = await this.api.get('/reports/aging', { ...this.query(), ...this.paging.params() }); this.rows.set(this.paging.take(d)); this.d.set(d); }
  stmt(r: any) { this.tabs.go(partyStatementUrl(r.kind ?? this.kind(), r.id, r.name)); }
}

// تقرير فواتير المبيعات الضريبية / تقرير فواتير المشتريات الضريبية (Qoyod invoice_taxes / bill_taxes, 2026-11-22):
// every tax invoice of the period with the party's tax number, issue and due dates and the amounts before tax, the tax
// and after tax. The sales register can leave out invoices to government buyers, returned invoices and invoices a credit
// note was raised against. Both engines and the older screens; deleted and reversed invoices are out.
@Component({
  selector: 'tax-invoices', imports: [ReportFilters, Icon, Pager],
  styles: [`
    .form-head { text-align: center; margin: 4px 0 10px; } .form-head b { display: block; font-size: 16px; } .form-head span { display: block; color: var(--ink-2); font-size: 13px; }
    .opts { display: flex; gap: 14px; flex-wrap: wrap; margin: 6px 0; font-size: 13px; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" [printer]="printAll" (changed)="load()">
        <button type="button" class="btn sm" (click)="whole.xls(title())"><icon name="file-spreadsheet" />تصدير Excel</button></report-filters></div>
    @if (side() === 'sales') {
      <div class="opts">
        <label><input type="checkbox" [checked]="exGov()" (change)="exGov.set($any($event.target).checked); load()" /> استبعاد الفواتير الخاصة بالعملاء الحكوميين</label>
        <label><input type="checkbox" [checked]="exReturned()" (change)="exReturned.set($any($event.target).checked); load()" /> استبعاد الفواتير المرتجعة</label>
        <label><input type="checkbox" [checked]="exCredited()" (change)="exCredited.set($any($event.target).checked); load()" /> استبعاد الفواتير المخصصة لإشعارات دائنة</label>
      </div>
    }
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="form-head"><b>{{ d.company.name }}</b>@if (d.company.vat_number) { <span>الرقم الضريبي: <span class="num">{{ d.company.vat_number }}</span></span> }<span>من {{ d.from }} إلى {{ d.to }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>مرجع الفاتورة</th><th>وصف الفاتورة</th>
          @if (side() === 'sales') { <th>اسم العميل</th><th>الرقم المرجعي</th><th>الرقم الضريبي للعميل</th> } @else { <th>الرقم المرجعي</th><th>اسم المورد</th><th>الرقم الضريبي للمورد</th> }
          <th>تاريخ الإصدار</th><th>تاريخ الاستحقاق</th><th class="n">إجمالي الفاتورة قبل الضريبة</th><th class="n">قيمة الضريبة</th><th class="n">إجمالي الفاتورة بعد الضريبة</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.source + r.id) {
          <tr class="click" (dblclick)="open(r)"><td class="num"><a (click)="open(r)">{{ r.reference }}</a></td><td>{{ r.description }}</td>
            @if (side() === 'sales') { <td>{{ r.party }}</td><td class="num">{{ r.party_ref }}</td> } @else { <td class="num">{{ r.party_ref }}</td><td>{{ r.party }}</td> }
            <td class="num">{{ r.party_vat }}</td><td class="num">{{ r.date }}</td><td class="num">{{ r.due_date }}</td>
            <td class="n">{{ m(+r.base) }}</td><td class="n">{{ m(+r.vat) }}</td><td class="n">{{ m(+r.total) }}</td></tr>
        } @empty { <tr><td colspan="10" class="muted">لا فواتير في هذه الفترة.</td></tr> }</tbody>
        <tfoot><tr><td colspan="7">إجمالي الفواتير ({{ d.totals.count }})</td><td class="n">{{ m(+d.totals.base) }}</td><td class="n">{{ m(+d.totals.vat) }}</td><td class="n">{{ m(+d.totals.total) }}</td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
    }
  </div></div>`,
})
export class TaxInvoices implements OnInit {
  tabId = input.required<number>(); side = input.required<'sales' | 'purchases'>();
  api = inject(Api); tabs = inject(Tabs); m = money;
  title = computed(() => this.side() === 'sales' ? 'تقرير فواتير المبيعات الضريبية' : 'تقرير فواتير المشتريات الضريبية');
  from = signal(monthStart()); to = signal(today()); branch = signal<number | null>(null);
  exGov = signal(false); exReturned = signal(false); exCredited = signal(false);
  d = signal<any>(null); failed = signal(false);
  list = computed<any[]>(() => this.d()?.rows ?? []);
  paging = new Paging(); whole = new Whole(); printAll = () => this.whole.print();
  pageRows = clientPage(this.paging, this.list, this.whole);
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get('/reports/tax-invoices', { side: this.side(), from: this.from(), to: this.to(), branch_id: this.branch(),
        exclude_government: this.exGov() ? '1' : null, exclude_returned: this.exReturned() ? '1' : null, exclude_credited: this.exCredited() ? '1' : null }, { quiet: true }));
      this.paging.reset();
    } catch { this.failed.set(true); }
  }
  open(r: any) {
    if (r.source === 'legacy') openDoc(this.tabs, 'invoice', this.side() === 'sales' ? 'sale' : 'purchase', +r.reference);
  }
}

// دفتر اليومية الضريبية (Qoyod tax_journal_entries, 2026-11-22): one row per tax document — the VAT it books as a debit
// (input) or a credit (output), then by rate: «المعدل القياسي» the signed standard-rated VAT, «ضريبة صفرية» and «معفى»
// the signed amounts at those rates. The documents are the VAT return's, so «صافي ضريبة القيمة المضافة المستحقة» here is
// the return's net for the same period. Click a row for its journal entry.
@Component({
  selector: 'tax-journal', imports: [ReportFilters, Icon, Pager],
  styles: [`
    .sum { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 12px; }
    .sum .box { flex: 1; min-width: 160px; border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 12px 16px; background: var(--panel); }
    .sum .box span { display: block; font-size: 12.5px; color: var(--ink-2); } .sum .box b { font-size: 20px; direction: ltr; unicode-bidi: isolate; }
    .sum .box.net b { color: var(--accent); }
    .chip { white-space: nowrap; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>دفتر اليومية الضريبية</h2>
      <report-filters [(from)]="from" [(to)]="to" [(branch)]="branch" [printer]="printAll" (changed)="load()">
        <select class="inp" aria-label="نوع المستند" (change)="type.set($any($event.target).value); load()">
          <option value="">كل المستندات</option><option value="sales">المبيعات وإشعاراتها</option><option value="purchases">المشتريات وإشعاراتها</option></select>
        <button type="button" class="btn sm" (click)="whole.xls('دفتر اليومية الضريبية')"><icon name="file-spreadsheet" />تصدير Excel</button></report-filters></div>
    @if (failed()) { <div class="banner bad" role="alert">تعذر تحميل التقرير. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th>رقم المستند التجاري</th><th>نوع المستند</th><th>تاريخ الإصدار</th><th>الوصف</th><th class="n">المبلغ المدين</th><th class="n">المبلغ الدائن</th>
          <th class="n">المعدل القياسي</th><th class="n">ضريبة صفرية</th><th class="n">معفى من الضريبة</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.key) {
          <tr class="click" (click)="open(r)"><td class="num">{{ r.number }}</td><td><span class="chip">{{ r.type_label }}</span></td><td class="num">{{ r.date }}</td><td>{{ r.description }}</td>
            <td class="n">{{ m(+r.debit) }}</td><td class="n">{{ m(+r.credit) }}</td><td class="n">{{ m(+r.standard) }}</td><td class="n">{{ m(+r.zero) }}</td><td class="n">{{ m(+r.exempt) }}</td></tr>
        } @empty { <tr><td colspan="9" class="muted">لا مستندات ضريبية في هذه الفترة.</td></tr> }</tbody>
        <tfoot><tr><td colspan="4">إجماليات الصفحة</td><td class="n">{{ m(pageSum('debit')) }}</td><td class="n">{{ m(pageSum('credit')) }}</td><td class="n">{{ m(pageSum('standard')) }}</td>
          <td class="n">{{ m(pageSum('zero')) }}</td><td class="n">{{ m(pageSum('exempt')) }}</td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
      <div class="sum">
        <div class="box"><span>الإجمالي</span><b>{{ d.totals.count }}</b> مستند</div>
        <div class="box"><span>مدين (ضريبة المدخلات)</span><b>{{ m(+d.totals.debit) }}</b></div>
        <div class="box"><span>دائن (ضريبة المخرجات)</span><b>{{ m(+d.totals.credit) }}</b></div>
        <div class="box net"><span>{{ +d.totals.net >= 0 ? 'صافي ضريبة القيمة المضافة المستحقة' : 'صافي ضريبة القيمة المضافة المستردة' }}</span><b>{{ m(+d.totals.net) }}</b></div>
      </div>
    }
  </div></div>`,
})
export class TaxJournal implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); m = money;
  from = signal(monthStart()); to = signal(today()); branch = signal<number | null>(null); type = signal('');
  d = signal<any>(null); failed = signal(false);
  list = computed<any[]>(() => this.d()?.rows ?? []);
  paging = new Paging(); whole = new Whole(); printAll = () => this.whole.print();
  pageRows = clientPage(this.paging, this.list, this.whole);
  pageSum = (k: string) => Math.round(this.pageRows().reduce((s: number, r: any) => s + +r[k] * 100, 0)) / 100;
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  async load() {
    this.failed.set(false);
    try {
      this.d.set(await this.api.get('/reports/tax-journal', { from: this.from(), to: this.to(), branch_id: this.branch(), type: this.type() || null }, { quiet: true }));
      this.paging.reset();
    } catch { this.failed.set(true); }
  }
  open(r: any) { if (r.entry_number) this.tabs.go(journalUrl(r.entry_number)); }
}
