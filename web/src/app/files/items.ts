import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { money, qty, parseNum } from '../core/fmt';
import { Lookups } from '../core/lookups';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

type Unit = { id?: number; name: string; factor: number | null; price: number | null; barcode: string; is_default: boolean };

// الأصناف — same layout as the original: basic data on top, units grid below, stock panel.
@Component({
  imports: [Icon, Pager],
  selector: 'items-form',
  styles: [`
    .layout { display: grid; grid-template-columns: 1fr 300px; gap: 16px; }
    .layout > * { min-width: 0; }
    .fields { grid-template-columns: 1fr 1fr; }
    .units { min-height: 150px; }
    .box { border: 1px solid var(--line); border-radius: 3px; padding: 10px 12px; background: var(--panel); }
    .box h4 { margin: 0 0 8px; font-size: 13px; color: var(--ink-2); font-weight: 600; }
    .list { max-height: 60vh; }
    @media (max-width: 1000px) { .layout { grid-template-columns: 1fr; } .fields { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="layout">
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="fields">
            <div class="f"><label>رقم الصنف</label><input class="inp req num" [value]="code()" [readonly]="!!id()" (input)="code.set($any($event.target).value)" placeholder="تلقائي" /></div>
            <div class="f"><label for="it-cat">التصنيف</label>
              <select id="it-cat" class="inp" (change)="categoryId.set(+$any($event.target).value || null)">
                <option value="" [selected]="!categoryId()">بدون تصنيف</option>
                @for (k of cats(); track k.id) { @if (k.active || k.id === categoryId()) { <option [value]="k.id" [selected]="k.id === categoryId()">{{ k.name }}{{ k.active ? '' : ' (موقوف)' }}</option> } }
              </select></div>
            <div class="f wide"><label>وصف عربي</label><input class="inp req" [value]="nameAr()" (input)="nameAr.set($any($event.target).value)" /></div>
            <div class="f wide"><label>وصف إنجليزي</label><input class="inp" [value]="nameEn()" (input)="nameEn.set($any($event.target).value)" /></div>
            <div class="f"><label>نسبة الضريبة %</label><input class="inp num" [value]="vat()" (input)="vat.set(n($event) ?? 0)" /></div>
            <div class="f"><label>حد الطلب</label><input class="inp num" [value]="reorder() ?? ''" (input)="reorder.set(n($event))" /></div>
            <div class="f"><label>تكلفة الوحدة</label><input class="inp num" [value]="estimate()" (input)="estimate.set($any($event.target).value)" placeholder="بعملة الدفاتر" [readonly]="!auth.can('fabric')" [title]="auth.can('fabric') ? '' : 'يحتاج صلاحية دورة الأقمشة'" /></div>
            <div class="f"><label>سبب تعديل التقدير</label><input class="inp" [value]="estimateReason()" (input)="estimateReason.set($any($event.target).value)" placeholder="يُحفظ مع الإصدار ولا ينشئ قيدًا" [readonly]="!auth.can('fabric')" /></div>
          </div>
          <div class="grid-wrap units">
            <table class="grid">
              <thead><tr><th>الوحدات</th><th class="n">العبوة (بالوحدة الأساسية)</th><th>الباركود</th><th class="n">سعر البيع</th><th>الوحدة الافتراضية</th><th></th></tr></thead>
              <tbody>
                @for (u of units(); track $index; let i = $index) {
                  <tr>
                    <td class="c-input"><input [value]="u.name" (input)="u.name = $any($event.target).value" [placeholder]="i === 0 ? 'متر' : 'رول'" /></td>
                    <td class="c-input"><input class="num" [value]="u.factor ?? ''" [readonly]="i === 0" (input)="u.factor = n($event)" /></td>
                    <td class="c-input"><input class="num" [value]="u.barcode" (input)="u.barcode = $any($event.target).value" /></td>
                    <td class="c-input"><input class="num" [value]="u.price ?? ''" (input)="u.price = n($event)" /></td>
                    <td style="text-align:center"><input type="radio" name="def" [checked]="u.is_default" (change)="setDefault(i)" /></td>
                    <td style="text-align:center">@if (i > 0 && !u.id) { <button class="x" (click)="removeUnit(i)" aria-label="إغلاق"><icon name="x" /></button> }</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <div><button class="btn sm" (click)="addUnit()">إدراج وحدة صنف <span class="k">F12</span></button>
            <span class="muted" style="margin-inline-start:10px">جدول الوحدات القديم لفواتير البيع المباشرة. وحدات القماش المعتمدة في القسم التالي.</span></div>
          @if (id() && profile(); as p) {
            <div class="box">
              <h4>وحدات القماش (من الوحدات ووحدات التسعير)</h4>
              @if (p.stopped.length) { <div class="banner warn" style="margin-bottom:8px">وحدة موقوفة ضمن المسموح؛ أزلها وصحح الافتراضيات قبل الحفظ.</div> }
              <div style="display:flex;flex-wrap:wrap;gap:6px 16px" role="group" aria-label="الوحدات المسموحة">
                @for (u of p.units; track u.id) {
                  @if (u.active || pAllowed().includes(u.id)) {
                    <label><input type="checkbox" [disabled]="u.conversion === 'base' || !p.can.manage" [checked]="pAllowed().includes(u.id)" (change)="toggleUnit(u.id)" />
                      {{ u.name_ar }} <span class="muted" dir="ltr">{{ u.code }}</span>{{ u.active ? '' : ' (موقوفة)' }}</label>
                  }
                }
              </div>
              <div class="fields" style="margin-top:8px">
                @for (k of defaultKeys; track k[0]) {
                  <div class="f"><label [for]="'iu-' + k[0]">{{ k[1] }}</label>
                    <select class="inp" [id]="'iu-' + k[0]" [disabled]="!p.can.manage" (change)="setDefaultUnit(k[0], +$any($event.target).value)">
                      @for (u of allowedUnits(); track u.id) { <option [value]="u.id" [selected]="u.id === pDefaults()[k[0]]">{{ u.name_ar }}</option> }
                    </select></div>
                }
              </div>
              @if (p.can.manage) { <div style="margin-top:6px"><button class="btn sm" (click)="saveProfile()"><icon name="save" />حفظ وحدات القماش</button>
                <span class="muted" style="margin-inline-start:8px">{{ p.saved ? 'الإصدار ' + p.version : 'غير مهيأ — مقترح: متر وياردة ولفة' }}</span></div> }
            </div>
          }
        </div>
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="box">
            <h4>الكمية الحالية</h4>
            @if (!id()) {
              <div class="f"><label>الكمية</label><input class="inp num" [value]="openingQty()" (input)="openingQty.set($any($event.target).value)" placeholder="يمكن بالسالب" /></div>
              <div class="f"><label>التكلفة</label><input class="inp num" [value]="openingCost()" (input)="openingCost.set($any($event.target).value)" placeholder="للوحدة" /></div>
              <div class="f"><label>سعر البيع</label><input class="inp num" [value]="sell() ?? ''" (input)="setSell(n($event))" placeholder="للوحدة الافتراضية" /></div>
              <div class="f"><label>المستودع</label>
                <select class="inp" [value]="warehouseId() ?? ''" (change)="warehouseId.set(+$any($event.target).value || null)">
                  @for (w of lk.warehouses(); track w.id) { <option [value]="w.id">{{ w.name }}</option> }
                </select>
              </div>
              <span class="muted">كمية البداية للوحدة. اكتبها بالسالب إذا كان الرصيد ناقصًا. التكلفة وسعر البيع للوحدة.</span>
            } @else if (stock(); as s) {
              @for (w of s.stock; track w.warehouse_id) { <div style="display:flex;justify-content:space-between"><span>{{ w.warehouse_name }}</span><b class="num">{{ q(w.qty) }}</b></div> }
              <div style="display:flex;justify-content:space-between;border-top:1px solid var(--line-soft);margin-top:6px;padding-top:6px"><span>الإجمالي</span><b class="num">{{ q(s.qty) }} {{ s.base_unit }}</b></div>
              @if (auth.isOwner()) {
                <div style="display:flex;justify-content:space-between" class="muted"><span>متوسط التكلفة</span><span class="num">{{ m(s.avg_cost) }}</span></div>
              }
              <div style="display:flex;justify-content:space-between" class="muted"><span>آخر متوسط فعلي</span><span class="num">{{ lastActual() || '—' }}</span></div>
            }
          </div>
          <div class="box" style="flex:1;display:flex;flex-direction:column;gap:8px">
            <h4>الأصناف</h4>
            <input class="inp" placeholder="بحث بالاسم أو الرقم أو الباركود" (input)="search($any($event.target).value)" />
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <select class="inp" aria-label="مرشح التصنيف" style="flex:1" (change)="filterBy(+$any($event.target).value || null)">
                <option value="" [selected]="!filterCat()">كل التصنيفات</option>
                @for (k of cats(); track k.id) { <option [value]="k.id" [selected]="k.id === filterCat()">{{ k.name }}</option> }
              </select>
              @if (filterCat()) { <button class="btn sm" (click)="filterBy(null)"><icon name="rotate-ccw" />إعادة تعيين</button> }
            </div>
            <div class="grid-wrap list">
              <table class="grid"><tbody>
                @for (it of list(); track it.id) {
                  <tr class="click" [class.sel]="it.id === id()" (click)="open(it.id)"><td class="num">{{ it.code }}</td><td>{{ it.name_ar }}</td><td class="n">{{ q(it.qty) }}</td></tr>
                }
              </tbody></table>
            </div>
            <pager [paging]="paging" (changed)="reload()" />
          </div>
        </div>
      </div>
    </div>
    <div class="actions">
      <button class="btn" (click)="reset()"><icon name="plus" />إضافة <span class="k">F2</span></button>
      <button class="btn primary" (click)="save()"><icon name="save" />حفظ <span class="k">F3</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class ItemsForm implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); tabs = inject(Tabs); lk = inject(Lookups);
  m = money; q = qty;
  n = (e: Event) => { const v = parseNum((e.target as HTMLInputElement).value); return v === null || isNaN(v) ? null : v; };
  categoryFilter = input<number | null>(null, { alias: 'category' });
  cats = signal<any[]>([]); categoryId = signal<number | null>(null); filterCat = signal<number | null>(null); private term = '';
  id = signal<number | null>(null); code = signal(''); category = signal('عام'); nameAr = signal(''); nameEn = signal(''); vat = signal(15); reorder = signal<number | null>(null);
  estimate = signal(''); estimateReason = signal(''); estimateVersion = signal(0); lastActual = signal<string | number | null>(null);
  openingQty = signal(''); openingCost = signal(''); warehouseId = signal<number | null>(null);
  units = signal<Unit[]>([]); stock = signal<any>(null); list = signal<any[]>([]);
  profile = signal<any>(null); pAllowed = signal<number[]>([]);
  pDefaults = signal<Record<string, number>>({ purchase_unit_id: 0, wholesale_unit_id: 0, retail_unit_id: 0 });
  defaultKeys: [string, string][] = [['purchase_unit_id', 'وحدة الشراء'], ['wholesale_unit_id', 'وحدة بيع الجملة'], ['retail_unit_id', 'وحدة بيع التجزئة']];
  allowedUnits = computed(() => (this.profile()?.units ?? []).filter((u: any) => this.pAllowed().includes(u.id)));
  private t: any;

  async ngOnInit() {
    this.tabs.register(this.tabId(), { F2: () => this.reset(), F3: () => this.save(), F12: () => this.addUnit() });
    await this.lk.ensure();
    this.reset();
    this.filterCat.set(this.categoryFilter() ?? null);
    try { this.cats.set((await this.api.get('/categories', undefined, { quiet: true })).rows); } catch { this.cats.set([]); }
    await this.reload();
  }
  paging = new Paging();
  async reload() { this.list.set(this.paging.take(await this.api.get('/items', { q: this.term, category: this.filterCat() ?? undefined, ...this.paging.params() }))); }
  search(q: string) { this.term = q; clearTimeout(this.t); this.t = setTimeout(() => { this.paging.reset(); void this.reload(); }, 200); }
  // the category filter lives in the address (/products/items/legacy?category=<id>)
  filterBy(id: number | null) {
    this.filterCat.set(id);
    this.tabs.retarget(this.tabId(), id ? `/products/items/legacy?category=${id}` : '/products/items/legacy', 'الوحدات القديمة وكمية البداية');
    this.paging.reset(); void this.reload();
  }
  reset() {
    this.id.set(null); this.profile.set(null); this.code.set(''); this.category.set('عام'); this.categoryId.set(null); this.nameAr.set(''); this.nameEn.set(''); this.vat.set(15); this.reorder.set(null); this.stock.set(null);
    this.estimate.set(''); this.estimateReason.set(''); this.estimateVersion.set(0); this.lastActual.set(null);
    this.openingQty.set(''); this.openingCost.set(''); this.warehouseId.set(this.lk.warehouses()[0]?.id ?? null);
    this.units.set([{ name: 'متر', factor: 1, price: null, barcode: '', is_default: true }, { name: 'رول', factor: null, price: null, barcode: '', is_default: false }]);
  }
  sell() { const u = this.units(); const i = u.findIndex((x) => x.is_default); return (u[i >= 0 ? i : 0]?.price) ?? null; }
  setSell(v: number | null) {
    this.units.update((us) => { const i = Math.max(0, us.findIndex((x) => x.is_default)); return us.map((u, j) => j === i ? { ...u, price: v } : u); });
  }
  addUnit() { this.units.update((u) => [...u, { name: '', factor: null, price: null, barcode: '', is_default: false }]); }
  removeUnit(i: number) { this.units.update((u) => u.filter((_, j) => j !== i)); }
  setDefault(i: number) { this.units.update((u) => u.map((x, j) => ({ ...x, is_default: j === i }))); }
  async open(id: number) {
    const it = await this.api.get(`/items/${id}`);
    this.id.set(it.id); this.code.set(it.code); this.category.set(it.category); this.categoryId.set(it.category_id ?? null); this.nameAr.set(it.name_ar); this.nameEn.set(it.name_en ?? '');
    this.vat.set(it.vat_rate_pct); this.reorder.set(it.reorder_level); this.stock.set(it);
    this.estimate.set(it.estimate ?? ''); this.estimateReason.set(''); this.estimateVersion.set(it.estimate_version ?? 0); this.lastActual.set(it.last_actual);
    this.units.set(it.units.map((u: any) => ({ id: u.id, name: u.name, factor: u.factor, price: u.price, barcode: u.barcode ?? '', is_default: u.is_default })));
    await this.loadProfile(it.id);
  }
  async loadProfile(itemId: number) {
    try {
      const p = await this.api.get(`/items/${itemId}/units`, undefined, { quiet: true });
      this.profile.set(p); this.pAllowed.set(p.allowed_unit_ids);
      this.pDefaults.set({ purchase_unit_id: p.purchase_unit_id, wholesale_unit_id: p.wholesale_unit_id, retail_unit_id: p.retail_unit_id });
    } catch { this.profile.set(null); }
  }
  toggleUnit(id: number) {
    const next = this.pAllowed().includes(id) ? this.pAllowed().filter((x) => x !== id) : [...this.pAllowed(), id];
    this.pAllowed.set(next);
    // a default that is no longer allowed falls back to the metre
    const metre = (this.profile()?.units ?? []).find((u: any) => u.conversion === 'base')?.id;
    this.pDefaults.update((d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, next.includes(v) ? v : metre])));
  }
  setDefaultUnit(k: string, v: number) { this.pDefaults.update((d) => ({ ...d, [k]: v })); }
  async saveProfile() {
    const id = this.id();
    if (!id) return;
    try {
      const p = await this.api.req('PUT', `/items/${id}/units`, { allowed_unit_ids: this.pAllowed(), ...this.pDefaults(), version: this.profile().version });
      this.profile.set(p); this.ui.toast('حُفظت وحدات القماش', 'ok');
    } catch { await this.loadProfile(id); }
  }
  async save() {
    const units = this.units().filter((u) => u.name.trim());
    if (!this.nameAr().trim()) { this.ui.toast('أدخل الوصف العربي للصنف', 'bad'); return; }
    if (units.some((u) => !u.factor)) { this.ui.toast('أدخل العبوة لكل وحدة', 'bad'); return; }
    const qtyRaw = this.openingQty().trim();
    const costRaw = this.openingCost().trim();
    const openingQty = qtyRaw ? parseNum(qtyRaw) : null;
    const openingCost = costRaw ? parseNum(costRaw) : null;
    if (!this.id() && qtyRaw && (openingQty === null || Number.isNaN(openingQty))) { this.ui.toast('الكمية غير صالحة', 'bad'); return; }
    if (!this.id() && costRaw && (openingCost === null || Number.isNaN(openingCost) || openingCost < 0)) { this.ui.toast('التكلفة لا تكون سالبة', 'bad'); return; }
    if (!this.id() && openingQty && !this.warehouseId()) { this.ui.toast('حدد المستودع', 'bad'); return; }
    const body = { code: this.code() || undefined, name_ar: this.nameAr(), name_en: this.nameEn() || undefined, category_id: this.categoryId(), base_unit: units[0]?.name,
      vat_rate_pct: this.vat(), reorder_level: this.reorder() ?? undefined, units: units.map((u) => ({ ...u, factor: u.factor!, price: u.price ?? 0, barcode: u.barcode || undefined })),
      ...(this.estimateReason().trim() ? { estimate: this.estimate(), estimate_reason: this.estimateReason(), estimate_version: this.estimateVersion() } : {}),
      ...(!this.id() && (qtyRaw || costRaw) ? { opening_qty: qtyRaw ? String(openingQty) : undefined, opening_cost: costRaw ? String(openingCost) : undefined, warehouse_id: this.warehouseId() ?? undefined } : {}) };
    const it = this.id() ? await this.api.put(`/items/${this.id()}`, body) : await this.api.post('/items', body);
    this.ui.toast(`تم حفظ الصنف ${it.code}`, 'ok');
    await this.open(it.id);
    await this.reload();
  }
}
