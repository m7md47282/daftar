import { Component, ElementRef, Injectable, OnInit, effect, inject, input, signal } from '@angular/core';
import { Api, ApiError, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

// Products and costs → item categories: the list (/products/categories), a new category (/products/categories/new)
// and one category (/products/categories/<id>). Organisation only: no account, price, unit or balance.

const LIST = '/products/categories';

// A saved category tells an open list to reload when the person returns to it.
@Injectable({ providedIn: 'root' })
export class CategoryNav { changed = signal(0); }
const ITEMS = '/products/items';
const CRUMBS = 'المنتجات والتكاليف / تصنيفات وخصائص الأصناف';
const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; } .err { color: var(--danger); font-size: 12.5px; } .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
  .box { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; background: var(--surface-2); }
  a.link { color: var(--accent); cursor: pointer; text-decoration: none; } a.link:hover { text-decoration: underline; }
`;

@Component({
  selector: 'category-list',
  imports: [Icon, Pager],
  styles: [SHARED + `.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; } .box b { font-size: 18px; }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }}</div>
      <div class="head"><h1>تصنيفات الأصناف</h1><span style="flex:1"></span>
        <button class="btn" (click)="sample()"><icon name="download" />ملف الأمثلة</button>
        @if (data()?.can?.manage) { <button class="btn" (click)="loadDemo()"><icon name="file-plus" />إدخال الأمثلة التجريبية</button>
          <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة تصنيف <span class="k">F2</span></button> }</div>
      <div class="muted">مجموعات تنظيمية اختيارية لبطاقات الأقمشة والخدمات، للبحث والتصفية والعد. لا تحدد حسابًا أو ضريبة أو سعرًا أو وحدة أو رصيدًا.</div>
      @if (data(); as d) {
        <div class="cards">
          <div class="box"><span class="hint">التصنيفات المعرفة</span><b>{{ d.stats.defined }}</b></div>
          <div class="box"><span class="hint">النشطة</span><b>{{ d.stats.active }}</b></div>
          <div class="box"><span class="hint">بطاقات المنتجات والخدمات المرتبطة</span><b>{{ d.stats.linked }}</b></div>
        </div>
      }
      @if (demoNote()) { <div class="banner info"><icon name="file-plus" />{{ demoNote() }}</div> }
      <div class="filters" role="search">
        <input class="inp" aria-label="البحث بالاسم أو الرمز" placeholder="الاسم أو الرمز أو الوصف" [value]="q()" (input)="q.set(val($event))" (keydown.enter)="search()" />
        <select class="inp" aria-label="الحالة" (change)="status.set(val($event))">
          <option value="" [selected]="!status()">جميع الحالات</option><option value="active" [selected]="status() === 'active'">نشط</option><option value="stopped" [selected]="status() === 'stopped'">موقوف</option></select>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل التصنيفات: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
      @else if (!data()) { <div class="state" aria-live="polite">جارٍ التحميل…</div> }
      @else if (!data().rows.length) {
        <div class="state">لا توجد تصنيفات مطابقة. عدّل البحث أو الحالة، أو أضف تصنيفًا.
          @if (data().can.manage) { <button class="btn sm primary" (click)="tabs.go(list + '/new')">إضافة تصنيف</button> }</div>
      } @else {
        <div class="grid-wrap" style="overflow-x:auto"><table class="grid">
          <thead><tr><th>رمز التصنيف</th><th>الاسم</th><th>الوصف</th><th>المنتجات والخدمات المرتبطة</th><th>الحالة</th><th></th></tr></thead>
          <tbody>@for (k of data().rows; track k.id) {
            <tr><td class="ltr">{{ k.code }}</td><td>{{ k.name }} @if (k.demo_key) { <span class="chip">تجريبي</span> }</td>
              <td class="muted" style="white-space:normal;max-width:360px">{{ k.description ?? '—' }}</td>
              <td>@if (k.product_count) { <a class="link" (click)="filtered(k)">{{ k.product_count }} بطاقات ←</a> } @else { <span class="muted">لا توجد بطاقات مرتبطة</span> }</td>
              <td><span class="chip" [class.ok]="k.active">{{ k.active ? 'نشط' : 'موقوف' }}</span></td>
              <td><button class="btn sm" (click)="tabs.go(list + '/' + k.id)">{{ data().can.manage ? 'عرض وتعديل' : 'عرض' }}</button></td></tr>
          }</tbody></table></div>
        <pager [paging]="paging" (changed)="load()" />
      }
    </div>
    <div class="actions">
      @if (data()?.can?.manage) { <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة تصنيف <span class="k">F2</span></button> }
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class CategoryList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); nav = inject(CategoryNav);
  crumbs = CRUMBS; list = LIST;
  constructor() { effect(() => { if (this.nav.changed()) void this.load(); }); }
  q = signal(''); status = signal(''); data = signal<any>(null); error = signal(''); demoNote = signal('');
  ngOnInit() { this.tabs.register(this.tabId(), { F2: () => this.data()?.can?.manage && this.tabs.go(LIST + '/new'), F5: () => this.load() }); void this.load(); }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  paging = new Paging();
  reset() { this.q.set(''); this.status.set(''); this.search(); }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    this.error.set('');
    try {
      const r = await this.api.get('/categories', { q: this.q(), status: this.status(), ...this.paging.params() }, { quiet: true });
      this.data.set({ ...r, rows: this.paging.take(r) });
    }
    catch (e) { this.error.set((e as ApiError).status === 403 ? 'لا تملك صلاحية عرض التصنيفات' : (e as Error).message); }
  }
  filtered(k: any) { this.tabs.go(`${ITEMS}?category=${k.id}`); }
  async sample() { try { await openBinary(this.api, '/categories/demo.json', 'Daftar_Catalog_Demo_AR.json'); } catch (e) { this.ui.toast((e as Error).message, 'bad'); } }
  async loadDemo() {
    if (!(await this.ui.confirm('إدخال الأمثلة التجريبية', 'تُضاف أربعة تصنيفات وأربع بطاقات قماش موسومة تجريبية، مرة واحدة. لا أرصدة ولا قيود. لا يُستبدل ما عدّلته سابقًا، والتعارض يُعرض ولا يُستبدل.', 'إدخال'))) return;
    try {
      const r = await this.api.post('/categories/demo', {});
      this.demoNote.set(`أضيف: ${r.added.length} · موجود مسبقًا: ${r.kept.length} · تعارض لم يُستبدل: ${r.conflicts.length}${r.conflicts.length ? ' (' + r.conflicts.join('، ') + ')' : ''} · مؤجل: ${r.skipped.length} خدمات حتى بناء بطاقة الخدمة`);
    } catch { /* shown */ }
    await this.load();
  }
}

@Component({
  selector: 'category-card',
  imports: [Icon],
  styles: [SHARED + `
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 16px; align-items: start; }
    .fields { grid-template-columns: 1fr; max-width: 640px; } .f { grid-template-columns: 140px 1fr; align-items: start; } .f > label { padding-top: 8px; }
    .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
    .row { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }} / {{ id() ? 'تعديل التصنيف' : 'إضافة تصنيف' }}</div>
      @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
      @else if (!ready()) { <div class="muted">جارٍ التحميل…</div> }
      @else {
        <div class="head"><h1>{{ id() ? 'تعديل التصنيف' : 'إضافة تصنيف' }}</h1></div>
        @if (stale()) { <div class="banner warn" role="alert"><icon name="alert" />تغير التصنيف من نافذة أخرى؛ مدخلاتك باقية. <button class="btn sm" (click)="reread()">إعادة قراءة النسخة المحفوظة</button></div> }
        @if (failure()) { <div class="banner bad" role="alert"><icon name="alert" />لم يُحفظ التصنيف: {{ failure() }}. المدخلات باقية.</div> }
        <div class="layout">
          <fieldset [disabled]="saving() || !can()" style="border:0;padding:0;margin:0;min-width:0"><div class="fields">
            <div class="f"><label for="c-code">رمز التصنيف</label><div class="stack"><input id="c-code" class="inp ltr" maxlength="80" [class.auto]="!!id()" [readonly]="!!id()" [class.bad]="err('code')" [value]="f().code" (input)="upd('code', val($event))" />
              @if (id()) { <span class="hint">الرمز ثابت بعد الحفظ.</span> } @else { <span class="hint">مقترح؛ يمكن تغييره قبل أول حفظ، ويُفحص تفرده عند الحفظ.</span> }@if (err('code')) { <span class="err">{{ err('code') }}</span> }</div></div>
            <div class="f"><label for="c-name">اسم التصنيف</label><div class="stack"><input id="c-name" class="inp" maxlength="200" [class.bad]="err('name')" [value]="f().name" (input)="upd('name', val($event))" />@if (err('name')) { <span class="err">{{ err('name') }}</span> }</div></div>
            <div class="f"><label for="c-desc">الوصف</label><div class="stack"><textarea id="c-desc" class="inp" rows="4" maxlength="2100" [value]="f().description" (input)="upd('description', val($event))"></textarea><span class="hint">اختياري، حتى 2000 حرف.</span>@if (err('description')) { <span class="err">{{ err('description') }}</span> }</div></div>
            <div class="f"><label for="c-active">الحالة</label><select id="c-active" class="inp" (change)="upd('active', val($event) === '1')"><option value="1" [selected]="f().active">نشط</option><option value="0" [selected]="!f().active">موقوف للاستخدام الجديد</option></select></div>
          </div></fieldset>
          <aside class="box" aria-label="ملخص">
            <b>ملخص</b>
            <div class="row"><span>الاسم</span><span>{{ f().name || '—' }}</span></div>
            <div class="row"><span>الرمز</span><span class="ltr">{{ f().code || '—' }}</span></div>
            <div class="row"><span>الحالة</span><span>{{ f().active ? 'نشط' : 'موقوف' }}</span></div>
            <div class="row"><span>البطاقات المرتبطة</span><span>@if (saved()?.product_count) { <a class="link" (click)="tabs.go(items + '?category=' + saved().id)">{{ saved().product_count }} بطاقات ←</a> } @else { لا توجد }</span></div>
            <div class="row"><span>الإصدار</span><span class="ltr">{{ saved()?.version ?? '—' }}</span></div>
            <span class="hint">الإيقاف يمنع الإسناد الجديد فقط؛ تبقى البطاقات المرتبطة كما هي.</span>
          </aside>
        </div>
      }
    </div>
    <div class="actions">
      @if (ready() && can()) { <button class="btn primary" [disabled]="saving()" (click)="save()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : id() ? 'حفظ التعديلات' : 'حفظ التصنيف' }} <span class="k">F3</span></button> }
      <button class="btn" [disabled]="saving()" (click)="back()"><icon name="x" />إلغاء</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class CategoryCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); host = inject(ElementRef); nav = inject(CategoryNav);
  crumbs = CRUMBS; items = ITEMS;
  ready = signal(false); loadError = signal(''); failure = signal(''); stale = signal(false); saving = signal(false); dirty = signal(false); can = signal(false);
  saved = signal<any>(null);
  f = signal({ code: '', name: '', description: '', active: true });
  errors = signal<Record<string, string>>({});
  ngOnInit() { this.tabs.register(this.tabId(), { F3: () => this.save(), beforeClose: () => this.leave() }); void this.prepare(); }
  async prepare() {
    this.loadError.set('');
    try {
      if (this.id()) this.fill(await this.api.get(`/categories/${this.id()}`, undefined, { quiet: true }));
      else { const b = await this.api.get('/categories/blank', undefined, { quiet: true }); this.f.update((x) => ({ ...x, code: b.code })); this.can.set(b.can.manage); }
      this.ready.set(true);
    } catch (e) { const x = e as ApiError; this.loadError.set(x.status === 404 ? 'التصنيف غير موجود.' : x.status === 403 ? 'لا تملك صلاحية عرض التصنيفات.' : `تعذر التحميل: ${x.message}`); }
  }
  private fill(r: any) {
    const k = r.category;
    this.saved.set(k); this.can.set(r.can.manage);
    this.f.set({ code: k.code, name: k.name, description: k.description ?? '', active: k.active });
    this.dirty.set(false); this.tabs.setTitle(this.tabId(), `تصنيف ${k.code}`);
  }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  err(k: string) { return this.errors()[k] ?? ''; }
  upd(k: string, v: any) { this.f.update((x) => ({ ...x, [k]: v })); this.dirty.set(true); if (this.errors()[k]) this.errors.update((e) => { const n = { ...e }; delete n[k]; return n; }); }
  async save() {
    if (this.saving() || !this.can()) return;
    this.failure.set('');
    const f = this.f(), e: Record<string, string> = {};
    if (!this.id() && !f.code.trim()) e['code'] = 'أدخل رمز التصنيف';
    if (!f.name.trim()) e['name'] = 'أدخل اسم التصنيف';
    if (Object.keys(e).length) { this.errors.set(e); this.focus(Object.keys(e)[0]); return; }
    this.saving.set(true);
    let ok = false;
    try {
      const body = { name: f.name, description: f.description, active: f.active };
      if (this.id()) await this.api.req('PUT', `/categories/${this.id()}`, { ...body, version: this.saved().version }, { quiet: true });
      else await this.api.post('/categories', { ...body, code: f.code }, { quiet: true });
      ok = true;
    } catch (err) {
      const x = err as ApiError;
      if (x.status === 409 && /أعد قراءة/.test(x.message)) this.stale.set(true);
      else if (x.details?.field) { this.errors.set({ [x.details.field]: x.message }); this.focus(x.details.field); }
      else this.failure.set(x.message);
    } finally { this.saving.set(false); }
    if (!ok) return;
    this.dirty.set(false);
    this.nav.changed.update((n) => n + 1);
    this.ui.toast(this.id() ? 'حُفظت التعديلات' : 'حُفظ التصنيف', 'ok');
    await this.tabs.close(this.tabId()); this.toList();
  }
  // Re-reading replaces local edits, so it asks first; the conflict message alone never replaces anything.
  async reread() {
    if (this.dirty() && !(await this.ui.confirm('إعادة القراءة', 'ستُستبدل مدخلاتك بالنسخة المحفوظة وتفقد تعديلاتك المحلية. متابعة؟', 'إعادة القراءة', true))) return;
    try { this.fill(await this.api.get(`/categories/${this.id()}`, undefined, { quiet: true })); this.stale.set(false); } catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  focus(field: string) { setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(field === 'code' ? '#c-code' : field === 'description' ? '#c-desc' : '#c-name')?.focus(), 0); }
  async leave() { return this.saving() ? false : !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة. المغادرة دون حفظ؟', 'مغادرة', true); }
  private toList() { const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST); this.tabs.go(list ? list.url : LIST); }
  async back() { if (!(await this.leave())) return; this.dirty.set(false); this.toList(); }
}
