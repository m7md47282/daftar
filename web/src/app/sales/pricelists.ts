import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { PAGE_STYLES, SalesCatalog, fmt } from './common';

// Sales → price lists (COM-04): a list keeps versions; an approved version is never edited, a change is a new version.
// Approving or stopping a list posts nothing and never rewrites the price a document already used.
const STATE: Record<string, string> = { draft: 'مسودة', approved: 'معتمد', stopped: 'موقوف', superseded: 'إصدار سابق', effective: 'ساري', not_started: 'لم يبدأ', expired: 'منتهي' };
type PLine = { item_id: number | null; unit_id: number | null; price: string; min_qty: string; min_unit_id: number | null; max_discount: string; min_price: string };
const blankLine = (): PLine => ({ item_id: null, unit_id: null, price: '', min_qty: '0', min_unit_id: null, max_discount: '', min_price: '' });

@Component({
  selector: 'price-list-card',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / قوائم الأسعار / {{ h().code || 'قائمة جديدة' }}</div>
    @if (loadError()) { <div class="banner bad">{{ loadError() }}</div> }
    <div class="head"><h1>{{ h().name || 'قائمة أسعار جديدة' }}</h1>
      @if (saved(); as s) { <span class="chip" [class.ok]="s.list.status === 'approved'">{{ st(s.list.state) }}</span><span class="chip">إصدار {{ s.list.version }}</span> }</div>
    @if (saved()?.conflicts?.length) { <div class="banner bad">يوجد تعارض غير محسوم مع: @for (x of saved().conflicts; track $index) { {{ x.code }} إصدار {{ x.version }} } — احسم التعارض قبل الاعتماد.</div> }
    <div class="fields">
      <div class="f"><label>الرمز</label><input class="inp ltr" [readonly]="ro()" [value]="h().code" (input)="upd('code', v($event))" /></div>
      <div class="f"><label>الاسم</label><input class="inp" [readonly]="ro()" [value]="h().name" (input)="upd('name', v($event))" /></div>
      <div class="f"><label>العملة</label><select class="inp ltr" [disabled]="ro()" (change)="upd('currency', v($event))">@for (k of cat.currencies(); track k) { <option [value]="k" [selected]="k === h().currency">{{ k }}</option> }</select></div>
      <div class="f"><label>النطاق</label><select class="inp" [disabled]="ro()" (change)="upd('scope', v($event))"><option value="general" [selected]="h().scope === 'general'">عام</option>
        <option value="group" [selected]="h().scope === 'group'">مجموعة عملاء</option><option value="customer" [selected]="h().scope === 'customer'">عميل</option></select></div>
      @if (h().scope === 'customer') { <div class="f"><label>العميل</label><select class="inp" [disabled]="ro()" (change)="upd('party_id', +v($event) || null)"><option value="">اختر</option>
        @for (c of cat.customers(); track c.id) { <option [value]="c.id" [selected]="c.id === h().party_id">{{ c.name }}</option> }</select></div> }
      @if (h().scope === 'group') { <div class="f"><label>المجموعة</label><input class="inp" [readonly]="ro()" [value]="h().customer_group" (input)="upd('customer_group', v($event))" /></div> }
      <div class="f"><label>الفرع</label><select class="inp" [disabled]="ro()" (change)="upd('branch_id', +v($event) || null)"><option value="">كل الفروع</option>
        @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === h().branch_id">{{ b.name }}</option> }</select></div>
      <div class="f"><label>بداية السريان</label><input class="inp" type="date" [readonly]="ro()" [value]="h().valid_from" (change)="upd('valid_from', v($event))" /></div>
      <div class="f"><label>نهاية السريان</label><input class="inp" type="date" [readonly]="ro()" [value]="h().valid_to" (change)="upd('valid_to', v($event))" /></div>
      <div class="f"><label>الأسعار شاملة الضريبة</label><input type="checkbox" [disabled]="ro()" [checked]="h().tax_inclusive" (change)="upd('tax_inclusive', $any($event.target).checked)" /></div>
    </div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>#</th><th>الصنف / الخدمة</th><th>وحدة السعر</th><th class="n">السعر</th><th class="n">حد الشريحة</th><th>وحدة الحد</th><th class="n">حد الخصم %</th><th class="n">أدنى سعر</th><th></th></tr></thead>
      <tbody>@for (l of lines(); track $index; let i = $index) {
        <tr><td>{{ i + 1 }}</td>
          <td><select class="inp" [disabled]="ro()" (change)="updL(i, 'item_id', +v($event) || null)"><option value="">اختر</option>
            @for (it of cat.items(); track it.id) { <option [value]="it.id" [selected]="it.id === l.item_id">{{ it.sku }} — {{ it.name_ar }}</option> }</select></td>
          <td><select class="inp" [disabled]="ro()" (change)="updL(i, 'unit_id', +v($event) || null)"><option value="">—</option>
            @for (u of cat.item(l.item_id)?.units ?? []; track u.id) { <option [value]="u.id" [selected]="u.id === l.unit_id">{{ u.name_ar }}</option> }</select></td>
          <td><input class="inp n" [readonly]="ro()" [value]="l.price" (input)="updL(i, 'price', v($event))" /></td>
          <td><input class="inp n" [readonly]="ro()" [value]="l.min_qty" (input)="updL(i, 'min_qty', v($event))" /></td>
          <td><select class="inp" [disabled]="ro()" (change)="updL(i, 'min_unit_id', +v($event) || null)"><option value="">وحدة السعر</option>
            @for (u of cat.item(l.item_id)?.units ?? []; track u.id) { <option [value]="u.id" [selected]="u.id === l.min_unit_id">{{ u.name_ar }}</option> }</select></td>
          <td><input class="inp n" [readonly]="ro()" [value]="l.max_discount" (input)="updL(i, 'max_discount', v($event))" /></td>
          <td><input class="inp n" [readonly]="ro()" [value]="l.min_price" (input)="updL(i, 'min_price', v($event))" /></td>
          <td>@if (!ro()) { <button class="btn sm" (click)="lines.set(lines().filter((_, j) => j !== i))"><icon name="trash" />حذف</button> }</td></tr>
      }</tbody></table></div>
    @if (!ro()) { <button class="btn sm" (click)="lines.set([...lines(), blank()])"><icon name="plus" />إضافة بند إلى القائمة</button> }
    @if (saved(); as s) {
      <div class="sub">الإصدارات</div>
      <div class="row-actions">@for (x of s.versions; track x.id) { <a class="link" (click)="tabs.go('/sales/price-lists/' + x.id)">إصدار {{ x.version }} ({{ st(x.status) }})</a> }</div>
    }
    <div class="sub">اختبار السعر المقترح (قراءة فقط)</div>
    <div class="filters"><select class="inp" (change)="probe.set({ ...probe(), party_id: v($event) })"><option value="">بلا عميل</option>
        @for (c of cat.customers(); track c.id) { <option [value]="c.id">{{ c.name }}</option> }</select>
      <select class="inp" (change)="probe.set({ ...probe(), item_id: v($event) })"><option value="">الصنف</option>@for (it of cat.items(); track it.id) { <option [value]="it.id">{{ it.sku }}</option> }</select>
      <select class="inp" (change)="probe.set({ ...probe(), unit_id: v($event) })"><option value="">الوحدة</option>@for (u of cat.item(+probe().item_id)?.units ?? []; track u.id) { <option [value]="u.id">{{ u.name_ar }}</option> }</select>
      <input class="inp" placeholder="الكمية" (input)="probe.set({ ...probe(), qty: v($event) })" />
      <input class="inp" type="date" [value]="probe().date" (change)="probe.set({ ...probe(), date: v($event) })" />
      <button class="btn sm" (click)="test()">اختبار السعر المقترح</button></div>
    @if (probeResult(); as r) { <div class="hint">@if (r.price) { {{ r.price }} — {{ r.label }} @if (r.source?.min_qty) { (حد {{ r.source.min_qty }}) } } @else { {{ r.label }}: {{ r.reasons.join('، ') }} }</div> }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!ro()) { <button class="btn primary" [disabled]="busy()" (click)="save()"><icon name="save" />حفظ مسودة</button> }
    @if (saved()?.can?.approve) { <button class="btn" [disabled]="busy()" (click)="approve()">اعتماد إصدار القائمة</button> }
    @if (saved()?.can?.version) { <button class="btn" (click)="version()">إنشاء إصدار جديد للقائمة</button> }
    @if (saved()?.can?.stop) { <button class="btn" (click)="stop()">إيقاف إصدار القائمة</button> }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class PriceListCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; blank = blankLine;
  h = signal<any>({ code: '', name: '', currency: 'SAR', scope: 'general', party_id: null, customer_group: '', branch_id: null, valid_from: today(), valid_to: '', tax_inclusive: false });
  lines = signal<PLine[]>([blankLine()]); saved = signal<any>(null);
  probe = signal<any>({ party_id: '', item_id: '', unit_id: '', qty: '', date: today() }); probeResult = signal<any>(null);
  error = signal(''); loadError = signal(''); busy = signal(false);
  ro() { return !!this.saved() && !this.saved().can.edit; }
  st(s: string) { return STATE[s] ?? s; }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  upd(k: string, val: any) { this.h.update((x) => ({ ...x, [k]: val })); }
  updL(i: number, k: keyof PLine, val: any) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); }
  async ngOnInit() { await this.cat.load().catch(() => null); if (this.cur()) await this.reload(); }
  async reload() {
    try {
      const s = await this.api.get(`/sales/price-lists/${this.cur()}`, {}, { quiet: true });
      this.saved.set(s);
      this.h.set({ ...s.list, valid_to: s.list.valid_to ?? '', customer_group: s.list.customer_group ?? '' });
      this.lines.set(s.lines.map((l: any) => ({ item_id: l.item_id, unit_id: l.unit_id, price: l.price ?? '', min_qty: l.min_qty, min_unit_id: l.min_unit_id, max_discount: l.max_discount ?? '', min_price: l.min_price ?? '' })));
    } catch (e) { this.loadError.set((e as Error).message); }
  }
  private body() { return { ...this.h(), valid_to: this.h().valid_to || undefined, lines: this.lines() }; }
  async save() {
    this.busy.set(true); this.error.set('');
    try {
      const s = this.cur() ? await this.api.put(`/sales/price-lists/${this.cur()}`, this.body()) : await this.api.post('/sales/price-lists', this.body());
      this.ui.toast('حُفظت مسودة القائمة؛ لا تقترح أسعارًا قبل الاعتماد', 'ok');
      if (!this.cur()) { this.rid.set(s.list.id); this.tabs.retarget(this.tabId(), `/sales/price-lists/${s.list.id}`, s.list.code); }
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async approve() {
    this.busy.set(true);
    try { await this.api.post(`/sales/price-lists/${this.cur()}/approve`); this.ui.toast('اعتُمد إصدار القائمة', 'ok'); await this.reload(); await this.cat.load(true); }
    catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async version() {
    const reason = await this.ui.prompt('إصدار جديد', 'ينشأ إصدار مسودة يحتفظ بمرجع السابق؛ المستندات السابقة تبقى على إصدارها.', 'السبب', 'إنشاء', { required: true });
    if (!reason) return;
    try { const s = await this.api.post(`/sales/price-lists/${this.cur()}/version`, { reason }); this.tabs.go(`/sales/price-lists/${s.list.id}`); } catch { /* shown */ }
  }
  async stop() {
    const reason = await this.ui.prompt('إيقاف الإصدار', 'يمنع الاقتراحات الجديدة من تاريخه؛ لا يعيد تسعير المستندات.', 'السبب', 'إيقاف', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/price-lists/${this.cur()}/stop`, { reason, from: today() }); await this.reload(); } catch { /* shown */ }
  }
  async test() {
    try { this.probeResult.set(await this.api.get('/sales/price-suggest', this.probe(), { quiet: true })); } catch (e) { this.probeResult.set({ label: 'تعذر', reasons: [(e as Error).message] }); }
  }
}
