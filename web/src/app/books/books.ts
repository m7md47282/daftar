import { Component, OnInit, computed, inject, input, model, output, signal } from '@angular/core';
import { Api, openBinary } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { money, today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { AccountPicker, PartyPicker } from '../docs/pickers';
import { journalUrl, ledgerUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { Whole, clientPage } from '../reports/filters';

export const MODES: [string, string][] = [['raw', 'الدفتر الخام'], ['before_adjustments', 'قبل التسويات'], ['adjustments_only', 'التسويات فقط'], ['after_adjustments', 'بعد التسويات وقبل الإقفال'], ['after_close', 'بعد الإقفال']];
const yStart = (lk: Lookups) => lk.yearFor(today())?.start_date ?? today().slice(0, 4) + '-01-01';
// Qoyod's ledger reports end on the last day of the current month (2026-11-22), kept inside the fiscal year
export const monthEnd = (d = today()) => { const [y, m] = d.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
export const ledgerTo = (lk: Lookups) => { const e = monthEnd(), ye = lk.yearFor(today())?.end_date; return ye && ye < e ? ye : e; };
export { yStart };

// Shared filter bar: period, mode (§21.3), review cycle, branch (owner), and actions.
@Component({
  imports: [Icon],
  selector: 'book-filters',
  template: `
  <div class="filters">
    @if (dates()) {
      <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); changed.emit()" />
      <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); changed.emit()" />
    }
    @if (showMode()) {
      <select class="inp" (change)="mode.set($any($event.target).value); changed.emit()">
        @for (m of modes; track m[0]) { <option [value]="m[0]" [selected]="m[0] === mode()">{{ m[1] }}</option> }
      </select>
    }
    @if (showCycle()) {
      <select class="inp" (change)="cycle.set(+$any($event.target).value || null); changed.emit()">
        <option value="">كل دورات المراجعة</option>
        @for (c of cycles(); track c.id) { <option [value]="c.id" [selected]="c.id === cycle()">{{ c.name }}</option> }
      </select>
    }
    @if (auth.isOwner() && lk.branches().length > 1) {
      <select class="inp" (change)="setBranch($any($event.target).value)">
        <option value="">جميع الفروع</option>
        <option value="company" [selected]="branch() === 'company'">على مستوى الشركة</option>
        @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }
      </select>
    }
    <ng-content />
    <button class="btn sm" (click)="print()" [disabled]="!canPrint()"><icon name="printer" />طباعة</button>
  </div>`,
})
export class BookFilters implements OnInit {
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups);
  from = model(''); to = model(''); mode = model('raw'); cycle = model<number | null>(null); branch = model<number | 'company' | null>(null);
  showMode = input(true); showCycle = input(true); canPrint = input(true);
  // a screen with its own period inputs (months) hides the date pair
  dates = input(true);
  // a paged book prints every row through its own printer (Whole.print)
  printer = input<(() => unknown) | null>(null);
  changed = output<void>();
  modes = MODES; cycles = signal<any[]>([]);
  async ngOnInit() { await this.lk.ensure(); if (this.showCycle()) this.cycles.set(await this.api.get('/review')); }
  setBranch(v: string) { this.branch.set(v === 'company' ? 'company' : (+v || null)); this.changed.emit(); }
  print() { const p = this.printer(); if (p) p(); else window.print(); }
}

function qs(o: Record<string, unknown>) { return new URLSearchParams(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, String(v)])).toString(); }

// دفتر الأستاذ / كشف حساب (§20)
@Component({
  selector: 'ledger-view', imports: [Icon, AccountPicker, PartyPicker, BookFilters, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h2>دفتر الأستاذ@if (account()) { <span> — {{ account().code }} {{ account().name }}</span> }</h2><div style="width:340px;max-width:100%"><account-picker [groups]="true" [value]="account()" (picked)="account.set($event); search()" /></div>
        <button class="btn sm" (click)="tabs.go('/accounting/ledger-summary')"><icon name="list-tree" />ملخص دفتر الأستاذ</button>
        <button class="btn sm" (click)="tabs.go('/accounting/account-summary')"><icon name="calendar-range" />ملخص الحساب</button></div>
      <book-filters [(from)]="from" [(to)]="to" [(mode)]="mode" [(cycle)]="cycle" [(branch)]="branch" [canPrint]="fresh() && auth.can('export')" [printer]="printAll" (changed)="search()">
        <button class="btn sm" (click)="exportCsv()" [disabled]="!fresh() || !auth.can('export')"><icon name="download" />تصدير CSV</button></book-filters>
      <div class="filters">
        <select class="inp" (change)="side.set($any($event.target).value); search()">
          <option value="" [selected]="!side()">جميع العمليات</option><option value="debit" [selected]="side() === 'debit'">العمليات المدينة فقط</option><option value="credit" [selected]="side() === 'credit'">العمليات الدائنة فقط</option>
        </select>
        <label>القيمة من</label><input class="inp num" style="width:110px" inputmode="decimal" [value]="min()" (change)="min.set($any($event.target).value.trim()); search()" />
        <label>إلى</label><input class="inp num" style="width:110px" inputmode="decimal" [value]="max()" (change)="max.set($any($event.target).value.trim()); search()" />
        <select class="inp" (change)="partyKind.set($any($event.target).value); party.set(null); search()">
          <option value="" [selected]="!partyKind()">كل الأطراف</option><option value="customer" [selected]="partyKind() === 'customer'">عميل</option><option value="supplier" [selected]="partyKind() === 'supplier'">مورد</option>
        </select>
        @if (partyKind()) { <div style="width:240px;max-width:100%"><party-picker [kind]="$any(partyKind())" [required]="false" [value]="party()" (valueChange)="party.set($event); search()" /></div> }
      </div>
    </div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الأستاذ.@if (d()) { الأرقام الظاهرة تخص المرشحات السابقة. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الأستاذ. لم تُستبدل نتيجة صحيحة بأرصدة صفرية. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="chip">{{ d.company_name }}</span><span class="chip">{{ d.branch_name }}</span><span class="chip">{{ d.mode_label }}</span>
        <span class="chip">{{ d.cycle_name || 'كل دورات المراجعة' }}</span><span class="chip">إصدار القراءة {{ d.book_version }}</span><span class="chip">{{ d.issued_at }}</span>
      </div>
      @if (d.finality?.warning) { <div class="banner warn">{{ d.finality.warning }}</div> }
      @if (d.filter) { <div class="banner info">الأسطر مصفاة. الرصيد قبل المدة ورصيد النهاية والرصيد الجاري لكل سطر محسوبة على كل الحركات؛ مجموعا المدين والدائن للأسطر الظاهرة فقط.</div> }
      <div class="kpis">
        <div class="kpi"><div class="l">رصيد قبل المدة</div><div class="v">{{ m(+d.opening) }}</div><div class="s">{{ d.opening_side }}
          @if (d.opening_basis) { <div>مسجل {{ m(+d.opening_basis.recorded) }} + مبدئي {{ m(+d.opening_basis.provisional) }} {{ d.opening_basis.provisional_kind }}</div> }</div></div>
        <div class="kpi"><div class="l">حركة المدين</div><div class="v">{{ m(+d.total_debit) }}</div></div>
        <div class="kpi"><div class="l">حركة الدائن</div><div class="v">{{ m(+d.total_credit) }}</div></div>
        <div class="kpi"><div class="l">رصيد النهاية</div><div class="v">{{ m(+d.closing) }}</div><div class="s">{{ d.closing_side }}</div></div>
      </div>
      <div class="grid-wrap" style="max-height:54vh"><table class="grid">
        <thead><tr><th>التاريخ</th><th>رقم القيد</th><th>نوع العملية</th><th>المرجع</th>@if (d.account.is_group) { <th>الحساب</th> }<th>البيان</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">الرصيد</th><th></th></tr></thead>
        <tbody>
          <tr><td></td><td></td><td></td><td></td>@if (d.account.is_group) { <td></td> }<td class="muted">{{ carried(d).label }}</td><td></td><td></td><td class="n">{{ m(+carried(d).balance) }}</td><td>{{ carried(d).side }}</td></tr>
          @for (l of all() ?? d.lines; track $index) {
            <tr class="click" (click)="open(l.number)"><td class="num">{{ l.date }}</td><td class="num"><a>{{ l.number }}</a></td><td>{{ l.kind_label }}</td><td class="num">{{ l.reference }}</td>
              @if (d.account.is_group) { <td>{{ l.account_code }} {{ l.account_name }}</td> }
              <td>{{ l.description }} @if (l.party_name) { <span class="muted">— {{ l.party_name }}</span> }</td>
              <td class="n">{{ +l.debit ? m(+l.debit) : '' }}</td><td class="n">{{ +l.credit ? m(+l.credit) : '' }}</td><td class="n">{{ m(+l.balance) }}</td><td>{{ l.balance_side }}</td></tr>
          }
        </tbody>
        <tfoot><tr><td [attr.colspan]="d.account.is_group ? 6 : 5">الإجمالي</td><td class="n">{{ m(+d.total_debit) }}</td><td class="n">{{ m(+d.total_credit) }}</td><td class="n">{{ m(+d.closing) }}</td><td>{{ d.closing_side }}</td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
    } @else if (!loading() && !loadError()) { <div class="banner info">اختر حسابًا. الحساب التجميعي يعرض حركات أبنائه، كل سطر باسم الحساب الذي رُحّل عليه.</div> }
  </div></div>`,
})
export class LedgerView implements OnInit {
  tabId = input.required<number>(); accountId = input<number | null>(null);
  rangeFrom = input(''); rangeTo = input(''); rangeMode = input(''); rangeCycle = input<number | null>(null); rangeBranch = input<number | 'company' | null>(null);
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); tabs = inject(Tabs); m = money;
  account = signal<any>(null); from = signal(''); to = signal(today()); mode = signal('after_adjustments'); cycle = signal<number | null>(null); branch = signal<number | 'company' | null>(null);
  // statement filters (Qoyod parity): transaction side, amount range, one customer or supplier
  side = signal(''); min = signal(''); max = signal(''); partyKind = signal(''); party = signal<any>(null);
  d = signal<any>(null); loading = signal(false); loadError = signal(false); shown = signal(''); private gen = 0;
  fresh = () => !!this.d() && !this.loading() && !this.loadError() && this.shown() === JSON.stringify(this.params());
  // The server works the opening, running balances and totals over every line and sends one page with the balance
  // carried into it; printing reads every line into `all` first (the CSV export is the server's, whole).
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set((await this.api.get('/books/ledger', this.params(), { quiet: true })).lines), () => this.all.set(null));
  printAll = () => this.whole.print();
  carried(d: any) {
    const c = !this.all() && d.carried && this.paging.page() > 1 ? d.carried : null;
    return c ? { label: 'رصيد منقول', balance: c.balance, side: c.side } : { label: 'رصيد قبل المدة', balance: d.opening, side: d.opening_side };
  }
  search() { this.paging.reset(); void this.load(); }
  async ngOnInit() {
    await this.lk.ensure();
    this.from.set(this.rangeFrom() || yStart(this.lk));
    this.to.set(this.rangeTo() || ledgerTo(this.lk));
    if (this.rangeMode()) this.mode.set(this.rangeMode());
    if (this.rangeCycle()) this.cycle.set(this.rangeCycle());
    if (this.rangeBranch()) this.branch.set(this.rangeBranch());
    if (this.accountId()) this.load(this.accountId()!);
  }
  params(id?: number) {
    return { account_id: id ?? this.account()?.id, from: this.from(), to: this.to(), mode: this.mode(), cycle_id: this.cycle(), branch_id: this.branch() === 'company' ? 'company' : this.branch(),
      side: this.side() || null, min: this.min() || null, max: this.max() || null, party_id: this.partyKind() ? this.party()?.id ?? null : null };
  }
  async load(id?: number) {
    const accountId = id ?? this.account()?.id;
    if (!accountId) return;
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/ledger', { ...this.params(accountId), ...this.paging.params() }, { quiet: true });
      if (n !== this.gen) return;
      this.paging.total.set(d.total ?? d.lines.length); if (d.page) this.paging.page.set(d.page);
      this.d.set(d); this.account.set(d.account); this.shown.set(JSON.stringify(this.params(accountId)));
      this.tabs.setTitle(this.tabId(), `أستاذ ${d.account.code} ${d.account.name}`);
    } catch {
      if (n !== this.gen) return;
      this.loadError.set(true);
    } finally { if (n === this.gen) this.loading.set(false); }
  }
  open(n: number) { this.tabs.go(journalUrl(n)); }
  exportCsv() { openBinary(this.api, `/export/ledger?${qs(this.params())}`, 'ledger.csv'); }
}

// كشف حساب عميل أو مورد (subsidiary ledger). Qoyod parity (2026-11-22, «كشف حساب عميل / مورد»): each line shows its
// document type («النوع») and reference («المرجع»); «نوع العملية» keeps only invoices, returns and notes, receipts and
// payments, manual journal or opening lines (the running balance stays the whole statement's). Opened with kind
// 'both', the screen first asks whether the party is a customer or a supplier (Qoyod's «كلاهما»).
@Component({
  selector: 'party-statement', imports: [Icon, PartyPicker, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h2>كشف حساب {{ kind() === 'both' ? 'عميل / مورد' : side() === 'supplier' ? 'مورد' : 'عميل' }}</h2>
        @if (kind() === 'both') {
          <select class="inp" aria-label="نوع جهة الاتصال" style="width:auto" (change)="setSide($any($event.target).value)">
            <option value="customer" [selected]="side() === 'customer'">عميل</option><option value="supplier" [selected]="side() === 'supplier'">مورد</option></select>
        }
        <div style="width:300px;max-width:100%"><party-picker [kind]="side()" [value]="party()" (valueChange)="party.set($event); search()" /></div></div>
      <div class="filters">
        <select class="inp" aria-label="نوع العملية" style="width:auto" (change)="type.set($any($event.target).value); search()">
          @for (t of types; track t[0]) { <option [value]="t[0]" [selected]="t[0] === type()">{{ t[1] }}</option> }</select>
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); search()" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); search()" />
        <button class="btn sm" (click)="print()" [disabled]="loading() || loadError()"><icon name="printer" />طباعة</button>
        <button type="button" class="btn sm" [disabled]="loading() || loadError() || !d()" (click)="whole.xls(side() === 'supplier' ? 'كشف حساب مورد' : 'كشف حساب عميل')"><icon name="file-spreadsheet" />تصدير Excel</button></div>
    </div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الكشف.@if (d()) { الأرقام الظاهرة تخص الطلب السابق. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الكشف. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div class="kpis"><div class="kpi"><div class="l">الرصيد الافتتاحي</div><div class="v">{{ m(+d.opening) }}</div></div><div class="kpi"><div class="l">مدين</div><div class="v">{{ m(+d.total_debit) }}</div></div>
        <div class="kpi"><div class="l">دائن</div><div class="v">{{ m(+d.total_credit) }}</div></div><div class="kpi"><div class="l">الرصيد الختامي</div><div class="v">{{ m(+d.closing) }}</div></div></div>
      @if (d.type) { <div class="muted">معروض: {{ typeLabel(d.type) }} فقط — المدين والدائن للأسطر المعروضة، والرصيد رصيد الكشف كاملًا.</div> }
      <div class="grid-wrap" style="max-height:56vh"><table class="grid">
        <thead><tr><th>التاريخ</th><th>النوع</th><th>وصف العملية</th><th>المرجع</th><th>القيد</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">الرصيد</th></tr></thead>
        <tbody>
          @if (!all() && d.carried && paging.page() > 1) { <tr><td></td><td></td><td class="muted">رصيد منقول</td><td></td><td></td><td></td><td></td><td class="n">{{ m(+d.carried.balance) }}</td></tr> }
          @for (l of all() ?? d.lines; track $index) {
          <tr class="click" (click)="open(l.number)"><td class="num">{{ l.date }}</td><td>{{ l.doc_label }}</td><td>{{ l.description }}</td><td class="num">{{ l.reference ?? '' }}</td><td class="num">{{ l.number }}</td>
            <td class="n">{{ +l.debit ? m(+l.debit) : '' }}</td><td class="n">{{ +l.credit ? m(+l.credit) : '' }}</td><td class="n">{{ m(+l.balance) }}</td></tr>
        } @empty { <tr><td colspan="8" class="muted">لا توجد بيانات</td></tr> }</tbody>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
    } @else if (!loading() && !loadError()) { <div class="banner info">اختر {{ side() === 'supplier' ? 'المورد' : 'العميل' }}.</div> }
  </div></div>`,
})
export class PartyStatement implements OnInit {
  tabId = input.required<number>(); kind = input<'customer' | 'supplier' | 'both'>('customer'); partyId = input<number | null>(null); partyName = input('');
  api = inject(Api); lk = inject(Lookups); tabs = inject(Tabs); m = money;
  party = signal<any>(null); from = signal(''); to = signal(today()); d = signal<any>(null); loading = signal(false); loadError = signal(false); private gen = 0;
  chosen = signal<'customer' | 'supplier'>('customer'); type = signal('');
  side = computed(() => this.kind() === 'both' ? this.chosen() : this.kind() as 'customer' | 'supplier');
  types: [string, string][] = [['', 'جميع العمليات'], ['invoices', 'الفواتير'], ['notes', 'المرتجعات والإشعارات'], ['payments', 'سندات القبض والصرف'],
    ['journal', 'القيود اليدوية'], ['opening', 'الأرصدة الافتتاحية'], ['other', 'عمليات أخرى']];
  typeLabel(t: string) { return this.types.find((x) => x[0] === t)?.[1] ?? t; }
  setSide(k: 'customer' | 'supplier') { this.chosen.set(k); this.party.set(null); this.d.set(null); }
  async ngOnInit() {
    await this.lk.ensure();
    this.from.set(yStart(this.lk));
    if (this.partyId()) { this.party.set({ id: this.partyId(), name: this.partyName() }); this.load(); }
  }
  // the server works the running balance over every line and sends one page; print and Excel read every line first
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set((await this.api.get('/books/party-statement', this.query(), { quiet: true })).lines), () => this.all.set(null));
  query() { return { party_id: this.party()?.id, from: this.from(), to: this.to(), type: this.type() || null }; }
  print() { void this.whole.print(); }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    if (!this.party()?.id) return;
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/party-statement', { ...this.query(), ...this.paging.params() }, { quiet: true });
      if (n !== this.gen) return;
      this.paging.total.set(d.total ?? d.lines.length); if (d.page) this.paging.page.set(d.page);
      this.d.set(d);
    } catch {
      if (n !== this.gen) return;
      this.loadError.set(true);
    } finally { if (n === this.gen) this.loading.set(false); }
  }
  open(n: number) { this.tabs.go(journalUrl(n)); }
}

// ميزان المراجعة (§21)
@Component({
  selector: 'tb-view', imports: [Icon, BookFilters, AccountPicker, Pager],
  styles: [`table.grid tr.tb-total td { font-weight: 700; border-top: 1px solid var(--line); background: var(--grid-head); }
    table.grid tr.tb-head td { font-weight: 600; color: var(--ink-2); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>ميزان المراجعة</h2>
      <book-filters [(from)]="from" [(to)]="to" [(mode)]="mode" [(cycle)]="cycle" [(branch)]="branch" [canPrint]="fresh() && auth.can('export')" [printer]="printAll" (changed)="load()">
        <label>المجموعة</label>
        <div style="width:260px;max-width:100%"><account-picker [parents]="true" [value]="group()" (picked)="pickGroup($event)" /></div>
        @if (group()) { <button class="btn sm" (click)="pickGroup(null)">جميع الحسابات</button> }
        <label><input type="checkbox" [checked]="zeros()" (change)="zeros.set($any($event.target).checked); load()" /> إظهار الحسابات الصفرية</label>
        <select class="inp" (change)="setView($any($event.target).value)">
          <option value="leaves" [selected]="view() === 'leaves'">حسابات الحركة فقط</option>
          <option value="upto" [selected]="view() === 'upto'">الشجرة حتى مستوى معين</option>
          <option value="level" [selected]="view() === 'level'">مستوى معين فقط</option>
        </select>
        @if (view() !== 'leaves') {
          <label>{{ view() === 'level' ? 'المستوى' : 'حتى المستوى' }}</label>
          <select class="inp" (change)="level.set(+$any($event.target).value); load()">
            @for (n of levelChoices(); track n) { <option [value]="n" [selected]="n === (level() ?? d()?.level)">{{ n }}</option> }
          </select>
          <span class="muted">المستويات من جذور الدليل</span>
          <label><input type="checkbox" [checked]="subtotals()" (change)="subtotals.set($any($event.target).checked)" /> سطر مجموع لكل مجموعة</label>
        }
        <button class="btn sm" (click)="exportCsv()" [disabled]="!fresh() || !auth.can('export')"><icon name="download" />تصدير CSV</button>
        @if (auth.isOwner()) { <button class="btn sm" (click)="freeze()" [disabled]="!fresh()"><icon name="save" />حفظ نسخة مجمدة</button> }
      </book-filters></div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الميزان.@if (d()) { الأرقام الظاهرة تخص المرشحات السابقة. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الميزان. لم تُستبدل نتيجة صحيحة بأرصدة صفرية. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="chip">{{ d.company_name }}</span><span class="chip">{{ d.mode_label }}</span><span class="chip">{{ d.branch_name || 'جميع الفروع' }}</span>
        <span class="chip">{{ d.cycle_name || 'كل دورات المراجعة' }}</span><span class="chip">إصدار القراءة {{ d.book_version }}</span>@if (d.year) { <span class="chip">{{ d.year.name }}</span> }
        @if (d.group) { <span class="chip">{{ d.group.code }} {{ d.group.name }}</span> }
        @if (!d.group_id) { @if (d.balanced) { <span class="chip ok">متوازن</span> } @else { <span class="chip bad">غير متوازن</span> } }
        @else { <span class="chip">إجمالي المجموعة المختارة</span> }
      </div>
      @if (d.opening_basis?.applied) {
        <div class="banner info">افتتاح سنوي من {{ d.opening_basis.year_start }}: أرباح مبقاة مسجلة {{ m(+d.opening_basis.recorded) }} {{ d.opening_basis.recorded_side }}،
          ونتيجة سابقة غير مقفلة {{ m(+d.opening_basis.provisional) }} {{ d.opening_basis.provisional_kind }}، والإجمالي {{ m(+d.opening_basis.total) }} {{ d.opening_basis.total_side }}.
          @if (d.opening_basis.result_account) { الحساب {{ d.opening_basis.result_account.code }} إصدار {{ d.opening_basis.result_account.edition }}، مرجع الدفتر {{ d.opening_basis.book_version }}. }
          الجزء غير المقفل لا يُنشأ له قيد. الدفتر الخام يبقى التاريخ الفعلي.</div>
      }
      @if (d.finality?.warning) { <div class="banner warn">{{ d.finality.warning }}</div> }
      @if (!d.rows.length) { <div class="banner info">لا حسابات ضمن هذه المرشحات. هذه نتيجة فارغة وليست أرصدة صفرية مخفية.</div> }
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead>
          <tr><th rowspan="2">رقم الحساب</th><th rowspan="2">اسم الحساب</th><th colspan="2" style="text-align:center">الرصيد الافتتاحي</th><th colspan="2" style="text-align:center">الحركة</th><th colspan="2" style="text-align:center">صافي الحركة</th><th colspan="2" style="text-align:center">الرصيد الختامي</th><th rowspan="2" class="n">صافي الرصيد</th></tr>
          <tr><th class="n">مدين</th><th class="n">دائن</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">مدين</th><th class="n">دائن</th></tr>
        </thead>
        <tbody>
          @for (r of pageRows(); track r.key) {
            @if (r.kind === 'head') {
              <tr class="tb-head click" [class.lvl0]="r.level === 0" (dblclick)="openRow(r)"><td class="num">{{ r.code }}</td><td [style.padding-inline-start.px]="8 + r.level * 14">{{ r.name }}</td><td colspan="9"></td></tr>
            } @else {
              <tr [class.group]="r.is_group" [class.lvl0]="r.level === 0 && r.kind !== 'total'" [class.tb-total]="r.kind === 'total'" class="click" (dblclick)="openRow(r)">
                <td class="num">{{ r.kind === 'total' ? '' : r.code }}</td>
                <td [style.padding-inline-start.px]="8 + r.level * 14">{{ r.kind === 'total' ? 'مجموع ' + r.code + ' - ' + r.name : r.name }}@if (r.short_leaf) { <span class="muted"> — حساب حركة ينتهي قبل المستوى المختار</span> }</td>
                <td class="n">{{ z(r.opening_debit) }}</td><td class="n">{{ z(r.opening_credit) }}</td><td class="n">{{ z(r.debit) }}</td><td class="n">{{ z(r.credit) }}</td>
                <td class="n">{{ z(r.net_move_debit) }}</td><td class="n">{{ z(r.net_move_credit) }}</td>
                <td class="n">{{ z(r.closing_debit) }}</td><td class="n">{{ z(r.closing_credit) }}</td>
                <td class="n">@if (+r.net) { {{ m(+r.net) }} {{ r.net_side }} }</td></tr>
            }
          }
        </tbody>
        <tfoot><tr><td colspan="2">المجموع (من الحسابات النهائية{{ d.group ? ' للمجموعة المختارة' : '' }})</td>
          <td class="n">{{ m(+d.totals.opening_debit) }}</td><td class="n">{{ m(+d.totals.opening_credit) }}</td><td class="n">{{ m(+d.totals.debit) }}</td><td class="n">{{ m(+d.totals.credit) }}</td>
          <td class="n">{{ m(+(d.totals.net_move_debit ?? 0)) }}</td><td class="n">{{ m(+(d.totals.net_move_credit ?? 0)) }}</td>
          <td class="n">{{ m(+d.totals.closing_debit) }}</td><td class="n">{{ m(+d.totals.closing_credit) }}</td><td></td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
    }
  </div></div>`,
})
export class TrialBalanceView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); ui = inject(Ui); tabs = inject(Tabs); m = money;
  z = (s: string) => (+s ? money(+s) : '');
  from = signal(''); to = signal(today()); mode = signal('after_adjustments'); cycle = signal<number | null>(null); branch = signal<number | 'company' | null>(null);
  group = signal<any>(null); view = signal<'leaves' | 'upto' | 'level'>('upto'); level = signal<number | null>(null); zeros = signal(false);
  // Qoyod's layout (2026-11-22): a group with shown children is a header row, its children, then «مجموع code - name»
  subtotals = signal(true);
  d = signal<any>(null); loading = signal(false); loadError = signal(false); shown = signal('');
  private gen = 0;
  // The rows in display order: with subtotals, each group opens with a head row and closes with its total row
  // (figures on the total); a group cut by the level, or without shown children, stays one row with its figures.
  display = computed(() => {
    const rows: any[] = this.d()?.rows ?? [];
    if (!this.subtotals() || this.view() === 'leaves') return rows.map((r) => ({ ...r, kind: 'row', key: `${r.account_id}` }));
    const ids = new Set(rows.map((r) => r.account_id));
    const kids = new Map<number | null, any[]>();
    for (const r of rows) { const p = r.parent_id != null && ids.has(r.parent_id) ? r.parent_id : null; kids.set(p, [...(kids.get(p) ?? []), r]); }
    const out: any[] = [];
    const walk = (r: any) => {
      const ks = kids.get(r.account_id) ?? [];
      if (!ks.length) { out.push({ ...r, kind: 'row', key: `${r.account_id}` }); return; }
      out.push({ ...r, kind: 'head', key: `${r.account_id}:h` });
      ks.forEach(walk);
      out.push({ ...r, kind: 'total', key: `${r.account_id}:t` });
    };
    (kids.get(null) ?? []).forEach(walk); // the server sends rows sorted by code, so each list keeps that order
    return out;
  });
  // The tree (groups, subtotals, levels) is built by the server over every account, so the whole balance is read and
  // only the table is shown a page at a time; the footer totals are the server's, over every account, on every page.
  paging = new Paging(); whole = new Whole(); printAll = () => this.whole.print();
  pageRows = clientPage<any>(this.paging, () => this.display(), this.whole);
  levelChoices = computed(() => { const d = this.d(); if (!d?.level_max) return []; const out: number[] = []; for (let n = d.level_min; n <= d.level_max; n++) out.push(n); return out; });
  fresh = () => !!this.d() && !this.loading() && !this.loadError() && this.shown() === JSON.stringify(this.params());
  async ngOnInit() { await this.lk.ensure(); this.from.set(yStart(this.lk)); this.to.set(ledgerTo(this.lk)); this.load(); }
  params() {
    return { from: this.from(), to: this.to(), mode: this.mode(), cycle_id: this.cycle(), branch_id: this.branch() === 'company' ? 'company' : this.branch(),
      group_id: this.group()?.id ?? null, view: this.view(), level: this.view() === 'leaves' ? null : this.level(), include_zero: this.zeros() ? '1' : null };
  }
  async load() {
    const gen = ++this.gen;
    this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/trial-balance', this.params(), { quiet: true });
      if (gen !== this.gen) return;
      this.paging.reset(); this.d.set(d);
      if (this.view() !== 'leaves' && d.level != null && this.level() !== d.level) this.level.set(d.level);
      this.shown.set(JSON.stringify(this.params()));
    } catch {
      if (gen !== this.gen) return;
      this.loadError.set(true);
    } finally { if (gen === this.gen) this.loading.set(false); }
  }
  setView(v: 'leaves' | 'upto' | 'level') { this.view.set(v); if (v !== 'leaves' && this.level() == null) this.level.set(this.d()?.level_max ?? null); this.load(); }
  pickGroup(a: any) { this.group.set(a); this.level.set(null); this.load(); }
  openRow(r: any) {
    if (r.is_group) { this.pickGroup({ id: r.account_id, code: r.code, name: r.name }); return; }
    this.tabs.go(ledgerUrl(r.account_id, { from: this.from(), to: this.to(), mode: this.mode(), cycle: this.cycle(), branch: this.branch() }));
  }
  exportCsv() { openBinary(this.api, `/export/trial_balance?${qs(this.params())}`, 'trial-balance.csv'); }
  async freeze() {
    const purpose = await this.ui.prompt('حفظ نسخة مجمدة', 'تحفظ النسخة القيم والأسماء كما هي الآن، ولا تتغير بصمت عند تسجيل تسوية لاحقة.', 'الغرض (مثل: تسليم للمراجع)', 'حفظ');
    if (purpose === null) return;
    const s = await this.api.post('/snapshots', { report_type: 'trial_balance', params: this.params(), purpose });
    this.ui.toast(`حُفظت النسخة رقم ${s.id}`, 'ok');
  }
}

// ورقة التسويات (§22.3)
@Component({
  selector: 'worksheet-view', imports: [Icon, BookFilters, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>ورقة التسويات</h2>
      <book-filters [showMode]="false" [(from)]="from" [(to)]="to" [(cycle)]="cycle" [(branch)]="branch" [canPrint]="fresh() && auth.can('export')" [printer]="printAll" (changed)="load()">
        <button class="btn sm" (click)="exportCsv()" [disabled]="!fresh() || !auth.can('export')"><icon name="download" />تصدير CSV</button></book-filters></div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الورقة.@if (d()) { الأرقام الظاهرة تخص الطلب السابق. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الورقة. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    <div class="banner info">الرصيد بعد التسوية = الرصيد قبلها + مدين التسويات − دائنها، مع انتقال جهة الرصيد عند الحاجة. تسويات ما قبل بداية المدة تبقى في الرصيد قبل التسوية.</div>
    @if (d(); as d) {
      <div style="display:flex;gap:8px;flex-wrap:wrap"><span class="chip">{{ d.company_name }}</span><span class="chip">{{ d.branch_name }}</span><span class="chip">{{ d.cycle_name || 'كل دورات المراجعة' }}</span><span class="chip">إصدار القراءة {{ d.book_version }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid">
        <thead><tr><th rowspan="2">الرمز</th><th rowspan="2">الحساب</th><th colspan="2" style="text-align:center">قبل التسوية</th><th colspan="2" style="text-align:center">التسويات</th><th colspan="2" style="text-align:center">بعد التسوية</th></tr>
          <tr><th class="n">مدين</th><th class="n">دائن</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.account_id) {
          <tr [class.sel]="r.changed"><td class="num">{{ r.code }}</td><td>{{ r.name }}</td><td class="n">{{ z(r.before.debit) }}</td><td class="n">{{ z(r.before.credit) }}</td>
            <td class="n">{{ z(r.adjustments.debit) }}</td><td class="n">{{ z(r.adjustments.credit) }}</td><td class="n">{{ z(r.after.debit) }}</td><td class="n">{{ z(r.after.credit) }}</td></tr>
        }</tbody>
        <tfoot><tr><td colspan="2">الإجمالي</td><td class="n">{{ m(+d.totals.before.debit) }}</td><td class="n">{{ m(+d.totals.before.credit) }}</td><td class="n">{{ m(+d.totals.adjustments.debit) }}</td>
          <td class="n">{{ m(+d.totals.adjustments.credit) }}</td><td class="n">{{ m(+d.totals.after.debit) }}</td><td class="n">{{ m(+d.totals.after.credit) }}</td></tr></tfoot>
      </table></div>
      @if (!whole.on()) { <pager [paging]="paging" /> }
    }
  </div></div>`,
})
export class WorksheetView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); m = money; z = (s: string) => (+s ? money(+s) : '');
  from = signal(''); to = signal(today()); cycle = signal<number | null>(null); branch = signal<number | 'company' | null>(null); d = signal<any>(null);
  loading = signal(false); loadError = signal(false); shown = signal(''); private gen = 0;
  fresh = () => !!this.d() && !this.loading() && !this.loadError() && this.shown() === JSON.stringify(this.params());
  // every account is read (the server sums them); the table shows a page, the footer stays over every account
  paging = new Paging(); whole = new Whole(); printAll = () => this.whole.print();
  pageRows = clientPage<any>(this.paging, () => this.d()?.rows ?? [], this.whole);
  async ngOnInit() { await this.lk.ensure(); this.from.set(yStart(this.lk)); this.load(); }
  params() { return { from: this.from(), to: this.to(), cycle_id: this.cycle(), branch_id: this.branch() === 'company' ? 'company' : this.branch() }; }
  async load() {
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/worksheet', this.params(), { quiet: true });
      if (n !== this.gen) return;
      this.paging.reset(); this.d.set(d); this.shown.set(JSON.stringify(this.params()));
    } catch {
      if (n !== this.gen) return;
      this.loadError.set(true);
    } finally { if (n === this.gen) this.loading.set(false); }
  }
  exportCsv() { openBinary(this.api, `/export/worksheet?${qs(this.params())}`, 'worksheet.csv'); }
}
export { qs };
