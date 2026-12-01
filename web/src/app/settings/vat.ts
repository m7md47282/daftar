import { Component, ElementRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { FxAccountPicker } from './currencies';
import { Pager, Paging } from '../core/pager';

// Settings → taxes and withholding → VAT settings: the list (/settings/tax), a new definition (/settings/tax/new),
// one definition with its versions (/settings/tax/<id>), the import approval reference (/settings/tax/authorization)
// and the unpaid-import disclosure draft (/accounting/tax-returns/import-disclosure). Nothing here posts.

const LIST = '/settings/tax';
const CRUMBS = 'الإعدادات / الضرائب والاستقطاع / إعدادات ضريبة القيمة المضافة';
export const MECHANISM: Record<string, string> = {
  domestic: 'محلي', import_paid: 'ضريبة مدفوعة عند الاستيراد', reverse_charge: 'احتساب عكسي لخدمات مستوردة', import_return: 'استيراد غير مسدد — إفصاح في الإقرار',
};
export const CATEGORY: Record<string, string> = { S: 'S — أساسية', Z: 'Z — صفرية', E: 'E — معفاة', O: 'O — خارج النطاق' };
const dmy = (d: string | null | undefined) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d ?? '—');
const sar = (h: string | null | undefined) => {
  if (h == null || !/^\d+$/.test(h)) return '—';
  const n = BigInt(h);
  return `${(n / 100n).toLocaleString('en-US')}.${String(n % 100n).padStart(2, '0')}`;
};
const usage = (v: any) => [v?.for_purchase ? 'شراء' : '', v?.for_sale ? 'بيع' : ''].filter(Boolean).join(' و') || '—';

const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); font-size: 12.5px; }
  .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
  .cards2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 10px; }
  .box { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; background: var(--surface-2); }
  .box h3 { margin: 0; font-size: 14px; }
`;

// ---------------------------------------------------------------- list

@Component({
  selector: 'vat-list',
  imports: [Icon, Pager],
  styles: [SHARED + `.kpis { display: flex; gap: 8px; flex-wrap: wrap; } .acts { display: flex; gap: 4px; }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }}</div>
      <div class="head">
        <h1>إعدادات ضريبة القيمة المضافة</h1>
        <span style="flex:1"></span>
        @if (data()?.can?.manage) { <button class="btn primary" (click)="tabs.go('/settings/tax/new')"><icon name="plus" />إضافة ضريبة</button> }
        <button class="btn" (click)="tabs.go('/settings/tax/authorization')"><icon name="shield" />مرجع موافقة الاستيراد</button>
        <button class="btn" (click)="tabs.go('/accounting/tax-returns/import-disclosure')"><icon name="file-text" />مسودة إفصاح واردات غير مسددة</button>
      </div>
      <div class="muted">المنشأة مسجلة في ضريبة القيمة المضافة. ضريبة الاستقطاع والزكاة وضريبة الدخل دورات مستقلة غير مشمولة هنا.</div>
      @if (state() === 'ready') {
        <div class="kpis">
          <span class="chip">التعريفات: <b class="ltr">{{ data().stats.definitions }}</b></span>
          <span class="chip">المفعّل: <b class="ltr">{{ data().stats.active }}</b></span>
          <span class="chip">حساب المدخلات: <span class="ltr">{{ data().defaults.input?.code ?? '—' }}</span> {{ data().defaults.input?.name }}</span>
          <span class="chip">حساب المخرجات: <span class="ltr">{{ data().defaults.output?.code ?? '—' }}</span> {{ data().defaults.output?.name }}</span>
        </div>
        <div class="cards2">
          <div class="box"><h3>ضريبة مدفوعة عند الاستيراد</h3>
            <span class="hint">تُسدد ضريبة البيان للجمارك من بنك المنشأة أو صندوقها فعليًا. الجزء المؤهل إلى حساب المدخلات وغير المؤهل إلى التكلفة، ولا تدخل رصيد المورد.</span></div>
          <div class="box"><h3>استيراد غير مسدد — إفصاح في الإقرار</h3>
            <span class="hint">فاتورة البضاعة تثبت البضاعة والمورد فقط، وتُحفظ ضريبة البيان في لقطة إفصاح مستقلة. لا ينشئ تجهيز الإفصاح قيدًا ضريبيًا من فاتورة الشراء؛ إثبات الإقرار وتسويته دورة مستقلة لم تُنفذ بعد.</span>
            <span class="hint">موافقة سارية اليوم: <b>{{ data().authorization.valid ? 'نعم' : 'لا توجد' }}</b></span>
            <div><button class="btn sm" (click)="tabs.go('/accounting/tax-returns/import-disclosure')">فتح مسودة الإفصاح</button></div></div>
        </div>
      }
      <div class="filters" role="search">
        <input class="inp" aria-label="الاسم أو الرمز" placeholder="الاسم أو الرمز" [value]="f().q" (input)="set('q', val($event))" (keydown.enter)="apply()" />
        <select class="inp" aria-label="نوع المعالجة" [value]="f().mechanism" (change)="set('mechanism', val($event))"><option value="">كل المعالجات</option>
          @for (m of mechanisms; track m[0]) { <option [value]="m[0]">{{ m[1] }}</option> }</select>
        <select class="inp" aria-label="التصنيف" [value]="f().category" (change)="set('category', val($event))"><option value="">كل التصنيفات</option>
          @for (k of categories; track k[0]) { <option [value]="k[0]">{{ k[1] }}</option> }</select>
        <select class="inp" aria-label="الاستخدام" [value]="f().usage" (change)="set('usage', val($event))"><option value="">كل الاستخدامات</option><option value="purchase">شراء</option><option value="sale">بيع</option></select>
        <select class="inp" aria-label="الحالة" [value]="f().status" (change)="set('status', val($event))"><option value="">كل الحالات</option><option value="active">نشطة</option><option value="stopped">موقوفة</option></select>
        <label for="vat-on">النسخة السارية بتاريخ</label><input id="vat-on" type="date" class="inp ltr" [value]="f().on" (change)="set('on', val($event))" />
        <button class="btn sm primary" (click)="apply()"><icon name="search" />بحث</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>
      @if (state() === 'loading') { <div class="state" aria-live="polite">جارٍ التحميل…</div> }
      @else if (state() === 'forbidden') { <div class="banner bad"><icon name="lock" />لا تملك صلاحية عرض إعدادات الضريبة.</div> }
      @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل التعريفات: {{ error() }}. <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
      @else if (!data().stats.definitions) {
        <div class="state">لا توجد تعريفات ضريبية لهذه المنشأة بعد.
          @if (data().can.manage) { <button class="btn primary" (click)="seed()"><icon name="plus" />إضافة التعريفات المعتمدة (7 تعريفات)</button>
            <span class="hint">تُضاف مرة واحدة بحسابي {{ data().defaults.input?.code ?? '؟' }} و{{ data().defaults.output?.code ?? '؟' }}، دون تعديل أي بيانات قائمة.</span> }
        </div>
      } @else if (!data().rows.length) { <div class="state">لا توجد نتائج مطابقة. <button class="btn sm" (click)="reset()">إعادة تعيين</button></div> }
      @else {
        <div class="muted">عدد النتائج: <span class="ltr">{{ data().total }}</span> · النسخ السارية بتاريخ <span class="ltr">{{ dmy(data().on) }}</span></div>
        <div class="grid-wrap" style="overflow-x:auto">
          <table class="grid">
            <thead><tr><th>الاسم والرمز</th><th>الآلية</th><th>التصنيف</th><th class="n">النسبة</th><th>السريان والنسخ</th><th>حسابا المدخلات والمخرجات</th><th>الاستخدام</th><th>الحالة</th><th>الإجراءات</th></tr></thead>
            <tbody>
              @for (r of data().rows; track r.id) {
                <tr>
                  <td>@if (r.current) { {{ r.current.name_ar }}<div class="muted" dir="ltr">{{ r.current.name_en ?? '' }}</div> } @else { <span class="chip bad">لا نسخة سارية بهذا التاريخ</span> }<div class="ltr muted">{{ r.code }}</div></td>
                  <td>{{ mech(r.mechanism) }}</td>
                  <td class="ltr">{{ r.category }}</td>
                  <td class="n">{{ r.current ? r.current.rate + '%' : '—' }}</td>
                  <td><span class="ltr">{{ dmy(r.current?.effective_from) }}</span> · {{ r.versions }} نسخة @if (r.next_from) { <div class="chip">نسخة مستقبلية {{ dmy(r.next_from) }}</div> }</td>
                  <td>@if (r.current) { <span class="ltr">{{ r.current.input_account?.code }}</span> / <span class="ltr">{{ r.current.output_account?.code }}</span> }</td>
                  <td>{{ use(r.current) }}</td>
                  <td>@if (r.mechanism === 'import_return' && r.active) { <span class="chip ok">مفعّلة للتجهيز</span> } @else { <span class="chip" [class.ok]="r.active">{{ r.active ? 'نشطة' : 'موقوفة' }}</span> }</td>
                  <td><div class="acts">
                    <button class="btn sm" (click)="tabs.go('/settings/tax/' + r.id)">عرض</button>
                    @if (data().can.manage) { <button class="btn sm" (click)="tabs.go('/settings/tax/' + r.id + '?mode=version')">نسخة جديدة</button> }
                    <button class="btn sm" (click)="tabs.go('/settings/tax/' + r.id + '?mode=history')">سجل النسخ</button>
                    @if (data().can.manage) {
                      @if (r.mechanism === 'import_return' && !r.active) { <button class="btn sm" (click)="toggle(r)">تفعيل تجهيز الإفصاح</button> }
                      @else { <button class="btn sm" (click)="toggle(r)">{{ r.active ? 'إيقاف' : 'تفعيل' }}</button> }
                    }
                  </div></td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <pager [paging]="paging" (changed)="load()" />
      }
    </div>
    <div class="actions">
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class VatList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  crumbs = CRUMBS; dmy = dmy;
  mechanisms = Object.entries(MECHANISM); categories = Object.entries(CATEGORY);
  f = signal({ q: '', mechanism: '', category: '', usage: '', status: '', on: today() });
  paging = new Paging(); data = signal<any>(null); state = signal<'loading' | 'ready' | 'failed' | 'forbidden'>('loading'); error = signal('');
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load() }); void this.load(); }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  mech(m: string) { return MECHANISM[m] ?? m; }
  use(v: any) { return usage(v); }
  set(k: string, v: string) { this.f.update((x) => ({ ...x, [k]: v })); }
  apply() { this.paging.reset(); void this.load(); }
  reset() { this.f.set({ q: '', mechanism: '', category: '', usage: '', status: '', on: today() }); this.apply(); }
  async load() {
    if (!this.data()) this.state.set('loading');
    try {
      const r = await this.api.get('/tax', { ...this.f(), ...this.paging.params() }, { quiet: true });
      this.data.set({ ...r, rows: this.paging.take(r) }); this.state.set('ready');
    }
    catch (e) { const x = e as ApiError; this.error.set(x.message); this.state.set(x.status === 403 ? 'forbidden' : 'failed'); }
  }
  async seed() {
    if (!(await this.ui.confirm('إضافة التعريفات المعتمدة', 'تُضاف سبعة تعريفات: المحلية والصفرية والمعفاة وخارج النطاق والاستيراد المدفوع والاحتساب العكسي والاستيراد غير المسدد. لا تُنشأ قيود ولا تُعدل مستندات.', 'إضافة'))) return;
    try { await this.api.post('/tax/seed', {}); this.ui.toast('أضيفت التعريفات المعتمدة', 'ok'); } catch { /* shown */ }
    await this.load();
  }
  async toggle(r: any) {
    const on = !r.active;
    const text = on
      ? (r.mechanism === 'import_return' ? 'يفعّل تجهيز الإفصاح فقط؛ لا يسجل موافقة ولا سدادًا ولا ينشئ قيدًا، ولا يغير الأسماء أو النسخ.' : 'يعاد السماح باستخدام التعريف في المستندات الجديدة.')
      : 'يمنع الاستخدام الجديد، وتبقى النسخ والمستندات السابقة كما هي.';
    if (!(await this.ui.confirm(on ? 'تفعيل' : 'إيقاف', text, on ? 'تفعيل' : 'إيقاف', !on))) return;
    try { await this.api.post(`/tax/${r.id}/status`, { active: on, version: r.version }); this.ui.toast(on ? 'فُعّل التعريف' : 'أوقف التعريف', 'ok'); } catch { /* shown */ }
    await this.load();
  }
}

// ---------------------------------------------------------------- one definition: add, view, new version, history

type Form = { code: string; category: string; mechanism: string; name_ar: string; name_en: string; rate: string; effective_from: string;
  active: boolean; for_purchase: boolean; for_sale: boolean; reason_required: boolean; input_account_id: number | null; output_account_id: number | null };
const FIELD_ID: Record<string, string> = { input_account_id: 't-input', output_account_id: 't-output', name_ar: 't-name', name_en: 't-name-en', code: 't-code',
  rate: 't-rate', effective_from: 't-from', mechanism: 't-mech', category: 't-cat', usage: 't-usage' };

@Component({
  selector: 'tax-card',
  imports: [Icon, FxAccountPicker],
  styles: [SHARED + `
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 16px; align-items: start; }
    .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .f { grid-template-columns: 150px minmax(0, 1fr); align-items: start; } .f > label { padding-top: 8px; }
    .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
    .side .row { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
    @media (max-width: 1000px) { .layout { grid-template-columns: 1fr; } }
    @media (max-width: 860px) { .fields { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }} / {{ !id() ? 'إضافة ضريبة' : mode() === 'version' ? 'نسخة سريان' : (d()?.definition?.code ?? '') }}</div>
      @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
      @else if (!ready()) { <div class="muted" aria-live="polite">جارٍ التحميل…</div> }
      @else {
        <div class="head"><h1>{{ !id() ? 'إضافة ضريبة' : mode() === 'version' ? 'نسخة سريان جديدة — ' + d().definition.code : d().definition.code }}</h1>
          @if (id()) { <span class="chip" [class.ok]="d().definition.active">{{ d().definition.active ? (d().definition.mechanism === 'import_return' ? 'مفعّلة للتجهيز' : 'نشطة') : 'موقوفة' }}</span> }</div>
        @if (stale()) { <div class="banner warn" role="alert"><icon name="alert" />تغيرت إعدادات الضريبة من جلسة أخرى؛ قيمك باقية. <button class="btn sm" (click)="refreshKeep()">تحديث البيانات مع إبقاء قيمي</button></div> }
        @if (failure()) { <div class="banner bad" role="alert"><icon name="alert" />لم يُحفظ: {{ failure() }}. المدخلات باقية.</div> }
        @if (mode() === 'view') {
          <div class="layout">
            <div class="stack">
              @if (d().current; as v) {
                <div class="box">
                  <div>حساب المدخلات: <span class="ltr">{{ v.input_account.code }}</span> {{ v.input_account.name }} · حساب المخرجات: <span class="ltr">{{ v.output_account.code }}</span> {{ v.output_account.name }}</div>
                  <div>{{ v.name_ar }} @if (v.name_en) { · <span dir="ltr">{{ v.name_en }}</span> }</div>
                  <div><span class="ltr">{{ d().definition.code }}</span> · {{ v.rate }}% · تسري من <span class="ltr">{{ dmy(v.effective_from) }}</span></div>
                  <div>{{ cat(d().definition.category) }} · {{ mech(d().definition.mechanism) }} · {{ use(v) }} · السبب في المستند: {{ v.reason_required ? 'مطلوب' : 'غير مطلوب' }}</div>
                </div>
              } @else { <div class="banner warn">لا توجد نسخة سارية اليوم؛ النسخ أدناه مستقبلية.</div> }
              <h3 style="margin:8px 0 0">سجل النسخ</h3>
              <div class="grid-wrap" style="overflow-x:auto"><table class="grid">
                <thead><tr><th>النسخة</th><th>بداية السريان</th><th class="n">النسبة</th><th>الاسم</th><th>المدخلات / المخرجات</th><th>الاستخدام</th><th>السبب</th><th>وقت الحفظ</th><th>المنفذ</th></tr></thead>
                <tbody>@for (v of d().versions; track v.id) {
                  <tr><td class="ltr">{{ v.id }}</td><td class="ltr">{{ dmy(v.effective_from) }} @if (v.effective_from > todayStr) { <span class="chip">مستقبلية</span> }</td><td class="n">{{ v.rate }}%</td><td>{{ v.name_ar }}</td>
                    <td class="ltr">{{ v.input_account.code }} / {{ v.output_account.code }}</td><td>{{ use(v) }}</td><td>{{ v.reason_required ? 'مطلوب' : '—' }}</td><td class="ltr">{{ when(v.created_at) }}</td><td>{{ v.created_by }}</td></tr>
                }</tbody></table></div>
            </div>
            <aside class="box side">
              <b>ملخص</b>
              <div class="row"><span>الرمز</span><span class="ltr">{{ d().definition.code }}</span></div>
              <div class="row"><span>التصنيف</span><span>{{ d().definition.category }}</span></div>
              <div class="row"><span>الآلية</span><span>{{ mech(d().definition.mechanism) }}</span></div>
              <div class="row"><span>عدد النسخ</span><span class="ltr">{{ d().versions.length }}</span></div>
              <span class="hint">الرمز والتصنيف والآلية ثابتة؛ لغيرها أنشئ تعريفًا مستقلًا. أي تعديل آخر نسخة جديدة لا تعيد كتابة السابقة.</span>
            </aside>
          </div>
        } @else {
          <fieldset [disabled]="saving()" style="border:0;padding:0;margin:0;min-width:0">
          <div class="layout">
            <div class="fields">
              <div class="f"><label for="t-input">حساب ضريبة المدخلات</label><div class="stack"><fx-account-picker fieldId="t-input" [options]="accounts().input" [value]="f().input_account_id" (valueChange)="upd('input_account_id', $event)" [invalid]="!!err('input_account_id')" />@if (err('input_account_id')) { <span class="err">{{ err('input_account_id') }}</span> }</div></div>
              <div class="f"><label for="t-output">حساب ضريبة المخرجات</label><div class="stack"><fx-account-picker fieldId="t-output" [options]="accounts().output" [value]="f().output_account_id" (valueChange)="upd('output_account_id', $event)" [invalid]="!!err('output_account_id')" />@if (err('output_account_id')) { <span class="err">{{ err('output_account_id') }}</span> }</div></div>
              <div class="f"><label for="t-name">الاسم بالعربية</label><div class="stack"><input id="t-name" class="inp" maxlength="200" [class.bad]="err('name_ar')" [value]="f().name_ar" (input)="upd('name_ar', val($event))" />@if (err('name_ar')) { <span class="err">{{ err('name_ar') }}</span> }</div></div>
              <div class="f"><label for="t-name-en">الاسم بالإنجليزية</label><div class="stack"><input id="t-name-en" class="inp" dir="ltr" maxlength="200" [value]="f().name_en" (input)="upd('name_en', val($event))" /><span class="hint">اختياري</span>@if (err('name_en')) { <span class="err">{{ err('name_en') }}</span> }</div></div>
              <div class="f"><label for="t-code">رمز الضريبة الداخلي</label><div class="stack"><input id="t-code" class="inp ltr" [class.auto]="!!id()" [readonly]="!!id()" [class.bad]="err('code')" [value]="f().code" (input)="upd('code', val($event).toUpperCase())" />@if (err('code')) { <span class="err">{{ err('code') }}</span> }</div></div>
              <div class="f"><label for="t-rate">النسبة %</label><div class="stack"><input id="t-rate" class="inp ltr" inputmode="decimal" [class.bad]="err('rate')" [value]="f().rate" (input)="upd('rate', val($event))" /><span class="hint">حتى منزلتين؛ S أكبر من صفر، وZ/E/O صفر.</span>@if (err('rate')) { <span class="err">{{ err('rate') }}</span> }</div></div>
              <div class="f"><label for="t-from">تاريخ بداية السريان</label><div class="stack"><input id="t-from" type="date" class="inp ltr" [class.bad]="err('effective_from')" [value]="f().effective_from" (input)="upd('effective_from', val($event))" />
                @if (id()) { <span class="hint">اليوم أو بعده، وبعد آخر نسخة محفوظة.</span> }@if (err('effective_from')) { <span class="err">{{ err('effective_from') }}</span> }</div></div>
              @if (!id()) { <div class="f"><label for="t-active">الحالة</label><select id="t-active" class="inp" [value]="f().active ? '1' : '0'" (change)="upd('active', val($event) === '1')"><option value="1">نشطة</option><option value="0">موقوفة</option></select></div> }
              <div class="f"><label for="t-mech">نوع المعالجة</label><div class="stack"><select id="t-mech" class="inp" [class.auto]="!!id()" [disabled]="!!id()" [value]="f().mechanism" (change)="mechChange(val($event))">
                @for (m of mechanisms; track m[0]) { <option [value]="m[0]">{{ m[1] }}</option> }</select>@if (err('mechanism')) { <span class="err">{{ err('mechanism') }}</span> }</div></div>
              <div class="f"><label for="t-cat">التصنيف الضريبي</label><div class="stack"><select id="t-cat" class="inp" [class.auto]="!!id()" [disabled]="!!id() || f().mechanism !== 'domestic'" [value]="f().category" (change)="catChange(val($event))">
                @for (k of categories; track k[0]) { <option [value]="k[0]">{{ k[1] }}</option> }</select>@if (err('category')) { <span class="err">{{ err('category') }}</span> }</div></div>
              <div class="f"><label>الاستخدام</label><div class="stack" id="t-usage" tabindex="-1"><div class="radio-row">
                <label><input type="checkbox" [checked]="f().for_purchase" (change)="upd('for_purchase', chk($event))" />شراء</label>
                <label><input type="checkbox" [disabled]="f().mechanism !== 'domestic'" [checked]="f().for_sale" (change)="upd('for_sale', chk($event))" />بيع</label></div>
                @if (f().mechanism !== 'domestic') { <span class="hint">الاستيراد والاحتساب العكسي للخدمات للشراء فقط وبتصنيف S.</span> }@if (err('usage')) { <span class="err">{{ err('usage') }}</span> }</div></div>
              <div class="f"><label>طلب سبب المعالجة في المستند</label><div class="radio-row">
                <label><input type="checkbox" [disabled]="f().category !== 'S'" [checked]="f().category !== 'S' || f().reason_required" (change)="upd('reason_required', chk($event))" />نعم</label>
                @if (f().category !== 'S') { <span class="hint">مفروض تلقائيًا للصفرية والمعفاة وخارج النطاق.</span> }</div></div>
            </div>
            <aside class="box side">
              <b>ملخص</b>
              <div class="row"><span>الرمز</span><span class="ltr">{{ f().code || '—' }}</span></div>
              <div class="row"><span>التصنيف</span><span>{{ f().category }}</span></div>
              <div class="row"><span>الآلية</span><span>{{ mech(f().mechanism) }}</span></div>
              <div class="row"><span>النسبة</span><span class="ltr">{{ f().rate || '—' }}%</span></div>
              <div class="row"><span>السريان</span><span class="ltr">{{ dmy(f().effective_from) }}</span></div>
              <span class="hint">نسبة الخصم المؤهلة وأدلة البيان الجمركي تُدخل في المستند، لا هنا. الحفظ لا يعيد حساب أي مستند معتمد.</span>
            </aside>
          </div>
          </fieldset>
        }
      }
    </div>
    <div class="actions">
      @if (ready() && mode() !== 'view' && canManage()) { <button class="btn primary" [disabled]="saving()" (click)="save()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : id() ? 'حفظ نسخة السريان' : 'حفظ الضريبة' }}</button> }
      @if (ready() && mode() === 'view' && canManage()) { <button class="btn" (click)="startVersion()"><icon name="plus" />نسخة جديدة</button> }
      @if (mode() !== 'view') { <button class="btn" [disabled]="saving()" (click)="cancel()"><icon name="x" />إلغاء</button> }
      <button class="btn" (click)="back()"><icon name="chevron-right" />العودة للقائمة</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class TaxCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  startMode = input<string>('', { alias: 'mode' });
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); host = inject(ElementRef);
  crumbs = CRUMBS; dmy = dmy; todayStr = today();
  mechanisms = Object.entries(MECHANISM); categories = Object.entries(CATEGORY);
  ready = signal(false); loadError = signal(''); failure = signal(''); stale = signal(false); saving = signal(false); dirty = signal(false);
  d = signal<any>(null); opts = signal<any>(null); mode = signal<'view' | 'version' | 'new'>('new');
  f = signal<Form>({ code: '', category: 'S', mechanism: 'domestic', name_ar: '', name_en: '', rate: '15', effective_from: today(), active: true,
    for_purchase: true, for_sale: true, reason_required: false, input_account_id: null, output_account_id: null });
  errors = signal<Record<string, string>>({});
  accounts = computed(() => this.d()?.accounts ?? this.opts()?.accounts ?? { input: [], output: [] });
  canManage = computed(() => (this.d()?.can ?? this.opts()?.can)?.manage);
  ngOnInit() { this.tabs.register(this.tabId(), { beforeClose: () => this.leave() }); void this.prepare(); }
  async prepare() {
    this.loadError.set('');
    try {
      if (this.id()) {
        const d = await this.api.get(`/tax/${this.id()}`, undefined, { quiet: true });
        this.d.set(d);
        this.tabs.setTitle(this.tabId(), `ضريبة ${d.definition.code}`);
        if (this.startMode() === 'version' && d.can.manage) this.startVersion(); else this.mode.set('view');
      } else {
        const o = await this.api.get('/tax/options', undefined, { quiet: true });
        this.opts.set(o);
        this.f.update((x) => ({ ...x, input_account_id: o.defaults.input?.id ?? null, output_account_id: o.defaults.output?.id ?? null }));
        this.mode.set('new');
      }
      this.ready.set(true);
    } catch (e) {
      const x = e as ApiError;
      this.loadError.set(x.status === 404 ? 'تعريف الضريبة غير موجود.' : x.status === 403 ? 'لا تملك صلاحية عرض إعدادات الضريبة.' : `تعذر التحميل: ${x.message}`);
    }
  }
  startVersion() {
    const d = this.d(), v = d.current ?? d.versions[0];
    this.f.set({ code: d.definition.code, category: d.definition.category, mechanism: d.definition.mechanism, name_ar: v.name_ar, name_en: v.name_en ?? '',
      rate: v.rate, effective_from: d.suggested_from, active: d.definition.active, for_purchase: v.for_purchase, for_sale: v.for_sale,
      reason_required: v.reason_required, input_account_id: v.input_account.id, output_account_id: v.output_account.id });
    this.mode.set('version'); this.dirty.set(false); this.errors.set({});
  }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  chk(e: Event) { return (e.target as HTMLInputElement).checked; }
  mech(m: string) { return MECHANISM[m] ?? m; }
  cat(k: string) { return CATEGORY[k] ?? k; }
  use(v: any) { return usage(v); }
  when(v: string) { return new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'short', timeStyle: 'short' }); }
  err(k: string) { return this.errors()[k] ?? ''; }
  upd<K extends keyof Form>(k: K, v: any) { this.f.update((x) => ({ ...x, [k]: v })); this.dirty.set(true); if (this.errors()[k as string]) this.errors.update((e) => { const n = { ...e }; delete n[k as string]; return n; }); }
  mechChange(m: string) {
    this.upd('mechanism', m);
    if (m !== 'domestic') this.f.update((x) => ({ ...x, category: 'S', for_purchase: true, for_sale: false, rate: x.rate === '0' ? '15' : x.rate }));
    else this.f.update((x) => ({ ...x, for_sale: true }));
  }
  catChange(k: string) {
    this.upd('category', k);
    this.f.update((x) => ({ ...x, rate: k === 'S' ? (x.rate === '0' ? '15' : x.rate) : '0', reason_required: k !== 'S' }));
  }
  async save() {
    if (this.saving()) return;
    this.failure.set('');
    const f = this.f(), e: Record<string, string> = {};
    if (!f.name_ar.trim()) e['name_ar'] = 'أدخل الاسم بالعربية';
    else if (f.name_ar.trim().length > 160) e['name_ar'] = 'الاسم بالعربية حتى 160 حرفًا';
    if (!this.id() && !f.code.trim()) e['code'] = 'أدخل رمز الضريبة الداخلي';
    if (!f.for_purchase && !f.for_sale) e['usage'] = 'اختر الشراء أو البيع على الأقل';
    if (Object.keys(e).length) { this.errors.set(e); this.focus(Object.keys(e)[0]); return; }
    this.saving.set(true);
    let r: any = null;
    try {
      const body = { name_ar: f.name_ar, name_en: f.name_en || undefined, rate: f.rate, effective_from: f.effective_from, for_purchase: f.for_purchase, for_sale: f.for_sale,
        reason_required: f.reason_required, input_account_id: f.input_account_id, output_account_id: f.output_account_id };
      r = this.id()
        ? await this.api.post(`/tax/${this.id()}/versions`, { ...body, version: this.d().definition.version }, { quiet: true })
        : await this.api.post('/tax', { ...body, code: f.code, category: f.category, mechanism: f.mechanism, active: f.active }, { quiet: true });
    } catch (err) {
      const x = err as ApiError;
      if (x.status === 409 && /جلسة أخرى/.test(x.message)) this.stale.set(true);
      else if (x.details?.field) { this.errors.set({ [x.details.field]: x.message }); this.focus(x.details.field); }
      else this.failure.set(x.message);
    } finally { this.saving.set(false); }
    if (!r) return;
    this.dirty.set(false); this.d.set(r); this.mode.set('view'); this.stale.set(false);
    this.ui.toast(this.id() ? 'حُفظت نسخة السريان' : `حُفظت الضريبة ${r.definition.code}`, 'ok');
    if (!this.id()) this.tabs.retarget(this.tabId(), `/settings/tax/${r.definition.id}`, `ضريبة ${r.definition.code}`);
  }
  async refreshKeep() {
    try { const d = await this.api.get(`/tax/${this.id()}`, undefined, { quiet: true }); this.d.set(d); this.stale.set(false); this.ui.toast('حُدّثت البيانات؛ راجع قيمك ثم احفظ', 'info'); }
    catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  focus(field: string) { setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(`#${FIELD_ID[field] ?? 't-name'}`)?.focus(), 0); }
  async leave() { return this.saving() ? false : !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة. المغادرة دون حفظ؟', 'مغادرة', true); }
  async cancel() { if (!(await this.leave())) return; this.dirty.set(false); if (this.id()) { this.mode.set('view'); this.errors.set({}); } else this.back(); }
  async back() {
    if (!(await this.leave())) return;
    this.dirty.set(false);
    const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST);
    this.tabs.go(list ? list.url : LIST);
  }
}

// ---------------------------------------------------------------- the import approval reference

@Component({
  selector: 'tax-authorization',
  imports: [Icon],
  styles: [SHARED + `.fields { grid-template-columns: 1fr; max-width: 620px; } .f { grid-template-columns: 170px 1fr; }
    @media (max-width: 860px) { .f { grid-template-columns: 1fr; } }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }} / مرجع موافقة الاستيراد</div>
      <div class="head"><h1>مرجع موافقة الاستيراد عبر الإقرار</h1></div>
      <div class="banner info"><icon name="shield" />تسجيل المرجع هنا ليس تحققًا خارجيًا من صدوره. تجهيز الإفصاح وإدخال الفواتير لا يشترطان مرجعًا، وغيابه يظهر تنبيه مراجعة فقط.</div>
      @if (!d()) { <div class="muted">{{ error() || 'جارٍ التحميل…' }}</div> }
      @else {
        <div class="muted">الحالة اليوم: <b>{{ d().today.valid ? 'موافقة سارية' : 'لا توجد موافقة سارية' }}</b></div>
        <fieldset [disabled]="!d().can.manage || saving()" style="border:0;padding:0;margin:0">
        <div class="fields">
          <div class="f"><label for="a-on">استخدام مرجع الموافقة</label><label><input id="a-on" type="checkbox" [checked]="f().enabled" (change)="upd('enabled', $any($event.target).checked)" /> مفعّل</label></div>
          <div class="f"><label for="a-ref">مرجع موافقة الهيئة</label><div><input id="a-ref" class="inp ltr" maxlength="200" [value]="f().reference" (input)="upd('reference', $any($event.target).value)" />@if (err('reference')) { <div class="err">{{ err('reference') }}</div> }</div></div>
          <div class="f"><label for="a-from">سارية من</label><div><input id="a-from" type="date" class="inp ltr" [value]="f().valid_from" (input)="upd('valid_from', $any($event.target).value)" />@if (err('valid_from')) { <div class="err">{{ err('valid_from') }}</div> }</div></div>
          <div class="f"><label for="a-to">سارية حتى</label><div><input id="a-to" type="date" class="inp ltr" [value]="f().valid_to" (input)="upd('valid_to', $any($event.target).value)" />@if (err('valid_to')) { <div class="err">{{ err('valid_to') }}</div> }</div></div>
        </div>
        </fieldset>
        @if (d().history.length) {
          <h3 style="margin:8px 0 0">سجل التغييرات</h3>
          <div class="grid-wrap" style="overflow-x:auto"><table class="grid"><thead><tr><th>مفعّل</th><th>المرجع</th><th>من</th><th>حتى</th><th>المنفذ</th><th>الوقت</th></tr></thead>
            <tbody>@for (h of d().history; track h.id) { <tr><td>{{ h.enabled ? 'نعم' : 'لا' }}</td><td class="ltr">{{ h.reference ?? '—' }}</td><td class="ltr">{{ dmy(h.valid_from) }}</td><td class="ltr">{{ dmy(h.valid_to) }}</td><td>{{ h.created_by }}</td><td class="ltr">{{ when(h.created_at) }}</td></tr> }</tbody></table></div>
        }
      }
    </div>
    <div class="actions">
      @if (d()?.can?.manage) { <button class="btn primary" [disabled]="saving()" (click)="save()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ المرجع' }}</button> }
      <button class="btn" (click)="tabs.go(list)"><icon name="chevron-right" />العودة للقائمة</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class TaxAuthorization implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  crumbs = CRUMBS; dmy = dmy; list = LIST;
  d = signal<any>(null); error = signal(''); saving = signal(false); dirty = signal(false);
  f = signal({ enabled: false, reference: '', valid_from: '', valid_to: '' }); errors = signal<Record<string, string>>({});
  ngOnInit() { this.tabs.register(this.tabId(), { beforeClose: () => this.leave() }); void this.load(); }
  async load() {
    try {
      const d = await this.api.get('/tax/authorization', undefined, { quiet: true });
      this.d.set(d);
      const c = d.current;
      if (c) this.f.set({ enabled: c.enabled, reference: c.reference ?? '', valid_from: c.valid_from ?? '', valid_to: c.valid_to ?? '' });
    } catch (e) { this.error.set((e as Error).message); }
  }
  upd(k: string, v: any) { this.f.update((x) => ({ ...x, [k]: v })); this.dirty.set(true); this.errors.set({}); }
  err(k: string) { return this.errors()[k] ?? ''; }
  when(v: string) { return new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'short', timeStyle: 'short' }); }
  async save() {
    if (this.saving()) return;
    this.saving.set(true);
    try { this.d.set(await this.api.post('/tax/authorization', this.f(), { quiet: true })); this.dirty.set(false); this.ui.toast('حُفظ مرجع الموافقة', 'ok'); }
    catch (e) { const x = e as ApiError; this.errors.set({ [x.details?.field ?? 'reference']: x.message }); }
    finally { this.saving.set(false); }
  }
  async leave() { return !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة. المغادرة دون حفظ؟', 'مغادرة', true); }
}

// ---------------------------------------------------------------- the unpaid-import disclosure draft (read only)

@Component({
  selector: 'import-disclosure',
  imports: [Icon],
  styles: [SHARED + `.tot { display: flex; gap: 8px; flex-wrap: wrap; } .tot .chip { font-size: 13px; padding: 4px 12px; }
    @media print { .filters, .actions, .no-print { display: none !important; } }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">المحاسبة / الإقرارات الضريبية / مسودة إفصاح واردات غير مسددة</div>
      <div class="head"><h1>مسودة إفصاح واردات غير مسددة — للمراجعة فقط</h1></div>
      <div class="banner warn"><icon name="alert" />ورقة إعداد ضمن الإقرار وليست الإقرار. لا تعتمد إقرارًا ولا تسدد ضريبة ولا تنشئ قيدًا. الفترة حسب تاريخ البيان الجمركي المحفوظ.</div>
      <div class="filters">
        <label for="d-from">تاريخ البيان من</label><input id="d-from" type="date" class="inp ltr" [value]="from()" (input)="from.set($any($event.target).value)" />
        <label for="d-to">إلى</label><input id="d-to" type="date" class="inp ltr" [value]="to()" (input)="to.set($any($event.target).value)" />
        <button class="btn sm primary" (click)="load()">عرض الفترة</button>
        <button class="btn sm" (click)="print()"><icon name="printer" />طباعة المسودة</button>
        <button class="btn sm" (click)="csv()"><icon name="download" />تنزيل مسودة CSV</button>
        <button class="btn sm" (click)="tabs.go('/settings/tax')">إعدادات الضرائب</button>
        <button class="btn sm" (click)="tabs.go('/settings/tax/authorization')">مرجع الموافقة</button>
        <button class="btn sm" (click)="tabs.go('/purchases/desk')">إضافة فاتورة مشتريات</button>
      </div>
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
      @if (d()) {
        <div class="muted">موافقة سارية في نهاية الفترة: <b>{{ d().authorization.valid ? 'نعم' : 'لا توجد — تحتاج مراجعة قبل الإقرار الفعلي' }}</b></div>
        <div class="tot">
          <span class="chip">ضريبة الإفصاح: <b class="ltr">{{ sar(d().totals.tax) }}</b></span>
          <span class="chip">خصم محتمل: <b class="ltr">{{ sar(d().totals.input) }}</b></span>
          <span class="chip">صافي محتمل: <b class="ltr">{{ sar(d().totals.net) }}</b></span>
          <span class="chip">إجمالي الأوعية: <b class="ltr">{{ sar(d().totals.base) }}</b></span>
        </div>
        @if (!d().rows.length) { <div class="state">لا توجد واردات غير مسددة في الفترة.</div> }
        @else {
          <div class="grid-wrap" style="overflow-x:auto"><table class="grid">
            <thead><tr><th>البيان وتاريخه</th><th>الفاتورة وتاريخها</th><th>المورد</th><th class="n">الوعاء SAR</th><th class="n">ضريبة الإفصاح</th><th class="n">الخصم المحتمل</th><th class="n">غير القابل للخصم</th><th class="n">نسبة الخصم</th><th>الموافقة وقت اللقطة</th><th>تنبيهات</th></tr></thead>
            <tbody>@for (r of d().rows; track r.document_id) {
              <tr><td class="ltr">{{ r.customs_reference }}<div class="muted">{{ dmy(r.customs_date) }}</div></td><td class="ltr">{{ r.invoice_number }}<div class="muted">{{ dmy(r.invoice_date) }}</div></td>
                <td>{{ r.supplier }}</td><td class="n">{{ sar(r.base) }}</td><td class="n">{{ sar(r.tax) }}</td><td class="n">{{ sar(r.input) }}</td><td class="n">{{ sar(r.non_deductible) }}</td>
                <td class="n">{{ r.percent }}%{{ r.confirmed ? '' : ' (غير مؤكد)' }}</td><td>{{ r.authorization_valid ? 'سارية' : 'غير سارية' }}</td><td class="hint">{{ r.warnings.join(' · ') }}</td></tr>
            }</tbody></table></div>
        }
        @if (d().exceptions.length) {
          <h3 style="margin:8px 0 0">استثناءات خارج الإجمالي</h3>
          <div class="grid-wrap" style="overflow-x:auto"><table class="grid"><thead><tr><th>البيان</th><th>الفاتورة</th><th>السبب</th></tr></thead>
            <tbody>@for (r of d().exceptions; track r.document_id) { <tr><td class="ltr">{{ r.customs_reference ?? '—' }}</td><td class="ltr">{{ r.invoice_number }}</td><td>{{ r.reason }}</td></tr> }</tbody></table></div>
        }
        <div class="hint">الصافي المحتمل = ضريبة الإفصاح − الخصم المحتمل، للبيانات السليمة غير المكررة في الفترة فقط. اتجاه الإقرار لاحقًا: الحقل 9 بعد موافقة الهيئة على السداد عبر الإقرار؛ الورقة لا تعد الحقل 8 ولا بقية الإقرار.</div>
      }
    </div>
    <div class="actions">
      <button class="btn" (click)="tabs.go('/settings/tax')"><icon name="chevron-right" />إعدادات الضرائب</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class ImportDisclosure implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  dmy = dmy; sar = sar;
  from = signal(today().slice(0, 8) + '01'); to = signal(today());
  d = signal<any>(null); error = signal('');
  ngOnInit() { void this.load(); }
  async load() {
    this.error.set('');
    try { this.d.set(await this.api.get('/tax/import-disclosure', { from: this.from(), to: this.to() }, { quiet: true })); }
    catch (e) { this.error.set((e as Error).message); }
  }
  print() { window.print(); }
  async csv() {
    try { await openBinary(this.api, `/tax/import-disclosure.csv?from=${this.from()}&to=${this.to()}`, `مسودة-إفصاح-واردات-غير-مسددة-${this.from()}-${this.to()}.csv`); }
    catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
}
