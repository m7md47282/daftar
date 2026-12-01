import { Component, ElementRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

// Products and costs → units and pricing units: the list (/products/units), a new unit (/products/units/new) and one
// unit (/products/units/<id>). A unit is defined once; items pick their allowed units in the item card. Nothing posts.

const LIST = '/products/units';
const KIND: Record<string, string> = { base: 'طول أساسي', fixed: 'طول بتحويل ثابت', variable: 'عدد لفات بطول متغير' };
const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// quantity × factor on integers, exact; null when either is not a clear number
export function metresOf(quantity: string, factor: string | null): string | null {
  if (!factor) return null;
  const read = (v: string) => { const s = DIGITS(v.trim()).replace('٫', '.'); return /^\d+(\.\d+)?$/.test(s) ? s : null; };
  const q = read(quantity), f = read(factor);
  if (!q || !f) return null;
  const [qi, qf = ''] = q.split('.'), [fi, ff = ''] = f.split('.');
  const scale = qf.length + ff.length;
  const digits = (BigInt(qi + qf) * BigInt(fi + ff)).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale) || '0';
  const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
const convText = (u: any) => (u.conversion === 'variable' ? 'الطول الفعلي عند الاستلام' : `1 ${u.code} = ${u.factor} M`);

const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); font-size: 12.5px; } .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
  .box { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; background: var(--surface-2); }
`;

@Component({
  selector: 'unit-list',
  imports: [Icon, Pager],
  styles: [SHARED + `.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; } .box b { font-size: 15px; }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">المنتجات والتكاليف / الوحدات ووحدات التسعير</div>
      <div class="head"><h1>الوحدات ووحدات التسعير</h1><span style="flex:1"></span>
        @if (data()?.can?.manage) { <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة وحدة <span class="k">F2</span></button> }</div>
      <div class="muted">تُعرّف الوحدة هنا مرة واحدة، ثم يختار كل قماش وحداته المسموحة وافتراضياتها من بطاقة الصنف. حفظ الوحدة لا ينشئ قيدًا ولا حركة مخزون.</div>
      @if (data(); as d) {
        <div class="cards">
          <div class="box"><span class="hint">عدد الوحدات</span><b class="ltr">{{ d.stats.units }}</b></div>
          <div class="box"><span class="hint">المرجع</span><b>{{ d.stats.base?.name_ar }} <span class="ltr">({{ d.stats.base?.code }})</span></b><span class="hint">مرجع مخزون الأقمشة وتكلفتها</span></div>
          @if (d.stats.yard) { <div class="box"><span class="hint">الياردة</span><b class="ltr">1 YD = 0.9144 M</b><span class="hint">{{ d.stats.yard.active ? 'نشطة' : 'موقوفة' }}</span></div> }
          @if (d.stats.roll) { <div class="box"><span class="hint">اللفة</span><b>طول متغير</b><span class="hint">يسجل طول كل لفة فعليًا عند الاستلام</span></div> }
        </div>
      }
      <div class="filters" role="search">
        <input class="inp" aria-label="الاسم أو الرمز" placeholder="الاسم أو الرمز" [value]="q()" (input)="q.set(val($event))" (keydown.enter)="search()" />
        <select class="inp" aria-label="طريقة التحويل" [value]="conv()" (change)="conv.set(val($event))"><option value="">كل طرق التحويل</option>
          <option value="base">طول أساسي</option><option value="fixed">طول بتحويل ثابت</option><option value="variable">عدد لفات بطول متغير</option></select>
        <select class="inp" aria-label="الحالة" [value]="status()" (change)="status.set(val($event))"><option value="">كل الحالات</option><option value="active">نشطة</option><option value="stopped">موقوفة</option></select>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل الوحدات: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
      @else if (!data()) { <div class="state" aria-live="polite">جارٍ التحميل…</div> }
      @else if (!data().rows.length) { <div class="state">لا توجد وحدة مطابقة. <button class="btn sm" (click)="reset()">إعادة تعيين</button></div> }
      @else {
        <div class="grid-wrap" style="overflow-x:auto"><table class="grid">
          <thead><tr><th>الوحدة</th><th>النوع</th><th>التحويل إلى المتر</th><th class="n">دقة الكمية</th><th>الاستخدام</th><th>الحالة</th><th>الخيارات</th></tr></thead>
          <tbody>@for (u of data().rows; track u.id) {
            <tr><td>{{ u.name_ar }}<div class="muted ltr">{{ u.code }}</div></td><td>{{ kind(u.conversion) }}</td><td class="ltr">{{ conv2(u) }}</td>
              <td class="n">{{ u.decimals === 0 ? 'عدد صحيح' : u.decimals + ' منازل' }}</td>
              <td>{{ u.usage.items }} صنف · {{ u.usage.documents }} مستند</td>
              <td><span class="chip" [class.ok]="u.active">{{ u.active ? 'نشطة' : 'موقوفة' }}</span></td>
              <td><button class="btn sm" (click)="tabs.go(list + '/' + u.id)">{{ data().can.manage ? 'عرض وتعديل' : 'عرض' }}</button></td></tr>
          }</tbody></table></div>
        <pager [paging]="paging" (changed)="load()" />
      }
    </div>
    <div class="actions">
      @if (data()?.can?.manage) { <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة وحدة <span class="k">F2</span></button> }
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class UnitList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  list = LIST; q = signal(''); conv = signal(''); status = signal(''); data = signal<any>(null); error = signal('');
  ngOnInit() { this.tabs.register(this.tabId(), { F2: () => this.data()?.can?.manage && this.tabs.go(LIST + '/new'), F5: () => this.load() }); void this.load(); }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  kind(k: string) { return KIND[k] ?? k; }
  conv2(u: any) { return convText(u); }
  paging = new Paging();
  reset() { this.q.set(''); this.conv.set(''); this.status.set(''); this.search(); }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    this.error.set('');
    try {
      const r = await this.api.get('/units', { q: this.q(), conversion: this.conv(), status: this.status(), ...this.paging.params() }, { quiet: true });
      this.data.set({ ...r, rows: this.paging.take(r) });
    }
    catch (e) { this.error.set((e as ApiError).status === 403 ? 'لا تملك صلاحية عرض الوحدات' : (e as Error).message); }
  }
}

type Form = { code: string; name_ar: string; conversion: string; decimals: string; factor: string; active: boolean; description: string };
const FIELD: Record<string, string> = { code: 'u-code', name_ar: 'u-name', conversion: 'u-conv', decimals: 'u-dec', factor: 'u-factor', description: 'u-desc', active: 'u-active' };

@Component({
  selector: 'unit-card',
  imports: [Icon],
  styles: [SHARED + `
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 16px; align-items: start; }
    .fields { grid-template-columns: 1fr; max-width: 640px; } .f { grid-template-columns: 190px 1fr; align-items: start; } .f > label { padding-top: 8px; }
    .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">المنتجات والتكاليف / الوحدات ووحدات التسعير / {{ id() ? (saved()?.unit?.name_ar ?? '') : 'إضافة وحدة' }}</div>
      @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
      @else if (!ready()) { <div class="muted">جارٍ التحميل…</div> }
      @else {
        <div class="head"><h1>{{ id() ? 'تعديل وحدة' : 'إضافة وحدة' }}</h1>
          @if (saved()) { <span class="chip">الإصدار <span class="ltr">{{ saved().unit.version }}</span></span> @if (saved().protected) { <span class="chip">مستخدمة — بنيتها محمية</span> } }</div>
        @if (stale()) { <div class="banner warn" role="alert"><icon name="alert" />تغيرت الوحدة من جلسة أخرى؛ مدخلاتك باقية. <button class="btn sm" (click)="reread()">إعادة قراءة النسخة المحفوظة</button></div> }
        @if (failure()) { <div class="banner bad" role="alert"><icon name="alert" />لم تُحفظ الوحدة: {{ failure() }}. المدخلات باقية.</div> }
        <div class="layout">
          <fieldset [disabled]="saving() || !canManage()" style="border:0;padding:0;margin:0;min-width:0">
          <div class="fields">
            <div class="f"><label for="u-code">رمز الوحدة</label><div class="stack"><input id="u-code" class="inp ltr" [class.auto]="!!id()" [readonly]="!!id()" [class.bad]="err('code')" [value]="f().code" (input)="upd('code', val($event))" />
              @if (id()) { <span class="hint">رمز الوحدة المحفوظة ثابت.</span> }@if (err('code')) { <span class="err">{{ err('code') }}</span> }</div></div>
            <div class="f"><label for="u-name">اسم الوحدة بالعربية</label><div class="stack"><input id="u-name" class="inp" maxlength="140" [class.bad]="err('name_ar')" [value]="f().name_ar" (input)="upd('name_ar', val($event))" />@if (err('name_ar')) { <span class="err">{{ err('name_ar') }}</span> }</div></div>
            <div class="f"><label for="u-conv">طريقة القياس والتحويل</label><div class="stack">
              @if (isBase()) { <input id="u-conv" class="inp auto" readonly value="طول أساسي — مرجع القماش" /> }
              @else {
                <select id="u-conv" class="inp" [disabled]="locked()" [value]="f().conversion" (change)="setConv(val($event))">
                  <option value="fixed">طول بتحويل ثابت إلى المتر</option><option value="variable">لفة / طاقة بطول فعلي متغير</option></select>
              }@if (err('conversion')) { <span class="err">{{ err('conversion') }}</span> }</div></div>
            <div class="f"><label for="u-dec">دقة الكمية</label><div class="stack">
              @if (f().conversion === 'fixed' && !isBase()) {
                <select id="u-dec" class="inp" [disabled]="locked()" [value]="f().decimals" (change)="upd('decimals', val($event))"><option value="0">عدد صحيح</option><option value="1">منزلة واحدة</option><option value="2">منزلتان</option><option value="3">3 منازل</option></select>
              } @else { <input id="u-dec" class="inp auto" readonly [value]="f().conversion === 'variable' ? 'عدد صحيح' : '3 منازل'" /> }
              @if (err('decimals')) { <span class="err">{{ err('decimals') }}</span> }</div></div>
            @if (f().conversion !== 'variable') {
              <div class="f"><label for="u-factor">عدد الأمتار في الوحدة الواحدة</label><div class="stack">
                <input id="u-factor" class="inp ltr" inputmode="decimal" [class.auto]="isBase() || locked() || isYard()" [readonly]="isBase() || locked() || isYard()" [class.bad]="err('factor')" [value]="f().factor" (input)="upd('factor', val($event))" />
                <span class="hint">موجب حتى 8 منازل عشرية؛ دون فواصل آلاف أو صيغة أسية.</span>@if (err('factor')) { <span class="err">{{ err('factor') }}</span> }</div></div>
            } @else { <div class="f"><label></label><span class="hint">لا معامل للفة: لكل لفة طول فعلي مستقل يسجل عند الاستلام، ولا يقبل طول عام للوحدة.</span></div> }
            <div class="f"><label for="u-active">الحالة</label><div class="stack"><select id="u-active" class="inp" [disabled]="isBase()" [value]="f().active ? '1' : '0'" (change)="upd('active', val($event) === '1')"><option value="1">نشطة</option><option value="0">موقوفة للاستخدام الجديد</option></select>
              @if (isBase()) { <span class="hint">المتر يبقى نشطًا دائمًا.</span> }</div></div>
            <div class="f"><label for="u-desc">الوصف</label><div class="stack"><textarea id="u-desc" class="inp" rows="3" maxlength="600" [value]="f().description" (input)="upd('description', val($event))"></textarea><span class="hint">اختياري، حتى 500 حرف.</span>@if (err('description')) { <span class="err">{{ err('description') }}</span> }</div></div>
          </div>
          </fieldset>
          <aside class="box" aria-label="معاينة">
            <b>معاينة</b>
            <div>{{ f().name_ar || '—' }} <span class="ltr muted">{{ f().code }}</span></div>
            <div><span class="chip" [class.ok]="f().active">{{ f().active ? 'نشطة' : 'موقوفة' }}</span></div>
            @if (f().conversion === 'variable') { <div class="hint">3 لفات بسعر 200 = 600؛ الطول من الاستلام الفعلي فقط.</div> }
            @else if (example()) { <div class="ltr">100 {{ f().code || 'U' }} = {{ example() }} M</div><div class="ltr">1 {{ f().code || 'U' }} = {{ one() }} M</div> }
            <span class="hint">معاينة فقط؛ لا تنشئ مستندًا ولا رصيدًا.</span>
            @if (saved()) { <span class="hint">الاستخدام: {{ saved().usage.items }} صنف · {{ saved().usage.documents }} مستند</span>
              <span class="hint">آخر تعديل: {{ saved().unit.updated_by_name ?? saved().unit.created_by_name ?? '—' }}</span> }
          </aside>
        </div>
      }
    </div>
    <div class="actions">
      @if (ready() && canManage()) { <button class="btn primary" [disabled]="saving()" (click)="save()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : id() ? 'حفظ التعديلات' : 'حفظ الوحدة' }} <span class="k">F3</span></button> }
      <button class="btn" [disabled]="saving()" (click)="cancel()"><icon name="x" />إلغاء</button>
      <button class="btn" (click)="back()"><icon name="chevron-right" />العودة للقائمة</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class UnitCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); host = inject(ElementRef);
  ready = signal(false); loadError = signal(''); failure = signal(''); stale = signal(false); saving = signal(false); dirty = signal(false);
  saved = signal<any>(null); can = signal(false);
  f = signal<Form>({ code: '', name_ar: '', conversion: 'fixed', decimals: '3', factor: '', active: true, description: '' });
  errors = signal<Record<string, string>>({});
  isBase = computed(() => this.saved()?.unit?.conversion === 'base');
  isYard = computed(() => this.saved()?.unit?.key === 'yard');
  locked = computed(() => !!this.saved()?.protected);
  canManage = computed(() => this.can());
  example = computed(() => metresOf('100', this.f().factor));
  one = computed(() => metresOf('1', this.f().factor));
  ngOnInit() { this.tabs.register(this.tabId(), { F3: () => this.save(), beforeClose: () => this.leave() }); void this.prepare(); }
  async prepare() {
    this.loadError.set('');
    try {
      if (this.id()) { this.fill(await this.api.get(`/units/${this.id()}`, undefined, { quiet: true })); }
      else { const l = await this.api.get('/units', undefined, { quiet: true }); this.can.set(l.can.manage); }
      this.ready.set(true);
    } catch (e) { const x = e as ApiError; this.loadError.set(x.status === 404 ? 'الوحدة غير موجودة.' : x.status === 403 ? 'لا تملك صلاحية عرض الوحدات.' : `تعذر التحميل: ${x.message}`); }
  }
  private fill(r: any) {
    const u = r.unit;
    this.saved.set(r); this.can.set(r.can.manage);
    this.f.set({ code: u.code, name_ar: u.name_ar, conversion: u.conversion, decimals: String(u.decimals), factor: u.factor ?? '', active: u.active, description: u.description ?? '' });
    this.dirty.set(false); this.tabs.setTitle(this.tabId(), `وحدة ${u.code}`);
  }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  err(k: string) { return this.errors()[k] ?? ''; }
  upd(k: keyof Form, v: any) { this.f.update((x) => ({ ...x, [k]: v })); this.dirty.set(true); if (this.errors()[k]) this.errors.update((e) => { const n = { ...e }; delete n[k]; return n; }); }
  setConv(v: string) { this.upd('conversion', v); if (v === 'variable') this.f.update((x) => ({ ...x, decimals: '0', factor: '' })); else this.f.update((x) => ({ ...x, decimals: '3' })); }
  async save() {
    if (this.saving() || !this.canManage()) return;
    this.failure.set('');
    const f = this.f(), e: Record<string, string> = {};
    if (!this.id() && !f.code.trim()) e['code'] = 'أدخل رمز الوحدة';
    if (!f.name_ar.trim()) e['name_ar'] = 'أدخل اسم الوحدة بالعربية';
    if (f.conversion === 'fixed' && !f.factor.trim()) e['factor'] = 'أدخل عدد الأمتار في الوحدة';
    if (Object.keys(e).length) { this.errors.set(e); this.focus(Object.keys(e)[0]); return; }
    this.saving.set(true);
    let r: any = null;
    try {
      const body: any = { name_ar: f.name_ar, description: f.description, active: f.active };
      if (!this.isBase() && !this.locked()) Object.assign(body, { conversion: f.conversion, decimals: f.decimals, ...(f.conversion === 'fixed' && !this.isYard() ? { factor: f.factor } : {}) });
      r = this.id() ? await this.api.req('PUT', `/units/${this.id()}`, { ...body, version: this.saved().unit.version }, { quiet: true })
                    : await this.api.post('/units', { ...body, code: f.code }, { quiet: true });
    } catch (err) {
      const x = err as ApiError;
      if (x.status === 409 && /أعد قراءة/.test(x.message)) this.stale.set(true);
      else if (x.details?.field) { this.errors.set({ [x.details.field]: x.message }); this.focus(x.details.field); }
      else this.failure.set(x.message);
    } finally { this.saving.set(false); }
    if (!r) return;
    const created = !this.id();
    this.fill(r); this.stale.set(false);
    this.ui.toast(created ? `حُفظت الوحدة ${r.unit.code}` : 'حُفظت التعديلات', 'ok');
    if (created) this.tabs.retarget(this.tabId(), `${LIST}/${r.unit.id}`, `وحدة ${r.unit.code}`);
  }
  async reread() { try { this.fill(await this.api.get(`/units/${this.id()}`, undefined, { quiet: true })); this.stale.set(false); } catch (e) { this.ui.toast((e as Error).message, 'bad'); } }
  focus(field: string) { setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(`#${FIELD[field] ?? 'u-name'}`)?.focus(), 0); }
  async leave() { return this.saving() ? false : !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة ستفقد. المغادرة دون حفظ؟', 'مغادرة', true); }
  async cancel() { if (!(await this.leave())) return; if (this.saved()) this.fill(this.saved()); else this.back(); }
  async back() {
    if (!(await this.leave())) return;
    this.dirty.set(false);
    const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST);
    this.tabs.go(list ? list.url : LIST);
  }
}
