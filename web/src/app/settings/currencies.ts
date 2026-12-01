import { Component, ElementRef, Injectable, OnInit, computed, effect, inject, input, model, signal } from '@angular/core';
import { requestId } from '../core/request-id';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

// Settings → foreign currencies: the list (/settings/currencies), adding one (/settings/currencies/new),
// and one currency's card (/settings/currencies/<CODE>) with its rates and links.
// A rate is typed by hand as SAR for one foreign unit, with its effective date. Nothing here posts.

const LIST = '/settings/currencies';
const BASE = 'SAR';
const FILTERS = 'daftar.currencies.filters';

// What the list shows when the person comes back to it, and which part of a card to open on.
@Injectable({ providedIn: 'root' })
export class CurrencyNav {
  highlight = signal<string | null>(null);
  section = signal<'rates' | 'link' | null>(null);
}

const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// The same reading as the server: Arabic digits and the Arabic decimal mark are fine; a comma is never guessed.
export function readRate(raw: string): { value?: string; error?: string } {
  const s = digits((raw ?? '').replace(/[\s‎‏]/g, '')).replace('٫', '.');
  if (s === '' || (/^-\d*\.?\d*$/.test(s) && s !== '-')) return { error: 'أدخل سعر صرف أكبر من صفر' };
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(s)) return { error: 'أدخل سعر صرف رقميًا واضحًا' };
  const [i, f = ''] = s.split('.');
  if (f.length > 8) return { error: 'يسمح سعر الصرف بثماني منازل عشرية كحد أقصى' };
  const whole = (i || '0').replace(/^0+(?=\d)/, '');
  if (whole.length > 12) return { error: 'أدخل سعر صرف رقميًا واضحًا' };
  if (/^0+$/.test(whole) && /^0*$/.test(f)) return { error: 'أدخل سعر صرف أكبر من صفر' };
  return { value: `${whole}.${f.padEnd(8, '0')}` };
}

// "3.75000000" → "3.75" (at least two places). The stored value is never touched.
export const shortRate = (r: string | null | undefined) => {
  if (!r) return '';
  const [i, f = ''] = r.split('.');
  const t = f.replace(/0+$/, '');
  return `${i}.${t.length < 2 ? t.padEnd(2, '0') : t}`;
};

// amount units × rate, in SAR rounded to halalas, worked out exactly on integers.
export function sarFor(units: number, rate: string | undefined): string {
  if (!rate) return '';
  const [i, f = ''] = rate.split('.');
  const r8 = BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8));
  const halalas = (BigInt(units) * r8 + 500000n) / 1000000n;
  const s = halalas.toString().padStart(3, '0');
  return `${Number(s.slice(0, -2)).toLocaleString('en-US')}.${s.slice(-2)}`;
}

const STATUS: Record<string, string> = { active: 'نشطة', suspended: 'موقوفة للاستخدام الجديد' };
const stamp = (v: string | null | undefined) => (v ? new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'short', timeStyle: 'short' }) : '');

const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .head h1 { font-size: 20px; margin: 0; }
  .eq { direction: ltr; unicode-bidi: isolate; display: inline-block; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .code { direction: ltr; unicode-bidi: isolate; font-weight: 600; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); font-size: 12.5px; display: flex; gap: 4px; align-items: center; }
  .hint { color: var(--ink-2); font-size: 12.5px; }
  .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
  section.part { border: 1px solid var(--line-soft); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  section.part h2 { font-size: 15px; margin: 0; display: flex; gap: 6px; align-items: center; }
  .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .picker .list .path { color: var(--ink-3); font-size: 11.5px; }
`;

// A searchable choice among the accounts the server says can carry this side of the link.
@Component({
  selector: 'fx-account-picker',
  styles: [`.sel-path { color: var(--ink-3); font-size: 12px; } .opt { display: flex; flex-direction: column; align-items: stretch !important; } .row { display: flex; justify-content: space-between; gap: 10px; }`],
  template: `
  <div class="picker">
    <input #box class="inp" [id]="fieldId()" [class.bad]="invalid()" [readonly]="readonly()" [value]="text()" placeholder="ابحث برقم الحساب أو اسمه"
      [attr.aria-invalid]="invalid() ? 'true' : null" role="combobox" [attr.aria-expanded]="open()"
      (input)="type($any($event.target).value)" (focus)="open.set(!readonly())" (keydown)="key($event)" (blur)="close()" />
    @if (open() && !readonly()) {
      <div class="list" role="listbox">
        @for (a of shown(); track a.id; let i = $index) {
          <div class="opt" role="option" [class.on]="i === hi()" [attr.aria-selected]="a.id === value()" (mousedown)="pick(a)">
            <div class="row"><span>{{ a.name }}</span><small>{{ a.code }}</small></div>
            @if (a.path) { <span class="path">{{ a.path }}</span> }
          </div>
        } @empty { <div class="muted">لا يوجد حساب مؤهل يطابق البحث</div> }
      </div>
    }
    @if (selected()?.path) { <div class="sel-path">{{ selected().path }}</div> }
  </div>`,
})
export class FxAccountPicker {
  options = input<any[]>([]);
  value = model<number | null>(null);
  readonly = input(false);
  invalid = input(false);
  fieldId = input('');
  open = signal(false);
  q = signal<string | null>(null);
  hi = signal(0);
  selected = computed(() => this.options().find((a) => a.id === this.value()) ?? null);
  text = computed(() => this.q() ?? (this.selected() ? `${this.selected().code} — ${this.selected().name}` : ''));
  shown = computed(() => {
    const q = digits(this.q() ?? '').trim().toLowerCase();
    return q ? this.options().filter((a) => a.code.includes(q) || a.name.toLowerCase().includes(q)) : this.options();
  });
  type(v: string) { this.q.set(v); this.open.set(true); this.hi.set(0); }
  pick(a: any) { this.value.set(a.id); this.q.set(null); this.open.set(false); }
  close() { setTimeout(() => { this.open.set(false); this.q.set(null); }, 150); }
  key(e: KeyboardEvent) {
    const n = this.shown().length;
    if (e.key === 'ArrowDown') { e.preventDefault(); this.open.set(true); this.hi.set(Math.min(this.hi() + 1, n - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.hi.set(Math.max(this.hi() - 1, 0)); }
    else if (e.key === 'Enter' && this.open() && n) { e.preventDefault(); e.stopPropagation(); this.pick(this.shown()[this.hi()]); }
    else if (e.key === 'Escape' && this.open()) { e.stopPropagation(); this.open.set(false); this.q.set(null); }
  }
}

// ---------------------------------------------------------------- list

@Component({
  selector: 'currency-list',
  imports: [Icon, Pager],
  styles: [SHARED + `
    .cards { display: none; flex-direction: column; gap: 8px; }
    .card { border: 1px solid var(--line-soft); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; background: var(--panel); }
    .card .top { display: flex; justify-content: space-between; gap: 8px; align-items: center; }
    .card .acts { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
    tr.hl td { background: var(--ok-soft) !important; }
    .card.hl { border-color: var(--ok); background: var(--ok-soft); }
    .acts-cell { display: flex; gap: 4px; }
    .pager { display: flex; gap: 8px; align-items: center; }
    .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
    @media (max-width: 760px) { .grid-wrap.table { display: none; } .cards { display: flex; } .filters .inp { width: 100%; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">الإعدادات / العملات الأجنبية</div>
      <div class="head">
        <h1>العملات الأجنبية</h1>
        <span class="spacer" style="flex:1"></span>
        @if (can().manage) { <button class="btn primary" (click)="add()"><icon name="plus" />إضافة عملة <span class="k">F2</span></button> }
      </div>
      <div class="banner info"><icon name="coins" />العملة الأساسية للمنشأة: الريال السعودي — <span class="code">SAR</span></div>
      <div class="filters" role="search">
        <label for="cur-q">بحث</label>
        <input id="cur-q" class="inp" style="min-width:240px" placeholder="ابحث باسم العملة أو رمزها" [value]="q()" (input)="search($any($event.target).value)" />
        <label for="cur-st">الحالة</label>
        <select id="cur-st" class="inp" [value]="status()" (change)="setStatus($any($event.target).value)">
          <option value="all">الكل</option><option value="active">نشطة</option><option value="suspended">موقوفة للاستخدام الجديد</option>
        </select>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>

      @if (state() === 'loading') {
        <div class="state" aria-live="polite">جارٍ تحميل العملات…</div>
      } @else if (state() === 'forbidden') {
        <div class="banner bad"><icon name="lock" />لا تملك صلاحية عرض العملات وأسعار الصرف.</div>
      } @else if (state() === 'failed') {
        <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل العملات: {{ error() }}. لم تُعرض القائمة حتى لا توحي بعدم وجود بيانات.
          <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div>
      } @else {
        @if (!can().manage) { <div class="muted">العرض فقط: إضافة العملات والأسعار تحتاج صلاحية إدارة الدليل.</div> }
        <div class="muted" aria-live="polite">عدد النتائج: <span class="num">{{ paging.total() }}</span></div>
        @if (!rows().length) {
          <div class="state">لا توجد نتائج مطابقة للبحث أو الحالة المختارة.<button class="btn sm" (click)="reset()">إعادة تعيين</button></div>
        } @else {
          <div class="grid-wrap table">
            <table class="grid">
              <thead><tr><th>الرمز</th><th>اسم العملة</th><th>العلامة</th><th>سعر الصرف الساري</th><th>تاريخ سريان السعر</th><th>حساب المكاسب</th><th>حساب الخسائر</th><th>الحالة</th><th>الإجراءات</th></tr></thead>
              <tbody>
                @for (r of rows(); track r.code) {
                  <tr [class.hl]="r.code === nav.highlight()">
                    <td><span class="code">{{ r.code }}</span></td>
                    <td>{{ r.name_ar }}</td>
                    <td><span class="code">{{ r.symbol }}</span></td>
                    <td>@if (r.rate) { <span class="eq">1 {{ r.code }} = {{ short(r.rate) }} SAR</span> } @else { <span class="chip bad">لا يوجد سعر ساري</span> }
                        @if (r.scheduled_date) { <span class="chip" title="سعر مجدول">مجدول {{ r.scheduled_date }}</span> }</td>
                    <td class="num">{{ r.base ? '—' : (r.rate_date ?? '—') }}</td>
                    <td>@if (r.base) { <span class="muted">لا ينطبق</span> } @else if (r.gain_account) { <span class="code">{{ r.gain_account.code }}</span> {{ r.gain_account.name }} }</td>
                    <td>@if (r.base) { <span class="muted">لا ينطبق</span> } @else if (r.loss_account) { <span class="code">{{ r.loss_account.code }}</span> {{ r.loss_account.name }} }</td>
                    <td>@if (r.base) { <span class="chip ok">العملة الأساسية</span> } @else { <span class="chip" [class.ok]="r.status === 'active'">{{ label(r.status) }}</span> }
                        @if (r.setup_issue) { <span class="chip bad" title="الحساب المرتبط لم يعد مؤهلاً">خلل في الربط</span> }</td>
                    <td><div class="acts-cell">
                      @if (!r.base) {
                        <button class="btn sm" (click)="open(r)" [attr.aria-label]="'عرض ' + r.code"><icon name="eye" />عرض</button>
                        @if (can().link) { <button class="btn sm" (click)="open(r, 'link')"><icon name="pencil" />تعديل</button> }
                        <button class="btn sm" (click)="open(r, 'rates')"><icon name="history" />سجل الأسعار</button>
                        @if (can().manage) { <button class="btn sm" (click)="toggle(r)">{{ r.status === 'active' ? 'إيقاف' : 'تفعيل' }}</button> }
                      }
                    </div></td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <div class="cards">
            @for (r of rows(); track r.code) {
              <div class="card" [class.hl]="r.code === nav.highlight()">
                <div class="top"><span><span class="code">{{ r.code }}</span> {{ r.name_ar }} <span class="code muted">{{ r.symbol }}</span></span>
                  @if (r.base) { <span class="chip ok">العملة الأساسية</span> } @else { <span class="chip" [class.ok]="r.status === 'active'">{{ label(r.status) }}</span> }</div>
                <div>@if (r.rate) { <span class="eq">1 {{ r.code }} = {{ short(r.rate) }} SAR</span> @if (!r.base) { <span class="muted"> · سريان {{ r.rate_date }}</span> } } @else { <span class="chip bad">لا يوجد سعر ساري</span> }</div>
                @if (!r.base) {
                  <div class="muted">المكاسب: {{ r.gain_account?.code }} {{ r.gain_account?.name }} · الخسائر: {{ r.loss_account?.code }} {{ r.loss_account?.name }}</div>
                  @if (r.setup_issue) { <span class="chip bad">خلل في الربط</span> }
                  <div class="acts">
                    <button class="btn sm" (click)="open(r)"><icon name="eye" />عرض</button>
                    <button class="btn sm" (click)="open(r, 'rates')"><icon name="history" />سجل الأسعار</button>
                    @if (can().manage) { <button class="btn sm" (click)="toggle(r)">{{ r.status === 'active' ? 'إيقاف' : 'تفعيل' }}</button> }
                  </div>
                } @else { <div class="muted">حسابات فروق العملة: لا ينطبق</div> }
              </div>
            }
          </div>
          <pager [paging]="paging" (changed)="load()" />
          @if (onlyBase()) { <div class="muted">لا توجد عملات أجنبية بعد. @if (can().manage) { استخدم «إضافة عملة» لإضافة أول عملة. }</div> }
        }
      }
    </div>
    <div class="actions">
      @if (can().manage) { <button class="btn primary" (click)="add()"><icon name="plus" />إضافة عملة <span class="k">F2</span></button> }
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class CurrencyList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(CurrencyNav);
  q = signal(''); status = signal('all'); paging = new Paging();
  rows = signal<any[]>([]);
  can = signal<{ manage: boolean; link: boolean }>({ manage: false, link: false });
  state = signal<'loading' | 'ready' | 'failed' | 'forbidden'>('loading');
  error = signal('');
  onlyBase = computed(() => this.q() === '' && this.status() === 'all' && this.rows().length === 1 && this.rows()[0].base);
  short = shortRate;
  private t: any;
  constructor() {
    // A currency saved elsewhere comes back highlighted.
    effect(() => { if (this.nav.highlight()) void this.load(); });
  }
  ngOnInit() {
    try {
      const v = JSON.parse(sessionStorage.getItem(`${FILTERS}.${this.api.companyId ?? 0}`) ?? '{}');
      this.q.set(typeof v.q === 'string' ? v.q : ''); this.status.set(['active', 'suspended'].includes(v.status) ? v.status : 'all'); this.paging.page.set(Number.isInteger(v.page) && v.page > 0 ? v.page : 1);
    } catch { /* storage off: start unfiltered */ }
    this.tabs.register(this.tabId(), { F2: () => this.can().manage && this.add(), F5: () => this.load() });
    void this.load();
  }
  label(s: string) { return STATUS[s] ?? s; }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try {
      // page 1 also carries the base currency row on top of the page
      const r = await this.api.get('/currencies', { q: this.q(), status: this.status(), ...this.paging.params() }, { quiet: true });
      this.rows.set(this.paging.take(r)); this.can.set(r.can);
      this.state.set('ready');
    } catch (e) {
      const err = e as ApiError;
      this.error.set(err.message);
      this.state.set(err.status === 403 ? 'forbidden' : 'failed');
    }
    this.keepFilters();
  }
  // The filters outlive a refresh of this browser tab, so coming back finds the same results.
  private keepFilters() {
    try { sessionStorage.setItem(`${FILTERS}.${this.api.companyId ?? 0}`, JSON.stringify({ q: this.q(), status: this.status(), page: this.paging.page() })); } catch { /* storage off */ }
  }
  search(v: string) { this.q.set(v); this.paging.reset(); clearTimeout(this.t); this.t = setTimeout(() => this.load(), 200); }
  setStatus(v: string) { this.status.set(v); this.paging.reset(); void this.load(); }
  reset() { this.q.set(''); this.status.set('all'); this.paging.reset(); void this.load(); }
  add() { this.tabs.go(`${LIST}/new`); }
  open(r: any, section: 'rates' | 'link' | null = null) { this.nav.section.set(section); this.tabs.go(`${LIST}/${r.code}`); }
  async toggle(r: any) {
    const stop = r.status === 'active';
    const ok = await this.ui.confirm(stop ? 'إيقاف للاستخدام الجديد' : 'تفعيل العملة',
      stop ? `لن يمكن اختيار ${r.code} في بطاقة أو معاملة تجارية جديدة. تبقى المستندات والأسعار والقيود والأرصدة السابقة كما هي، وتستمر تسوية الأرصدة القائمة بعملتها.`
           : `سيتحقق النظام من صلاحية حسابي المكاسب والخسائر المرتبطين قبل السماح بعمليات جديدة بـ ${r.code}.`,
      stop ? 'إيقاف للاستخدام الجديد' : 'تفعيل', stop);
    if (!ok) return;
    try {
      await this.api.post(`/currencies/${r.code}/status`, { status: stop ? 'suspended' : 'active', version: r.version });
      this.ui.toast(stop ? 'أُوقفت العملة للاستخدام الجديد' : 'فُعّلت العملة', 'ok');
    } catch { /* the message is already shown */ }
    await this.load();
  }
}

// ---------------------------------------------------------------- add

type Errors = Partial<Record<'code' | 'rate' | 'effective_date' | 'gain_account_id' | 'loss_account_id', string>>;
const ORDER: (keyof Errors)[] = ['code', 'rate', 'effective_date', 'gain_account_id', 'loss_account_id'];
const newRequest = () => requestId();

@Component({
  selector: 'currency-new',
  imports: [Icon, FxAccountPicker],
  styles: [SHARED + `
    .parts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; align-items: start; }
    .parts > .link { grid-column: 1 / -1; }
    .link .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .link .fields > .hint { grid-column: 1 / -1; }
    .fields { grid-template-columns: 1fr; }
    .radio-row { flex-wrap: wrap; gap: 6px 18px; }
    .f { grid-template-columns: 150px 1fr; align-items: start; }
    .f > label { padding-top: 8px; }
    .preview { background: var(--surface-2); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; }
    @media (max-width: 1100px) { .link .fields { grid-template-columns: 1fr; } }
    @media (max-width: 860px) { .parts { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">الإعدادات / العملات الأجنبية / إضافة عملة</div>
      <div class="head"><h1>إضافة عملة</h1></div>
      @if (loadError()) {
        <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()"><icon name="refresh" />إعادة المحاولة</button></div>
      } @else if (ready() && !can().manage) {
        <div class="banner bad"><icon name="lock" />لا تملك صلاحية إضافة العملات. يمكنك العرض فقط.</div>
      } @else if (ready()) {
        @if (failure()) { <div class="banner bad" role="alert"><icon name="alert" />لم تُحفظ العملة: {{ failure() }}. المدخلات باقية ويمكن إعادة المحاولة بأمان.</div> }
        <div class="parts">
          <section class="part" aria-labelledby="p1">
            <h2 id="p1"><icon name="coins" />بيانات العملة</h2>
            <div class="fields">
              <div class="f"><label for="f-code">العملة</label>
                <div class="stack">
                  <div class="picker">
                    <input id="f-code" class="inp" [class.bad]="errors().code" placeholder="ابحث باسم العملة أو رمزها" [value]="pickText()" role="combobox" [attr.aria-expanded]="pickOpen()"
                      [attr.aria-invalid]="errors().code ? 'true' : null" (input)="pickType($any($event.target).value)" (focus)="pickOpen.set(true)" (keydown)="pickKey($event)" (blur)="pickBlur()" />
                    @if (pickOpen()) {
                      <div class="list" role="listbox">
                        @for (x of pickList(); track x.code; let i = $index) {
                          <div role="option" [class.on]="i === pickHi()" (mousedown)="choose(x)"><span>{{ x.name_ar }} <small class="muted">{{ x.name_en }}</small></span><small class="code">{{ x.code }}</small></div>
                        } @empty { <div class="muted">لا توجد عملة مطابقة</div> }
                      </div>
                    }
                  </div>
                  @if (errors().code) { <span class="err" role="alert"><icon name="alert" />{{ errors().code }}
                    @if (existing()) { <button class="btn sm" (click)="openExisting()">فتح العملة الموجودة</button> }</span> }
                </div>
              </div>
              <div class="f"><label>الرمز الدولي</label><input class="inp auto code" readonly tabindex="-1" [value]="cur()?.code ?? '—'" aria-label="الرمز الدولي (تلقائي)" /></div>
              <div class="f"><label>الاسم بالعربية</label><input class="inp auto" readonly tabindex="-1" [value]="cur()?.name_ar ?? '—'" /></div>
              <div class="f"><label>الاسم بالإنجليزية</label><input class="inp auto" readonly tabindex="-1" dir="ltr" [value]="cur()?.name_en ?? '—'" /></div>
              <div class="f"><label>العلامة</label><input class="inp auto" readonly tabindex="-1" [value]="cur()?.symbol ?? '—'" /></div>
              <div class="f"><label>منازل المبالغ</label><input class="inp auto num" readonly tabindex="-1" [value]="cur() ? cur().decimals : '—'" /></div>
              <div class="f"><label>الحالة</label>
                <div class="radio-row" role="radiogroup" aria-label="الحالة">
                  <label><input type="radio" name="cur-status" [checked]="status() === 'active'" (change)="status.set('active'); touch()" />نشطة</label>
                  <label><input type="radio" name="cur-status" [checked]="status() === 'suspended'" (change)="status.set('suspended'); touch()" />موقوفة للاستخدام الجديد</label>
                </div>
              </div>
            </div>
          </section>

          <section class="part" aria-labelledby="p2">
            <h2 id="p2"><icon name="trending-up" />سعر الصرف الأول</h2>
            <div class="hint">أدخل عدد الريالات السعودية المقابل لوحدة واحدة من العملة المختارة</div>
            <div class="fields">
              <div class="f"><label for="f-rate">سعر الصرف</label>
                <div class="stack">
                  <input id="f-rate" class="inp num" inputmode="decimal" autocomplete="off" [class.bad]="errors().rate" [value]="rate()" (input)="rate.set($any($event.target).value); touch(); clear('rate')"
                    [attr.aria-invalid]="errors().rate ? 'true' : null" aria-describedby="rate-hint" />
                  <span id="rate-hint" class="hint">حتى ثماني منازل عشرية.</span>
                  @if (errors().rate) { <span class="err" role="alert"><icon name="alert" />{{ errors().rate }}</span> }
                </div>
              </div>
              <div class="f"><label for="f-date">تاريخ سريان السعر</label>
                <div class="stack">
                  <input id="f-date" type="date" class="inp num" [class.bad]="errors().effective_date" [value]="date()" (input)="date.set($any($event.target).value); touch(); clear('effective_date')"
                    [attr.aria-invalid]="errors().effective_date ? 'true' : null" />
                  @if (errors().effective_date) { <span class="err" role="alert"><icon name="alert" />{{ errors().effective_date }}</span> }
                  @if (future()) { <span class="hint">تاريخ لاحق: يُحفظ سعرًا مجدولًا ولا يُستعمل لمستند يسبقه.</span> }
                </div>
              </div>
              <div class="f"><label>معاينة التحويل</label>
                <div class="preview" aria-live="polite">
                  @if (cur() && parsed().value) {
                    <span class="eq">1 {{ cur().code }} = {{ short(parsed().value) }} SAR</span>
                    <span class="eq">100 {{ cur().code }} = {{ sar(100, parsed().value) }} SAR</span>
                  } @else { <span class="muted">تظهر بعد اختيار العملة وإدخال السعر</span> }
                </div>
              </div>
            </div>
          </section>

          <section class="part link" aria-labelledby="p3">
            <h2 id="p3"><icon name="list-tree" />الربط المحاسبي</h2>
            <div class="fields">
              <div class="f"><label for="f-gain">حساب مكاسب فروق العملة</label>
                <div class="stack">
                  <fx-account-picker fieldId="f-gain" [options]="gainOptions()" [value]="gain()" (valueChange)="gain.set($event); touch(); clear('gain_account_id')" [readonly]="!can().link" [invalid]="!!errors().gain_account_id" />
                  @if (!defaults().gain) { <span class="err">يلزم تحديد حساب مكاسب فروق العملة من شجرة الحسابات</span> }
                  @if (errors().gain_account_id) { <span class="err" role="alert"><icon name="alert" />{{ errors().gain_account_id }}</span> }
                </div>
              </div>
              <div class="f"><label for="f-loss">حساب خسائر فروق العملة</label>
                <div class="stack">
                  <fx-account-picker fieldId="f-loss" [options]="lossOptions()" [value]="loss()" (valueChange)="loss.set($event); touch(); clear('loss_account_id')" [readonly]="!can().link" [invalid]="!!errors().loss_account_id" />
                  @if (!defaults().loss) { <span class="err">يلزم تحديد حساب خسائر فروق العملة من شجرة الحسابات</span> }
                  @if (errors().loss_account_id) { <span class="err" role="alert"><icon name="alert" />{{ errors().loss_account_id }}</span> }
                </div>
              </div>
              @if (!can().link) { <div class="hint">يُستخدم الربط الافتراضي. استبدال الحسابين لمن يملك صلاحية تعديل الربط المحاسبي.</div> }
              <div class="hint">يُستخدم الحسابان لفروق السداد المحققة وفروق التقييم غير المحققة معًا؛ نوع الفرق يظهر في تفاصيل العملية.</div>
            </div>
          </section>
        </div>
      } @else {
        <div class="muted" aria-live="polite">جارٍ التحميل…</div>
      }
    </div>
    <div class="actions">
      @if (ready() && can().manage) {
        <button class="btn primary" [disabled]="saving()" (click)="save(false)"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ' }} <span class="k">F3</span></button>
        <button class="btn" [disabled]="saving()" (click)="save(true)"><icon name="plus" />حفظ وإضافة أخرى</button>
      }
      <span class="spacer"></span>
      <button class="btn" [disabled]="saving()" (click)="cancel()"><icon name="x" />إلغاء <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class CurrencyNew implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(CurrencyNav); host = inject(ElementRef);
  ready = signal(false); loadError = signal(''); failure = signal('');
  catalog = signal<any[]>([]); taken = signal<string[]>([]);
  gainOptions = signal<any[]>([]); lossOptions = signal<any[]>([]);
  defaults = signal<{ gain: any; loss: any }>({ gain: null, loss: null });
  can = signal<{ manage: boolean; link: boolean }>({ manage: false, link: false });
  code = signal(''); status = signal<'active' | 'suspended'>('active'); rate = signal(''); date = signal(today());
  gain = signal<number | null>(null); loss = signal<number | null>(null);
  errors = signal<Errors>({}); existing = signal<string | null>(null);
  saving = signal(false); dirty = signal(false);
  private requestId = newRequest();
  pickQ = signal<string | null>(null); pickOpen = signal(false); pickHi = signal(0);
  cur = computed(() => this.catalog().find((x) => x.code === this.code()) ?? null);
  parsed = computed(() => readRate(this.rate()));
  future = computed(() => /^\d{4}-\d{2}-\d{2}$/.test(this.date()) && this.date() > today());
  pickText = computed(() => this.pickQ() ?? (this.cur() ? `${this.cur().code} — ${this.cur().name_ar}` : ''));
  pickList = computed(() => {
    const q = digits(this.pickQ() ?? '').trim().toLowerCase();
    return this.catalog().filter((x) => !q || x.code.toLowerCase().includes(q) || x.name_ar.includes(q) || x.name_en.toLowerCase().includes(q));
  });
  short = shortRate; sar = sarFor;

  ngOnInit() {
    this.tabs.register(this.tabId(), { F3: () => this.save(false), beforeClose: () => this.leave() });
    void this.prepare();
  }
  async prepare() {
    this.loadError.set('');
    try {
      const [cat, acc, list] = await Promise.all([
        this.api.get('/currencies/catalog', undefined, { quiet: true }),
        this.api.get('/currencies/accounts', undefined, { quiet: true }),
        this.api.get('/currencies', { page: 1 }, { quiet: true }),
      ]);
      this.catalog.set(cat); this.gainOptions.set(acc.gain); this.lossOptions.set(acc.loss);
      this.defaults.set(acc.defaults); this.can.set(acc.can);
      this.taken.set(list.rows.map((r: any) => r.code));
      this.fill();
      this.ready.set(true);
    } catch (e) { this.loadError.set((e as ApiError).status === 403 ? 'لا تملك صلاحية عرض العملات.' : `تعذر تحميل بيانات النموذج: ${(e as Error).message}`); }
  }
  private fill() {
    this.code.set(''); this.status.set('active'); this.rate.set(''); this.date.set(today());
    this.gain.set(this.defaults().gain?.id ?? null); this.loss.set(this.defaults().loss?.id ?? null);
    this.errors.set({}); this.existing.set(null); this.failure.set(''); this.pickQ.set(null);
    this.dirty.set(false); this.requestId = newRequest();
  }
  touch() { this.dirty.set(true); this.requestId = newRequest(); }
  clear(k: keyof Errors) { if (this.errors()[k]) this.errors.update((e) => ({ ...e, [k]: undefined })); }

  pickType(v: string) { this.pickQ.set(v); this.pickOpen.set(true); this.pickHi.set(0); }
  pickBlur() { setTimeout(() => { this.pickOpen.set(false); this.pickQ.set(null); }, 150); }
  pickKey(e: KeyboardEvent) {
    const n = this.pickList().length;
    if (e.key === 'ArrowDown') { e.preventDefault(); this.pickOpen.set(true); this.pickHi.set(Math.min(this.pickHi() + 1, n - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.pickHi.set(Math.max(this.pickHi() - 1, 0)); }
    else if (e.key === 'Enter' && this.pickOpen() && n) { e.preventDefault(); e.stopPropagation(); this.choose(this.pickList()[this.pickHi()]); }
    else if (e.key === 'Escape' && this.pickOpen()) { e.stopPropagation(); this.pickOpen.set(false); this.pickQ.set(null); }
  }
  choose(x: any) {
    this.code.set(x.code); this.pickQ.set(null); this.pickOpen.set(false); this.touch();
    this.existing.set(null);
    if (x.code === BASE) this.errors.update((e) => ({ ...e, code: 'الريال السعودي هو العملة الأساسية وموجود بالفعل' }));
    else if (this.taken().includes(x.code)) { this.existing.set(x.code); this.errors.update((e) => ({ ...e, code: 'هذه العملة موجودة بالفعل' })); }
    else this.clear('code');
  }
  openExisting() { const c = this.existing(); if (c) this.tabs.go(`${LIST}/${c}`); }

  private check(): Errors {
    const e: Errors = {};
    if (!this.cur()) e.code = 'اختر العملة';
    else if (this.code() === BASE) e.code = 'الريال السعودي هو العملة الأساسية وموجود بالفعل';
    else if (this.taken().includes(this.code())) e.code = 'هذه العملة موجودة بالفعل';
    const r = this.parsed();
    if (r.error) e.rate = r.error;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.date())) e.effective_date = 'حدد تاريخ سريان صحيحًا';
    if (!this.gain()) e.gain_account_id = 'حدد حساب مكاسب فروق العملة';
    if (!this.loss()) e.loss_account_id = 'حدد حساب خسائر فروق العملة';
    return e;
  }
  private focusFirst(e: Errors) {
    const first = ORDER.find((k) => e[k]);
    const id = { code: 'f-code', rate: 'f-rate', effective_date: 'f-date', gain_account_id: 'f-gain', loss_account_id: 'f-loss' }[first ?? 'code'];
    setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(`#${id}`)?.focus(), 0);
  }

  async save(another: boolean) {
    if (this.saving()) return;
    this.failure.set('');
    const e = this.check();
    this.errors.set(e);
    if (Object.values(e).some(Boolean)) { this.focusFirst(e); return; }
    this.saving.set(true);
    let done = false;
    try {
      const body = {
        code: this.code(), status: this.status(), rate: this.parsed().value, effective_date: this.date(), request_id: this.requestId,
        // the template's accounts are sent as "default"; a replaced one is sent by identity
        gain_account_id: this.gain() === this.defaults().gain?.id ? undefined : this.gain(),
        loss_account_id: this.loss() === this.defaults().loss?.id ? undefined : this.loss(),
      };
      const r = await this.api.post('/currencies', body, { quiet: true });
      this.ui.toast('تمت إضافة العملة', 'ok');
      this.nav.highlight.set(r.currency.code);
      this.taken.update((t) => [...t, r.currency.code]);
      this.fill();
      done = true;
    } catch (err) {
      const msg = (err as Error).message;
      const field = this.fieldFor(msg);
      if (field) {
        this.errors.update((x) => ({ ...x, [field]: msg }));
        if (/موجودة بالفعل/.test(msg)) this.existing.set(this.code());
        this.focusFirst({ [field]: msg });
      } else this.failure.set(msg);
    } finally { this.saving.set(false); }
    if (!done) return;
    if (another) setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>('#f-code')?.focus(), 0);
    else { await this.tabs.close(this.tabId()); this.backToList(); }
  }
  private fieldFor(msg: string): keyof Errors | null {
    if (/اختر العملة|موجودة بالفعل|العملة الأساسية/.test(msg)) return 'code';
    if (/سعر صرف|منازل عشرية/.test(msg)) return 'rate';
    if (/تاريخ سريان/.test(msg)) return 'effective_date';
    if (/مكاسب/.test(msg)) return 'gain_account_id';
    if (/خسائر/.test(msg)) return 'loss_account_id';
    if (/غير متاح لهذا الربط/.test(msg)) return 'gain_account_id';
    return null;
  }
  private backToList() {
    const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST);
    this.tabs.go(list ? list.url : LIST);
  }
  async leave() { return this.saving() ? false : !this.dirty() || this.ui.confirm('مغادرة', 'توجد بيانات غير محفوظة. المغادرة دون حفظ؟', 'مغادرة', true); }
  async cancel() { if (await this.leave()) { this.dirty.set(false); this.backToList(); this.tabs.close(this.tabId()); } }
}

// ---------------------------------------------------------------- card

@Component({
  selector: 'currency-card',
  imports: [Icon, FxAccountPicker],
  styles: [SHARED + `
    .top { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; align-items: start; }
    .infobox { min-width: 0; }
    .form { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; align-items: start; background: var(--surface-2); border-radius: 10px; padding: 12px; }
    .form .stack > label { color: var(--ink-2); font-size: 13px; }
    .form .act { display: flex; gap: 8px; align-items: end; }
    .big { font-size: 18px; font-weight: 700; }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">الإعدادات / العملات الأجنبية / <span class="code">{{ code() }}</span></div>
      @if (failed()) {
        <div class="banner bad" role="alert"><icon name="alert" />{{ failed() }} <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div>
      } @else if (!d()) {
        <div class="muted" aria-live="polite">جارٍ التحميل…</div>
      } @else {
        <div class="head">
          <h1><span class="code">{{ d().currency.code }}</span> — {{ d().currency.name_ar }}</h1>
          @if (d().currency.base) { <span class="chip ok">العملة الأساسية</span> } @else { <span class="chip" [class.ok]="d().currency.status === 'active'">{{ label(d().currency.status) }}</span> }
        </div>
        @if (stale()) { <div class="banner warn" role="alert"><icon name="alert" />{{ stale() }} <button class="btn sm" (click)="load()"><icon name="refresh" />تحديث البيانات</button></div> }
        @if (d().currency.base) {
          <div class="banner info"><icon name="coins" />الريال السعودي هو العملة الأساسية للمنشأة، وسعره مقابل نفسه 1. لا يتغير دوره ولا يوقف ولا يحذف من هذه الشاشة، ولا تنطبق عليه حسابات فروق العملة.</div>
        } @else {
          @if (d().currency.status === 'suspended') { <div class="banner warn"><icon name="lock" />موقوفة للاستخدام الجديد: لا تُختار في بطاقة أو معاملة تجارية جديدة. المستندات والأسعار والأرصدة السابقة باقية، وتستمر تسوية القائم منها.</div> }
          @if (!d().link_ok.gain || !d().link_ok.loss) { <div class="banner bad"><icon name="alert" />خلل في الإعداد: الحساب المحدد غير متاح لهذا الربط؛ حدّث الاختيار من شجرة الحسابات. الإجراء المالي الذي يحتاجه يبقى ممنوعًا حتى التصحيح.</div> }
          <div class="top">
            <div class="infobox">
              <span>الرمز الدولي</span><span class="code">{{ d().currency.code }}</span>
              <span>الاسم بالعربية</span><span>{{ d().currency.name_ar }}</span>
              <span>الاسم بالإنجليزية</span><span dir="ltr">{{ d().currency.name_en }}</span>
              <span>العلامة</span><span class="code">{{ d().currency.symbol }}</span>
              <span>منازل المبالغ</span><span>{{ d().currency.decimals }}</span>
              <span>الحالة</span><span>{{ label(d().currency.status) }}</span>
            </div>
            <div class="infobox">
              <span>السعر الساري</span><span>@if (d().current) { <span class="eq big">1 {{ d().currency.code }} = {{ d().current.rate }} SAR</span> } @else { <span class="chip bad">لا يوجد سعر ساري</span> }</span>
              <span>تاريخ سريان السعر</span><span class="num">{{ d().current?.effective_date ?? '—' }}</span>
              <span>وقت تسجيله</span><span class="num">{{ when(d().current?.created_at) || '—' }}</span>
              <span>سعر مجدول</span><span>@if (d().scheduled) { <span class="eq">{{ d().scheduled.rate }}</span> من {{ d().scheduled.effective_date }} } @else { — }</span>
            </div>
            <div class="infobox">
              <span>المستندات</span><span>{{ d().usage.documents }}</span>
              <span>المسودات</span><span>{{ d().usage.drafts }}</span>
              <span>أرصدة مفتوحة</span><span>{{ d().usage.open_balances }}</span>
              <span>التسويات</span><span>{{ d().usage.settlements }}</span>
              <span>مراكز نقدية</span><span>{{ d().usage.cash_positions }}</span>
            </div>
          </div>

          <section class="part" id="link" aria-labelledby="h-link">
            <h2 id="h-link"><icon name="list-tree" />الربط المحاسبي</h2>
            <div class="infobox">
              <span>حساب مكاسب فروق العملة</span><span>@if (d().link) { <span class="code">{{ d().link.gain_account.code }}</span> {{ d().link.gain_account.name }} }</span>
              <span>حساب خسائر فروق العملة</span><span>@if (d().link) { <span class="code">{{ d().link.loss_account.code }}</span> {{ d().link.loss_account.name }} }</span>
            </div>
            @if (d().can.link) {
              @if (!linkOpen()) { <div><button class="btn sm" (click)="startLink()"><icon name="pencil" />تغيير الربط</button></div> }
              @else {
                <div class="form">
                  <div class="stack"><label for="l-gain">حساب المكاسب</label><fx-account-picker fieldId="l-gain" [options]="gainOptions()" [value]="lGain()" (valueChange)="lGain.set($event)" /></div>
                  <div class="stack"><label for="l-loss">حساب الخسائر</label><fx-account-picker fieldId="l-loss" [options]="lossOptions()" [value]="lLoss()" (valueChange)="lLoss.set($event)" /></div>
                  <div class="stack"><label for="l-from">تاريخ النفاذ</label><input id="l-from" type="date" class="inp num" [value]="lFrom()" (input)="lFrom.set($any($event.target).value)" /></div>
                  <div class="stack"><label for="l-reason">سبب تغيير الربط المحاسبي</label><input id="l-reason" class="inp" [value]="lReason()" (input)="lReason.set($any($event.target).value)" /></div>
                  <div class="hint" style="grid-column:1/-1">يسري الربط الجديد على العمليات المالية الجديدة من تاريخ نفاذه، ولا يعيد كتابة حسابات قيود سابقة.</div>
                  @if (linkErr()) { <span class="err" role="alert" style="grid-column:1/-1"><icon name="alert" />{{ linkErr() }}</span> }
                  <div class="act"><button class="btn primary sm" [disabled]="busy()" (click)="saveLink()"><icon name="save" />حفظ الربط</button><button class="btn sm" (click)="linkOpen.set(false)">إلغاء</button></div>
                </div>
              }
            }
            @if (d().links.length > 1 || d().links[0]?.effective_from) {
              <div class="grid-wrap"><table class="grid">
                <thead><tr><th>من تاريخ</th><th>المكاسب</th><th>الخسائر</th><th>السبب</th><th>المستخدم</th><th>وقت التسجيل</th></tr></thead>
                <tbody>@for (k of d().links; track k.id) {
                  <tr><td class="num">{{ k.effective_from ?? 'من البداية' }}</td><td><span class="code">{{ k.gain_account.code }}</span> {{ k.gain_account.name }}</td>
                    <td><span class="code">{{ k.loss_account.code }}</span> {{ k.loss_account.name }}</td><td>{{ k.reason ?? '—' }}</td><td>{{ k.created_by }}</td><td class="num">{{ when(k.created_at) }}</td></tr>
                }</tbody>
              </table></div>
            }
          </section>

          <section class="part" id="rates" aria-labelledby="h-rates">
            <h2 id="h-rates"><icon name="history" />سجل الأسعار</h2>
            @if (d().can.manage) {
              <div class="form">
                <div class="stack"><label for="r-rate">سعر الصرف</label>
                  <input id="r-rate" class="inp num" inputmode="decimal" autocomplete="off" [class.bad]="rateErr()" [value]="rRate()" (input)="rRate.set($any($event.target).value); rateErr.set('')" />
                  <span class="hint">أدخل عدد الريالات السعودية المقابل لوحدة واحدة من {{ d().currency.code }}</span></div>
                <div class="stack"><label for="r-date">تاريخ السريان</label><input id="r-date" type="date" class="inp num" [value]="rDate()" (input)="rDate.set($any($event.target).value); rateErr.set('')" />
                  @if (sameDay()) { <span class="hint">لهذا التاريخ سعر مسجل؛ الحفظ ينشئ نسخة تصحيح ويبقي السابقة في السجل.</span> }</div>
                <div class="stack"><label>معاينة</label>
                  @if (rParsed().value) { <span class="eq">1 {{ d().currency.code }} = {{ short(rParsed().value) }} SAR</span><span class="eq">100 {{ d().currency.code }} = {{ sar(100, rParsed().value) }} SAR</span> } @else { <span class="muted">—</span> }</div>
                <div class="act"><button class="btn primary sm" [disabled]="busy()" (click)="saveRate()"><icon name="plus" />{{ busy() ? 'جارٍ الحفظ…' : 'إضافة سعر' }}</button></div>
                @if (rateErr()) { <span class="err" role="alert" style="grid-column:1/-1"><icon name="alert" />{{ rateErr() }}</span> }
              </div>
            }
            <div class="grid-wrap"><table class="grid">
              <thead><tr><th>تاريخ السريان</th><th>السعر</th><th>وقت التسجيل</th><th>المستخدم</th><th>حالة النسخة</th></tr></thead>
              <tbody>@for (r of d().rates; track r.id) {
                <tr><td class="num">{{ r.effective_date }}</td><td><span class="eq">1 {{ d().currency.code }} = {{ r.rate }} SAR</span></td><td class="num">{{ when(r.created_at) }}</td><td>{{ r.created_by }}</td>
                  <td>@if (r.current_version) { <span class="chip ok">معتمدة{{ r.corrected ? ' (تصحيح)' : '' }}</span> } @else { <span class="chip">نسخة سابقة</span> }
                      @if (r.effective_date > todayStr) { <span class="chip">مجدول</span> }</td></tr>
              } @empty { <tr><td colspan="5" class="muted">لا توجد أسعار</td></tr> }</tbody>
            </table></div>
          </section>
        }
      }
    </div>
    <div class="actions">
      <button class="btn" (click)="back()"><icon name="chevron-right" />رجوع إلى القائمة</button>
      @if (d() && !d().currency.base && d().can.manage) {
        <button class="btn" [class.danger]="d().currency.status === 'active'" [disabled]="busy()" (click)="toggle()">{{ d().currency.status === 'active' ? 'إيقاف للاستخدام الجديد' : 'تفعيل' }}</button>
      }
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class CurrencyCard implements OnInit {
  tabId = input.required<number>();
  code = input.required<string>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(CurrencyNav); host = inject(ElementRef);
  d = signal<any>(null); failed = signal(''); stale = signal(''); busy = signal(false);
  gainOptions = signal<any[]>([]); lossOptions = signal<any[]>([]);
  rRate = signal(''); rDate = signal(today()); rateErr = signal('');
  linkOpen = signal(false); lGain = signal<number | null>(null); lLoss = signal<number | null>(null); lFrom = signal(today()); lReason = signal(''); linkErr = signal('');
  rParsed = computed(() => readRate(this.rRate()));
  sameDay = computed(() => !!this.d()?.rates?.some((r: any) => r.effective_date === this.rDate()));
  todayStr = today();
  short = shortRate; sar = sarFor;
  ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.load() });
    void this.load().then(() => {
      const s = this.nav.section(); this.nav.section.set(null);
      if (s === 'link' && this.d()?.can?.link) void this.startLink();
      if (s) setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector(`#${s}`)?.scrollIntoView({ block: 'start' }), 0);
    });
  }
  label(s: string) { return STATUS[s] ?? s; }
  when = stamp;
  async load() {
    this.failed.set('');
    try {
      const r = await this.api.get(`/currencies/${encodeURIComponent(this.code())}`, undefined, { quiet: true });
      this.d.set(r); this.stale.set('');
      this.tabs.setTitle(this.tabId(), `${r.currency.code} — ${r.currency.name_ar}`);
    } catch (e) {
      const err = e as ApiError;
      this.failed.set(err.status === 404 ? 'العملة غير موجودة في هذه المنشأة.' : err.status === 403 ? 'لا تملك صلاحية عرض العملات.' : `تعذر التحميل: ${err.message}`);
    }
  }
  private async attempt(fn: () => Promise<any>, onError: (m: string) => void) {
    if (this.busy()) return false;
    this.busy.set(true);
    try { this.d.set(await fn()); this.stale.set(''); return true; }
    catch (e) {
      const err = e as ApiError;
      if (err.status === 409) this.stale.set(err.message); else onError(err.message);
      return false;
    } finally { this.busy.set(false); }
  }
  async saveRate() {
    const r = this.rParsed();
    if (r.error) { this.rateErr.set(r.error); setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>('#r-rate')?.focus(), 0); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.rDate())) { this.rateErr.set('حدد تاريخ سريان صحيحًا'); return; }
    const ok = await this.attempt(() => this.api.post(`/currencies/${this.d().currency.code}/rates`, { rate: r.value, effective_date: this.rDate(), version: this.d().currency.version }, { quiet: true }),
      (m) => this.rateErr.set(m));
    if (ok) { this.ui.toast(this.d().corrected ? 'سُجلت نسخة تصحيح للسعر' : 'أضيف السعر', 'ok'); this.rRate.set(''); }
  }
  async startLink() {
    if (!this.gainOptions().length) {
      const acc = await this.api.get('/currencies/accounts');
      this.gainOptions.set(acc.gain); this.lossOptions.set(acc.loss);
    }
    this.lGain.set(this.d().link?.gain_account.id ?? null); this.lLoss.set(this.d().link?.loss_account.id ?? null);
    this.lFrom.set(today()); this.lReason.set(''); this.linkErr.set(''); this.linkOpen.set(true);
  }
  async saveLink() {
    if (!this.lGain()) { this.linkErr.set('حدد حساب مكاسب فروق العملة'); return; }
    if (!this.lLoss()) { this.linkErr.set('حدد حساب خسائر فروق العملة'); return; }
    if (!this.lReason().trim()) { this.linkErr.set('اذكر سبب تغيير الربط المحاسبي'); (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>('#l-reason')?.focus(); return; }
    const ok = await this.attempt(() => this.api.post(`/currencies/${this.d().currency.code}/link`, {
      gain_account_id: this.lGain(), loss_account_id: this.lLoss(), effective_from: this.lFrom(), reason: this.lReason(), version: this.d().currency.version }, { quiet: true }),
      (m) => this.linkErr.set(m));
    if (ok) { this.ui.toast('حُفظ الربط المحاسبي', 'ok'); this.linkOpen.set(false); }
  }
  async toggle() {
    const c = this.d().currency;
    const stop = c.status === 'active';
    const u = this.d().usage;
    const ok = await this.ui.confirm(stop ? 'إيقاف للاستخدام الجديد' : 'تفعيل العملة',
      stop ? `لن يمكن اختيار ${c.code} في بطاقة أو معاملة تجارية جديدة. تبقى المستندات (${u.documents}) والأرصدة المفتوحة (${u.open_balances}) والأسعار والقيود كما هي، وتستمر تسوية الأرصدة القائمة بعملتها دون تحويل تلقائي إلى الريال.`
           : `سيتحقق النظام من صلاحية حسابي المكاسب والخسائر المرتبطين قبل السماح بعمليات جديدة بـ ${c.code}.`,
      stop ? 'إيقاف للاستخدام الجديد' : 'تفعيل', stop);
    if (!ok) return;
    const done = await this.attempt(() => this.api.post(`/currencies/${c.code}/status`, { status: stop ? 'suspended' : 'active', version: c.version }, { quiet: true }),
      (m) => this.ui.toast(m, 'bad'));
    if (done) this.ui.toast(stop ? 'أُوقفت العملة للاستخدام الجديد' : 'فُعّلت العملة', 'ok');
  }
  back() {
    this.nav.highlight.set(this.d()?.currency?.code ?? null);
    const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST);
    this.tabs.go(list ? list.url : LIST);
  }
}
