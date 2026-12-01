import { Component, ElementRef, Injectable, OnInit, computed, effect, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { FxAccountPicker } from '../settings/currencies';
import { Pager, Paging } from '../core/pager';

// Products and costs → items and product cards: the list (/products/items, ?category=<id>), a new fabric
// (/products/items/new), a card (/products/items/<id>, ?mode=view for read only). Saving creates no stock or entry.

const LIST = '/products/items';
const CRUMBS = 'المنتجات والتكاليف / الأصناف وبطاقات المنتجات';
@Injectable({ providedIn: 'root' })
export class ProductNav { changed = signal(0); }

const SHARED = `
  .crumbs { color: var(--ink-3); font-size: 13px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } .head h1 { font-size: 20px; margin: 0; }
  .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; } .err { color: var(--danger); font-size: 12.5px; } .hint { color: var(--ink-2); font-size: 12.5px; }
  .state { padding: 28px 12px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 10px; align-items: center; }
  .box { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; background: var(--surface-2); }
`;

@Component({
  selector: 'product-list',
  imports: [Icon, Pager],
  styles: [SHARED + `.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; } .box b { font-size: 18px; } td.n { text-align: left; white-space: nowrap; } td.n .ltr { font-weight: 600; font-variant-numeric: tabular-nums; } .neg { color: var(--bad, #b42318); } .zero { color: var(--ink-3); }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }}</div>
      <div class="head"><h1>الأصناف وبطاقات المنتجات</h1><span style="flex:1"></span>
        @if (data()?.can?.manage) {
          <button class="btn" (click)="tabs.go(list + '/new?kind=service')"><icon name="plus" />إضافة خدمة</button>
          <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة قماش <span class="k">F2</span></button>
        }</div>
      <div class="muted">يُعرّف الصنف مرة واحدة ليكون مصدر اسمه ووحداته وأسعاره المقترحة وضرائبه الافتراضية. حفظ البطاقة لا ينشئ كمية أو قيمة مخزون أو قيدًا.</div>
      @if (data(); as d) {
        <div class="cards">
          <div class="box"><span class="hint">جميع البطاقات</span><b>{{ d.stats.all }}</b></div>
          <div class="box"><span class="hint">الأقمشة</span><b>{{ d.stats.fabric }}</b></div>
          <div class="box"><span class="hint">الخدمات</span><b>{{ d.stats.service }}</b></div>
          <div class="box"><span class="hint">النشطة</span><b>{{ d.stats.active }}</b></div>
        </div>
      }
      <div class="filters" role="search">
        <input class="inp" style="min-width:240px" aria-label="بحث" placeholder="الاسم أو SKU أو الموديل أو اللون أو الباركود" [value]="q()" (input)="q.set(val($event))" (keydown.enter)="paging.reset(); load()" />
        <select class="inp" aria-label="نوع البطاقة" (change)="kind.set(val($event))"><option value="" [selected]="!kind()">كل الأنواع</option><option value="fabric" [selected]="kind() === 'fabric'">قماش</option><option value="service" [selected]="kind() === 'service'">خدمة</option></select>
        <select class="inp" aria-label="التصنيف" (change)="cat.set(+val($event) || null)"><option value="" [selected]="!cat()">كل التصنيفات</option>
          @for (k of cats(); track k.id) { <option [value]="k.id" [selected]="k.id === cat()">{{ k.name }}</option> }</select>
        <select class="inp" aria-label="الحالة" (change)="status.set(val($event))"><option value="" [selected]="!status()">كل الحالات</option><option value="active" [selected]="status() === 'active'">نشطة</option><option value="stopped" [selected]="status() === 'stopped'">موقوفة</option></select>
        <button class="btn sm primary" (click)="apply()"><icon name="search" />بحث</button>
        <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
      </div>
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل الأصناف: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
      @else if (!data()) { <div class="state">جارٍ التحميل…</div> }
      @else if (!data().rows.length) {
        <div class="state">لا توجد بطاقات مطابقة. عدّل البحث أو المرشحات، أو أضف بطاقة.
          @if (data().can.manage) { <button class="btn sm primary" (click)="tabs.go(list + '/new')">إضافة قماش</button> }</div>
      } @else {
        <div class="muted">عدد النتائج: <span class="ltr">{{ data().total }}</span></div>
        <div class="grid-wrap" style="overflow-x:auto"><table class="grid">
          <thead><tr><th>المنتج وSKU</th><th>النوع والتصنيف</th><th>الموديل / اللون / العرض</th><th>الوحدات</th><th class="n">الكمية في المخزون</th><th>الاستخدام</th><th>الحالة</th><th>الخيارات</th></tr></thead>
          <tbody>@for (r of data().rows; track r.id) {
            <tr><td>{{ r.name_ar }}<div class="muted ltr">{{ r.sku }}</div></td>
              <td>{{ r.kind === 'fabric' ? 'قماش' : 'خدمة' }}<div class="muted">{{ r.category_name ?? 'بدون تصنيف' }}</div></td>
              <td>@if (r.kind === 'service') { — } @else { {{ r.model ?? '—' }} / {{ r.color ?? '—' }} / <span class="ltr">{{ r.width ? r.width + ' cm' : '—' }}</span> }</td>
              <td class="ltr">{{ r.kind === 'service' ? r.service_unit : ((r.units ?? []).join(' · ') || '—') }}</td>
              <td class="n">@if (r.kind === 'service') { — } @else {
                <span class="ltr" [class.neg]="r.stock.startsWith('-')" [class.zero]="r.stock === '0'">{{ r.stock }} م</span>
                <div class="muted">{{ stockNote(r) }}</div> }</td>
              <td>{{ use(r) }}</td>
              <td><span class="chip" [class.ok]="r.active">{{ r.active ? 'نشطة' : 'موقوفة' }}</span></td>
              <td><div style="display:flex;gap:4px"><button class="btn sm" (click)="tabs.go(list + '/' + r.id + '?mode=view')"><icon name="eye" />عرض</button>
                @if (data().can.manage) { <button class="btn sm" (click)="tabs.go(list + '/' + r.id)"><icon name="pencil" />تعديل</button> }</div></td></tr>
          }</tbody></table></div>
        <pager [paging]="paging" (changed)="load()" />
      }
    </div>
    <div class="actions">
      @if (data()?.can?.manage) { <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />إضافة قماش <span class="k">F2</span></button> }
      <button class="btn" (click)="tabs.go(list + '/legacy')"><icon name="package" />الوحدات القديمة وكمية البداية</button>
      <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class ProductList implements OnInit {
  tabId = input.required<number>();
  categoryFilter = input<number | null>(null, { alias: 'category' });
  api = inject(Api); tabs = inject(Tabs); nav = inject(ProductNav);
  crumbs = CRUMBS; list = LIST;
  q = signal(''); kind = signal(''); cat = signal<number | null>(null); status = signal(''); cats = signal<any[]>([]);
  data = signal<any>(null); error = signal('');
  constructor() { effect(() => { if (this.nav.changed()) void this.load(); }); }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F2: () => this.data()?.can?.manage && this.tabs.go(LIST + '/new'), F5: () => this.load(), stale: () => this.load() });
    this.cat.set(this.categoryFilter() ?? null);
    try { this.cats.set((await this.api.get('/categories', undefined, { quiet: true })).rows); } catch { this.cats.set([]); }
    await this.load();
  }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  stockNote(r: any) {
    return [r.roll_count ? r.roll_count + ' لفة' : '', r.reserved !== '0' ? 'محجوز ' + r.reserved + ' · متاح ' + r.free : '', r.in_transit !== '0' ? 'بالطريق ' + r.in_transit : ''].filter(Boolean).join(' · ');
  }
  use(r: any) { return [r.purchasable ? 'شراء' : '', r.sellable ? 'بيع' : ''].filter(Boolean).join(' و'); }
  // the category filter lives in the address so the links from categories land here
  apply() { this.tabs.retarget(this.tabId(), this.cat() ? `${LIST}?category=${this.cat()}` : LIST, 'الأصناف وبطاقات المنتجات'); this.paging.reset(); void this.load(); }
  reset() { this.q.set(''); this.kind.set(''); this.cat.set(null); this.status.set(''); this.apply(); }
  paging = new Paging();
  async load() {
    this.error.set('');
    try {
      const r = await this.api.get('/products', { q: this.q(), kind: this.kind(), category: this.cat() ?? undefined, status: this.status(), ...this.paging.params() }, { quiet: true });
      this.data.set({ ...r, rows: this.paging.take(r) });
    }
    catch (e) { this.error.set((e as ApiError).status === 403 ? 'لا تملك صلاحية عرض الأصناف' : (e as Error).message); }
  }
}

type Price = { unit_id: number; purchase_price: string; wholesale_price: string; retail_price: string; purchase_includes_tax: boolean; sale_includes_tax: boolean };
type Form = {
  sku: string; name_ar: string; name_en: string; category_id: number | null; model: string; color: string; width: string; barcode: string;
  purchasable: boolean; sellable: boolean; active: boolean; composition: string; origin: string; description: string; terms: string;
  purchase_tax_id: number | null; sale_tax_id: number | null; inventory_account_id: number | null; revenue_account_id: number | null; cogs_account_id: number | null;
  estimated_cost: string; allowed: number[]; purchase_unit_id: number | null; wholesale_unit_id: number | null; retail_unit_id: number | null; prices: Price[];
  service_unit: string; purchase_price: string; sale_price: string; purchase_includes_tax: boolean; sale_includes_tax: boolean; expense_account_id: number | null; cost_treatment: string; asset_account_id: number | null; service_asset_account_id: number | null;
};
const LABEL: Record<string, string> = {
  sku: 'رمز الصنف', name_ar: 'الاسم بالعربية', name_en: 'الاسم بالإنجليزية', category_id: 'التصنيف', model: 'الموديل', color: 'اللون', width: 'العرض', barcode: 'الباركود',
  usage: 'الاستخدام', composition: 'الخامة', origin: 'بلد المنشأ', description: 'الوصف', terms: 'الشروط', purchase_tax_id: 'ضريبة الشراء', sale_tax_id: 'ضريبة البيع',
  inventory_account_id: 'حساب المخزون', revenue_account_id: 'حساب الإيراد', cogs_account_id: 'حساب التكلفة', estimated_cost: 'التكلفة التقديرية',
  allowed_unit_ids: 'الوحدات المسموحة', purchase_unit_id: 'وحدة الشراء', wholesale_unit_id: 'وحدة الجملة', retail_unit_id: 'وحدة التجزئة', prices: 'الأسعار',
  service_unit: 'وحدة الخدمة', purchase_price: 'سعر الشراء', sale_price: 'سعر البيع', expense_account_id: 'حساب مصروف/تكلفة الخدمة', cost_treatment: 'تكلفة الخدمة عند الشراء', asset_account_id: 'حساب الأصل', service_asset_account_id: 'حساب الأصل', kind: 'النوع',
};
const fieldId = (f: string) => `p-${f.split('.')[0].replace(/_/g, '-')}`;

@Component({
  selector: 'product-card',
  imports: [Icon, FxAccountPicker],
  styles: [SHARED + `
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 16px; align-items: start; }
    section.part { border: 1px solid var(--line-soft); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; }
    section.part h2, details > summary { font-size: 15px; margin: 0; font-weight: 600; cursor: default; }
    details { border: 1px solid var(--line-soft); border-radius: 12px; padding: 12px 16px; margin-bottom: 12px; } details > summary { cursor: pointer; }
    .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } .f { grid-template-columns: 140px minmax(0, 1fr); align-items: start; } .f > label { padding-top: 8px; }
    .stack { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .inp.auto { background: var(--surface-2); border-style: dashed; color: var(--ink-2); }
    .side { position: sticky; top: 8px; } .row { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
    table.grid td.c-input input { min-width: 80px; }
    @media (max-width: 1100px) { .layout { grid-template-columns: 1fr; } .side { display: none; } }
    @media (max-width: 860px) { .fields { grid-template-columns: 1fr; } .f { grid-template-columns: 1fr; } .f > label { padding-top: 0; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="crumbs">{{ crumbs }} / {{ !id() ? (isService() ? 'إضافة خدمة' : 'إضافة قماش') : view() ? 'عرض' : 'تعديل' }}</div>
      @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
      @else if (!ready()) { <div class="muted">جارٍ التحميل…</div> }
      @else {
        <div class="head"><h1>{{ !id() ? (isService() ? 'إضافة خدمة' : 'إضافة قماش') : f().name_ar || (isService() ? 'بطاقة خدمة' : 'بطاقة قماش') }}</h1>
          @if (saved()) { <span class="chip">الإصدار <span class="ltr">{{ saved().card.version }}</span></span> <span class="chip" [class.ok]="saved().card.active">{{ saved().card.active ? 'نشطة' : 'موقوفة' }}</span> }
          @if (view()) { <span class="chip">عرض فقط</span> }</div>
        @if (stale()) { <div class="banner warn" role="alert"><icon name="alert" />تغيرت البطاقة من نافذة أخرى؛ مدخلاتك باقية. <button class="btn sm" (click)="reread()">إعادة قراءة النسخة المحفوظة</button></div> }
        @if (errorList().length) {
          <div class="banner bad" role="alert" tabindex="-1" id="p-summary"><icon name="alert" /><div>لم تُحفظ البطاقة:
            @for (e of errorList(); track e[0]) { <div><a href="" (click)="$event.preventDefault(); focus(e[0])">{{ label(e[0]) }}: {{ e[1] }}</a></div> }</div></div>
        }
        <div class="layout">
          <fieldset [disabled]="view() || saving() || !can()" style="border:0;padding:0;margin:0;min-width:0">
            <section class="part"><h2>البيانات الأساسية</h2><div class="fields">
              <div class="f"><label for="p-kind">النوع</label><div class="stack"><select id="p-kind" class="inp" [class.auto]="!!id()" [disabled]="!!id()" (change)="switchKind(val($event))">
                <option value="fabric" [selected]="!isService()">منتج — قماش</option><option value="service" [selected]="isService()">خدمة</option></select>
                @if (id()) { <span class="hint">النوع ثابت بعد إنشاء البطاقة.</span> }</div></div>
              <div class="f"><label for="p-sku">رمز الصنف SKU</label><div class="stack">
                <div style="display:flex;gap:6px"><input id="p-sku" class="inp ltr" maxlength="80" [class.auto]="!!id()" [readonly]="!!id()" [class.bad]="err('sku')" [value]="f().sku" (input)="upd('sku', val($event))" />
                  @if (!id()) { <button class="btn sm" type="button" (click)="genSku()">توليد رمز</button> }</div>
                @if (err('sku')) { <span class="err">{{ err('sku') }}</span> }</div></div>
              <div class="f"><label for="p-name-ar">الاسم بالعربية</label><div class="stack"><input id="p-name-ar" class="inp" maxlength="200" [class.bad]="err('name_ar')" [value]="f().name_ar" (input)="upd('name_ar', val($event))" />@if (err('name_ar')) { <span class="err">{{ err('name_ar') }}</span> }</div></div>
              <div class="f"><label for="p-name-en">الاسم بالإنجليزية</label><div class="stack"><input id="p-name-en" class="inp" dir="ltr" maxlength="200" [value]="f().name_en" (input)="upd('name_en', val($event))" />@if (err('name_en')) { <span class="err">{{ err('name_en') }}</span> }</div></div>
              <div class="f"><label for="p-category-id">التصنيف</label><div class="stack"><select id="p-category-id" class="inp" (change)="upd('category_id', +val($event) || null)">
                <option value="" [selected]="!f().category_id">بدون تصنيف</option>
                @for (k of opts()?.categories ?? []; track k.id) { @if (k.active || k.id === saved()?.card?.category_id) { <option [value]="k.id" [selected]="k.id === f().category_id">{{ k.name }}{{ k.active ? '' : ' (موقوف)' }}</option> } }
              </select>@if (err('category_id')) { <span class="err">{{ err('category_id') }}</span> }</div></div>
              @if (!isService()) {
              <div class="f"><label for="p-model">الموديل</label><div class="stack"><input id="p-model" class="inp" maxlength="120" [class.auto]="locked('model')" [readonly]="locked('model')" [value]="f().model" (input)="upd('model', val($event))" />@if (err('model')) { <span class="err">{{ err('model') }}</span> }</div></div>
              <div class="f"><label for="p-color">اللون</label><div class="stack"><input id="p-color" class="inp" maxlength="120" [class.auto]="locked('color')" [readonly]="locked('color')" [value]="f().color" (input)="upd('color', val($event))" />@if (err('color')) { <span class="err">{{ err('color') }}</span> }</div></div>
              <div class="f"><label for="p-width">العرض (سم)</label><div class="stack"><input id="p-width" class="inp ltr" inputmode="decimal" [class.auto]="locked('width')" [readonly]="locked('width')" [class.bad]="err('width')" [value]="f().width" (input)="upd('width', val($event))" />
                <span class="hint">اختياري؛ لا يُفترض 150. المواصفة المسجلة لا تُستبدل.</span>@if (err('width')) { <span class="err">{{ err('width') }}</span> }</div></div>
              } @else {
              <div class="f"><label for="p-service-unit">وحدة الخدمة</label><div class="stack"><input id="p-service-unit" class="inp" maxlength="50" [class.bad]="err('service_unit')" [value]="f().service_unit" (input)="upd('service_unit', val($event))" />
                <span class="hint">نص مثل خدمة أو ساعة أو زيارة، حتى 50 حرفًا؛ ليست وحدة قماش ولا تتحول إلى أمتار.</span>@if (err('service_unit')) { <span class="err">{{ err('service_unit') }}</span> }</div></div>
              <div class="f"><label for="p-cost-treatment">تكلفة الخدمة عند الشراء</label><div class="stack"><select id="p-cost-treatment" class="inp" (change)="upd('cost_treatment', val($event))">
                <option value="expense" [selected]="f().cost_treatment !== 'inventory'">مصروف</option>
                <option value="inventory" [selected]="f().cost_treatment === 'inventory'">أصل — تُوزع على أصناف الشحنة</option>
                <option value="asset" [selected]="f().cost_treatment === 'asset'">أصل — بدون توزيع</option></select>
                <span class="hint">{{ f().cost_treatment === 'inventory' ? 'تُحمّل على ' + accName(assetAcc()) + ' ثم تُوزع على أصناف الشحنة' : f().cost_treatment === 'asset' ? 'تبقى في ' + accName(ownAssetAcc()) + ' دون توزيع' : 'تُسجل في ' + accName(expenseAcc()) }}</span>@if (err('cost_treatment')) { <span class="err">{{ err('cost_treatment') }}</span> }</div></div>
              }
              <div class="f"><label for="p-barcode">{{ isService() ? 'الباركود' : 'الباركود العام' }}</label><div class="stack"><input id="p-barcode" class="inp ltr" maxlength="120" [value]="f().barcode" (input)="upd('barcode', val($event))" /><span class="hint">{{ isService() ? 'حقل مرجعي؛ لا يولّد ملصقًا مطبوعًا.' : 'يختلف عن باركود اللفة الفعلية.' }}</span></div></div>
              <div class="f"><label>الاستخدام</label><div class="stack" id="p-usage" tabindex="-1"><div class="radio-row">
                <label><input type="checkbox" [checked]="f().purchasable" (change)="upd('purchasable', chk($event))" />متاح للشراء</label>
                <label><input type="checkbox" [checked]="f().sellable" (change)="upd('sellable', chk($event))" />متاح للبيع</label></div>@if (err('usage')) { <span class="err">{{ err('usage') }}</span> }</div></div>
              <div class="f"><label for="p-active">الحالة</label><select id="p-active" class="inp" (change)="upd('active', val($event) === '1')"><option value="1" [selected]="f().active">نشطة</option><option value="0" [selected]="!f().active">موقوفة للاستخدام الجديد</option></select></div>
            </div></section>

            @if (!isService()) {
            <section class="part"><h2>وحدات القماش</h2><div class="fields">
              <div class="f"><label>وحدة المخزون</label><input class="inp auto" readonly value="متر (M) — مرجع الكمية والتكلفة" /></div>
              <div class="f"><label>الوحدات المسموحة</label><div class="stack" id="p-allowed-unit-ids" tabindex="-1"><div style="display:flex;flex-wrap:wrap;gap:6px 14px">
                @for (u of units(); track u.id) { @if (u.active || f().allowed.includes(u.id)) {
                  <label><input type="checkbox" [disabled]="u.conversion === 'base'" [checked]="f().allowed.includes(u.id)" (change)="toggleUnit(u.id)" />{{ u.name_ar }} <span class="ltr muted">{{ u.code }}</span>{{ u.active ? '' : ' (موقوفة)' }}</label> } }
              </div><span class="hint">1 ياردة = 0.9144 متر؛ اللفة عدد بطول فعلي متغير.</span>@if (err('allowed_unit_ids')) { <span class="err">{{ err('allowed_unit_ids') }}</span> }</div></div>
              @for (k of unitKeys; track k[0]) {
                <div class="f"><label [for]="'p-' + k[0].replace(/_/g, '-')">{{ k[1] }}</label><div class="stack"><select class="inp" [id]="'p-' + k[0].replace(/_/g, '-')" (change)="upd(k[0], +val($event))">
                  @for (u of allowedUnits(); track u.id) { <option [value]="u.id" [selected]="u.id === $any(f())[k[0]]">{{ u.name_ar }}</option> }</select>@if (err(k[0])) { <span class="err">{{ err(k[0]) }}</span> }</div></div>
              }
            </div></section>

            <section class="part"><h2>الاستخدام والأسعار</h2>
              <div class="grid-wrap" style="overflow-x:auto" id="p-prices" tabindex="-1"><table class="grid">
                <thead><tr><th>الوحدة</th><th class="n">سعر الشراء SAR</th><th class="n">سعر الجملة SAR</th><th class="n">سعر التجزئة SAR</th><th>شراء شامل الضريبة</th><th>بيع شامل الضريبة</th></tr></thead>
                <tbody>@for (u of allowedUnits(); track u.id) {
                  <tr><td>{{ u.name_ar }}{{ u.conversion === 'variable' ? ' (للفة كاملة)' : '' }}</td>
                    @for (k of priceKeys; track k) { <td class="c-input"><input class="num" inputmode="decimal" [attr.aria-label]="k + ' ' + u.name_ar" [value]="price(u.id)[k]" (input)="setPrice(u.id, k, val($event))" /></td> }
                    <td style="text-align:center"><input type="checkbox" [attr.aria-label]="'شراء شامل الضريبة ' + u.name_ar" [checked]="price(u.id).purchase_includes_tax" (change)="setPrice(u.id, 'purchase_includes_tax', chk($event))" /></td>
                    <td style="text-align:center"><input type="checkbox" [attr.aria-label]="'بيع شامل الضريبة ' + u.name_ar" [checked]="price(u.id).sale_includes_tax" (change)="setPrice(u.id, 'sale_includes_tax', chk($event))" /></td></tr>
                }</tbody></table></div>
              <span class="hint">الفراغ يعني بلا سعر مقترح، والصفر قيمة مستقلة. لا تُحوَّل الأسعار بين الوحدات.</span>@if (err('prices')) { <span class="err">{{ err('prices') }}</span> }
              <div class="fields">
                <div class="f"><label for="p-purchase-tax-id">ضريبة الشراء الافتراضية</label><div class="stack"><select id="p-purchase-tax-id" class="inp" (change)="upd('purchase_tax_id', +val($event) || null)">
                  <option value="" [selected]="!f().purchase_tax_id">بدون افتراضي — يحدد في المستند</option>
                  @for (t of opts()?.taxes?.purchase ?? []; track t.id) { <option [value]="t.id" [selected]="t.id === f().purchase_tax_id">{{ t.code }} — {{ t.name_ar }}</option> }</select>@if (err('purchase_tax_id')) { <span class="err">{{ err('purchase_tax_id') }}</span> }</div></div>
                <div class="f"><label for="p-sale-tax-id">ضريبة البيع الافتراضية</label><div class="stack"><select id="p-sale-tax-id" class="inp" (change)="upd('sale_tax_id', +val($event) || null)">
                  <option value="" [selected]="!f().sale_tax_id">بدون افتراضي — يحدد في المستند</option>
                  @for (t of opts()?.taxes?.sale ?? []; track t.id) { <option [value]="t.id" [selected]="t.id === f().sale_tax_id">{{ t.code }} — {{ t.name_ar }}</option> }</select>@if (err('sale_tax_id')) { <span class="err">{{ err('sale_tax_id') }}</span> }</div></div>
              </div>
            </section>

            } @else {
            <section class="part"><h2>الشراء والبيع والأسعار</h2><div class="fields">
              @if (f().purchasable) {
                <div class="f"><label for="p-purchase-price">سعر الشراء SAR</label><div class="stack"><input id="p-purchase-price" class="inp ltr" inputmode="decimal" [class.bad]="err('purchase_price')" [value]="f().purchase_price" (input)="upd('purchase_price', val($event))" />
                  <label><input type="checkbox" [checked]="f().purchase_includes_tax" (change)="upd('purchase_includes_tax', chk($event))" /> الشراء شامل الضريبة</label>@if (err('purchase_price')) { <span class="err">{{ err('purchase_price') }}</span> }</div></div>
                <div class="f"><label for="p-purchase-tax-id">ضريبة الشراء الافتراضية</label><div class="stack"><select id="p-purchase-tax-id" class="inp" (change)="upd('purchase_tax_id', +val($event) || null)">
                  <option value="" [selected]="!f().purchase_tax_id">بدون افتراضي — يحدد في المستند</option>
                  @for (t of opts()?.taxes?.service_purchase ?? []; track t.id) { <option [value]="t.id" [selected]="t.id === f().purchase_tax_id">{{ t.code }} — {{ t.name_ar }}</option> }</select>
                  <span class="hint">يجوز اقتراح الاحتساب العكسي؛ شروطه تُستكمل في المستند. لا افتراضي لاستيراد بضائع.</span>@if (err('purchase_tax_id')) { <span class="err">{{ err('purchase_tax_id') }}</span> }</div></div>
              }
              @if (f().sellable) {
                <div class="f"><label for="p-sale-price">سعر البيع SAR</label><div class="stack"><input id="p-sale-price" class="inp ltr" inputmode="decimal" [class.bad]="err('sale_price')" [value]="f().sale_price" (input)="upd('sale_price', val($event))" />
                  <label><input type="checkbox" [checked]="f().sale_includes_tax" (change)="upd('sale_includes_tax', chk($event))" /> البيع شامل الضريبة</label>@if (err('sale_price')) { <span class="err">{{ err('sale_price') }}</span> }</div></div>
                <div class="f"><label for="p-sale-tax-id">ضريبة البيع الافتراضية</label><div class="stack"><select id="p-sale-tax-id" class="inp" (change)="upd('sale_tax_id', +val($event) || null)">
                  <option value="" [selected]="!f().sale_tax_id">بدون افتراضي — يحدد في المستند</option>
                  @for (t of opts()?.taxes?.sale ?? []; track t.id) { <option [value]="t.id" [selected]="t.id === f().sale_tax_id">{{ t.code }} — {{ t.name_ar }}</option> }</select>@if (err('sale_tax_id')) { <span class="err">{{ err('sale_tax_id') }}</span> }</div></div>
              }
              <div class="hint" style="grid-column:1/-1">الفراغ يعني إدخال السعر في المستند، والصفر سعر صريح. الأسعار اقتراحات بالريال.</div>
            </div></section>
            }

            <details [open]="!!errAny(['inventory_account_id', 'revenue_account_id', 'cogs_account_id', 'expense_account_id', 'asset_account_id', 'service_asset_account_id'])"><summary>الربط المحاسبي</summary><div class="fields" style="margin-top:10px">
              @for (k of (isService() ? serviceAccountKeys : accountKeys); track k[0]) {
                <div class="f"><label [for]="'p-' + k[0].replace(/_/g, '-')">{{ k[1] }}</label><div class="stack">
                  <fx-account-picker [fieldId]="'p-' + k[0].replace(/_/g, '-')" [options]="$any(opts()?.accounts)?.[k[2]] ?? []" [value]="$any(f())[k[0]]" (valueChange)="upd(k[0], $event)" [invalid]="!!err(k[0])" [readonly]="view()" />
                  @if (err(k[0])) { <span class="err">{{ err(k[0]) }}</span> }</div></div>
              }
              @if (isService() && f().cost_treatment === 'inventory') {
                <div class="f"><label for="p-asset-account">حساب الأصل</label><div class="stack">
                  <fx-account-picker fieldId="p-asset-account" [options]="opts()?.accounts?.asset ?? []" [value]="f().asset_account_id" (valueChange)="upd('asset_account_id', $event)" [invalid]="!!err('asset_account_id')" [readonly]="view()" />
                  @if (err('asset_account_id')) { <span class="err">{{ err('asset_account_id') }}</span> }
                  @else if (f().asset_account_id !== opts()?.defaults?.service_asset?.id) { <span class="hint" style="color:#7a5400">يتغير لكل الخدمات والشحنات من اليوم عند الحفظ</span> }
                  @else { <span class="hint">الافتراضي من الشجرة؛ حساب واحد لتكاليف الشحنات في الشركة</span> }</div></div>
              }
              @if (isService() && f().cost_treatment === 'asset') {
                <div class="f"><label for="p-service-asset-account">حساب الأصل</label><div class="stack">
                  <fx-account-picker fieldId="p-service-asset-account" [options]="opts()?.accounts?.asset ?? []" [value]="f().service_asset_account_id" (valueChange)="upd('service_asset_account_id', $event)" [invalid]="!!err('service_asset_account_id')" [readonly]="view()" />
                  @if (err('service_asset_account_id')) { <span class="err">{{ err('service_asset_account_id') }}</span> } @else { <span class="hint">خاص بهذه الخدمة؛ الافتراضي من الشجرة</span> }</div></div>
              }
              @if (isService()) { <div class="hint" style="grid-column:1/-1">الخدمة المؤهلة لشحنة تُحمَّل في فاتورتها على 11701 ثم تدخل توزيع تكلفة الأقمشة؛ لا يُثبَّت رقم شحنة في البطاقة ولا ينشأ حساب مخزون للخدمة.</div> }
              <div class="hint" style="grid-column:1/-1">حسابات الشجرة المعتمدة (253) محفوظة مرجعًا للربط. القيود الحالية تتبع ربط الأدوار في محرك المشتريات والمبيعات؛ توحيد التكامل مع الأستاذ خطوة مستقلة قبل الإنتاج.</div>
            </div></details>

            <details [open]="!!errAny(['composition', 'origin', 'description', 'terms', 'estimated_cost'])"><summary>التفاصيل</summary><div class="fields" style="margin-top:10px">
              @if (!isService()) {
              <div class="f"><label for="p-composition">الخامة/التركيب</label><input id="p-composition" class="inp" maxlength="220" [value]="f().composition" (input)="upd('composition', val($event))" /></div>
              <div class="f"><label for="p-origin">بلد المنشأ</label><input id="p-origin" class="inp" maxlength="120" [value]="f().origin" (input)="upd('origin', val($event))" /></div>
              }
              <div class="f" style="grid-column:1/-1"><label for="p-description">وصف المنتج</label><textarea id="p-description" class="inp" rows="3" maxlength="2100" [value]="f().description" (input)="upd('description', val($event))"></textarea></div>
              <div class="f" style="grid-column:1/-1"><label for="p-terms">الشروط والملاحظات</label><textarea id="p-terms" class="inp" rows="3" maxlength="2100" [value]="f().terms" (input)="upd('terms', val($event))"></textarea></div>
              @if (!isService()) {
              <div class="f"><label for="p-estimated-cost">تكلفة تقديرية للمتر</label><div class="stack"><input id="p-estimated-cost" class="inp ltr" inputmode="decimal" [class.bad]="err('estimated_cost')" [value]="f().estimated_cost" (input)="upd('estimated_cost', val($event))" />
                <span class="hint">تقدير فقط؛ لا يعيد تسعير المخزون أو المبيعات السابقة.</span>@if (err('estimated_cost')) { <span class="err">{{ err('estimated_cost') }}</span> }</div></div>
              <div class="f"><label>آخر متوسط فعلي</label><input class="inp auto ltr" readonly [value]="saved()?.card?.last_average ?? 'غير متاح بعد'" /></div>
              }
            </div></details>
          </fieldset>
          <aside class="box side" aria-label="معاينة">
            <b>معاينة</b>
            <div class="row"><span>الاسم</span><span>{{ f().name_ar || '—' }}</span></div>
            <div class="row"><span>SKU</span><span class="ltr">{{ f().sku || '—' }}</span></div>
            <div class="row"><span>التصنيف</span><span>{{ catName() }}</span></div>
            @if (isService()) { <div class="row"><span>وحدة الخدمة</span><span>{{ f().service_unit || '—' }}</span></div>
              <div class="row"><span>التكلفة</span><span>{{ f().cost_treatment === 'inventory' ? 'أصل — على الأصناف' : f().cost_treatment === 'asset' ? 'أصل — بدون توزيع' : 'مصروف' }}</span></div> }
            @else {
            <div class="row"><span>المواصفات</span><span>{{ f().model || '—' }} / {{ f().color || '—' }} / <span class="ltr">{{ f().width ? f().width + ' cm' : '—' }}</span></span></div>
            <div class="row"><span>الوحدات</span><span>{{ allowedNames() }}</span></div>
            }
            <div class="row"><span>الاستخدام</span><span>{{ usage() }}</span></div>
            <div class="row"><span>الحالة</span><span>{{ f().active ? 'نشطة' : 'موقوفة' }}</span></div>
            <span class="hint">لا تنشئ البطاقة كمية أو قيمة مخزون أو قيدًا.</span>
          </aside>
        </div>
      }
    </div>
    <div class="actions">
      @if (ready() && can() && !view()) {
        <button class="btn primary" [disabled]="saving()" (click)="save(false)"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ البطاقة' }} <span class="k">F3</span></button>
        @if (!id()) { <button class="btn" [disabled]="saving()" (click)="save(true)"><icon name="plus" />حفظ وإضافة أخرى</button> }
      }
      @if (ready() && can() && view()) { <button class="btn" (click)="tabs.go(list + '/' + id())"><icon name="pencil" />تعديل</button> }
      <button class="btn" [disabled]="saving()" (click)="back()"><icon name="x" />إلغاء</button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class ProductCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  mode = input<string>('');
  startKind = input<string>('', { alias: 'kind' });
  kind = signal<'fabric' | 'service'>('fabric');
  isService = computed(() => this.kind() === 'service');
  assetAcc() { const id = this.f().asset_account_id; return (this.opts() as any)?.accounts?.asset?.find((a: any) => a.id === id) ?? (this.opts() as any)?.defaults?.service_asset; }
  ownAssetAcc() { const id = this.f().service_asset_account_id; return (this.opts() as any)?.accounts?.asset?.find((a: any) => a.id === id) ?? (this.opts() as any)?.defaults?.service_own_asset; }
  accName(a: any) { return a ? `${a.code} — ${a.name}` : 'الحساب غير موجود في الشجرة'; }
  expenseAcc() { const id = this.f().expense_account_id; return (this.opts() as any)?.accounts?.expense?.find((a: any) => a.id === id) ?? (this.opts() as any)?.defaults?.service_expense; }
  serviceAccountKeys: [keyof Form, string, string][] = [['revenue_account_id', 'حساب إيراد الخدمة', 'revenue'], ['expense_account_id', 'حساب مصروف/تكلفة الخدمة', 'expense']];
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); host = inject(ElementRef); nav = inject(ProductNav);
  crumbs = CRUMBS; list = LIST;
  unitKeys: [keyof Form, string][] = [['purchase_unit_id', 'وحدة الشراء'], ['wholesale_unit_id', 'وحدة الجملة'], ['retail_unit_id', 'وحدة التجزئة']];
  priceKeys: ('purchase_price' | 'wholesale_price' | 'retail_price')[] = ['purchase_price', 'wholesale_price', 'retail_price'];
  accountKeys: [keyof Form, string, string][] = [['inventory_account_id', 'حساب المخزون', 'inventory'], ['revenue_account_id', 'حساب الإيراد', 'revenue'], ['cogs_account_id', 'حساب تكلفة المباع', 'cogs']];
  ready = signal(false); loadError = signal(''); stale = signal(false); saving = signal(false); dirty = signal(false); can = signal(false);
  saved = signal<any>(null); opts = signal<any>(null); units = signal<any[]>([]); profileVersion = signal(0);
  f = signal<Form>(this.empty());
  errors = signal<Record<string, string>>({});
  view = computed(() => this.mode() === 'view');
  errorList = computed(() => Object.entries(this.errors()));
  allowedUnits = computed(() => this.units().filter((u) => this.f().allowed.includes(u.id)));
  allowedNames = computed(() => this.allowedUnits().map((u) => u.name_ar).join('، ') || '—');
  usage = computed(() => [this.f().purchasable ? 'شراء' : '', this.f().sellable ? 'بيع' : ''].filter((x) => x).join(' و') || '—');
  catName = computed(() => (this.opts()?.categories ?? []).find((k: any) => k.id === this.f().category_id)?.name ?? 'بدون تصنيف');
  private empty(): Form {
    return { sku: '', name_ar: '', name_en: '', category_id: null, model: '', color: '', width: '', barcode: '', purchasable: true, sellable: true, active: true,
      composition: '', origin: '', description: '', terms: '', purchase_tax_id: null, sale_tax_id: null, inventory_account_id: null, revenue_account_id: null, cogs_account_id: null,
      estimated_cost: '', allowed: [], purchase_unit_id: null, wholesale_unit_id: null, retail_unit_id: null, prices: [],
      service_unit: '', purchase_price: '', sale_price: '', purchase_includes_tax: false, sale_includes_tax: false, expense_account_id: null, cost_treatment: 'expense', asset_account_id: null, service_asset_account_id: null };
  }
  ngOnInit() { this.tabs.register(this.tabId(), { F3: () => !this.view() && this.save(false), beforeClose: () => this.leave() }); void this.prepare(); }
  async prepare() {
    this.loadError.set('');
    try {
      if (this.id()) this.fill(await this.api.get(`/products/${this.id()}`, undefined, { quiet: true }));
      else { this.kind.set(this.startKind() === 'service' ? 'service' : 'fabric'); this.fresh(await this.api.get('/products/blank', { kind: this.kind() }, { quiet: true })); }
      this.ready.set(true);
    } catch (e) { const x = e as ApiError; this.loadError.set(x.status === 404 ? 'الصنف غير موجود.' : x.status === 403 ? 'لا تملك صلاحية عرض الأصناف.' : `تعذر التحميل: ${x.message}`); }
  }
  private fresh(b: any) {
    this.opts.set(b); this.units.set(b.units ?? []); this.can.set(b.can.manage); this.saved.set(null); this.profileVersion.set(0);
    if (b.kind === 'service') {
      this.f.set({ ...this.empty(), sku: b.sku, service_unit: b.service_unit, revenue_account_id: b.defaults.service_revenue?.id ?? null, expense_account_id: b.defaults.service_expense?.id ?? null, asset_account_id: b.defaults.service_asset?.id ?? null, service_asset_account_id: b.defaults.service_own_asset?.id ?? null });
      this.errors.set({}); this.dirty.set(false);
      return;
    }
    this.f.set({ ...this.empty(), sku: b.sku, allowed: b.unit_profile.allowed_unit_ids, purchase_unit_id: b.unit_profile.purchase_unit_id, wholesale_unit_id: b.unit_profile.wholesale_unit_id,
      retail_unit_id: b.unit_profile.retail_unit_id, inventory_account_id: b.defaults.inventory?.id ?? null, revenue_account_id: b.defaults.revenue?.id ?? null, cogs_account_id: b.defaults.cogs?.id ?? null });
    this.errors.set({}); this.dirty.set(false);
  }
  private fill(r: any) {
    const k = r.card;
    const s = (v: unknown) => (v == null ? '' : String(v));
    this.kind.set(k.kind);
    if (k.kind === 'service') {
      this.saved.set(r); this.opts.set(r); this.units.set([]); this.can.set(r.can.manage);
      this.f.set({ ...this.empty(), sku: k.sku, name_ar: k.name_ar, name_en: s(k.name_en), category_id: k.category_id, barcode: s(k.barcode), service_unit: s(k.service_unit),
        purchasable: k.purchasable, sellable: k.sellable, active: k.active, description: s(k.description), terms: s(k.terms), purchase_tax_id: k.purchase_tax_id, sale_tax_id: k.sale_tax_id,
        revenue_account_id: k.revenue_account_id, expense_account_id: k.expense_account_id, cost_treatment: k.cost_treatment ?? 'expense', asset_account_id: r.defaults?.service_asset?.id ?? null, service_asset_account_id: k.service_asset_account_id ?? r.defaults?.service_own_asset?.id ?? null, purchase_price: s(k.purchase_price), sale_price: s(k.sale_price),
        purchase_includes_tax: k.purchase_includes_tax, sale_includes_tax: k.sale_includes_tax });
      this.errors.set({}); this.dirty.set(false); this.tabs.setTitle(this.tabId(), `${k.sku} ${k.name_ar}`);
      return;
    }
    this.saved.set(r); this.opts.set(r); this.units.set(r.units); this.can.set(r.can.manage); this.profileVersion.set(r.unit_profile.version);
    this.f.set({ ...this.empty(), sku: k.sku, name_ar: k.name_ar, name_en: s(k.name_en), category_id: k.category_id, model: s(k.model), color: s(k.color), width: s(k.width), barcode: s(k.barcode),
      purchasable: k.purchasable, sellable: k.sellable, active: k.active, composition: s(k.composition), origin: s(k.origin), description: s(k.description), terms: s(k.terms),
      purchase_tax_id: k.purchase_tax_id, sale_tax_id: k.sale_tax_id, inventory_account_id: k.inventory_account_id, revenue_account_id: k.revenue_account_id, cogs_account_id: k.cogs_account_id,
      estimated_cost: s(k.estimated_cost), allowed: r.unit_profile.allowed_unit_ids, purchase_unit_id: r.unit_profile.purchase_unit_id, wholesale_unit_id: r.unit_profile.wholesale_unit_id,
      retail_unit_id: r.unit_profile.retail_unit_id,
      prices: r.prices.map((p: any) => ({ unit_id: p.unit_id, purchase_price: s(p.purchase_price), wholesale_price: s(p.wholesale_price), retail_price: s(p.retail_price),
        purchase_includes_tax: p.purchase_includes_tax, sale_includes_tax: p.sale_includes_tax })) });
    this.errors.set({}); this.dirty.set(false);
    this.tabs.setTitle(this.tabId(), `${k.sku} ${k.name_ar}`);
  }
  val(e: Event) { return (e.target as HTMLInputElement).value; }
  chk(e: Event) { return (e.target as HTMLInputElement).checked; }
  err(k: string) { return this.errors()[k] ?? ''; }
  errAny(keys: string[]) { return keys.some((k) => this.errors()[k]); }
  label(k: string) { return LABEL[k.split('.')[0]] ?? k; }
  // a recorded model, colour or width is protected; a missing one can be filled
  locked(k: 'model' | 'color' | 'width') { const v = this.saved()?.card?.[k]; return v != null && v !== ''; }
  upd(k: keyof Form, v: any) { this.f.update((x) => ({ ...x, [k]: v })); this.dirty.set(true); if (this.errors()[k as string]) this.errors.update((e) => { const n = { ...e }; delete n[k as string]; return n; }); }
  toggleUnit(id: number) {
    const allowed = this.f().allowed.includes(id) ? this.f().allowed.filter((x) => x !== id) : [...this.f().allowed, id];
    const metre = this.units().find((u) => u.conversion === 'base')?.id ?? null;
    // removing a unit sends its defaults back to the metre and drops its price row, for review before saving
    this.f.update((x) => ({ ...x, allowed, prices: x.prices.filter((p) => allowed.includes(p.unit_id)),
      purchase_unit_id: allowed.includes(x.purchase_unit_id!) ? x.purchase_unit_id : metre, wholesale_unit_id: allowed.includes(x.wholesale_unit_id!) ? x.wholesale_unit_id : metre,
      retail_unit_id: allowed.includes(x.retail_unit_id!) ? x.retail_unit_id : metre }));
    this.dirty.set(true);
  }
  price(unitId: number): Price { return this.f().prices.find((p) => p.unit_id === unitId) ?? { unit_id: unitId, purchase_price: '', wholesale_price: '', retail_price: '', purchase_includes_tax: false, sale_includes_tax: false }; }
  setPrice(unitId: number, k: keyof Price, v: any) {
    const row = { ...this.price(unitId), [k]: v };
    this.f.update((x) => ({ ...x, prices: [...x.prices.filter((p) => p.unit_id !== unitId), row] }));
    this.dirty.set(true);
  }
  // before saving the type can change; anything typed is lost, so it asks first
  async switchKind(k: string) {
    if (k === this.kind() || this.id()) return;
    if (this.dirty() && !(await this.ui.confirm('تغيير النوع', 'تغيير نوع البطاقة يمسح ما أدخلته. متابعة؟', 'تغيير', true))) {
      const sel = (this.host.nativeElement as HTMLElement).querySelector<HTMLSelectElement>('#p-kind'); if (sel) sel.value = this.kind(); return;
    }
    this.kind.set(k === 'service' ? 'service' : 'fabric');
    this.tabs.retarget(this.tabId(), this.isService() ? `${LIST}/new?kind=service` : `${LIST}/new`, this.isService() ? 'إضافة خدمة' : 'إضافة قماش');
    try { this.fresh(await this.api.get('/products/blank', { kind: this.kind() }, { quiet: true })); } catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  async genSku() { try { const r = await this.api.get('/products/next-sku', { kind: this.kind() }, { quiet: true }); this.upd('sku', r.sku); } catch (e) { this.ui.toast((e as Error).message, 'bad'); } }
  private body() {
    const f = this.f();
    if (this.isService()) return { kind: 'service', sku: f.sku, name_ar: f.name_ar, name_en: f.name_en, category_id: f.category_id, barcode: f.barcode, service_unit: f.service_unit,
      purchasable: f.purchasable, sellable: f.sellable, active: f.active, description: f.description, terms: f.terms, purchase_tax_id: f.purchase_tax_id, sale_tax_id: f.sale_tax_id,
      revenue_account_id: f.revenue_account_id, expense_account_id: f.expense_account_id, cost_treatment: f.cost_treatment, asset_account_id: f.cost_treatment === 'inventory' ? f.asset_account_id ?? undefined : undefined,
      service_asset_account_id: f.cost_treatment === 'asset' ? f.service_asset_account_id ?? undefined : undefined, purchase_price: f.purchase_price, sale_price: f.sale_price,
      purchase_includes_tax: f.purchase_includes_tax, sale_includes_tax: f.sale_includes_tax, version: this.saved()?.card?.version };
    return { kind: 'fabric', sku: f.sku, name_ar: f.name_ar, name_en: f.name_en, category_id: f.category_id, model: f.model, color: f.color, width: f.width, barcode: f.barcode,
      purchasable: f.purchasable, sellable: f.sellable, active: f.active, composition: f.composition, origin: f.origin, description: f.description, terms: f.terms,
      purchase_tax_id: f.purchase_tax_id, sale_tax_id: f.sale_tax_id, inventory_account_id: f.inventory_account_id, revenue_account_id: f.revenue_account_id, cogs_account_id: f.cogs_account_id,
      estimated_cost: f.estimated_cost,
      unit_profile: { allowed_unit_ids: f.allowed, purchase_unit_id: f.purchase_unit_id, wholesale_unit_id: f.wholesale_unit_id, retail_unit_id: f.retail_unit_id, version: this.profileVersion() },
      prices: f.prices.filter((p) => f.allowed.includes(p.unit_id)), version: this.saved()?.card?.version };
  }
  async save(another: boolean) {
    if (this.saving() || !this.can() || this.view()) return;
    const f = this.f(), e: Record<string, string> = {};
    if (!this.id() && !f.sku.trim()) e['sku'] = 'أدخل رمز الصنف أو اضغط «توليد رمز»';
    if (!f.name_ar.trim()) e['name_ar'] = this.isService() ? 'أدخل اسم الخدمة بالعربية' : 'أدخل اسم الصنف بالعربية';
    if (this.isService() && !f.service_unit.trim()) e['service_unit'] = 'أدخل وحدة الخدمة';
    if (this.isService() && f.service_unit.trim().length > 50) e['service_unit'] = 'وحدة الخدمة حتى 50 حرفًا';
    if (!f.purchasable && !f.sellable) e['usage'] = 'فعّل الشراء أو البيع على الأقل';
    if (Object.keys(e).length) { this.errors.set(e); this.focus(Object.keys(e)[0]); return; }
    this.saving.set(true);
    let ok = false;
    try {
      if (this.id()) await this.api.req('PUT', `/products/${this.id()}`, this.body(), { quiet: true });
      else await this.api.post('/products', this.body(), { quiet: true });
      ok = true;
    } catch (err) {
      const x = err as ApiError;
      if (x.status === 409 && /أعد قراءة/.test(x.message)) this.stale.set(true);
      else { const field = x.details?.field ?? 'name_ar'; this.errors.set({ [field]: x.message }); setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>('#p-summary')?.focus(), 0); }
    } finally { this.saving.set(false); }
    if (!ok) return;
    this.dirty.set(false);
    this.nav.changed.update((n) => n + 1);
    this.ui.toast('حُفظت بطاقة الصنف', 'ok');
    // save and add another: a fresh card of the same kind with the next code, nothing carried over
    if (another) { this.fresh(await this.api.get('/products/blank', { kind: this.kind() }, { quiet: true })); return; }
    await this.tabs.close(this.tabId()); this.toList();
  }
  async reread() {
    if (this.dirty() && !(await this.ui.confirm('إعادة القراءة', 'ستُستبدل مدخلاتك بالنسخة المحفوظة. متابعة؟', 'إعادة القراءة', true))) return;
    try { this.fill(await this.api.get(`/products/${this.id()}`, undefined, { quiet: true })); this.stale.set(false); } catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  focus(field: string) { setTimeout(() => (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(`#${fieldId(field)}`)?.focus(), 0); }
  async leave() { return this.saving() ? false : this.view() || !this.dirty() || this.ui.confirm('مغادرة', 'توجد تعديلات غير محفوظة. المغادرة دون حفظ؟', 'مغادرة', true); }
  private toList() { const list = this.tabs.tabs().find((t) => t.url.split('?')[0] === LIST); this.tabs.go(list ? list.url : LIST); }
  async back() { if (!(await this.leave())) return; this.dirty.set(false); this.toList(); }
}
