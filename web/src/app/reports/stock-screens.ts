import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { journalUrl } from '../core/urls';
import { PAGE_STYLES, PurchasingCatalog, fmt, fmtQty } from '../purchasing/common';
import { Pager, Paging } from '../core/pager';
import { Whole, clientPage } from './filters';

// The stock and roll screens of the fix ledger 2026-10-22 (B12–B16): the roll register and a roll's card, roll lengths
// against stock, a shipment's cost sources and their fate, the stock valuation, and the payment-provider settlement.
// The reports only read; printing and exporting read the same rows. Loading is shown as loading, never as zero.

type State = 'idle' | 'loading' | 'ready' | 'failed';
const ROLL_STATUS: Record<string, string> = { available: 'متاحة', quarantine: 'معزولة للفحص', reserved: 'محجوزة', in_transit: 'بالطريق', exhausted: 'مستنفدة', returned: 'مرتجعة', consignment: 'أمانة' };

// a CSV of the rows on screen, with a BOM so a spreadsheet reads the Arabic
function exportCsv(name: string, head: string[], rows: (string | number | null | undefined)[][]) {
  const cell = (v: unknown) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csv = '﻿' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = `${name}-${today()}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const LOAD_STATE = `
  @if (state() === 'loading') { <div class="muted" role="status">جارٍ التحميل…</div> }
  @if (state() === 'failed') { <div class="banner bad" role="alert">تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }`;

// ================================================================ B12 rolls, energies and barcodes

@Component({
  selector: 'rolls-screen',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>اللفات والطاقات والباركود</h1></div>
    <div class="muted">قراءة فقط: اللفة الفعلية تنشأ من استلام معتمد، ولا تُنشأ هنا لفة بلا مصدر.</div>
    <div class="fields">
      <div class="f"><label>بحث (باركود، رقم المورد، الصنف)</label><input class="inp" [value]="f().q" (input)="set('q', v($event))" (keyup.enter)="search()" /></div>
      <div class="f"><label>الصنف</label><select class="inp" (change)="set('item_id', v($event))"><option value="">الكل</option>@for (i of cat.fabrics(); track i.id) { <option [value]="i.id" [selected]="+f().item_id === i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select></div>
      <div class="f"><label>المستودع</label><select class="inp" (change)="set('warehouse_id', v($event))"><option value="">الكل</option>@for (w of cat.lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="+f().warehouse_id === w.id">{{ w.name }}</option> }</select></div>
      <div class="f"><label>الحالة</label><select class="inp" (change)="set('status', v($event))"><option value="">الكل</option>@for (s of statuses; track s[0]) { <option [value]="s[0]" [selected]="f().status === s[0]">{{ s[1] }}</option> }</select></div>
    </div>
    <div class="row-actions"><button class="btn primary" (click)="search()"><icon name="search" />بحث</button><button class="btn" (click)="reset()">إعادة تعيين</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة</button><button class="btn" [disabled]="!rows().length" (click)="csv()">تصدير</button></div>
    ${LOAD_STATE}
    @if (state() === 'ready') {
      <div class="grid-wrap" style="max-height:48vh"><table class="grid"><thead><tr><th>الباركود</th><th>رقم المورد</th><th>الصنف</th><th>الشحنة</th><th>المستودع</th><th>الحالة</th>
        <th class="n">الطول التاريخي</th><th class="n">المملوك</th><th class="n">المعزول</th><th class="n">المحجوز</th><th class="n">المتاح</th><th>الأصل</th></tr></thead>
        <tbody>@for (r of all() ?? rows(); track r.id) { <tr [class.sel]="card()?.roll?.id === r.id" (click)="open(r.id)" style="cursor:pointer">
          <td class="ltr">{{ r.barcode }}</td><td class="ltr">{{ r.supplier_roll_no ?? '—' }}</td><td>{{ r.item_code }} — {{ r.item_name }}</td><td>{{ r.shipment_number ?? '—' }}</td><td>{{ r.warehouse_name ?? 'بالطريق' }}</td>
          <td>{{ st(r.status) }}</td><td class="n">{{ fq(r.original_length) }}</td><td class="n">{{ fq(r.remaining_length) }}</td><td class="n">{{ fq(r.held) }}</td><td class="n">{{ fq(r.reserved) }}</td><td class="n">{{ fq(r.available) }}</td>
          <td>{{ r.parent_id ? 'جزء من ' + r.parent_id : '' }}</td></tr>
        } @empty { <tr><td colspan="12" class="muted">لا لفات بهذه الشروط.</td></tr> }</tbody></table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
    }
    @if (card(); as c) {
      <div class="box"><h3>اللفة {{ c.roll.barcode }}</h3>
        <div class="sum"><span class="chip">{{ c.roll.item_code }} — {{ c.roll.item_name }}</span><span class="chip">الحالة {{ st(c.roll.status) }}</span><span class="chip">التاريخي {{ fq(c.roll.original_length) }} م</span>
          <span class="chip ok">المملوك {{ fq(c.roll.remaining_length) }} م</span><span class="chip">المحجوز {{ fq(c.roll.reserved) }}</span><span class="chip">المتاح {{ fq(c.roll.available) }}</span>
          @if (c.roll.shipment_id) { <a class="link" (click)="tabs.go('/purchases/shipments/' + c.roll.shipment_id)">الشحنة {{ c.roll.shipment_number }}</a> }
          @if (c.roll.parent_id) { <a class="link" (click)="open(c.roll.parent_id)">فتح الأصل</a> }</div>
        <div class="sub">الحركات</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>السبب</th><th class="n">الكمية</th><th>المصدر</th></tr></thead>
          <tbody>@for (m of c.moves; track m.id) { <tr><td>{{ reason(m.reason) }}</td><td class="n">{{ fq(m.qty) }}</td>
            <td>@if (m.pur_document_id) { <a class="link" (click)="tabs.go('/purchases/invoices/' + m.pur_document_id)">فتح المصدر ({{ m.pur_kind }} {{ m.pur_number }})</a> }
              @else if (m.sal_document_id) { <a class="link" (click)="openSale(m)">فتح المصدر ({{ m.sal_kind }} {{ m.sal_number }})</a> } @else { — }</td></tr> }</tbody></table></div>
        @if (c.events.length) { <div class="sub">أحداث الفحص والتجزئة</div>
          @for (e of c.events; track e.id) { <div class="hint">{{ e.kind }} {{ fq(e.metres) }} م — {{ e.reason ?? '' }} — {{ e.by_name ?? '' }}@if (e.new_roll_id && e.new_roll_id !== c.roll.id) { — <a class="link" (click)="open(e.new_roll_id)">الجزء</a> }</div> } }
        @if (c.reservations.length) { <div class="sub">الحجوزات</div>
          @for (x of c.reservations; track x.reservation_id) { <div class="hint"><a class="link" (click)="tabs.go('/sales/reservations/' + x.reservation_id)">{{ x.reference }}</a> — {{ x.party_name }} — محجوز {{ fq(x.metres) }} مستخدم {{ fq(x.used) }} محرر {{ fq(x.released) }}</div> } }
        @if (c.children.length) { <div class="sub">الأجزاء</div>
          @for (x of c.children; track x.id) { <div class="hint"><a class="link" (click)="open(x.id)">{{ x.barcode }}</a> — {{ fq(x.remaining_length) }} م — {{ st(x.status) }}</div> } }
        <div class="row-actions"><button class="btn" (click)="print()"><icon name="printer" />طباعة</button><button class="btn" (click)="card.set(null)">إغلاق</button></div>
      </div>
    }
  </div></div>`,
})
export class RollsScreen implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  statuses = Object.entries(ROLL_STATUS);
  f = signal({ q: '', item_id: '', warehouse_id: '', status: '' });
  rows = signal<any[]>([]); card = signal<any>(null); state = signal<State>('idle'); error = signal('');
  fq = fmtQty;
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  st(s: string) { return ROLL_STATUS[s] ?? s; }
  reason(r: string) { return ({ receipt: 'استلام', sale: 'بيع', legacy_sale: 'بيع', release: 'إفراج', supplier_return: 'مرتجع مورد', reconcile: 'مصالحة', dispatch: 'صرف', return: 'مرتجع عميل' } as Record<string, string>)[r] ?? r; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  // the register comes a page at a time; printing and exporting read every roll that matches
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set(await this.api.get('/stock/rolls', this.f(), { quiet: true })), () => this.all.set(null));
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); void this.cat.load(); void this.load(); }
  reset() { this.f.set({ q: '', item_id: '', warehouse_id: '', status: '' }); this.search(); }
  search() { this.paging.reset(); void this.load(); }
  async load() {
    this.state.set('loading');
    try { this.rows.set(this.paging.take(await this.api.get('/stock/rolls', { ...this.f(), ...this.paging.params() }, { quiet: true }))); this.state.set('ready'); } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  async open(id: number) { try { this.card.set(await this.api.get(`/stock/rolls/${id}`, {}, { quiet: true })); } catch (e) { this.error.set((e as Error).message); } }
  openSale(m: any) { this.tabs.go(m.sal_kind === 'invoice' ? `/sales/invoices/${m.sal_document_id}` : `/sales/receipts`); }
  print() { void this.whole.print(); }
  async csv() {
    const all: any[] = await this.api.get('/stock/rolls', this.f(), { quiet: true });
    exportCsv('rolls', ['الباركود', 'رقم المورد', 'الصنف', 'الشحنة', 'المستودع', 'الحالة', 'الطول التاريخي', 'المملوك', 'المعزول', 'المحجوز', 'المتاح'],
      all.map((r) => [r.barcode, r.supplier_roll_no, r.item_code, r.shipment_number, r.warehouse_name, this.st(r.status), r.original_length, r.remaining_length, r.held, r.reserved, r.available]));
  }
}

// ================================================================ B13 roll lengths and what is left

@Component({
  selector: 'roll-balances',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>اللفات والأطوال والمتبقي</h1></div>
    <div class="muted">طول كل لفة يُعد مرة واحدة ويُفصل حسب حالتها، بجانب رصيد الصنف في المكان نفسه. الفرق يُعرض ولا يُسوّى هنا.</div>
    <div class="fields">
      <div class="f"><label>الصنف</label><select class="inp" (change)="set('item_id', v($event))"><option value="">الكل</option>@for (i of cat.fabrics(); track i.id) { <option [value]="i.id" [selected]="+f().item_id === i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select></div>
      <div class="f"><label>الفرع</label><select class="inp" (change)="set('branch_id', v($event))"><option value="">الكل</option>@for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="+f().branch_id === b.id">{{ b.name }}</option> }</select></div>
      <div class="f"><label>المستودع</label><select class="inp" (change)="set('warehouse_id', v($event))"><option value="">الكل</option>@for (w of cat.lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="+f().warehouse_id === w.id">{{ w.name }}</option> }</select></div>
      <div class="f"><label>حالة اللفة</label><select class="inp" (change)="set('status', v($event))"><option value="">الكل</option><option value="available">متاحة</option><option value="quarantine">معزولة</option></select></div>
    </div>
    <div class="row-actions"><button class="btn primary" (click)="search()"><icon name="refresh" />تحديث التقرير</button><button class="btn" (click)="reset()">إعادة تعيين</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة</button><button class="btn" [disabled]="!d()?.rows?.length" (click)="csv()">تصدير</button>
      <button class="btn" (click)="tabs.go('/products-rolls')">عرض اللفات</button></div>
    ${LOAD_STATE}
    @if (state() === 'ready' && d(); as d) {
      @if (d.out_of_step) { <div class="banner warn">{{ d.out_of_step }} موقع يختلف فيه مجموع اللفات عن رصيد الصنف؛ يُصالح من شاشة فحص الشحنات بسبب ومستند.</div> }
      <div class="grid-wrap" style="max-height:60vh"><table class="grid"><thead><tr><th>الصنف</th><th>المكان</th><th class="n">اللفات</th><th class="n">أطوال اللفات</th><th class="n">المعزول</th><th class="n">المحجوز</th><th class="n">الحر</th><th class="n">رصيد الصنف</th><th class="n">الفرق</th></tr></thead>
        <tbody>@for (r of all() ?? d.rows; track r.item_id + '-' + r.warehouse_id) { <tr><td>{{ r.code }} — {{ r.name }}</td><td>{{ r.warehouse_name }}</td><td class="n">{{ r.roll_count }}</td><td class="n">{{ fq(r.rolls) }}</td>
          <td class="n">{{ fq(r.held) }}</td><td class="n">{{ fq(r.reserved) }}</td><td class="n">{{ fq(r.free) }}</td><td class="n">{{ fq(r.stock) }}</td><td class="n">@if (r.in_step) { — } @else { <b class="err">{{ fq(r.difference) }}</b> }</td></tr>
        } @empty { <tr><td colspan="9" class="muted">لا أرصدة بهذه الشروط.</td></tr> }</tbody></table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
    }
  </div></div>`,
})
export class RollBalances implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  f = signal({ item_id: '', branch_id: '', warehouse_id: '', status: '' });
  d = signal<any>(null); state = signal<State>('idle'); error = signal('');
  fq = fmtQty;
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); void this.cat.load(); void this.load(); }
  reset() { this.f.set({ item_id: '', branch_id: '', warehouse_id: '', status: '' }); this.search(); }
  // the server cuts the page (out_of_step counts every place); printing and exporting read every row
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set((await this.api.get('/stock/roll-balances', this.f(), { quiet: true })).rows), () => this.all.set(null));
  search() { this.paging.reset(); void this.load(); }
  async load() {
    this.state.set('loading');
    try { const d = await this.api.get('/stock/roll-balances', { ...this.f(), ...this.paging.params() }, { quiet: true }); this.paging.take(d); this.d.set(d); this.state.set('ready'); } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  print() { void this.whole.print(); }
  async csv() {
    const all = (await this.api.get('/stock/roll-balances', this.f(), { quiet: true })).rows as any[];
    exportCsv('roll-balances', ['الصنف', 'المكان', 'اللفات', 'أطوال اللفات', 'المعزول', 'المحجوز', 'الحر', 'رصيد الصنف', 'الفرق'],
      all.map((r: any) => [r.code, r.warehouse_name, r.roll_count, r.rolls, r.held, r.reserved, r.free, r.stock, r.difference]));
  }
}

// ================================================================ B14 / B18 cost sources and allocation

@Component({
  selector: 'cost-sources',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>مصادر التكلفة والتخصيص</h1></div>
    <div class="muted">كل مصدر بسطره وعملته وطريقته؛ ثم مصير التكلفة المستلمة: قائم في المخزون أو خرج (بيع/مرتجع/فقد) بحسب أمتار لفات الشحنة، والمتبقي غير المستلم في وسيط الشحنات.</div>
    <div class="fields"><div class="f"><label>الشحنة</label><select class="inp" (change)="shipment.set(+v($event) || null); load()"><option value="">اختر الشحنة</option>
      @for (s of shipments(); track s.id) { <option [value]="s.id" [selected]="s.id === shipment()">{{ s.number }} — {{ s.name }}</option> }</select></div></div>
    <div class="row-actions"><button class="btn primary" [disabled]="!shipment()" (click)="load()"><icon name="refresh" />تحديث التقرير</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة</button><button class="btn" [disabled]="!d()" (click)="csv()">تصدير</button>
      @if (shipment()) { <button class="btn" (click)="tabs.go('/purchases/shipments/' + shipment())">فتح الشحنة</button> }</div>
    ${LOAD_STATE}
    @if (state() === 'ready' && d(); as d) {
      <div class="sub">المصادر</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>السطر</th><th>الوصف</th><th>النوع</th><th>الصنف</th><th>العملة</th><th class="n">الأصل</th><th class="n">بالريال</th><th class="n">أهلية الضريبة %</th><th></th></tr></thead>
        <tbody>@for (s of d.sources; track s.id) { <tr><td><a class="link" (click)="tabs.go('/purchases/invoices/' + s.document_id)">{{ s.doc_kind }} {{ s.doc_number }}</a> <span class="muted ltr">{{ s.external_ref ?? '' }}</span></td>
          <td>{{ s.line_no ?? '—' }}</td><td>{{ s.description ?? '—' }}</td><td>{{ kind(s.kind) }}</td><td>{{ s.item_code ?? '—' }}</td><td>{{ s.currency }}</td><td class="n">{{ s.original_net ? fmt(s.original_net) : '—' }}</td>
          <td class="n">{{ fmt(s.base_amount) }}</td><td class="n">{{ s.recoverable_pct ?? '—' }}</td><td>@if (s.entry_number) { <a class="link" (click)="tabs.go(journal(s.entry_number))">عرض القيد</a> }</td></tr> }</tbody>
        <tfoot><tr><td colspan="7">المجموع</td><td class="n">{{ fmt(d.totals.sources) }}</td><td colspan="2"></td></tr></tfoot></table></div>
      @if (d.version; as v) {
        <div class="sub">نسخة التوزيع المعتمدة {{ v.id }} — {{ v.method }}{{ v.label ? ' — ' + v.label : '' }}</div>
        @if (v.manual) { <div class="hint">يدوي: {{ v.manual.reason }} — المؤيد {{ v.manual.evidence }} — اعتمده {{ v.manual.approved_by }}</div> }
        @if (v.pools) { @for (p of v.pools; track p.source_id) { <div class="hint">المصدر {{ p.source_id }} بطريقة {{ p.method }}: {{ fmt(p.amount) }}</div> } }
      } @else { <div class="banner warn">لا نسخة توزيع معتمدة بعد.</div> }
      <div class="sub">الأصناف ومصير التكلفة</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">الأمتار</th><th class="n">المستلم م</th><th class="n">التكلفة المحملة</th><th class="n">المستلم (تكلفة)</th><th class="n">غير المستلم (وسيط)</th>
        <th class="n">القائم في لفات الشحنة م</th><th class="n">تكلفة المخزون القائم</th><th class="n">تكلفة ما خرج</th><th>تكاليف لاحقة: مخزون / مباع / غير مستلم</th></tr></thead>
        <tbody>@for (i of d.items; track i.item_id) { <tr><td>{{ i.code }} — {{ i.name }}</td><td class="n">{{ fq(i.metres) }}</td><td class="n">{{ fq(i.received_metres) }}</td><td class="n">{{ fmt(i.landed) }}</td>
          <td class="n">{{ fmt(i.received_cost) }}</td><td class="n">{{ fmt(i.unreceived_cost) }}</td><td class="n">{{ fq(i.on_hand_metres) }}</td><td class="n">{{ fmt(i.standing_cost) }}</td><td class="n">{{ fmt(i.left_cost) }}</td>
          <td>{{ fmt(i.later.stock) }} / {{ fmt(i.later.cogs) }} / {{ fmt(i.later.unreceived) }}</td></tr> }</tbody>
        <tfoot><tr><td colspan="3">المجموع</td><td class="n">{{ fmt(d.totals.landed) }}</td><td class="n">{{ fmt(d.totals.received) }}</td><td class="n">{{ fmt(d.totals.unreceived) }}</td><td></td>
          <td class="n">{{ fmt(d.totals.standing) }}</td><td class="n">{{ fmt(d.totals.left) }}</td><td></td></tr></tfoot></table></div>
      <div class="hint">{{ d.note }}</div>
    }
  </div></div>`,
})
export class CostSources implements OnInit {
  tabId = input.required<number>();
  shipmentIn = input<number | null>(null);
  api = inject(Api); tabs = inject(Tabs);
  fmt = fmt; fq = fmtQty; journal = journalUrl;
  shipments = signal<any[]>([]); shipment = signal<number | null>(null); d = signal<any>(null); state = signal<State>('idle'); error = signal('');
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  kind(k: string) { return ({ goods: 'بضاعة', direct: 'مباشر', shared: 'مشترك' } as Record<string, string>)[k] ?? k; }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() });
    this.shipments.set(await this.api.get('/purchasing/shipments', {}, { quiet: true }).catch(() => []));
    if (this.shipmentIn()) { this.shipment.set(this.shipmentIn()); await this.load(); }
  }
  async load() {
    if (!this.shipment()) { this.d.set(null); this.state.set('idle'); return; }
    this.state.set('loading');
    try { this.d.set(await this.api.get('/stock/cost-sources', { shipment_id: this.shipment() }, { quiet: true })); this.state.set('ready'); } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  print() { window.print(); }
  csv() {
    const d = this.d();
    exportCsv(`cost-sources-${d.shipment.number}`, ['الصنف', 'الأمتار', 'التكلفة المحملة', 'المستلم', 'غير المستلم', 'القائم م', 'تكلفة القائم', 'تكلفة ما خرج'],
      d.items.map((i: any) => [i.code, i.metres, i.landed, i.received_cost, i.unreceived_cost, i.on_hand_metres, i.standing_cost, i.left_cost]));
  }
}

// ================================================================ B15 stock valuation and average cost

@Component({
  selector: 'stock-valuation',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>قيمة المخزون ومتوسط التكلفة</h1></div>
    <div class="muted">الكمية والقيمة المحفوظتان لكل صنف؛ المتوسط للعرض ولا تُعاد منه القيمة. المعلق بالسالب والبضاعة المملوكة بالطريق مستقلان.</div>
    <div class="fields">
      <div class="f"><label>تاريخ الأستاذ</label><input class="inp" type="date" [value]="f().date" (change)="set('date', v($event))" /></div>
      <div class="f"><label>الفرع</label><select class="inp" (change)="set('branch_id', v($event))"><option value="">الكل</option>@for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="+f().branch_id === b.id">{{ b.name }}</option> }</select></div>
      <div class="f"><label>المستودع</label><select class="inp" (change)="set('warehouse_id', v($event))"><option value="">الكل</option>@for (w of cat.lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="+f().warehouse_id === w.id">{{ w.name }}</option> }</select></div>
      <div class="f"><label>الصنف</label><select class="inp" (change)="set('item_id', v($event))"><option value="">الكل</option>@for (i of cat.fabrics(); track i.id) { <option [value]="i.id" [selected]="+f().item_id === i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select></div>
    </div>
    <div class="row-actions"><button class="btn primary" (click)="search()"><icon name="refresh" />تحديث التقرير</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة</button><button class="btn" [disabled]="!d()?.rows?.length" (click)="csv()">تصدير</button></div>
    ${LOAD_STATE}
    @if (state() === 'ready' && d(); as d) {
      <div class="sum"><span class="chip ok">قيمة الأصناف {{ fmt(d.totals.value) }}</span><span class="chip">المعلق بالسالب {{ fmt(d.totals.pending_value) }}</span><span class="chip">بالطريق {{ fmt(d.totals.transit_value) }}</span>
        <span class="chip">الأستاذ: مخزون 11301 {{ fmt(d.ledger['11301']) }}</span><span class="chip">بضاعة بالطريق 11303 {{ fmt(d.ledger['11303']) }}</span><span class="chip">وسيط الشحنات 11701 {{ fmt(d.ledger['11701']) }}</span></div>
      <div class="grid-wrap" style="max-height:60vh"><table class="grid"><thead><tr><th>الصنف</th><th class="n">الكمية م</th><th class="n">القيمة</th><th class="n">متوسط المتر</th><th class="n">معلق بالسالب م / قيمة</th><th>الأماكن</th><th></th></tr></thead>
        <tbody>@for (r of all() ?? d.rows; track r.item_id) { <tr><td>{{ r.code }} — {{ r.name }}</td><td class="n">{{ fq(r.qty) }}</td><td class="n">{{ fmt(r.value) }}</td><td class="n">{{ r.average ? fmt(r.average) : '—' }}</td>
          <td class="n">{{ fq(r.pending_qty) }} / {{ fmt(r.pending_value) }}</td>
          <td>@for (p of r.places; track p.warehouse_id) { <span class="chip">{{ p.warehouse_name }}: {{ fq(p.qty) }} م · {{ fmt(p.value) }}</span> }</td>
          <td><a class="link" (click)="tabs.go('/products/items/' + r.item_id + '?mode=view')">فتح المصدر</a></td></tr>
        } @empty { <tr><td colspan="7" class="muted">لا أرصدة.</td></tr> }</tbody></table></div>
      @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
      <div class="hint">{{ d.note }}</div>
    }
  </div></div>`,
})
export class StockValuation implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; fq = fmtQty;
  f = signal({ date: today(), branch_id: '', warehouse_id: '', item_id: '' });
  d = signal<any>(null); state = signal<State>('idle'); error = signal('');
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); void this.cat.load(); void this.load(); }
  // the server cuts the page; the totals and ledger figures it sends are over every item. Print/export read every row.
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set((await this.api.get('/stock/valuation', this.f(), { quiet: true })).rows), () => this.all.set(null));
  search() { this.paging.reset(); void this.load(); }
  async load() {
    this.state.set('loading');
    try { const d = await this.api.get('/stock/valuation', { ...this.f(), ...this.paging.params() }, { quiet: true }); this.paging.take(d); this.d.set(d); this.state.set('ready'); } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  print() { void this.whole.print(); }
  async csv() {
    const all = (await this.api.get('/stock/valuation', this.f(), { quiet: true })).rows as any[];
    exportCsv('stock-valuation', ['الصنف', 'الكمية', 'القيمة', 'المتوسط', 'معلق كمية', 'معلق قيمة'], all.map((r: any) => [r.code, r.qty, r.value, r.average, r.pending_qty, r.pending_value]));
  }
}

// ================================================================ B16 card and payment-method settlements

@Component({
  selector: 'card-settlements',
  imports: [Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>تسوية تحصيل البطاقات ووسائل الدفع</h1></div>
    <div class="muted">حق مزود الدفع يبقى في 11604 حتى يصل كشفه: مدين البنك بالصافي ومدين رسوم البطاقات / دائن حق المزود بالإجمالي. لا يمس العملاء ولا الإيراد ولا ضريبة البيع.</div>
    ${LOAD_STATE}
    @if (state() === 'ready') {
      <div class="grid-wrap" style="max-height:40vh"><table class="grid"><thead><tr><th></th><th>سند القبض</th><th>التاريخ</th><th>العميل</th><th>الفرع</th><th>الوسيلة</th><th>مرجع العملية</th><th class="n">المبلغ</th><th class="n">المسوى</th><th class="n">المتاح</th><th class="n">يسوى الآن</th></tr></thead>
        <tbody>@for (r of pageRows(); track r.payment_id) { <tr><td><input type="checkbox" [checked]="pick()[r.payment_id] != null" (change)="toggle(r, $any($event.target).checked)" /></td>
          <td>@if (r.entry_number) { <a class="link" (click)="tabs.go(journal(r.entry_number))">{{ r.number }}</a> } @else { {{ r.number }} }</td><td class="ltr">{{ r.date }}</td><td>{{ r.party_name ?? '—' }}</td><td>{{ r.branch_name ?? '—' }}</td><td>{{ r.method === 'mada' ? 'مدى' : 'بطاقة' }}</td>
          <td class="ltr">{{ r.provider_ref ?? '—' }}</td><td class="n">{{ fmt(r.amount) }}</td><td class="n">{{ fmt(r.settled) }}</td><td class="n">{{ fmt(r.open) }}</td>
          <td class="c-input">@if (pick()[r.payment_id] != null) { <input class="n" [value]="pick()[r.payment_id]" (input)="setPick(r.payment_id, v($event))" /> }</td></tr>
        } @empty { <tr><td colspan="11" class="muted">لا حقوق مزودين غير مسواة.</td></tr> }</tbody></table></div>
      <pager [paging]="paging" />
      <div class="fields">
        <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="f().date" (change)="set('date', v($event))" /></div>
        <div class="f"><label>الفرع</label><select class="inp" (change)="set('branch', v($event))">
          <option value="">{{ pickedBranches().length > 1 ? 'اختر الفرع — السندات من أكثر من فرع' : 'فرع سندات القبض' }}</option>
          @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === f().branch">{{ b.name }}</option> }</select></div>
        <div class="f"><label>مرجع كشف المزود</label><input class="inp ltr" [value]="f().statement" (input)="set('statement', v($event))" /></div>
        <div class="f"><label>البنك</label><select class="inp" (change)="set('bank', v($event))"><option value="">اختر البنك</option>@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="+f().bank === a.id">{{ a.code }} {{ a.name }}</option> }</select></div>
        <div class="f"><label>رسوم المزود</label><input class="inp ltr" [value]="f().fee" (input)="set('fee', v($event))" /></div>
        <div class="f"><label>مؤيد الرسوم</label><input class="inp" [value]="f().evidence" (input)="set('evidence', v($event))" /></div>
      </div>
      <div class="hint">الإجمالي {{ fmt(gross()) }} · الصافي للبنك {{ fmt(net()) }}. الرسم بلا ضريبة ما لم يصدر المزود مستندًا ضريبيًا.</div>
      @if (fp() && fp() !== key()) { <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات. أعد المعاينة.</div> }
      @else if (fp()) { <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
        <tbody>@for (r of preview(); track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit ?? '' }}</td><td class="n">{{ r.credit ?? '' }}</td></tr> }</tbody></table></div> }
      @if (error()) { <div class="banner bad">{{ error() }}</div> }
      @if (done(); as x) { <div class="banner info">اعتُمدت التسوية {{ x.number }} — صافي {{ fmt(x.net) }}@if (x.entry_number) { — <a class="link" (click)="tabs.go(journal(x.entry_number))">عرض القيد {{ x.entry_number }}</a> }</div> }
      <div class="row-actions"><button class="btn" [disabled]="busy()" (click)="go(true)">معاينة تسوية التحصيل</button>
        <button class="btn primary" [disabled]="busy() || !fp() || fp() !== key()" (click)="go(false)">اعتماد تسوية التحصيل</button></div>
    }
  </div></div>`,
})
export class CardSettlements implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; journal = journalUrl;
  rows = signal<any[]>([]); pick = signal<Record<number, string>>({}); state = signal<State>('idle'); error = signal(''); busy = signal(false); done = signal<any>(null);
  // every open right stays loaded (the picks, their branches and the gross span pages); only the table shows a page
  paging = new Paging(); pageRows = clientPage(this.paging, this.rows);
  f = signal({ date: today(), statement: '', bank: '', fee: '', evidence: '', branch: '' });
  // the branches of the receipts picked: one branch is the settlement's own; several need it named
  pickedBranches = computed(() => [...new Set(this.rows().filter((r) => this.pick()[r.payment_id] != null).map((r) => r.branch_id).filter((b) => b != null))]);
  preview = signal<any[]>([]); fp = signal('');
  private request = requestId();
  gross = computed(() => Object.values(this.pick()).reduce((t, v) => t + (Number(v) || 0), 0));
  net = computed(() => this.gross() - (Number(this.f().fee) || 0));
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  toggle(r: any, on: boolean) { const p = { ...this.pick() }; if (on) p[r.payment_id] = r.open; else delete p[r.payment_id]; this.pick.set(p); }
  setPick(id: number, val: string) { this.pick.update((p) => ({ ...p, [id]: val })); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); void this.cat.load(); void this.load(); }
  async load() {
    this.state.set('loading');
    try { this.rows.set(await this.api.get('/sales/provider-rights', {}, { quiet: true })); this.state.set('ready'); } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  private body() {
    const f = this.f();
    return { date: f.date, statement_ref: f.statement.trim(), bank_account_id: f.bank ? +f.bank : undefined, branch_id: f.branch ? +f.branch : undefined, fee: f.fee.trim() || undefined, fee_evidence: f.evidence.trim() || undefined,
      payments: Object.entries(this.pick()).map(([payment_id, amount]) => ({ payment_id: +payment_id, amount })) };
  }
  key() { return JSON.stringify(this.body()); }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    try {
      if (dry) { const r = await this.api.post('/sales/card-settlements?dry_run=1', this.body(), { quiet: true }); this.preview.set(r.preview ?? []); this.fp.set(this.key()); return; }
      const r = await this.api.postOperation('/sales/card-settlements', { ...this.body(), request_id: this.request }, { quiet: true });
      this.done.set(r); this.fp.set(''); this.pick.set({}); this.request = requestId(); await this.load();
    } catch (e) { this.error.set((e as Error).message); if (dry) this.fp.set(''); } finally { this.busy.set(false); }
  }
}
