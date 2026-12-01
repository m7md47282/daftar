import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { DatePipe, JsonPipe } from '@angular/common';
import { Api, openBinary } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { Reauth } from '../core/reauth';
import { money, today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { qs, yStart, ledgerTo } from './books';
import { ledgerUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { ExportXls } from '../core/export-xls';

type StType = 'income_statement' | 'balance_sheet' | 'equity_changes' | 'cash_flow';
const TITLE: Record<StType, string> = { income_statement: 'قائمة الدخل', balance_sheet: 'قائمة المركز المالي', equity_changes: 'قائمة التغيرات في حقوق الملكية', cash_flow: 'قائمة التدفقات النقدية' };
const CAT: [string, string][] = [['opening', 'الافتتاحي'], ['result', 'نتيجة الفترة'], ['contribution', 'مساهمات'], ['distribution', 'توزيعات/مسحوبات'], ['reserve_transfer', 'تحويل احتياطي'],
  ['prior_adjustment', 'تعديل سابق'], ['other', 'أخرى'], ['unclassified', 'غير مصنف'], ['closing_transfer', 'نقل الإقفال'], ['closing', 'الختامي']];
// Qoyod «مقارنة بفترة سابقة»
const UNITS: [string, string][] = [['', 'بدون مقارنة'], ['year', 'السنة الماضية'], ['month', 'الشهر الماضي'], ['quarter', 'الربع السابق'], ['week', 'الأسبوع السابق'], ['day', 'اليوم السابق']];
const PERIODS = Array.from({ length: 12 }, (_, i) => i + 1);

// §23–24: the statements. Two layouts (2026-11-22, docs/workflows/qoyod-reports-parity-statements.md):
// «حسب شجرة الحسابات» (default, Qoyod's) draws the chart tree with «مجموع X» at every level, a level selector and
// N comparison periods — server/src/trader/statement-tree.ts; «حسب قالب العرض» is the audited managerial profile with
// frozen copies and as-issued comparison. The cash flow (indirect method) has the tree layout only; the statement of
// changes in equity the matrix only.
@Component({
  selector: 'statement-view', imports: [Icon, DatePipe, ExportXls],
  styles: [`.cmpbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .acc { padding-inline-start: 34px; color: var(--ink-2); font-size: 13px; cursor: pointer; }
    .acc:hover { background: var(--accent-soft); } .statement { max-width: 900px; } .statement.wide { max-width: none; } .row span.c { min-width: 150px; text-align: left; display: inline-block; }
    .st-head { text-align: center; margin: 6px 0 12px; } .st-head h3 { margin: 0; font-size: 18px; } .st-head div { color: var(--ink-2); font-size: 13px; margin-top: 2px; }
    .st-tree { max-width: 980px; }
    table.tree td.n, table.tree th.n { min-width: 140px; }
    table.tree tr.k-section td { font-weight: 700; background: var(--grid-head); }
    table.tree tr.k-head td { font-weight: 600; color: var(--ink-2); }
    table.tree tr.k-total td { font-weight: 700; border-top: 1px solid var(--line); }
    table.tree tr.k-result td { font-weight: 700; background: var(--accent-soft); border-top: 1px solid var(--accent); border-bottom: 3px double var(--accent); }
    table.tree tr.k-grand td { font-weight: 700; background: var(--accent); color: var(--accent-ink); }
    table.tree tr.k-diff td { font-weight: 700; color: var(--danger); background: var(--danger-soft); }
    table.tree tr.click:hover td { background: var(--accent-soft); }
    table.tree th .note { font-weight: 400; font-size: 11px; color: var(--ink-3); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>{{ title() }}</h2>
      <div class="filters">
        @if (type() !== 'balance_sheet') { <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); load()" /> }
        <label>{{ type() === 'balance_sheet' ? 'كما في' : 'إلى' }}</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); load()" />
        @if (auth.isOwner() && lk.branches().length > 1) { <label>الفرع</label><select class="inp" style="width:auto" (change)="branch.set($any($event.target).value ? +$any($event.target).value : null); load()">
          <option value="">كل الفروع</option>@for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }</select> }
        @if (tree()) {
          <export-xls [name]="title()" />
        } @else {
          <button class="btn sm" (click)="exportCsv()" [disabled]="loading() || loadError()"><icon name="download" />تصدير CSV</button>
          @if (auth.isOwner()) { <button class="btn sm" (click)="freeze(false)" [disabled]="loading() || loadError()"><icon name="save" />حفظ نسخة مجمدة</button><button class="btn sm primary" (click)="freeze(true)" [disabled]="loading() || loadError()">اعتماد داخلي</button> }
        }
        <button class="btn sm" (click)="print()" [disabled]="loading() || loadError()"><icon name="printer" />طباعة</button>
      </div></div>
    <div class="cmpbar no-print">
      @if (type() === 'income_statement' || type() === 'balance_sheet') {
        <label>طريقة العرض</label>
        <select class="inp" style="width:auto" (change)="layout.set($any($event.target).value); load()">
          <option value="tree" [selected]="layout() === 'tree'">حسب شجرة الحسابات</option><option value="profile" [selected]="layout() === 'profile'">حسب قالب العرض</option>
        </select>
      }
      @if (tree()) {
        <label>المستويات</label>
        <select class="inp" style="width:auto" (change)="depth.set($any($event.target).value); load()">
          <option value="" [selected]="depth() === ''">كل المستويات</option><option value="type" [selected]="depth() === 'type'">عرض نوع الحساب فقط</option>
          @for (n of levels(); track n) { <option [value]="n" [selected]="depth() === '' + n">المستوى {{ n }}</option> }
        </select>
        <select class="inp" style="width:auto" (change)="unit.set($any($event.target).value); load()">
          @for (u of units; track u[0]) { <option [value]="u[0]" [selected]="unit() === u[0]">{{ u[0] ? 'مقارنة: ' + u[1] : u[1] }}</option> }
        </select>
        @if (unit()) {
          <select class="inp" style="width:auto" (change)="periods.set(+$any($event.target).value); load()">
            @for (n of periodChoices; track n) { <option [value]="n" [selected]="periods() === n">{{ n === 1 ? 'فترة' : n === 2 ? 'فترتان' : n + ' فترات' }}</option> }
          </select>
        }
      } @else {
        <label>المقارنة</label>
        <select class="inp" style="width:auto" (change)="cmpType.set($any($event.target).value); load()">
          <option value="">بدون</option><option value="historical">مقارنة تاريخية حية</option><option value="as_issued">كما صدرت (نسخة محفوظة)</option><option value="restated">إعادة عرض بتعريفات حديثة</option>
        </select>
        @if (cmpType() === 'as_issued') {
          <select class="inp" style="width:auto" (change)="snapId.set($any($event.target).value); load()"><option value="">اختر النسخة…</option>
            @for (s of snaps(); track s.id) { <option [value]="s.id">#{{ s.id }} — {{ s.params.from ?? '' }} {{ s.params.to }} — {{ s.status === 'approved' ? 'معتمدة' : 'مجمدة' }}</option> }</select>
        } @else if (cmpType()) {
          @if (type() !== 'balance_sheet') { <input class="inp num" type="date" style="width:auto" [value]="cFrom()" (change)="cFrom.set($any($event.target).value); load()" /> }
          <input class="inp num" type="date" style="width:auto" [value]="cTo()" (change)="cTo.set($any($event.target).value); load()" />
        }
      }
    </div>
    @if (loading()) { <div class="banner info">جارٍ تحميل القائمة.@if (d() || t()) { الأرقام الظاهرة تخص الطلب السابق. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث القائمة. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (tree()) {
      @if (t(); as t) {
        @for (i of t.issues; track $index) {
          <div class="banner bad">{{ i.message }} @for (a of i.accounts ?? []; track a.code) { <span class="chip">{{ a.code }} {{ a.name }}: {{ m(+a.amount) }}</span> }</div>
        }
        @if (t.type === 'cash_flow') { <div class="banner info no-print">الطريقة غير المباشرة: تبدأ بصافي الدخل قبل الفوائد والضريبة والزكاة، وتُعدّل بالبنود غير النقدية وتغيرات رأس المال العامل. الأرصدة الافتتاحية تُحسب ضمن نقد أول المدة ولا تُعرض تدفقًا.</div> }
        <div class="st-tree">
          <div class="st-head"><h3>{{ t.title }}</h3><div>{{ t.company_name }}</div>
            <div>@if (t.from) { من {{ t.from }} إلى {{ t.to }} } @else { كما في {{ t.to }} }</div></div>
          <div class="grid-wrap"><table class="grid tree">
            <thead><tr><th>البند</th>@for (c of t.columns; track c.key) { <th class="n">{{ c.label }}@if (c.from && c.key !== 'p0') { <div class="note">من {{ c.from }}</div> }@if (c.note) { <div class="note">{{ c.note }}</div> }</th> }</tr></thead>
            <tbody>
              @for (r of t.rows; track r.key) {
                <tr [class]="'k-' + r.kind" [class.click]="!!r.account_id" (click)="openRow(r)">
                  <td [style.padding-inline-start.px]="8 + r.indent * 18">{{ r.name }}</td>
                  @for (c of t.columns; track c.key; let i = $index) { <td class="n" [class.neg]="r.values && r.values[i] !== null && +r.values[i] < 0">{{ cell(r, i) }}</td> }
                </tr>
              }
            </tbody>
          </table></div>
          @if (t.type === 'balance_sheet') { @for (b of t.balanced; track $index) { @if (b === false) { <div class="banner bad">القائمة غير متوازنة في عمود {{ t.columns[$index].label }}</div> } } }
        </div>
      }
    } @else if (d(); as d) {
      @if (d.current.opening_basis?.applied) {
        <div class="banner info">افتتاح {{ d.current.opening_basis.year_start }} من القيود المرحلة: مسجل {{ m(+d.current.opening_basis.recorded) }} {{ d.current.opening_basis.recorded_side }}،
          ونتيجة سابقة غير مقفلة {{ m(+d.current.opening_basis.provisional) }} {{ d.current.opening_basis.provisional_kind }}. تُعرض منفصلة عن الأرباح المبقاة المسجلة ولا تُضاف إليها مرة ثانية.
          @if (d.current.opening_basis.result_account) { الحساب {{ d.current.opening_basis.result_account.code }} إصدار {{ d.current.opening_basis.result_account.edition }}. }</div>
      }
      @for (i of d.current.issues; track $index) {
        <div class="banner bad">{{ i.message }} @for (a of i.accounts ?? []; track a.code) { <span class="chip">{{ a.code }} {{ a.name }}: {{ m(+a.amount) }}</span> }</div>
      }
      @if (d.comparison; as c) { <div class="banner info">المقارنة: {{ c.label }}@if (c.snapshot_id) { — النسخة #{{ c.snapshot_id }} الصادرة {{ c.issued_at | date: 'yyyy-MM-dd HH:mm' }} } · إصدار العرض {{ c.profile_version }}
        @if (c.stale_reasons?.length) { <b> — تنبيه: {{ c.stale_reasons.join('؛ ') }}</b> }</div> }
      <div class="statement" [class.wide]="type() !== 'income_statement' && type() !== 'balance_sheet'">
        @if (type() === 'income_statement') {
          @for (l of d.current.lines; track l.id) {
            <div class="row" (click)="toggle(l.id)" style="cursor:pointer"><span>{{ l.name }}</span><span><span class="c">{{ m(+l.amount) }}</span>@if (cmp()) { <span class="c muted">{{ m(+cmpLine(l.id)) }}</span> }</span></div>
            @if (open().has(l.id)) { @for (a of l.accounts; track a.account_id) { <div class="row acc" (click)="ledger(a)"><span>{{ a.code }} — {{ a.name }}</span><span>{{ m(+a.amount) }}</span></div> } }
            @if (l.id === 28) { <div class="row total"><span>مجمل الربح</span><span><span class="c">{{ m(+d.current.totals.gross_profit) }}</span>@if (cmp()) { <span class="c">{{ m(+cmp().totals.gross_profit) }}</span> }</span></div> }
            @if (l.id === 34) { <div class="row total"><span>الربح التشغيلي</span><span><span class="c">{{ m(+d.current.totals.operating_profit) }}</span>@if (cmp()) { <span class="c">{{ m(+cmp().totals.operating_profit) }}</span> }</span></div> }
            @if (l.id === 35) { <div class="row total"><span>الربح قبل الضريبة والزكاة</span><span><span class="c">{{ m(+d.current.totals.profit_before_tax) }}</span>@if (cmp()) { <span class="c">{{ m(+cmp().totals.profit_before_tax) }}</span> }</span></div> }
          }
          <div class="row grand"><span>صافي النتيجة</span><span><span class="c">{{ m(+d.current.totals.net_result) }}</span>@if (cmp()) { <span class="c">{{ m(+cmp().totals.net_result) }}</span> }</span></div>
        } @else if (type() === 'balance_sheet') {
          @for (sec of bsSections; track sec[0]) {
            <h3>{{ sec[1] }}</h3>
            @for (l of d.current[sec[0]]; track l.id) {
              <div class="row sub" (click)="toggle(l.id)" style="cursor:pointer"><span>{{ l.name }}</span><span><span class="c">{{ m(+l.amount) }}</span>@if (cmp()) { <span class="c muted">{{ m(+cmpBs(sec[0], l.id)) }}</span> }</span></div>
              @if (open().has(l.id)) { @for (a of l.accounts; track a.account_id) { <div class="row acc" (click)="ledger(a)"><span>{{ a.code }} — {{ a.name }}</span><span>{{ m(+a.amount) }}</span></div> } }
            }
            <div class="row total"><span>إجمالي {{ sec[1] }}</span><span><span class="c">{{ m(+d.current.totals[sec[2]]) }}</span>@if (cmp()) { <span class="c">{{ m(+cmp().totals[sec[2]]) }}</span> }</span></div>
          }
          <div class="row grand"><span>الالتزامات وحقوق الملكية</span><span><span class="c">{{ m(+d.current.totals.liabilities_and_equity) }}</span></span></div>
        } @else {
          <div class="grid-wrap"><table class="grid">
            <thead><tr><th>المكوّن</th>@for (k of cat; track k[0]) { <th class="n">{{ k[1] }}</th> }</tr></thead>
            <tbody>@for (c of d.current.components; track c.id) { <tr><td>{{ c.name }}</td>@for (k of cat; track k[0]) { <td class="n" [class.neg]="k[0] === 'unclassified' && +c[k[0]]">{{ z(c[k[0]]) }}</td> }</tr> }</tbody>
            <tfoot><tr><td>الإجمالي</td>@for (k of cat; track k[0]) { <td class="n">{{ k[0] === 'closing' ? m(+d.current.totals.closing) : k[0] === 'closing_transfer' ? m(+d.current.totals.closing_transfer) : '' }}</td> }</tr></tfoot>
          </table></div>
          <div class="muted">نقل الإقفال داخل الحقوق مجموعه صفر: يزيد الأرباح المبقاة ويخفض النتيجة غير المحولة بالمبلغ نفسه.</div>
        }
      </div>
    }
  </div></div>`,
})
export class StatementView implements OnInit {
  tabId = input.required<number>(); type = input.required<StType>();
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); ui = inject(Ui); reauth = inject(Reauth); tabs = inject(Tabs);
  m = money; z = (s: string) => (+s ? money(+s) : ''); cat = CAT; units = UNITS; periodChoices = PERIODS;
  bsSections: [string, string, string][] = [['assets', 'الأصول', 'assets'], ['liabilities', 'الالتزامات', 'liabilities'], ['equity', 'حقوق الملكية', 'equity']];
  title = computed(() => TITLE[this.type()]);
  from = signal(''); to = signal(today()); branch = signal<number | null>(null); cmpType = signal(''); cFrom = signal(''); cTo = signal(''); snapId = signal('');
  // tree layout: «حسب شجرة الحسابات», levels ('' = all, 'type' = account type only, 'n'), compare unit × periods
  layout = signal<'tree' | 'profile'>('tree'); depth = signal(''); unit = signal(''); periods = signal(1);
  tree = computed(() => this.type() === 'cash_flow' || (this.type() !== 'equity_changes' && this.layout() === 'tree'));
  d = signal<any>(null); t = signal<any>(null); snaps = signal<any[]>([]); open = signal(new Set<number | string>());
  loading = signal(false); loadError = signal(false); private gen = 0;
  levels = computed(() => { const t = this.t(); const out: number[] = []; for (let n = t?.level_min ?? 2; n <= (t?.level_max ?? 7); n++) out.push(n); return out; });
  cmp = computed(() => this.d()?.comparison?.data ?? null);
  cmpLine = (id: number) => this.cmp()?.lines?.find((l: any) => l.id === id)?.amount ?? 0;
  cmpBs = (sec: string, id: number | string) => this.cmp()?.[sec]?.find((l: any) => l.id === id)?.amount ?? 0;
  cell = (r: any, i: number) => { const v = r.values?.[i]; return v === null || v === undefined ? '' : money(+v); };
  async ngOnInit() {
    await this.lk.ensure();
    // Qoyod: fiscal-year start → end of the current month (kept inside the fiscal year)
    this.from.set(yStart(this.lk)); this.to.set(ledgerTo(this.lk));
    const py = Number(today().slice(0, 4)) - 1;
    this.cFrom.set(`${py}-01-01`); this.cTo.set(`${py}-12-31`);
    if (this.type() !== 'cash_flow') this.snaps.set(await this.api.get('/snapshots', { report_type: this.type() }));
    this.load();
  }
  params() {
    const p: any = { to: this.to(), from: this.type() === 'balance_sheet' ? undefined : this.from(), branch_id: this.branch() ?? undefined };
    if (this.tree()) return { ...p, layout: 'tree', depth: this.depth() || undefined, compare: this.unit() || undefined, periods: this.unit() ? this.periods() : undefined };
    if (this.cmpType() === 'as_issued' && this.snapId()) Object.assign(p, { compare_type: 'as_issued', snapshot_id: this.snapId() });
    else if (this.cmpType() && this.cmpType() !== 'as_issued') Object.assign(p, { compare_type: this.cmpType(), compare_to: this.cTo(), compare_from: this.type() === 'balance_sheet' ? undefined : this.cFrom() });
    return p;
  }
  print() { window.print(); }
  async load() {
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    const tree = this.tree();
    try {
      const d = await this.api.get(`/statements/${this.type()}`, this.params(), { quiet: true });
      if (n !== this.gen) return;
      if (tree) this.t.set(d); else this.d.set(d);
    } catch {
      if (n !== this.gen) return;
      this.loadError.set(true);
    } finally { if (n === this.gen) this.loading.set(false); }
  }
  toggle(id: number | string) { const s = new Set(this.open()); s.has(id) ? s.delete(id) : s.add(id); this.open.set(s); }
  ledger(a: any) { this.tabs.go(ledgerUrl(a.account_id)); }
  // a tree row opens its account's (or group's) ledger for the same period
  openRow(r: any) {
    if (!r.account_id) return;
    const from = this.type() === 'balance_sheet' ? (this.lk.yearFor(this.to())?.start_date ?? undefined) : this.from();
    this.tabs.go(ledgerUrl(r.account_id, { from, to: this.to(), branch: this.branch() }));
  }
  exportCsv() { openBinary(this.api, `/export/${this.type()}?${qs(this.params())}`, `${this.type()}.csv`); }
  async freeze(approve: boolean) {
    const purpose = await this.ui.prompt(approve ? 'اعتماد داخلي' : 'حفظ نسخة مجمدة', approve ? 'الاعتماد الداخلي يحتاج قائمة بلا مشكلات وسنوات سابقة نهائية. لا يعني اعتماد مراجع خارجي.' : 'تحفظ النسخة القيم والتعريفات كما هي الآن.', 'الغرض', 'متابعة');
    if (purpose === null) return;
    let reauth: string | null = null;
    if (approve) { reauth = await this.reauth.token('snapshot.approve', 'اعتماد القائمة داخليًا'); if (!reauth) return; }
    const params = { to: this.to(), ...(this.type() === 'balance_sheet' ? {} : { from: this.from() }) };
    const s = await this.api.post('/snapshots', { report_type: this.type(), params, purpose, approve, reauth });
    this.ui.toast(`${approve ? 'اعتُمدت' : 'حُفظت'} النسخة رقم ${s.id}`, 'ok');
    this.snaps.set(await this.api.get('/snapshots', { report_type: this.type() }));
  }
}

// §24 saved copies: values and names as issued, with integrity and "changed since" warnings
@Component({
  selector: 'snapshots-view', imports: [DatePipe, JsonPipe, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>النسخ المحفوظة</h2></div>
    <div class="grid-wrap" style="max-height:40vh"><table class="grid">
      <thead><tr><th>#</th><th>التقرير</th><th>المدة</th><th>الحالة</th><th>الغرض</th><th>أصدرها</th><th>وقت الإصدار</th></tr></thead>
      <tbody>@for (s of rows(); track s.id) {
        <tr class="click" [class.sel]="cur()?.id === s.id" (click)="show(s.id)"><td class="num">{{ s.id }}</td><td>{{ s.label }}</td><td class="num">{{ s.params.from ?? '' }} {{ s.params.to }}</td>
          <td>@if (s.status === 'approved') { <span class="chip ok">معتمدة داخليًا</span> } @else { <span class="chip">مجمدة</span> }</td><td>{{ s.purpose }}</td><td>{{ s.issued_by_name }}</td><td class="num">{{ s.issued_at | date: 'yyyy-MM-dd HH:mm' }}</td></tr>
      } @empty { <tr><td colspan="7" class="muted">لا نسخ محفوظة بعد</td></tr> }</tbody>
    </table></div>
    <pager [paging]="paging" (changed)="load()" />
    @if (cur(); as s) {
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        @if (s.integrity_ok) { <span class="chip ok">سلامة المحتوى مطابقة</span> } @else { <span class="chip bad">المحتوى لا يطابق بصمته!</span> }
        <span class="chip">مرجع الدفتر {{ s.book_version }}</span><span class="chip">{{ s.profile_version }}</span>
      </div>
      @if (s.stale_reasons.length) { <div class="banner warn">النسخة صحيحة كما صدرت، لكنها قد لا تمثل الوضع الحالي: {{ s.stale_reasons.join('؛ ') }}</div> }
      <pre style="max-height:40vh;overflow:auto;background:var(--panel);border:1px solid var(--line);padding:10px;direction:ltr;text-align:left;font-size:12px">{{ s.content | json }}</pre>
    }
  </div></div>`,
})
export class SnapshotsView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api);
  rows = signal<any[]>([]); cur = signal<any>(null); paging = new Paging();
  ngOnInit() { void this.load(); }
  async load() { this.rows.set(this.paging.take(await this.api.get('/snapshots', this.paging.params()))); }
  async show(id: number) { this.cur.set(await this.api.get(`/snapshots/${id}`)); }
}
