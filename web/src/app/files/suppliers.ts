import { Component, ElementRef, Injectable, OnInit, computed, effect, inject, input, signal } from '@angular/core';
import { requestId } from '../core/request-id';
import { Api, ApiError, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { partyStatementUrl } from '../core/urls';
import { FxAccountPicker } from '../settings/currencies';
import { Pager, Paging } from '../core/pager';

// Purchases → suppliers: the list (/purchases/suppliers), a new card (/purchases/suppliers/new) and a saved card
// (/purchases/suppliers/<id>). One card, four tabs, one save. Saving a card posts nothing.

const LIST = '/purchases/suppliers';
const FILTERS = 'daftar.suppliers.filters';
const SCOPE: Record<string, string> = { local: 'محلي', foreign: 'خارجي' };
const STATUS: Record<string, string> = { active: 'نشط', stopped: 'موقوف للتعامل الجديد' };
const money = (v: string | null | undefined) => (v == null ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

@Injectable({ providedIn: 'root' })
export class SupplierNav { highlight = signal<number | null>(null); }

const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); font-size: 12.5px; display: flex; gap: 4px; align-items: center; }
  .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
`;

// ---------------------------------------------------------------- list

@Component({
  selector: 'supplier-list',
  imports: [Icon, Pager],
  styles: [SHARED + `
    .summary { display: flex; gap: 8px; flex-wrap: wrap; }
    .summary .chip { font-size: 13px; padding: 4px 12px; }
    .cards { display: none; flex-direction: column; gap: 8px; }
    .card { border: 1px solid var(--line-soft); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; background: var(--panel); }
    .card .top { display: flex; justify-content: space-between; gap: 8px; }
    tr.hl td { background: var(--ok-soft) !important; }
    a.name { color: var(--accent); cursor: pointer; font-weight: 600; text-decoration: none; }
    a.name:hover { text-decoration: underline; }
    .pager { display: flex; gap: 8px; align-items: center; }
    @media (max-width: 760px) { .grid-wrap.table { display: none; } .cards { display: flex; } .filters .inp { width: 100%; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">المشتريات / الموردون</div>
      <div class="head">
        <h1>الموردون</h1>
        <span style="flex:1"></span>
        @if (can().currencies) { <button class="btn" (click)="tabs.go('/settings/currencies')"><icon name="coins" />إعداد العملات</button> }
        @if (can().edit) { <button class="btn primary" (click)="add()"><icon name="plus" />إضافة مورد <span class="k">F2</span></button> }
      </div>
      <div class="muted">بطاقات الموردين المحليين والخارجيين، وعملاتهم وربط حساباتهم</div>
      @if (state() === 'ready') {
        <div class="summary" aria-label="ملخص">
          <span class="chip">الموردون: <b class="ltr">{{ summary().total }}</b></span>
          <span class="chip">محليون: <b class="ltr">{{ summary().local }}</b></span>
          <span class="chip">خارجيون: <b class="ltr">{{ summary().foreign }}</b></span>
          <span class="chip">يحتاجون استكمالًا: <b class="ltr">{{ summary().incomplete }}</b></span>
        </div>
      }
      <div class="filters" role="search">
        <input class="inp" style="min-width:260px" aria-label="بحث" placeholder="المرجع أو الاسم أو الهاتف أو البريد أو الرقم الضريبي" [value]="f().q" (input)="set('q', $any($event.target).value)" (keydown.enter)="apply()" />
        <select class="inp" aria-label="التصنيف" [value]="f().scope" (change)="set('scope', $any($event.target).value)"><option value="all">كل التصنيفات</option><option value="local">محلي</option><option value="foreign">خارجي</option></select>
        <select class="inp" aria-label="العملة الافتراضية" [value]="f().currency" (change)="set('currency', $any($event.target).value)"><option value="all">كل العملات</option>
          @for (k of currencies(); track k) { <option [value]="k">{{ k }}</option> }</select>
        <select class="inp" aria-label="الحالة" [value]="f().status" (change)="set('status', $any($event.target).value)"><option value="all">كل الحالات</option><option value="active">نشط</option><option value="stopped">موقوف للتعامل الجديد</option></select>
        <select class="inp" aria-label="اكتمال البيانات" [value]="f().completeness" (change)="set('completeness', $any($event.target).value)"><option value="all">كل البطاقات</option><option value="complete">البيانات الأساسية مكتملة</option><option value="incomplete">يحتاج استكمالًا</option></select>
        <button class="btn sm primary" (click)="apply()"><icon name="search" />بحث</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>
      @if (state() === 'loading') { <div class="state" aria-live="polite">جارٍ تحميل الموردين…</div> }
      @else if (state() === 'forbidden') { <div class="banner bad"><icon name="lock" />لا تملك صلاحية عرض الموردين.</div> }
      @else if (state() === 'failed') {
        <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل الموردين: {{ error() }}. لم تُعرض القائمة حتى لا توحي بعدم وجود موردين.
          <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div>
      } @else if (!summary().total) {
        <div class="state">لا يوجد موردون بعد. @if (can().edit) { <button class="btn primary" (click)="add()"><icon name="plus" />إضافة أول مورد</button> }</div>
      } @else if (!rows().length) {
        <div class="state">لا توجد نتائج مطابقة.<button class="btn sm" (click)="reset()">إعادة تعيين</button></div>
      } @else {
        <div class="muted">عدد النتائج: <span class="ltr">{{ paging.total() }}</span> · الصفحة <span class="ltr">{{ paging.page() }}</span> من <span class="ltr">{{ paging.pages() }}</span> · المبالغ بالريال من القيود المرحلة ضمن نطاق عرضك</div>
        <div class="grid-wrap table">
          <table class="grid">
            <thead><tr><th>المورد / الرقم المرجعي</th><th>التصنيف والدولة</th><th>العملة الافتراضية</th><th>حساب ذمم المورد</th><th class="n">رصيد ذمة المورد · SAR</th><th class="n">المتأخرات · SAR</th><th>الحالة والاكتمال</th><th>الإجراءات</th></tr></thead>
            <tbody>
              @for (r of rows(); track r.id) {
                <tr [class.hl]="r.id === nav.highlight()">
                  <td><a class="name" (click)="open(r)">{{ r.name }}</a><div class="muted ltr">{{ r.reference ?? '—' }}</div></td>
                  <td>{{ scope(r.scope) }}<div class="muted">{{ r.country_name ?? 'لم تحدد' }}</div></td>
                  <td class="ltr">{{ r.currency ?? '—' }}</td>
                  <td>@if (r.payables_account) { <span class="ltr">{{ r.payables_account.code }}</span> {{ r.payables_account.name }} @if (r.payables_account.default) { <span class="chip">افتراضي التصنيف</span> } } @else { <span class="chip bad">يلزم ربط حساب</span> }</td>
                  <td class="n">{{ fmt(r.balance) }}</td>
                  <td class="n">{{ fmt(r.overdue) }}</td>
                  <td><span class="chip" [class.ok]="r.status === 'active'">{{ status(r.status) }}</span>
                      @if (r.missing) { <span class="chip" title="بيانات تحتاج استكمالًا">نواقص: {{ r.missing }}</span> }</td>
                  <td><div style="display:flex;gap:4px">
                    <button class="btn sm" (click)="open(r)"><icon name="eye" />{{ can().edit ? 'عرض / تعديل' : 'عرض' }}</button>
                    @if (can().status) { <button class="btn sm" (click)="toggle(r)">{{ r.status === 'active' ? 'إيقاف' : 'تفعيل' }}</button> }
                  </div></td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <div class="cards">
          @for (r of rows(); track r.id) {
            <div class="card">
              <div class="top"><a class="name" (click)="open(r)">{{ r.name }}</a><span class="chip" [class.ok]="r.status === 'active'">{{ status(r.status) }}</span></div>
              <div class="muted"><span class="ltr">{{ r.reference ?? '—' }}</span> · {{ scope(r.scope) }} · {{ r.country_name ?? 'لم تحدد' }} · <span class="ltr">{{ r.currency ?? '—' }}</span></div>
              <div>الحساب: @if (r.payables_account) { <span class="ltr">{{ r.payables_account.code }}</span> {{ r.payables_account.name }} } @else { يلزم ربط حساب }</div>
              <div>الرصيد: <span class="ltr">{{ fmt(r.balance) }}</span> SAR · المتأخرات: <span class="ltr">{{ fmt(r.overdue) }}</span> @if (r.missing) { · نواقص: {{ r.missing }} }</div>
            </div>
          }
        </div>
        <pager [paging]="paging" (changed)="load()" />
      }
    </div>
    <div class="actions">
      @if (can().edit) { <button class="btn primary" (click)="add()"><icon name="plus" />إضافة مورد <span class="k">F2</span></button> }
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class SupplierList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(SupplierNav);
  f = signal({ q: '', scope: 'all', currency: 'all', status: 'all', completeness: 'all' });
  paging = new Paging(); rows = signal<any[]>([]); currencies = signal<string[]>([]);
  summary = signal({ total: 0, local: 0, foreign: 0, incomplete: 0 });
  can = signal<any>({ edit: false, link: false, status: false, currencies: false });
  state = signal<'loading' | 'ready' | 'failed' | 'forbidden'>('loading'); error = signal('');
  fmt = money;
  constructor() { effect(() => { if (this.nav.highlight()) void this.load(); }); }
  ngOnInit() {
    try {
      const v = JSON.parse(sessionStorage.getItem(this.key) ?? '{}');
      if (v.f) this.f.set({ ...this.f(), ...v.f });
      if (Number.isInteger(v.page) && v.page > 0) this.paging.page.set(v.page);
    } catch { /* storage off */ }
    this.tabs.register(this.tabId(), { F2: () => this.can().edit && this.add(), F5: () => this.load(), stale: () => this.load() });
    void this.load();
  }
  private get key() { return `${FILTERS}.${this.api.companyId ?? 0}`; }
  scope(s: string) { return SCOPE[s] ?? s; }
  status(s: string) { return STATUS[s] ?? s; }
  set(k: string, v: string) { this.f.update((x) => ({ ...x, [k]: v })); }
  apply() { this.paging.reset(); void this.load(); }
  reset() { this.f.set({ q: '', scope: 'all', currency: 'all', status: 'all', completeness: 'all' }); this.apply(); }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try {
      const r = await this.api.get('/suppliers', { ...this.f(), ...this.paging.params() }, { quiet: true });
      this.rows.set(this.paging.take(r)); this.summary.set(r.summary); this.can.set(r.can); this.currencies.set(r.currencies);
      this.state.set('ready');
    } catch (e) {
      const err = e as ApiError;
      this.error.set(err.message); this.state.set(err.status === 403 ? 'forbidden' : 'failed');
    }
    try { sessionStorage.setItem(this.key, JSON.stringify({ f: this.f(), page: this.paging.page() })); } catch { /* storage off */ }
  }
  add() { this.tabs.go(`${LIST}/new`); }
  open(r: any) { this.tabs.go(`${LIST}/${r.id}`); }
  async toggle(r: any) {
    const stop = r.status === 'active';
    if (!(await this.ui.confirm(stop ? 'إيقاف للتعامل الجديد' : 'تفعيل المورد',
      stop ? `يمنع فتح تعامل جديد مع «${r.name}». تبقى مستنداته وكشوفه، ويبقى سداد مستنداته السابقة وتسويتها متاحًا.`
           : `يتحقق النظام من صلاحية الحسابات والعملة والفروع قبل السماح بتعامل جديد مع «${r.name}».`, stop ? 'إيقاف' : 'تفعيل', stop))) return;
    try { await this.api.post(`/suppliers/${r.id}/status`, { status: stop ? 'stopped' : 'active', version: r.version }); this.ui.toast(stop ? 'أوقف المورد للتعامل الجديد' : 'فُعّل المورد', 'ok'); }
    catch { /* shown */ }
    await this.load();
  }
}

// ---------------------------------------------------------------- card

type Form = {
  reference: string; name: string; legal_name: string; trade_name: string; contact_name: string; status: 'active' | 'stopped';
  scope: 'local' | 'foreign'; currency: string; phone: string; phone2: string; email: string; email2: string; website: string;
  payables_account_id: number | null; advance_account_id: number | null; account_reason: string;
  terms_mode: 'settings' | 'custom'; terms_days: string; branch_access: 'all' | 'selected'; branch_ids: number[];
  vat_status: string; tax_number: string;
  address: { country: string; city: string; district: string; street: string; building: string; postal_code: string };
  bank: { name: string; account_name: string; country: string; currency: string; iban: string; account_number: string; swift: string; address: string };
  customer: { mode: 'none' | 'existing' | 'create'; id: number | null; name: string; legal_name: string; scope: 'local' | 'foreign' };
  custom_fields: { name: string; value: string }[]; notes: string;
};
type Upload = { key: number; file: File; state: 'waiting' | 'uploading' | 'failed'; error?: string };

const TABS = ['البيانات الأساسية', 'الحسابات والسداد', 'العنوان والبنك', 'تفاصيل إضافية'];
// which tab and element a server field lives on
const FIELD: Record<string, [number, string]> = {
  reference: [0, 's-reference'], name: [0, 's-name'], legal_name: [0, 's-legal'], scope: [0, 's-scope'], currency: [0, 's-currency'], status: [0, 's-status'],
  phone: [0, 's-phone'], phone2: [0, 's-phone2'], email: [0, 's-email'], email2: [0, 's-email2'], website: [0, 's-website'],
  payables_account_id: [1, 's-payables'], advance_account_id: [1, 's-advance'], account_reason: [1, 's-reason'],
  terms_mode: [1, 's-terms'], terms_days: [1, 's-days'], branch_access: [1, 's-branches'], branch_ids: [1, 's-branches'],
  vat_status: [2, 's-vat'], tax_number: [2, 's-tax'], country: [2, 's-country'], city: [2, 's-city'], street: [2, 's-street'],
  building: [2, 's-building'], postal_code: [2, 's-postal'], iban: [2, 's-iban'], swift: [2, 's-swift'], account_number: [2, 's-accno'],
  bank_country: [2, 's-bcountry'], bank_currency: [2, 's-bcurrency'], customer: [3, 's-customer'], custom_fields: [3, 's-fields'],
};
const fieldOf = (f: string) => FIELD[f] ?? (f.startsWith('custom_fields') ? [3, 's-fields'] as [number, string] : null);

const blank = (): Form => ({
  reference: '', name: '', legal_name: '', trade_name: '', contact_name: '', status: 'active', scope: 'local', currency: 'SAR',
  phone: '', phone2: '', email: '', email2: '', website: '', payables_account_id: null, advance_account_id: null, account_reason: '',
  terms_mode: 'settings', terms_days: '', branch_access: 'all', branch_ids: [], vat_status: 'unknown', tax_number: '',
  address: { country: '', city: '', district: '', street: '', building: '', postal_code: '' },
  bank: { name: '', account_name: '', country: '', currency: 'SAR', iban: '', account_number: '', swift: '', address: '' },
  customer: { mode: 'none', id: null, name: '', legal_name: '', scope: 'local' }, custom_fields: [], notes: '',
});

@Component({
  selector: 'supplier-card',
  imports: [Icon, FxAccountPicker],
  styles: [SHARED + `
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 16px; align-items: start; }
    .tabbar { display: flex; gap: 4px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
    .tabbar button { border: 0; background: none; padding: 10px 14px; cursor: pointer; font: inherit; color: var(--ink-2); border-bottom: 2px solid transparent; }
    .tabbar button[aria-selected=true] { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
    .tabbar button:focus-visible { outline: 2px solid var(--accent); }
    .tabbar .dot { color: var(--danger); margin-inline-start: 4px; }
    .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); padding-top: 12px; }
    .f { grid-template-columns: 150px minmax(0, 1fr); align-items: start; }
    .f > label { padding-top: 8px; }
    .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .sub { grid-column: 1 / -1; font-weight: 600; margin-top: 8px; border-top: 1px solid var(--line-soft); padding-top: 10px; }
    .side { position: sticky; top: 8px; display: flex; flex-direction: column; gap: 10px; }
    .side .box { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; background: var(--surface-2); }
    .side .row { display: flex; justify-content: space-between; gap: 8px; }
    .side .row span:first-child { color: var(--ink-2); }
    .miss a { color: var(--accent); cursor: pointer; }
    .branches { display: flex; flex-wrap: wrap; gap: 6px 16px; }
    .cf { display: grid; grid-template-columns: 1fr 1fr auto; gap: 6px; }
    .files div { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
    @media (max-width: 1100px) { .layout { grid-template-columns: 1fr; } .side { position: static; } }
    @media (max-width: 860px) { .fields { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } .cf { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">المشتريات / الموردون / {{ id() ? (saved()?.card?.reference ?? '') : 'إضافة مورد' }}</div>
      @if (loadError()) {
        <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()"><icon name="refresh" />إعادة المحاولة</button></div>
      } @else if (!ready()) { <div class="muted" aria-live="polite">جارٍ التحميل…</div> }
      @else {
        <div class="head">
          <h1>{{ id() ? f().name || 'مورد' : 'إضافة مورد' }}</h1>
          @if (id()) { <span class="chip" [class.ok]="saved()?.card?.status === 'active'">{{ statusLabel(saved()?.card?.status) }}</span> }
          @if (!can().edit) { <span class="chip">عرض فقط</span> }
        </div>
        @if (stale()) {
          <div class="banner warn" role="alert"><icon name="alert" />تغيرت البطاقة بواسطة مستخدم آخر؛ راجع النسخة الأحدث قبل الحفظ. قيمك الحالية باقية.
            <button class="btn sm" (click)="openLatest()">فتح النسخة الأحدث في تبويب</button>
            <button class="btn sm" (click)="keepMine()">اعتماد قيمي على النسخة الأحدث</button></div>
        }
        @if (dups().length) {
          <div class="banner warn" role="alert"><icon name="alert" />تنبيه احتمال تكرار: بطاقات مشابهة بالاسم القانوني أو التجاري أو الرقم الضريبي:
            @for (d of dups(); track d.id) { <button class="btn sm" (click)="tabs.go('/purchases/suppliers/' + d.id)"><span class="ltr">{{ d.reference ?? d.id }}</span> {{ d.name }}</button> }
            <label><input type="checkbox" [checked]="acked()" (change)="acked.set($any($event.target).checked)" /> اطلعت عليها، وهذه جهة مستقلة</label></div>
        }
        @if (failure()) { <div class="banner bad" role="alert"><icon name="alert" />لم يُحفظ المورد: {{ failure() }}. جميع المدخلات باقية ويمكن إعادة المحاولة بأمان.</div> }
        @if (saved() && (!saved().accounts.payables_ok || !saved().accounts.advance_ok)) {
          <div class="banner bad"><icon name="alert" />خلل في الإعداد: حساب مرتبط بالبطاقة لم يعد مؤهلًا. لن يصدر مستند يحتاجه حتى تحديث الربط من تبويب الحسابات.</div>
        }
        <div class="layout">
          <div>
            <div class="tabbar" role="tablist">
              @for (t of tabNames; track $index) {
                <button role="tab" [id]="'tab-' + $index" [attr.aria-selected]="tab() === $index" [attr.aria-controls]="'panel-' + $index" (click)="tab.set($index)">{{ t }}
                  @if (tabErrors()[$index]) { <span class="dot" aria-label="يحتوي خطأ">●</span> }</button>
              }
            </div>
            <fieldset [disabled]="!can().edit || saving()" style="border:0;padding:0;margin:0;min-width:0">
            <!-- 1 basic -->
            <div role="tabpanel" id="panel-0" aria-labelledby="tab-0" [hidden]="tab() !== 0">
              <div class="fields">
                <div class="f"><label for="s-reference">الرقم المرجعي</label><div class="stack"><input id="s-reference" class="inp ltr" [class.bad]="err('reference')" [value]="f().reference" (input)="upd('reference', val($event))" />@if (err('reference')) { <span class="err">{{ err('reference') }}</span> }</div></div>
                <div class="f"><label for="s-name">اسم عرض المورد</label><div class="stack"><input id="s-name" class="inp" [class.bad]="err('name')" [value]="f().name" (input)="upd('name', val($event))" />@if (err('name')) { <span class="err">{{ err('name') }}</span> }</div></div>
                <div class="f"><label for="s-legal">الاسم القانوني</label><div class="stack"><input id="s-legal" class="inp" [value]="f().legal_name" (input)="upd('legal_name', val($event))" /><span class="hint">يمكن استكماله لاحقًا</span></div></div>
                <div class="f"><label for="s-trade">الاسم التجاري / المنشأة</label><input id="s-trade" class="inp" [value]="f().trade_name" (input)="upd('trade_name', val($event))" /></div>
                <div class="f"><label for="s-contact">اسم جهة الاتصال</label><input id="s-contact" class="inp" [value]="f().contact_name" (input)="upd('contact_name', val($event))" /></div>
                <div class="f"><label for="s-status">الحالة</label><select id="s-status" class="inp" [disabled]="!can().status && !!id()" [value]="f().status" (change)="upd('status', val($event))"><option value="active">نشط</option><option value="stopped">موقوف للتعامل الجديد</option></select></div>
                <div class="f"><label for="s-scope">تصنيف المورد</label><div class="stack"><select id="s-scope" class="inp" [class.bad]="err('scope')" [value]="f().scope" (change)="changeScope(val($event))"><option value="local">محلي</option><option value="foreign">خارجي</option></select>
                  <span class="hint">يوجه حساب الذمة الافتراضي فقط؛ لا يغير العملة أو الدولة أو البنك.</span>@if (err('scope')) { <span class="err">{{ err('scope') }}</span> }</div></div>
                <div class="f"><label for="s-currency">عملة التعامل الافتراضية</label><div class="stack">
                  <select id="s-currency" class="inp ltr" [class.bad]="err('currency')" (focus)="refreshCurrencies()" (change)="upd('currency', val($event))">
                    @for (k of currencyChoices(); track k.code) { <option [value]="k.code" [selected]="k.code === f().currency" [disabled]="k.status !== 'active' && k.code !== savedCurrency()">{{ k.code }} — {{ k.name_ar }}{{ k.status !== 'active' ? ' (موقوفة)' : '' }}</option> }
                  </select>
                  @if (currencyNote()) { <span class="hint">{{ currencyNote() }}</span> }
                  <span class="hint">عملة افتراضية للمستند الجديد فقط؛ لا سعر صرف في البطاقة. <a href="" (click)="$event.preventDefault(); tabs.go('/settings/currencies')">إعداد العملات</a> (يبقى هذا التبويب بمدخلاته)</span>
                  @if (err('currency')) { <span class="err">{{ err('currency') }}</span> }</div></div>
                <div class="f"><label for="s-phone">رقم الاتصال الأساسي</label><div class="stack"><input id="s-phone" class="inp ltr" inputmode="tel" [class.bad]="err('phone')" [value]="f().phone" (input)="upd('phone', val($event))" />@if (err('phone')) { <span class="err">{{ err('phone') }}</span> }</div></div>
                <div class="f"><label for="s-phone2">رقم الاتصال الثانوي</label><div class="stack"><input id="s-phone2" class="inp ltr" inputmode="tel" [class.bad]="err('phone2')" [value]="f().phone2" (input)="upd('phone2', val($event))" />@if (err('phone2')) { <span class="err">{{ err('phone2') }}</span> }</div></div>
                <div class="f"><label for="s-email">البريد الأساسي</label><div class="stack"><input id="s-email" class="inp ltr" type="email" [class.bad]="err('email')" [value]="f().email" (input)="upd('email', val($event))" />@if (err('email')) { <span class="err">{{ err('email') }}</span> }</div></div>
                <div class="f"><label for="s-email2">البريد الثانوي</label><div class="stack"><input id="s-email2" class="inp ltr" type="email" [class.bad]="err('email2')" [value]="f().email2" (input)="upd('email2', val($event))" />@if (err('email2')) { <span class="err">{{ err('email2') }}</span> }</div></div>
                <div class="f"><label for="s-website">الموقع الإلكتروني</label><div class="stack"><input id="s-website" class="inp ltr" placeholder="https://" [class.bad]="err('website')" [value]="f().website" (input)="upd('website', val($event))" />@if (err('website')) { <span class="err">{{ err('website') }}</span> }</div></div>
              </div>
            </div>
            <!-- 2 accounts and payment -->
            <div role="tabpanel" id="panel-1" aria-labelledby="tab-1" [hidden]="tab() !== 1">
              <div class="fields">
                <div class="f"><label for="s-payables">حساب ذمم المورد</label><div class="stack">
                  <fx-account-picker fieldId="s-payables" [options]="options()?.accounts.payables ?? []" [value]="f().payables_account_id" (valueChange)="upd('payables_account_id', $event)" [readonly]="!can().link" [invalid]="!!err('payables_account_id')" />
                  @if (!defaults().payables) { <span class="err">يلزم مطابقة حساب ذمم المورد من شجرة الحسابات</span> }
                  @if (err('payables_account_id')) { <span class="err">{{ err('payables_account_id') }}</span> }</div></div>
                <div class="f"><label for="s-advance">حساب دفعات المورد المقدمة</label><div class="stack">
                  <fx-account-picker fieldId="s-advance" [options]="options()?.accounts.advances ?? []" [value]="f().advance_account_id" (valueChange)="upd('advance_account_id', $event)" [readonly]="!can().link" [invalid]="!!err('advance_account_id')" />
                  @if (!defaults().advance) {
                    <span class="err">يلزم مطابقة حساب دفعات المورد المقدمة من شجرة الحسابات</span>
                    @if (options()?.advance_candidates?.length) {
                      <select class="inp" aria-label="حساب مقدمات الموردين للمنشأة" [value]="mapPick() ?? ''" (change)="mapPick.set(+val($event) || null)"><option value="">اختر حساب مقدمات الموردين في دليل المنشأة</option>
                        @for (a of options().advance_candidates; track a.id) { <option [value]="a.id">{{ a.code }} — {{ a.name }}</option> }</select>
                      <button class="btn sm" type="button" [disabled]="!mapPick()" (click)="mapAdvances()">اعتماده ربطًا لمقدمات الموردين في المنشأة</button>
                      <span class="hint">ربط للمنشأة كلها بتاريخ اليوم؛ لا ينشئ حسابًا ولا يعيد ترقيم الدليل.</span>
                    }
                  }
                  @if (err('advance_account_id')) { <span class="err">{{ err('advance_account_id') }}</span> }</div></div>
                @if (scopeConflict()) {
                  <div class="banner warn" style="grid-column:1/-1"><icon name="alert" />تغير التصنيف وحساب الذمة مخصص؛ لم يُستبدل. الافتراضي للتصنيف الجديد: <span class="ltr">{{ defaults().payables?.code }}</span> {{ defaults().payables?.name }}</div>
                }
                <div style="grid-column:1/-1">@if (can().link) { <button class="btn sm" type="button" (click)="useDefaults()"><icon name="refresh" />استخدام الحساب الافتراضي للتصنيف الحالي</button> }
                  @else { <span class="hint">تغيير الحسابين لمن يملك صلاحية تعديل الربط المحاسبي.</span> }</div>
                @if (reasonNeeded()) {
                  <div class="f" style="grid-column:1/-1"><label for="s-reason">سبب تعديل الربط المحاسبي</label><div class="stack"><input id="s-reason" class="inp" [class.bad]="err('account_reason')" [value]="f().account_reason" (input)="upd('account_reason', val($event))" />
                    <span class="hint">سبب لتغيير الحسابات أو التصنيف فقط، وليس لسعر الصرف.</span>@if (err('account_reason')) { <span class="err">{{ err('account_reason') }}</span> }</div></div>
                }
                <div class="sub">شروط السداد</div>
                <div class="f"><label for="s-terms">شروط السداد</label><select id="s-terms" class="inp" [value]="f().terms_mode" (change)="upd('terms_mode', val($event))"><option value="settings">من إعدادات المشتريات</option><option value="custom">مدة خاصة بالمورد</option></select></div>
                <div class="f"><label for="s-days">مدة السداد بالأيام</label><div class="stack">
                  @if (f().terms_mode === 'settings') { <input id="s-days" class="inp auto ltr" readonly [value]="termsDefault() == null ? 'غير محددة في الإعدادات' : termsDefault()" /> }
                  @else { <input id="s-days" class="inp ltr" inputmode="numeric" [class.bad]="err('terms_days')" [value]="f().terms_days" (input)="upd('terms_days', val($event))" /><span class="hint">0 للسداد الفوري، حتى 3650 يومًا</span> }
                  @if (err('terms_days')) { <span class="err">{{ err('terms_days') }}</span> }</div></div>
                <div class="sub">إتاحة المورد للفروع</div>
                <div class="f" style="grid-column:1/-1"><label>النطاق</label><div class="stack" id="s-branches" tabindex="-1">
                  <div class="radio-row"><label><input type="radio" name="bacc" [checked]="f().branch_access === 'all'" (change)="upd('branch_access', 'all')" />جميع فروع المنشأة الفعالة</label>
                    <label><input type="radio" name="bacc" [checked]="f().branch_access === 'selected'" (change)="upd('branch_access', 'selected')" />فروع محددة</label></div>
                  <div class="branches">
                    @for (b of options()?.branches ?? []; track b.id) {
                      <label><input type="checkbox" [disabled]="f().branch_access === 'all' || (!b.active && !f().branch_ids.includes(b.id))" [checked]="f().branch_access === 'all' ? b.active : f().branch_ids.includes(b.id)" (change)="toggleBranch(b.id)" />{{ b.name }}{{ b.active ? '' : ' (موقوف)' }}</label>
                    }
                  </div>
                  @if (err('branch_ids') || err('branch_access')) { <span class="err">{{ err('branch_ids') || err('branch_access') }}</span> }</div></div>
              </div>
            </div>
            <!-- 3 address and bank -->
            <div role="tabpanel" id="panel-2" aria-labelledby="tab-2" [hidden]="tab() !== 2">
              <div class="fields">
                <div class="f"><label for="s-vat">حالة التسجيل الضريبي</label><select id="s-vat" class="inp" [value]="f().vat_status" (change)="upd('vat_status', val($event))"><option value="unknown">غير محدد</option><option value="registered">مسجل</option><option value="unregistered">غير مسجل</option></select></div>
                <div class="f"><label for="s-tax">الرقم الضريبي</label><div class="stack"><input id="s-tax" class="inp ltr" [class.bad]="err('tax_number')" [value]="f().tax_number" (input)="upd('tax_number', val($event))" />
                  <span class="hint">فحص شكلي فقط؛ لا يعني تحقق الهيئة أو أهلية خصم الضريبة.</span>@if (err('tax_number')) { <span class="err">{{ err('tax_number') }}</span> }</div></div>
                <div class="f"><label for="s-country">دولة المورد</label><div class="stack"><select id="s-country" class="inp" [class.bad]="err('country')" (change)="updA('country', val($event))"><option value="" [selected]="!f().address.country">لم تحدد</option>
                  @for (k of options()?.countries ?? []; track k.code) { <option [value]="k.code" [selected]="k.code === f().address.country">{{ k.name }} ({{ k.code }})</option> }</select>@if (err('country')) { <span class="err">{{ err('country') }}</span> }</div></div>
                <div class="f"><label for="s-city">المدينة</label><input id="s-city" class="inp" [value]="f().address.city" (input)="updA('city', val($event))" /></div>
                <div class="f"><label for="s-district">الحي / المنطقة</label><input id="s-district" class="inp" [value]="f().address.district" (input)="updA('district', val($event))" /></div>
                <div class="f"><label for="s-street">اسم الشارع</label><input id="s-street" class="inp" [value]="f().address.street" (input)="updA('street', val($event))" /></div>
                <div class="f"><label for="s-building">رقم المبنى</label><div class="stack"><input id="s-building" class="inp ltr" inputmode="numeric" [class.bad]="err('building')" [value]="f().address.building" (input)="updA('building', val($event))" />@if (err('building')) { <span class="err">{{ err('building') }}</span> }</div></div>
                <div class="f"><label for="s-postal">الرمز البريدي</label><div class="stack"><input id="s-postal" class="inp ltr" inputmode="numeric" [class.bad]="err('postal_code')" [value]="f().address.postal_code" (input)="updA('postal_code', val($event))" />@if (err('postal_code')) { <span class="err">{{ err('postal_code') }}</span> }</div></div>
                <div class="sub">الحساب البنكي للمورد (المستفيد) — اختياري</div>
                <div class="f"><label for="s-bname">اسم البنك</label><input id="s-bname" class="inp" [value]="f().bank.name" (input)="updB('name', val($event))" /></div>
                <div class="f"><label for="s-bholder">اسم المستفيد</label><input id="s-bholder" class="inp" [value]="f().bank.account_name" (input)="updB('account_name', val($event))" /></div>
                <div class="f"><label for="s-bcountry">دولة الحساب البنكي</label><div class="stack"><select id="s-bcountry" class="inp" (change)="updB('country', val($event))"><option value="" [selected]="!f().bank.country">لم تحدد</option>
                  @for (k of options()?.countries ?? []; track k.code) { <option [value]="k.code" [selected]="k.code === f().bank.country">{{ k.name }} ({{ k.code }})</option> }</select>@if (err('bank_country')) { <span class="err">{{ err('bank_country') }}</span> }</div></div>
                <div class="f"><label for="s-bcurrency">عملة الحساب البنكي</label><div class="stack"><select id="s-bcurrency" class="inp ltr" (focus)="refreshCurrencies()" (change)="updB('currency', val($event))">
                  @for (k of currencyChoices(); track k.code) { <option [value]="k.code" [selected]="k.code === f().bank.currency" [disabled]="k.status !== 'active' && k.code !== saved()?.card?.bank?.currency">{{ k.code }} — {{ k.name_ar }}</option> }</select>
                  <span class="hint">مستقلة عن عملة التعامل الافتراضية.</span>@if (err('bank_currency')) { <span class="err">{{ err('bank_currency') }}</span> }</div></div>
                <div class="f"><label for="s-iban">رقم الآيبان</label><div class="stack"><input id="s-iban" class="inp ltr" [class.bad]="err('iban')" [value]="f().bank.iban" (input)="updB('iban', val($event))" /><span class="hint">فحص الصيغة ورقم التحقق فقط؛ لا يثبت ملكية الحساب.</span>@if (err('iban')) { <span class="err">{{ err('iban') }}</span> }</div></div>
                <div class="f"><label for="s-accno">رقم الحساب البنكي</label><div class="stack"><input id="s-accno" class="inp ltr" [class.bad]="err('account_number')" [value]="f().bank.account_number" (input)="updB('account_number', val($event))" />@if (err('account_number')) { <span class="err">{{ err('account_number') }}</span> }</div></div>
                <div class="f"><label for="s-swift">رمز SWIFT</label><div class="stack"><input id="s-swift" class="inp ltr" [class.bad]="err('swift')" [value]="f().bank.swift" (input)="updB('swift', val($event))" />@if (err('swift')) { <span class="err">{{ err('swift') }}</span> }</div></div>
                <div class="f"><label for="s-baddr">عنوان البنك</label><input id="s-baddr" class="inp" [value]="f().bank.address" (input)="updB('address', val($event))" /></div>
              </div>
            </div>
            <!-- 4 more -->
            <div role="tabpanel" id="panel-3" aria-labelledby="tab-3" [hidden]="tab() !== 3">
              <div class="fields">
                <div class="sub" style="border:0;margin:0;padding:0">ربط بعميل</div>
                <div class="f" style="grid-column:1/-1"><label>طريقة الربط</label><div class="stack" id="s-customer" tabindex="-1">
                  <div class="radio-row" style="flex-wrap:wrap">
                    <label><input type="radio" name="cmode" [checked]="f().customer.mode === 'none'" (change)="updC('mode', 'none')" />بدون ربط</label>
                    <label><input type="radio" name="cmode" [checked]="f().customer.mode === 'existing'" (change)="updC('mode', 'existing'); loadCustomers()" />اختيار عميل قائم</label>
                    <label><input type="radio" name="cmode" [checked]="f().customer.mode === 'create'" (change)="startCreateCustomer()" />إنشاء بطاقة عميل مرتبطة</label>
                  </div>
                  @if (f().customer.mode === 'existing') {
                    <input class="inp" placeholder="ابحث باسم العميل" [value]="customerQ()" (input)="customerQ.set(val($event))" aria-label="بحث العملاء" />
                    <select class="inp" size="5" aria-label="العميل" (change)="updC('id', +val($event))">
                      @for (k of customerChoices(); track k.id) { <option [value]="k.id" [selected]="k.id === f().customer.id" [disabled]="k.stopped && k.id !== saved()?.card?.linked_customer_id">{{ k.name }}{{ k.stopped ? ' (موقوف)' : '' }}</option> }
                    </select>
                  }
                  @if (f().customer.mode === 'create') {
                    <input class="inp" aria-label="اسم عرض العميل الجديد" placeholder="اسم عرض العميل الجديد" [value]="f().customer.name" (input)="updC('name', val($event))" />
                    <input class="inp" aria-label="الاسم القانوني للعميل الجديد" placeholder="الاسم القانوني للعميل الجديد" [value]="f().customer.legal_name" (input)="updC('legal_name', val($event))" />
                    <select class="inp" aria-label="تصنيف العميل" [value]="f().customer.scope" (change)="updC('scope', val($event))"><option value="local">عميل محلي (1120101)</option><option value="foreign">عميل خارجي (1120102)</option></select>
                    <span class="hint">يُنشأ العميل مرة واحدة مع حفظ المورد؛ لا مقاصة ولا تحويل أرصدة.</span>
                  }
                  @if (saved()?.customer) { <span class="hint">مرتبط حاليًا بـ «{{ saved().customer.name }}» · ذمة العميل: <span class="ltr">{{ fmt(saved().customer.balance) }}</span> SAR (منفصلة عن ذمة المورد)</span> }
                  @if (err('customer')) { <span class="err">{{ err('customer') }}</span> }</div></div>
                <div class="sub">المرفقات</div>
                <div class="f" style="grid-column:1/-1"><label for="s-files">ملفات</label><div class="stack files">
                  <input id="s-files" type="file" multiple accept="application/pdf,image/jpeg,image/png" (change)="pick($event)" />
                  <span class="hint">PDF أو JPEG أو PNG حتى 10 ميغابايت، وحتى خمسة ملفات فعالة للبطاقة.</span>
                  @for (a of saved()?.attachments ?? []; track a.id) { <div><icon name="file" /><a href="" (click)="$event.preventDefault(); download(a)">{{ a.filename }}</a> <span class="muted ltr">{{ kb(a.size) }}</span> <span class="chip ok">محفوظ</span></div> }
                  @for (u of uploads(); track u.key) {
                    <div><icon name="file" />{{ u.file.name }} <span class="muted ltr">{{ kb(u.file.size) }}</span>
                      @if (u.state === 'waiting') { <span class="chip">{{ id() ? 'لم يُرفع بعد' : 'يُرفع بعد حفظ المورد' }}</span> }
                      @if (u.state === 'uploading') { <span class="chip">جارٍ الرفع…</span> }
                      @if (u.state === 'failed') { <span class="chip bad">لم يُحفظ: {{ u.error }}</span> <button class="btn sm" type="button" (click)="retry(u)">إعادة المحاولة</button> }
                      <button class="btn sm" type="button" (click)="unpick(u)">إزالة</button></div>
                  }</div></div>
                <div class="sub">الحقول الإضافية</div>
                <div style="grid-column:1/-1" class="stack" id="s-fields" tabindex="-1">
                  @for (r of f().custom_fields; track $index; let i = $index) {
                    <div class="cf"><input class="inp" [attr.aria-label]="'اسم الحقل ' + (i + 1)" placeholder="اسم الحقل" [value]="r.name" (input)="updF(i, 'name', val($event))" />
                      <input class="inp" [attr.aria-label]="'القيمة ' + (i + 1)" placeholder="القيمة" [value]="r.value" (input)="updF(i, 'value', val($event))" />
                      <button class="btn sm" type="button" (click)="delF(i)" [attr.aria-label]="'حذف الصف ' + (i + 1)"><icon name="x" /></button></div>
                  }
                  <div><button class="btn sm" type="button" (click)="addF()"><icon name="plus" />إضافة صف</button></div>
                  @if (fieldsErr()) { <span class="err">{{ fieldsErr() }}</span> }
                </div>
                <div class="f" style="grid-column:1/-1"><label for="s-notes">ملاحظات داخلية</label><div class="stack"><textarea id="s-notes" class="inp" rows="4" [value]="f().notes" (input)="upd('notes', val($event))"></textarea><span class="hint">لا تظهر في مستند المورد المطبوع ولا ترسل إليه.</span></div></div>
              </div>
            </div>
            </fieldset>
          </div>

          <aside class="side" aria-label="ملخص البطاقة">
            <div class="box">
              <div class="row"><span>المرجع</span><span class="ltr">{{ f().reference || '—' }}</span></div>
              <div class="row"><span>الاسم</span><span>{{ f().name || '—' }}</span></div>
              <div class="row"><span>التصنيف</span><span>{{ scopeLabel(f().scope) }}</span></div>
              <div class="row"><span>العملة الافتراضية</span><span class="ltr">{{ f().currency }}</span></div>
              <div class="row"><span>حساب الذمة</span><span>{{ accLabel('payables') }}</span></div>
              <div class="row"><span>حساب المقدمات</span><span>{{ accLabel('advance') }}</span></div>
              @if (saved()) {
                <div class="row"><span>رصيد ذمة المورد</span><span class="ltr">{{ fmt(saved().money?.balance) }} SAR</span></div>
                <div class="row"><span>المتأخرات</span><span class="ltr">{{ fmt(saved().money?.overdue) }} SAR</span></div>
                <div class="row"><span>مقدمات مدفوعة</span><span class="ltr">{{ fmt(saved().money?.advances) }} SAR</span></div>
                <button class="btn sm" type="button" (click)="statement()"><icon name="scroll" />كشف المورد في التقارير</button>
              }
            </div>
            <div class="box">
              <b>النواقص</b>
              @if (missing().length) {
                <ul class="miss" style="margin:0;padding-inline-start:18px">@for (m of missing(); track m.field) { <li><a (click)="goTo(m.field)">{{ m.label }}</a></li> }</ul>
                <span class="hint">يمكن حفظ البطاقة واستكمال البيانات قبل استخدام المستند الذي يحتاجها</span>
              } @else { <span class="hint">لا نواقص في البيانات الأساسية. الفحص النهائي يجري عند المستند.</span> }
            </div>
            @if (saved()?.account_log?.length) {
              <div class="box"><b>سجل تغيير الربط</b>
                @for (l of saved().account_log; track l.id) { <div class="hint">{{ when(l.created_at) }} · {{ l.created_by }} · {{ scopeLabel(l.before.scope) }}→{{ scopeLabel(l.after.scope) }} · {{ l.reason }}</div> }</div>
            }
          </aside>
        </div>
      }
    </div>
    <div class="actions">
      @if (ready() && can().edit) { <button class="btn primary" [disabled]="saving()" (click)="save()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ المورد' }} <span class="k">F3</span></button> }
      <button class="btn" [disabled]="saving()" (click)="back()"><icon name="chevron-right" />إلغاء / رجوع</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class SupplierCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(SupplierNav); host = inject(ElementRef);
  tabNames = TABS;
  ready = signal(false); loadError = signal(''); failure = signal(''); stale = signal(false);
  options = signal<any>(null); saved = signal<any>(null);
  f = signal<Form>(blank()); tab = signal(0); errors = signal<Record<string, string>>({});
  dirty = signal(false); saving = signal(false); customized = signal(false);
  dups = signal<any[]>([]); ack = signal<string | null>(null); acked = signal(false);
  customers = signal<any[]>([]); customerQ = signal(''); mapPick = signal<number | null>(null);
  uploads = signal<Upload[]>([]);
  private requestId = requestId();
  private n = 0;
  fmt = money;
  can = computed(() => this.saved()?.can ?? this.options()?.can ?? { edit: false, link: false, status: false });
  defaults = computed(() => this.options()?.defaults?.[this.f().scope] ?? { payables: null, advance: null });
  termsDefault = computed(() => this.saved()?.terms_default ?? this.options()?.terms_default ?? null);
  savedCurrency = computed(() => this.saved()?.card?.currency ?? null);
  currencyChoices = computed(() => {
    const list = this.options()?.currencies ?? [];
    const cur = this.savedCurrency();
    return cur && !list.some((k: any) => k.code === cur) ? [...list, { code: cur, name_ar: 'غير مهيأة', status: 'unknown' }] : list;
  });
  currencyNote = computed(() => {
    const k = this.currencyChoices().find((x: any) => x.code === this.f().currency);
    return k && k.status !== 'active' ? `العملة ${k.code} ${k.status === 'suspended' ? 'موقوفة' : 'غير مهيأة'}؛ تبقى مرجعًا لهذه البطاقة ولا تُختار لبطاقة جديدة.` : '';
  });
  customerChoices = computed(() => {
    const q = this.customerQ().trim();
    return this.customers().filter((k) => !q || k.name.includes(q)).slice(0, 200);
  });
  scopeConflict = computed(() => this.customized() && this.f().payables_account_id !== this.defaults().payables?.id);
  reasonNeeded = computed(() => {
    const f = this.f(), s = this.saved()?.card;
    const dp = this.defaults().payables?.id ?? null, da = this.defaults().advance?.id ?? null;
    if (!s) return f.payables_account_id !== dp || f.advance_account_id !== da;
    return f.scope !== s.scope || f.payables_account_id !== (s.payables_account_id ?? dp) || f.advance_account_id !== (s.advance_account_id ?? da);
  });
  missing = computed(() => {
    const f = this.f(), out: { field: string; label: string }[] = [];
    if (!f.legal_name.trim()) out.push({ field: 'legal_name', label: 'الاسم القانوني' });
    if (f.vat_status === 'unknown') out.push({ field: 'vat_status', label: 'حالة التسجيل الضريبي' });
    if (f.vat_status === 'registered' && !f.tax_number.trim()) out.push({ field: 'tax_number', label: 'الرقم الضريبي' });
    if (!f.address.country) out.push({ field: 'country', label: 'دولة المورد' });
    if (!f.address.city.trim()) out.push({ field: 'city', label: 'المدينة' });
    if (!f.address.street.trim()) out.push({ field: 'street', label: 'اسم الشارع' });
    if (f.address.country === 'SA' && !f.address.building.trim()) out.push({ field: 'building', label: 'رقم المبنى' });
    if (f.address.country === 'SA' && !f.address.postal_code.trim()) out.push({ field: 'postal_code', label: 'الرمز البريدي' });
    return out;
  });
  tabErrors = computed(() => {
    const t = [false, false, false, false];
    for (const k of Object.keys(this.errors())) { const at = fieldOf(k); if (at) t[at[0]] = true; }
    return t;
  });
  fieldsErr = computed(() => Object.entries(this.errors()).find(([k]) => k.startsWith('custom_fields'))?.[1] ?? '');

  ngOnInit() {
    this.tabs.register(this.tabId(), { F3: () => this.save(), beforeClose: () => this.leave() });
    void this.prepare();
  }
  async prepare() {
    this.loadError.set('');
    try {
      const [opts, card] = await Promise.all([
        this.api.get('/suppliers/options', undefined, { quiet: true }),
        this.id() ? this.api.get(`/suppliers/${this.id()}`, undefined, { quiet: true }) : Promise.resolve(null),
      ]);
      this.options.set(opts);
      if (card) this.fromCard(card);
      else {
        const f = blank();
        f.reference = opts.reference;
        f.payables_account_id = opts.defaults.local.payables?.id ?? null;
        f.advance_account_id = opts.defaults.local.advance?.id ?? null;
        f.address.country = 'SA';
        if (opts.user_branch) { f.branch_access = 'selected'; f.branch_ids = [opts.user_branch]; }
        this.f.set(f);
      }
      this.ready.set(true);
    } catch (e) {
      const err = e as ApiError;
      this.loadError.set(err.status === 403 ? 'لا تملك صلاحية عرض الموردين.' : err.status === 404 ? 'المورد غير موجود أو غير متاح لفرعك.' : `تعذر التحميل: ${err.message}`);
    }
  }
  private fromCard(r: any) {
    const k = r.card;
    this.saved.set(r);
    this.f.set({
      reference: k.reference ?? '', name: k.name ?? '', legal_name: k.legal_name ?? '', trade_name: k.trade_name ?? '', contact_name: k.contact_name ?? '',
      status: k.status, scope: k.scope, currency: k.currency ?? 'SAR', phone: k.phone ?? '', phone2: k.phone2 ?? '', email: k.email ?? '', email2: k.email2 ?? '',
      website: k.website ?? '', payables_account_id: k.payables_account_id ?? this.options()?.defaults?.[k.scope]?.payables?.id ?? null,
      advance_account_id: k.advance_account_id ?? this.options()?.defaults?.[k.scope]?.advance?.id ?? null, account_reason: '',
      terms_mode: k.terms_mode, terms_days: k.terms_days == null ? '' : String(k.terms_days), branch_access: k.branch_access, branch_ids: k.branch_ids ?? [],
      vat_status: k.vat_status ?? 'unknown', tax_number: k.tax_number ?? '',
      address: { country: k.address.country ?? '', city: k.address.city ?? '', district: k.address.district ?? '', street: k.address.street ?? '', building: k.address.building ?? '', postal_code: k.address.postal_code ?? '' },
      bank: { name: k.bank.name ?? '', account_name: k.bank.account_name ?? '', country: k.bank.country ?? '', currency: k.bank.currency ?? '', iban: k.bank.iban ?? '', account_number: k.bank.account_number ?? '', swift: k.bank.swift ?? '', address: k.bank.address ?? '' },
      customer: { mode: k.linked_customer_id ? 'existing' : 'none', id: k.linked_customer_id, name: '', legal_name: '', scope: 'local' },
      custom_fields: (k.custom_fields ?? []).map((x: any) => ({ name: x.name, value: x.value })), notes: k.notes ?? '',
    });
    this.customized.set(!!k.payables_account_id && k.payables_account_id !== this.options()?.defaults?.[k.scope]?.payables?.id);
    if (k.linked_customer_id) void this.loadCustomers();
    this.dirty.set(false);
    this.tabs.setTitle(this.tabId(), `${k.reference ?? ''} ${k.name}`.trim());
  }

  val(e: Event) { return (e.target as HTMLInputElement).value; }
  private touch() { this.dirty.set(true); this.requestId = requestId(); }
  upd<K extends keyof Form>(k: K, v: any) {
    this.f.update((x) => ({ ...x, [k]: v }));
    if (k === 'payables_account_id') this.customized.set(v !== this.defaults().payables?.id);
    this.clear(k as string); this.touch();
  }
  updA(k: keyof Form['address'], v: string) { this.f.update((x) => ({ ...x, address: { ...x.address, [k]: v } })); this.clear(k); this.touch(); }
  updB(k: keyof Form['bank'], v: string) { this.f.update((x) => ({ ...x, bank: { ...x.bank, [k]: v } })); this.clear(k === 'country' ? 'bank_country' : k === 'currency' ? 'bank_currency' : k); this.touch(); }
  updC(k: keyof Form['customer'], v: any) { this.f.update((x) => ({ ...x, customer: { ...x.customer, [k]: v } })); this.clear('customer'); this.touch(); }
  updF(i: number, k: 'name' | 'value', v: string) { this.f.update((x) => ({ ...x, custom_fields: x.custom_fields.map((r, j) => (j === i ? { ...r, [k]: v } : r)) })); this.clearFields(); this.touch(); }
  addF() { this.f.update((x) => ({ ...x, custom_fields: [...x.custom_fields, { name: '', value: '' }] })); this.touch(); }
  delF(i: number) { this.f.update((x) => ({ ...x, custom_fields: x.custom_fields.filter((_, j) => j !== i) })); this.clearFields(); this.touch(); }
  private clear(k: string) { if (this.errors()[k]) this.errors.update((e) => { const n = { ...e }; delete n[k]; return n; }); }
  private clearFields() { this.errors.update((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith('custom_fields')))); }
  err(k: string) { return this.errors()[k] ?? ''; }

  // A new classification moves the payables default only when the person has not chosen their own account.
  changeScope(v: string) {
    const prev = this.defaults().payables?.id;
    const wasDefault = this.f().payables_account_id === prev;
    this.upd('scope', v as Form['scope']);
    if (wasDefault) { this.f.update((x) => ({ ...x, payables_account_id: this.defaults().payables?.id ?? null })); this.customized.set(false); }
    else this.customized.set(true);
  }
  useDefaults() {
    this.f.update((x) => ({ ...x, payables_account_id: this.defaults().payables?.id ?? null, advance_account_id: this.defaults().advance?.id ?? null }));
    this.customized.set(false); this.touch();
  }
  toggleBranch(id: number) {
    this.f.update((x) => ({ ...x, branch_ids: x.branch_ids.includes(id) ? x.branch_ids.filter((b) => b !== id) : [...x.branch_ids, id] }));
    this.clear('branch_ids'); this.touch();
  }
  async mapAdvances() {
    try {
      const r = await this.api.post('/suppliers/map-advances', { account_id: this.mapPick() });
      const opts = await this.api.get('/suppliers/options', undefined, { quiet: true });
      this.options.set(opts);
      this.f.update((x) => ({ ...x, advance_account_id: opts.defaults[x.scope]?.advance?.id ?? r.account_id }));
      this.clear('advance_account_id');
      this.ui.toast(`رُبط حساب مقدمات الموردين: ${r.code} ${r.name}`, 'ok');
    } catch { /* shown */ }
  }
  async refreshCurrencies() {
    try { const opts = await this.api.get('/suppliers/options', undefined, { quiet: true }); this.options.update((o: any) => ({ ...o, currencies: opts.currencies })); } catch { /* keep the list shown */ }
  }
  async loadCustomers() {
    if (this.customers().length) return;
    try { this.customers.set(await this.api.get('/parties', { kind: 'customer' }, { quiet: true })); }
    catch { this.errors.update((e) => ({ ...e, customer: 'تعذر تحميل العملاء؛ أعد المحاولة' })); }
  }
  startCreateCustomer() {
    this.f.update((x) => ({ ...x, customer: { ...x.customer, mode: 'create', name: x.customer.name || x.name, legal_name: x.customer.legal_name || x.legal_name } }));
    this.touch();
  }
  pick(e: Event) {
    const files = [...((e.target as HTMLInputElement).files ?? [])];
    this.uploads.update((u) => [...u, ...files.map((file) => ({ key: ++this.n, file, state: 'waiting' as const }))]);
    (e.target as HTMLInputElement).value = '';
    if (this.id()) void this.uploadAll();
  }
  unpick(u: Upload) { this.uploads.update((x) => x.filter((y) => y.key !== u.key)); }
  retry(u: Upload) { this.setUpload(u.key, { state: 'waiting', error: undefined }); void this.uploadAll(); }
  private setUpload(key: number, patch: Partial<Upload>) { this.uploads.update((x) => x.map((y) => (y.key === key ? { ...y, ...patch } : y))); }
  // Each file has its own state; a failed upload is never shown as saved, and the card's text is not affected.
  private async uploadAll() {
    const id = this.saved()?.card?.id;
    if (!id) return;
    let changed = false;
    for (const u of this.uploads().filter((x) => x.state === 'waiting')) {
      this.setUpload(u.key, { state: 'uploading' });
      try {
        const data = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = () => no(new Error('تعذرت قراءة الملف')); r.readAsDataURL(u.file); });
        await this.api.post(`/suppliers/${id}/files`, { filename: u.file.name, data }, { quiet: true });
        this.uploads.update((x) => x.filter((y) => y.key !== u.key)); changed = true;
      } catch (e) { this.setUpload(u.key, { state: 'failed', error: (e as Error).message }); }
    }
    if (changed) { try { this.saved.set(await this.api.get(`/suppliers/${id}`, undefined, { quiet: true })); } catch { /* list stays */ } }
  }
  async download(a: any) { try { await openBinary(this.api, `/attachments/${a.id}`); } catch (e) { this.ui.toast((e as Error).message, 'bad'); } }
  kb(n: number) { return `${Math.max(1, Math.round(n / 1024))} KB`; }

  private body() {
    const f = this.f();
    return {
      ...f, terms_days: f.terms_mode === 'custom' ? f.terms_days : null, branch_ids: f.branch_access === 'selected' ? f.branch_ids : [],
      customer: f.customer.mode === 'none' ? { mode: 'none' } : f.customer.mode === 'existing' ? { mode: 'existing', id: f.customer.id } : f.customer,
      version: this.saved()?.card?.version, request_id: this.saved() ? undefined : this.requestId,
      ack: this.acked() ? this.ack() ?? undefined : undefined,
    };
  }
  async save() {
    if (this.saving() || !this.can().edit) return;
    this.failure.set('');
    const e: Record<string, string> = {};
    if (!this.f().reference.trim()) e['reference'] = 'أدخل الرقم المرجعي';
    if (!this.f().name.trim()) e['name'] = 'أدخل اسم عرض المورد';
    if (this.f().terms_mode === 'custom' && !/^\d+$/.test(this.f().terms_days.trim())) e['terms_days'] = 'أدخل مدة صحيحة من 0 إلى 3650 يومًا؛ الصفر للسداد الفوري';
    if (this.f().branch_access === 'selected' && !this.f().branch_ids.length) e['branch_ids'] = 'اختر فرعًا فعالًا واحدًا على الأقل';
    if (this.reasonNeeded() && this.can().link && !this.f().account_reason.trim()) e['account_reason'] = 'اكتب سبب تعديل الربط المحاسبي';
    if (Object.keys(e).length) { this.errors.set(e); this.focus(Object.keys(e)[0]); return; }
    this.saving.set(true);
    let done: any = null;
    try {
      done = this.saved()
        ? await this.api.req('PUT', `/suppliers/${this.saved().card.id}`, this.body(), { quiet: true })
        : await this.api.post('/suppliers', this.body(), { quiet: true });
    } catch (err) {
      const x = err as ApiError & { details?: any };
      const msg = x.message;
      if (x.status === 409 && /تغيرت البطاقة/.test(msg)) this.stale.set(true);
      else if (x.status === 409 && x.details?.duplicates) { this.dups.set(x.details.duplicates); this.ack.set(x.details.ack); this.acked.set(false); }
      else {
        const field = x.details?.field ?? this.guess(msg);
        if (field) { this.errors.set({ [field]: msg }); this.focus(field); } else this.failure.set(msg);
      }
    } finally { this.saving.set(false); }
    if (!done) return;
    const created = !this.saved();
    this.fromCard(done); this.stale.set(false); this.dups.set([]); this.acked.set(false); this.errors.set({});
    this.ui.toast(`${created ? 'أضيف المورد' : 'حُفظ المورد'} — ${done.card.reference}`, 'ok');
    this.nav.highlight.set(done.card.id);
    if (created) this.tabs.retarget(this.tabId(), `${LIST}/${done.card.id}`, `${done.card.reference} ${done.card.name}`);
    await this.uploadAll();
  }
  // The server reports one problem at a time; its message says which field.
  private guess(msg: string): string | null {
    const pairs: [RegExp, string][] = [
      [/الرقم المرجعي/, 'reference'], [/اسم عرض/, 'name'], [/عملة|العملة/, 'currency'], [/رقم الاتصال/, 'phone'], [/البريد/, 'email'],
      [/الموقع/, 'website'], [/ذمم المورد/, 'payables_account_id'], [/المقدمة/, 'advance_account_id'], [/سبب تعديل الربط|صلاحية تعديل الربط/, 'account_reason'],
      [/مدة صحيحة/, 'terms_days'], [/فرع/, 'branch_ids'], [/الرقم الضريبي|غير مسجل|رقم التسجيل/, 'tax_number'], [/دولة الحساب/, 'bank_country'],
      [/دولة/, 'country'], [/المبنى/, 'building'], [/الرمز البريدي/, 'postal_code'], [/الآيبان/, 'iban'], [/SWIFT/, 'swift'],
      [/الحساب البنكي/, 'account_number'], [/عميل|1120102/, 'customer'], [/الحقل|الحقول الإضافية|بلا اسم/, 'custom_fields'],
      [/التصنيف|رصيد قائم/, 'scope'],
    ];
    return pairs.find(([re]) => re.test(msg))?.[1] ?? null;
  }
  focus(field: string) {
    const at = fieldOf(field);
    if (!at) return;
    this.tab.set(at[0]);
    setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(`#${at[1]}`)?.focus(), 0);
  }
  goTo(field: string) { this.focus(field); }
  async openLatest() { if (this.saved()) this.tabs.go(`${LIST}/${this.saved().card.id}?v=latest`); }
  async keepMine() {
    try {
      const latest = await this.api.get(`/suppliers/${this.saved().card.id}`, undefined, { quiet: true });
      this.saved.update((s: any) => ({ ...s, card: { ...s.card, version: latest.card.version } }));
      this.stale.set(false);
      this.ui.toast('ستُحفظ قيمك على النسخة الأحدث عند الضغط على «حفظ المورد»', 'info');
    } catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  statement() { const k = this.saved().card; this.tabs.go(partyStatementUrl('supplier', k.id, k.name)); }
  statusLabel(s: string) { return STATUS[s] ?? s; }
  scopeLabel(s: string) { return SCOPE[s] ?? s; }
  accLabel(side: 'payables' | 'advance') {
    const id = side === 'payables' ? this.f().payables_account_id : this.f().advance_account_id;
    const list = side === 'payables' ? this.options()?.accounts.payables : this.options()?.accounts.advances;
    const a = (list ?? []).find((x: any) => x.id === id) ?? (side === 'payables' ? this.saved()?.accounts?.payables : this.saved()?.accounts?.advance);
    return a ? `${a.code} ${a.name}` : '—';
  }
  when(v: string) { return new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'short', timeStyle: 'short' }); }
  async leave() { return this.saving() ? false : !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة في البطاقة. المغادرة دون حفظ؟', 'مغادرة', true); }
  async back() {
    if (!(await this.leave())) return;
    this.dirty.set(false);
    const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST);
    this.tabs.go(list ? list.url : LIST);
  }
}
