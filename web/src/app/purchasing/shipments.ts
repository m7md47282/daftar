import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FEATURES } from '../core/features';
import { requestId } from '../core/request-id';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { journalUrl } from '../core/urls';
import { AllocationCompare } from '../docs/allocation-compare';
import { RecordFiles } from './record-files';
import { DOC_KIND, ExportAll, LOGISTICS, OWNERSHIP, PAGE_STYLES, PurchasingCatalog, Sliced, fmt, fmtQty } from './common';

// Shipments on the purchasing engine (handoff files 04, 06, 07, 08): the list (/purchases/shipments), a new shipment
// (/purchases/shipments/new, ?order=<id>) and one shipment (/purchases/shipments/<id>, ?tab=documents|allocation|receipts|variances|close).
// Opening a shipment or linking an order posts nothing; costs, allocation and receipts each post through the engine.

const LIST = '/purchases/shipments';
const TABS = [['main', 'البيانات والأوامر'], ['documents', 'المستندات والتكاليف'], ['allocation', 'التوزيع'], ['receipts', 'الاستلام والمطابقة'],
  ['variances', 'الفروقات والمطالبات'], ['close', 'الإقفال والسجل والقيود']] as const;

@Component({
  selector: 'shipment-list',
  imports: [Icon, ExportAll, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الشحنات / قائمة الشحنات</div>
    <div class="head"><h1>{{ title() }}</h1><span style="flex:1"></span>
      <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />فتح شحنة <span class="k">F2</span></button></div>
    <div class="muted">{{ hint() }}</div>
    <div class="filters" role="search">
      <input class="inp" style="min-width:240px" placeholder="الشحنة أو الأمر أو المورد" aria-label="بحث" [value]="f().q" (input)="set('q', v($event))" (keydown.enter)="search()" />
      <select class="inp" aria-label="المورد" (change)="set('party_id', v($event))"><option value="">كل الموردين</option>
        @for (s of cat.suppliers(); track s.id) { <option [value]="s.id">{{ s.name }}</option> }</select>
      <select class="inp" aria-label="الحالة" (change)="set('status', v($event))"><option value="">كل الشحنات</option><option value="open" [selected]="f().status === 'open'">مفتوحة</option><option value="closed">مقفلة</option></select>
      <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><export-all name="الشحنات" [full]="exportFull" />
    </div>
    @if (waiting().length) {
      <div class="sub" style="font-weight:600">أوامر شراء معتمدة بانتظار ربطها بشحنة</div>
      <div class="row-actions">@for (o of waiting(); track o.id) {
        <span class="chip"><a class="link" (click)="tabs.go('/purchases/orders/' + o.id)">{{ o.reference }}</a> {{ o.party_name }} <button class="btn sm" (click)="tabs.go(list + '/new?order=' + o.id)">فتح شحنة له</button></span>
      }</div>
    }
    @if (state() === 'loading') { <div class="state">جارٍ التحميل…</div> }
    @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (!rows().length) { <div class="state">لا توجد شحنات مطابقة.</div> }
    @else {
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الشحنة</th><th>الفرع والتاريخ</th><th>الموردون</th><th>أوامر الشراء</th><th>النقل</th><th>الملكية</th><th class="n">المستندات</th><th class="n">التكلفة المؤهلة</th><th class="n">التكلفة المستلمة (تاريخية)</th><th class="n">تكلفة المخزون القائم</th><th class="n">تكلفة البضاعة الخارجة</th><th>الحالة</th></tr></thead>
        <tbody>@for (r of rows(); track r.id) {
          <tr>
            <td><a class="link" (click)="open(r)">{{ r.number }}</a> {{ r.name }}</td>
            <td>{{ cat.branchName(r.branch_id) }} <span class="muted ltr">{{ r.date ?? '' }}</span></td>
            <td>{{ suppliers(r) }}</td>
            <td>@for (o of r.orders; track o.id) { <a class="link" (click)="tabs.go('/purchases/orders/' + o.id)">{{ o.reference }}</a>&nbsp; } @empty { — }</td>
            <td>{{ logistics(r.logistics_status) }}</td>
            <td>{{ ownership(r.ownership) }}</td>
            <td class="n">{{ r.document_count }}</td>
            <td class="n">{{ fmt(r.cost_base) }}</td>
            <td class="n">{{ fmt(r.cost_taken) }}</td>
            <td class="n">{{ fmt(r.cost_standing) }}</td>
            <td class="n"><a class="link" title="المصالحة: مصادر التكلفة ومصيرها" (click)="tabs.go('/reports-shipment-cost-sources?shipment=' + r.id)">{{ fmt(r.cost_left) }}</a></td>
            <td><span class="chip" [class.ok]="r.closed">{{ r.closed ? 'مقفلة' : 'مفتوحة' }}</span></td>
          </tr>
        }</tbody>
      </table></div>
      <pager [paging]="paging" (changed)="load()" />
    }
  </div>
  <div class="actions">
    <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />فتح شحنة</button>
    <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class ShipmentList implements OnInit {
  tabId = input.required<number>();
  // which shipment page of the menu opened the list; each opens the card on its own tab
  focus = input<string>('main');
  api = inject(Api); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt;
  f = signal({ q: '', status: 'open', party_id: '' });
  rows = signal<any[]>([]); waiting = signal<any[]>([]); state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal(''); paging = new Paging();
  title = computed(() => ({ main: 'قائمة الشحنات', documents: 'مستندات الشحنات وتكاليفها', allocation: 'توزيع تكاليف الشحنات ومقارنتها', receipts: 'استلام الشحنات ومطابقتها', close: 'إقفال الشحنات' } as Record<string, string>)[this.focus()] ?? 'قائمة الشحنات');
  hint = computed(() => this.focus() === 'main'
    ? 'الشحنة تجمع أوامر وفواتير أكثر من مورد. فتحها أو ربط أمر بها لا يرحّل قيدًا ولا يحرك مخزونًا.'
    : 'اختر الشحنة لفتحها على هذه الصفحة.');
  ngOnInit() { this.tabs.register(this.tabId(), { F2: () => this.tabs.go(`${LIST}/new`), F5: () => this.load(), stale: () => this.load() }); void this.cat.load(); void this.load(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  logistics(s: string) { return LOGISTICS[s] ?? s; }
  ownership(s: string) { return OWNERSHIP[s] ?? s; }
  suppliers(r: any) { const n = new Set<string>([...(r.supplier_name ? [r.supplier_name] : []), ...(r.suppliers ?? [])]); return [...n].join('، ') || 'متعددة الموردين'; }
  open(r: any) { this.tabs.go(`${LIST}/${r.id}${this.focus() !== 'main' ? '?tab=' + this.focus() : ''}`); }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try {
      const [rows, waiting] = await Promise.all([
        this.api.get('/purchasing/shipments', { ...this.f(), ...this.paging.params() }, { quiet: true }),
        this.api.get('/purchase-orders', { unlinked: '1' }, { quiet: true }).catch(() => []),
      ]);
      this.rows.set(this.paging.take(rows)); this.waiting.set(waiting); this.state.set('ready');
    } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  search() { this.paging.reset(); void this.load(); }
  // the export holds every matching shipment (read whole, without page params)
  exportFull = async () => {
    const page = this.rows();
    this.rows.set(await this.api.get('/purchasing/shipments', this.f(), { quiet: true }));
    return () => this.rows.set(page);
  };
}

@Component({
  selector: 'shipment-new',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الشحنات / فتح شحنة</div>
    <div class="head"><h1>فتح شحنة</h1>@if (order(); as o) { <span class="chip">لأمر الشراء {{ o.order.reference }}</span> }</div>
    <div class="fields">
      <div class="f"><label for="sh-name">اسم الشحنة</label><input id="sh-name" class="inp" [value]="name()" (input)="name.set(v($event))" placeholder="اختياري" /></div>
      <div class="f"><label for="sh-date">تاريخ الفتح</label><input id="sh-date" class="inp" type="date" [value]="date()" (change)="date.set(v($event))" /></div>
      <div class="f"><label for="sh-branch">الفرع</label><select id="sh-branch" class="inp" [disabled]="!!order()" (change)="branch.set(+v($event))">
        @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }</select></div>
      <div class="f"><label for="sh-sup">المورد على الرأس</label><div class="stack"><select id="sh-sup" class="inp" (change)="supplier.set(+v($event) || null)">
        <option value="" [selected]="!supplier()">بلا مورد — شحنة متعددة الموردين</option>
        @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === supplier()" [disabled]="s.stopped">{{ s.name }}</option> }</select>
        <span class="hint">الشحنة بمورد واحد تقبل أوامره فقط.</span></div></div>
      @if (control) { <div class="f"><label for="sh-own">الملكية الأولية</label><select id="sh-own" class="inp" (change)="own.set(v($event))">
        <option value="before_control" [selected]="own() === 'before_control'">قبل انتقال السيطرة (لا تكلفة اقتناء بعد)</option>
        <option value="in_transit" [selected]="own() === 'in_transit'">انتقلت السيطرة — في الطريق</option></select></div> }
      <div class="f"><label for="sh-eta">الوصول المتوقع</label><input id="sh-eta" class="inp" type="date" [value]="eta()" (change)="eta.set(v($event))" /></div>
    </div>
    @if (control && own() === 'in_transit') { <div class="banner info">ستُسجل الملكية «انتقلت السيطرة» عند الفتح؛ اكتب سندها في حقل الملاحظة بعد الفتح من تبويب البيانات.</div> }
    @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
  </div>
  <div class="actions"><button class="btn primary" [disabled]="busy()" (click)="create()"><icon name="save" />حفظ وفتح الشحنة</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class ShipmentNew implements OnInit {
  control = FEATURES.control;
  tabId = input.required<number>();
  orderId = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  name = signal(''); date = signal(today()); branch = signal<number | null>(null); supplier = signal<number | null>(null); own = signal(FEATURES.control ? 'before_control' : 'in_transit'); eta = signal('');
  order = signal<any>(null); busy = signal(false); error = signal('');
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async ngOnInit() {
    await this.cat.load();
    this.branch.set(this.cat.lk.branches()[0]?.id ?? null);
    if (this.orderId()) {
      const o = await this.api.get(`/purchase-orders/${this.orderId()}`, {}, { quiet: true });
      this.order.set(o); this.branch.set(o.order.branch_id); this.supplier.set(o.order.party_id); this.name.set(`شحنة ${o.order.reference}`);
      if (o.order.expected_date) this.eta.set(o.order.expected_date);
    }
  }
  async create() {
    this.busy.set(true); this.error.set('');
    try {
      const s = await this.api.post('/purchasing/shipments', { name: this.name(), branch_id: this.branch(), party_id: this.supplier() ?? undefined, ownership: this.own() }, { quiet: true });
      await this.api.patch(`/purchasing/shipments/${s.id}`, { date: this.date(), eta: this.eta() || undefined });
      if (this.order()) await this.api.post(`/purchase-orders/${this.order().order.id}/shipments`, { shipment_id: s.id }, { quiet: true });
      this.ui.toast(`فُتحت الشحنة ${s.number}`, 'ok');
      await this.tabs.close(this.tabId());
      this.tabs.go(`${LIST}/${s.id}`);
    } catch (e) { this.error.set((e as ApiError).message); } finally { this.busy.set(false); }
  }
}

type Roll = { metres: string; barcode: string; supplier_roll_no: string; hold?: boolean };

@Component({
  selector: 'shipment-card',
  imports: [Icon, AllocationCompare, RecordFiles, Pager],
  styles: [PAGE_STYLES + `
    .al-status { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 2fr) auto; gap: 16px; align-items: center; padding: 14px 16px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); margin: 10px 0 14px; }
    .al-status.ok { border-color: #b7dfc3; background: #f3fbf5; } .al-status.warn { border-color: #f3d28b; background: #fffaf0; } .al-status.lock { background: var(--surface-2, #f6f7f9); }
    .al-state { display: flex; gap: 10px; align-items: flex-start; } .al-state b { font-size: 15px; }
    .al-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
    .al-kpis small { display: block; color: var(--ink-3); font-size: 12px; } .al-kpis b { font-size: 16px; font-variant-numeric: tabular-nums; }
    .wb { border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-bottom: 18px; display: flex; flex-direction: column; gap: 12px; }
    .wb-head b { font-size: 15px; }
    .wb-table th.wb-col, .wb-table td.wb-col { cursor: pointer; transition: background .12s; min-width: 130px; }
    .wb-table th.wb-col { text-align: left; vertical-align: top; }
    .wb-table .wb-col.on { background: var(--accent-soft, #eef6f3); }
    .wb-table th.wb-col.on { box-shadow: inset 0 3px 0 var(--accent); }
    .wb-table tbody tr:hover td.wb-col:not(.on) { background: var(--surface-2, #f7f8fa); }
    .wb-pick { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; font-weight: 600; }
    .wb-table tfoot td { font-weight: 600; border-top: 2px solid var(--line); }
    .tag { font-size: 11px; padding: 1px 8px; border-radius: 10px; font-weight: 600; margin-inline-start: 6px; }
    .tag.ok { background: #e6f4ea; color: var(--ok, #1a7f37); }
    .wb-table .wb-col.off { background: var(--surface-2, #f7f8fa); color: var(--ink-3); cursor: default; }
    .wb-name { display: block; font-weight: 600; } .wb-need { font-size: 12px; font-weight: 500; }
    .pr-step { display: flex; flex-direction: column; gap: 8px; }
    .pr-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; } .pr-head .grow { flex: 1; }
    .pr-table td.c-input input { width: 120px; } .pr-table tr.anchor td { background: var(--accent-soft, #eef6f3); }
    .pr-table .tag { background: var(--accent-soft, #eef6f3); color: var(--accent); }
    .pr-delta { font-size: 11.5px; }
    .cols-menu { position: relative; } .cols-menu > summary { list-style: none; cursor: pointer; display: inline-flex; gap: 6px; align-items: center; border: 1px solid var(--line); border-radius: 8px; padding: 5px 10px; font-size: 13px; background: var(--surface, #fff); }
    .cols-menu > summary::-webkit-details-marker { display: none; }
    .cols-pop { position: absolute; inset-inline-end: 0; top: calc(100% + 4px); z-index: 5; background: var(--surface, #fff); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 10px 28px rgba(0,0,0,.12); padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; min-width: 220px; }
    .cols-pop label { display: flex; gap: 8px; align-items: center; font-size: 13px; cursor: pointer; }
    .cols-acts { display: flex; gap: 6px; border-top: 1px solid var(--line-soft); padding-top: 8px; }
    .wb-waiting { display: flex; gap: 6px 14px; flex-wrap: wrap; align-items: center; }
    .wb-foot { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .wb-foot .grow { flex: 1; }
    .al-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; margin: 4px 0 6px; }
    .al-table tfoot td { font-weight: 600; border-top: 2px solid var(--line); }
    .al-more { margin-top: 12px; border: 1px solid var(--line-soft); border-radius: 8px; padding: 8px 12px; }
    .al-more > summary { cursor: pointer; font-weight: 600; padding: 2px 0; }
    .al-more[open] > summary { margin-bottom: 8px; }
    @media (max-width: 900px) { .al-status { grid-template-columns: 1fr; } }
    .check li { margin: 4px 0; } .check .ok { color: var(--ok, #1a7f37); } .check .no { color: var(--danger); }
    .rolls { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; } .rolls input { width: 100px; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الشحنات / {{ s()?.shipment?.number ?? '' }}</div>
    @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (!s()) { <div class="muted">جارٍ التحميل…</div> }
    @else {
      <div class="head"><h1>شحنة {{ s().shipment.number }} — {{ s().shipment.name }}</h1>
        <span class="chip" [class.ok]="s().shipment.closed">{{ s().shipment.closed ? 'مقفلة' : 'مفتوحة' }}</span>
        <span class="chip">{{ ownership(s().shipment.ownership) }}</span>
        <span class="chip">{{ s().shipment.supplier_name ?? 'متعددة الموردين' }}</span></div>
      <div class="tabbar" role="tablist">@for (t of tabs_; track t[0]) {
        <button role="tab" [attr.aria-selected]="tab() === t[0]" (click)="go(t[0])">{{ t[1] }}</button> }</div>

      @switch (tab()) {
        @case ('main') {
          <div class="fields">
            <div class="f"><label>الفرع</label><span>{{ s().shipment.branch_name }}</span></div>
            <div class="f"><label for="sh-n">الاسم</label><input id="sh-n" class="inp" [readonly]="closed()" [value]="s().shipment.name" (change)="patch({ name: v($event) })" /></div>
            <div class="f"><label for="sh-d">تاريخ الفتح</label><input id="sh-d" class="inp" type="date" [readonly]="closed()" [value]="s().shipment.date ?? ''" (change)="patch({ date: v($event) })" /></div>
            <div class="f"><label for="sh-c">الناقل</label><input id="sh-c" class="inp" [readonly]="closed()" [value]="s().shipment.carrier ?? ''" (change)="patch({ carrier: v($event) })" /></div>
            <div class="f"><label for="sh-bl">بوليصة الشحن</label><input id="sh-bl" class="inp ltr" [readonly]="closed()" [value]="s().shipment.bill_of_lading ?? ''" (change)="patch({ bill_of_lading: v($event) })" /></div>
            <div class="f"><label for="sh-tr">رقم التتبع</label><input id="sh-tr" class="inp ltr" [readonly]="closed()" [value]="s().shipment.tracking_no ?? ''" (change)="patch({ tracking_no: v($event) })" /></div>
            <div class="f"><label for="sh-fr">من</label><input id="sh-fr" class="inp" [readonly]="closed()" [value]="s().shipment.from_place ?? ''" (change)="patch({ from_place: v($event) })" /></div>
            <div class="f"><label for="sh-to">إلى</label><input id="sh-to" class="inp" [readonly]="closed()" [value]="s().shipment.to_place ?? ''" (change)="patch({ to_place: v($event) })" /></div>
            <div class="f"><label for="sh-etd">المغادرة المتوقعة</label><input id="sh-etd" class="inp" type="date" [readonly]="closed()" [value]="s().shipment.etd ?? ''" (change)="patch({ etd: v($event) })" /></div>
            <div class="f"><label for="sh-eta">الوصول المتوقع</label><input id="sh-eta" class="inp" type="date" [readonly]="closed()" [value]="s().shipment.eta ?? ''" (change)="patch({ eta: v($event) })" /></div>
            <div class="f"><label for="sh-arr">تاريخ الوصول</label><input id="sh-arr" class="inp" type="date" [readonly]="closed()" [value]="s().shipment.arrived_on ?? ''" (change)="patch({ arrived_on: v($event) })" /></div>
            <div class="f"><label for="sh-log">حالة النقل</label><select id="sh-log" class="inp" [disabled]="closed()" (change)="patch({ logistics_status: v($event) })">
              @for (l of logistics_; track l[0]) { <option [value]="l[0]" [selected]="l[0] === s().shipment.logistics_status">{{ l[1] }}</option> }</select></div>
            <div class="f"><label>الملكية</label><div class="row-actions"><span>{{ ownership(s().shipment.ownership) }}</span>
              @if (!closed()) { <button class="btn sm" (click)="changeOwnership()"><icon name="pencil" />تغيير بسند</button> }</div></div>
            <div class="f" style="grid-column:1/-1"><label for="sh-notes">ملاحظات</label><input id="sh-notes" class="inp" [readonly]="closed()" [value]="s().shipment.notes ?? ''" (change)="patch({ notes: v($event) })" /></div>
          </div>
          <div class="sub" style="font-weight:600">أوامر الشراء المرتبطة</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>الأمر</th><th>المورد</th><th>التاريخ</th><th>الحالة</th><th></th></tr></thead>
            <tbody>@for (o of s().orders; track o.id) {
              <tr><td><a class="link" (click)="tabs.go('/purchases/orders/' + o.id)">{{ o.reference }}</a></td><td>{{ o.party_name }}</td><td class="ltr">{{ o.date }}</td><td>{{ o.state === 'approved' ? 'معتمد' : o.state }}</td>
                <td class="row-actions">@if (o.state === 'approved' && !closed()) {
                  <button class="btn sm" (click)="tabs.go('/purchases/invoices/new?order=' + o.id + '&shipment=' + s().shipment.id)"><icon name="file-text" />فاتورة من المتبقي</button>
                  <button class="btn sm" (click)="unlink(o)">فصل</button> }</td></tr>
            } @empty { <tr><td colspan="5" class="muted">لا أوامر مرتبطة.</td></tr> }</tbody></table></div>
          @if (!closed()) {
            <div class="row-actions"><select class="inp" aria-label="أمر معتمد" (focus)="loadOrders()" (change)="pickOrder.set(+v($event) || null)"><option value="">ربط أمر شراء معتمد…</option>
              @for (o of orderChoices(); track o.id) { <option [value]="o.id">{{ o.reference }} — {{ o.party_name }}</option> }</select>
              <button class="btn sm" [disabled]="!pickOrder()" (click)="link()"><icon name="link" />ربط</button></div>
          }
        }
        @case ('documents') {
          @if (s().cost_locked) { <div class="banner info">تكلفة هذه الشحنة مقفلة بعد بدء الاستلام المخزني. لا يمكن إضافة تكاليف أو إعادة توزيعها؛ المستندات والمطابقة للقراءة، والسداد والمرتجعات من مساراتها.</div> }
          <div class="row-actions">@if (!closed() && !s().cost_locked) {
            <button class="btn sm primary" (click)="tabs.go('/purchases/invoices/new?shipment=' + s().shipment.id)"><icon name="file-plus" />إضافة فاتورة مرتبطة بالشحنة</button>
            <button class="btn sm" (click)="tabs.go('/accounting/journal?kind=shipmentCost&shipment=' + s().shipment.id)"><icon name="wallet" />تكلفة مدفوعة بلا فاتورة</button> }</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>التاريخ</th><th>المورد</th><th>مرجع المورد</th><th class="n">على الشحنة</th><th>القيد</th></tr></thead>
            <tbody>@for (d of docsPg.rows(); track d.id) {
              <tr><td><a class="link" (click)="tabs.go('/purchases/invoices/' + d.id)">{{ kind(d.kind) }} {{ d.number }}</a></td><td class="ltr">{{ d.date }}</td><td>{{ d.party_name ?? '—' }}</td><td class="ltr">{{ d.external_ref ?? '—' }}</td>
                <td class="n">{{ fmt(d.on_shipment) }}</td><td>@if (d.entry_number) { <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> }</td></tr>
            } @empty { <tr><td colspan="6" class="muted">لا مستندات بعد.</td></tr> }</tbody></table></div>
          <pager [paging]="docsPg.paging" (changed)="docsPg.show()" />
          <div class="sub" style="font-weight:600">مصادر التكلفة المؤهلة</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>المصدر</th><th>النوع</th><th>الصنف المستفيد</th><th class="n">المبلغ SAR</th><th class="n">الأمتار</th></tr></thead>
            <tbody>@for (r of srcPg.rows(); track r.id) {
              <tr><td>{{ kind(r.doc_kind) }} {{ r.doc_number }} <span class="muted ltr">{{ r.external_ref ?? '' }}</span></td><td>{{ sourceKind(r.kind) }}</td><td>{{ r.item_code ? r.item_code + ' — ' + r.item_name : '—' }}</td>
                <td class="n">{{ fmt(r.base_amount) }}</td><td class="n">{{ r.metres === '0.00' ? '—' : r.metres }}</td></tr>
            }</tbody></table></div>
          <pager [paging]="srcPg.paging" (changed)="srcPg.show()" />
        }
        @case ('allocation') {
          @let st = allocStage();
          <section class="al-status" [class]="'al-status ' + st.tone">
            <div class="al-state"><icon [name]="st.icon" /><div><b>{{ st.title }}</b><div class="hint">{{ st.text }}</div></div></div>
            <div class="al-kpis">
              <div><small>البضاعة والتكاليف المباشرة</small><b class="ltr">{{ fmt(allocTotals().goods) }}</b></div>
              <div><small>تكاليف مشتركة للتوزيع</small><b class="ltr">{{ fmt(allocTotals().sharedSources) }}</b></div>
              <div><small>إجمالي تكلفة الشحنة</small><b class="ltr">{{ fmt(allocTotals().total) }}</b></div>
            </div>
          </section>

          @if (!closed() && !s().cost_locked && s().items.length && +allocTotals().sharedSources > 0) {
            <section class="wb">
              <div class="wb-head"><div><b>قارن طرق التوزيع</b>
                <div class="hint">حصة كل صنف من {{ fmt(allocTotals().sharedSources) }} تكاليف مشتركة، وتكلفة المتر الناتجة. اضغط على عمود لاختياره.</div></div></div>
              @if (cmpError()) { <div class="banner bad">{{ cmpError() }} <button class="btn sm" (click)="loadCompare()">إعادة المحاولة</button></div> }
              @else if (!cmp()) { <div class="state">جارٍ حساب الطرق…</div> }
              @else {
                <div class="pr-head">@if (recalc()) { <span class="hint">جارٍ إعادة الحساب…</span> }
                  <span class="grow"></span>
                  <details class="cols-menu" #colsMenu><summary><icon name="table" />الطرق الظاهرة ({{ shownCols().length }}/6)</summary>
                    <div class="cols-pop">
                      <label class="muted"><input type="checkbox" checked disabled />{{ shortName('financial') }}</label>
                      @for (m of optionalCols; track m) { <label><input type="checkbox" [checked]="shownCols().includes(m)" (change)="toggleCol(m, $any($event.target).checked)" />{{ shortName(m) }}</label> }
                      <div class="cols-acts"><button class="btn sm" (click)="setCols(allCols)">إظهار الكل</button><button class="btn sm" (click)="setCols(['financial'])">الأولى فقط</button></div>
                    </div></details></div>
                @if (pick() === 'margin') {
                <div class="pr-step">
                  <div class="pr-head"><b>أسعار البيع لتوحيد الهامش</b><span class="hint">عدّل سعر صنف واحد فتتعدل البقية بنفس الهامش · لا تُكتب في البطاقات</span>
                    <span class="grow"></span>
                    <button class="btn sm" [disabled]="!priceEdited()" (click)="resetPrices()"><icon name="rotate-ccw" />الرجوع للأسعار المرجعية</button></div>
                  <div class="grid-wrap"><table class="grid pr-table"><thead><tr><th>الصنف</th><th class="n">التكلفة {{ unitWord() }}</th><th class="n">السعر المرجعي</th><th class="n">السعر المعدّل</th><th class="n">الهامش</th></tr></thead>
                    <tbody>@for (i of s().items; track i.item_id) {
                      <tr [class.anchor]="priceAnchor() === i.item_id"><td>{{ i.code }} — {{ i.name }}@if (priceAnchor() === i.item_id) { <span class="tag">المرجع</span> }</td>
                        <td class="n">{{ unitCostOf(i.item_id) ?? '—' }}</td>
                        <td class="n muted">{{ refPrices()[i.item_id] ? fmt(refPrices()[i.item_id]) : '—' }}</td>
                        <td class="c-input"><input class="n" inputmode="decimal" [value]="editPrices()[i.item_id] ?? ''" (change)="setEditPrice(i.item_id, v($event))" [attr.aria-label]="'السعر المعدل ' + i.code" placeholder="السعر" />
                          @if (changed(i.item_id)) { <div class="hint pr-delta">{{ delta(i.item_id) }}</div> }</td>
                        <td class="n">{{ marginOf(i.item_id) }}</td></tr>
                    }</tbody></table></div>
                </div>
                }
                <div class="grid-wrap"><table class="grid wb-table">
                  <thead><tr><th>الصنف</th>
                    @for (mm of cmpShown(); track mm.method) {
                      @if (mm.available || mm.method === 'margin') {
                        <th class="wb-col" [class.on]="pick() === mm.method" (click)="pick.set(mm.method)">
                          <label class="wb-pick"><input type="radio" name="al-pick" [checked]="pick() === mm.method" (change)="pick.set(mm.method)" />{{ shortName(mm.method) }}</label>
                          @if (approvedMethod() === mm.method) { <span class="tag ok">المعتمدة</span> }</th>
                      } @else {
                        <th class="wb-col off" [attr.title]="mm.reason"><span class="wb-name">{{ shortName(mm.method) }}</span>
                          <a class="link wb-need" (click)="openCompare(mm.method)">{{ mm.method === 'manual' ? 'أدخل الحصص' : 'أدخل أسعار البيع' }}</a></th>
                      }
                    }</tr></thead>
                  <tbody>@for (i of s().items; track i.item_id) {
                    <tr><td>{{ i.code }} — {{ i.name }}<div class="hint"><span class="ltr">{{ i.metres }}</span> م</div></td>
                      @for (mm of cmpShown(); track mm.method) {
                        @if (!mm.available) { <td class="n wb-col off" [class.on]="pick() === mm.method" (click)="mm.method === 'margin' && pick.set('margin')">—</td> } @else {
                        @let r = rowOf(mm, i.item_id);
                        <td class="n wb-col" [class.on]="pick() === mm.method" (click)="pick.set(mm.method)">
                          <b>{{ r ? fmt(r.amount) : '—' }}</b><div class="hint">{{ r?.unit_cost ? money2(r.unit_cost) + ' / م' : '' }}</div></td>
                        }
                      }</tr>
                  }</tbody>
                  <tfoot><tr><td>المجموع</td>@for (mm of cmpShown(); track mm.method) { <td class="n wb-col" [class.off]="!mm.available" [class.on]="pick() === mm.method">{{ mm.available ? fmt(mm.totals?.amount ?? allocTotals().sharedSources) : '—' }}</td> }</tr></tfoot>
                </table></div>
                @if (true) {
                  <div class="hint wb-waiting"><span>خطة بيع للتصفية:</span> <a class="link" (click)="openCompare('turnover')">تخطيط التصفية</a></div>
                }
                <div class="wb-foot">
                  <div class="hint">{{ pickHint() }}</div>
                  <span class="grow"></span>
                  <button class="btn" [disabled]="!pick()" (click)="openCompare(pick())"><icon name="scale" />تفاصيل «{{ shortName(pick() ?? '') }}»</button>
                  <button class="btn" [disabled]="busy() || !pickReady()" (click)="draftPick()"><icon name="save" />حفظ كمسودة</button>
                  <button class="btn primary" [disabled]="busy() || !pickReady() || (approvedMethod() === pick() && allocStage().key === 'approved')" [title]="pickReady() ? '' : 'أدخل أسعار البيع أولًا'" (click)="approvePick()"><icon name="check" />اعتماد «{{ shortName(pick() ?? '') }}»</button>
                </div>
              }
            </section>
          }

          <div class="al-head"><b>{{ approvedMethod() || s().cost_locked ? 'تكلفة كل صنف حسب التوزيع المعتمد' : 'تكلفة كل صنف قبل التوزيع' }}</b><span class="hint">المباشرة تبقى على صنفها، وتُوزع المشتركة فقط · أول استلام يقفل التوزيع</span></div>
          @if (!s().items.length) { <div class="state">لا أصناف على الشحنة بعد. أضف فاتورة بضاعة من تبويب المستندات.</div> }
          @else {
          <div class="grid-wrap"><table class="grid al-table"><thead><tr><th>الصنف</th><th class="n">الكمية</th><th class="n">البضاعة والمباشر</th><th class="n">+ حصة المشتركة</th><th class="n">= الإجمالي</th><th class="n">تكلفة المتر</th><th class="n">المستلم</th></tr></thead>
            <tbody>@for (i of s().items; track i.item_id) {
              <tr><td>{{ i.code }} — {{ i.name }}</td>
                <td class="n"><span class="ltr">{{ i.metres }} م</span>@if (i.rolls) { <div class="hint">{{ i.rolls }} لفة</div> }</td>
                <td class="n">{{ fmt(i.goods) }}</td>
                <td class="n">@if (+i.shared) { {{ fmt(i.shared) }}<div class="hint">{{ sharePct(i) }}</div> } @else { <span class="hint">—</span> }</td>
                <td class="n"><b>{{ fmt(i.total) }}</b></td>
                <td class="n">{{ perMetre(i) }}<div class="hint">ياردة {{ perYard(i) }}</div></td>
                <td class="n"><span class="ltr">{{ i.received_metres }} م</span></td></tr>
            }</tbody>
            <tfoot><tr><td>الإجمالي</td><td class="n"><span class="ltr">{{ fmt(allocTotals().metres) }} م</span></td><td class="n">{{ fmt(allocTotals().goods) }}</td><td class="n">{{ fmt(allocTotals().shared) }}</td><td class="n"><b>{{ fmt(allocTotals().total) }}</b></td><td></td><td></td></tr></tfoot>
          </table></div>
          }

          <details class="al-more" [open]="openPlan() !== null || hasDrafts()">
            <summary>النسخ المحفوظة <span class="hint">({{ s().allocations?.length ?? 0 }})</span></summary>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>النسخة</th><th>الطريقة</th><th>الحالة</th><th class="n">التكاليف المشتركة</th><th>مبرر السياسة</th><th></th></tr></thead>
            <tbody>@for (a of s().allocations; track a.id) {
              <tr><td>{{ a.id }}@if (a.label) { <span class="muted"> — {{ a.label }}</span> }</td><td>{{ methodName(a.method) }}</td><td><span class="chip" [class.ok]="a.status === 'approved'">{{ allocState(a.status) }}</span>@if (a.planning_only) { <span class="chip">تخطيط فقط</span> }</td>
                <td class="n">{{ fmt(a.shared_base) }}</td><td>{{ a.plan?.policy_reason ?? '' }}@if (a.plan?.manual; as m) { <span>يدوي — اعتمده {{ m.approved_by }}@if (m.reason) { — {{ m.reason }} }@if (m.evidence) { — المؤيد {{ m.evidence }} }</span> }@if (a.method === 'plan' && a.plan?.by_source) { <button class="btn sm" (click)="openPlan.set(openPlan() === a.id ? null : a.id)">{{ openPlan() === a.id ? 'إغلاق التفاصيل' : 'تفاصيل الخطة المركبة' }}</button> }@if (a.planning_only && a.plan?.rows) { <button class="btn sm" (click)="openPlan.set(openPlan() === a.id ? null : a.id)">{{ openPlan() === a.id ? 'إغلاق الخطة' : 'فتح الخطة' }}</button> }</td>
                <td>@if (a.status !== 'approved' && !s().cost_locked) { <button class="btn sm" [disabled]="busy()" (click)="discard(a)" [attr.aria-label]="'حذف النسخة ' + a.id"><icon name="trash" />حذف</button> }</td></tr>
              @if (openPlan() === a.id && a.method === 'plan' && a.plan?.by_source) {
                <tr><td colspan="6"><div class="grid-wrap"><table class="grid"><thead><tr><th>المصدر</th><th>الطريقة</th><th class="n">المبلغ</th><th>حصص الأصناف</th></tr></thead>
                  <tbody>@for (p of a.plan.pools; track p.source_id) { <tr><td>{{ sourceLabel(p.source_id) }}</td><td>{{ methodName(p.method) }}</td><td class="n">{{ fmt(p.amount) }}</td>
                    <td>@for (r of sourceRows(a, p.source_id); track r.item_id) { <span class="chip">{{ itemName(r.item_id) }}: {{ fmt(r.amount) }}</span> }</td></tr> }</tbody></table></div></td></tr>
              }
              @if (openPlan() === a.id && a.plan?.rows; as rows) {
                <tr><td colspan="6"><div class="hint">{{ a.plan.note }} · مصدر التكلفة: {{ a.plan.cost_source }} · التكلفة {{ fmt(a.plan.total_cost) }} · إيراد التصفية {{ fmt(a.plan.clear_revenue) }} · هدف البيع المعتاد {{ fmt(a.plan.net_target) }}</div>
                  <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">اللفات</th><th class="n">معتاد</th><th class="n">تصفية</th><th class="n">سعر التصفية</th><th class="n">التكلفة</th><th class="n">الهدف</th><th class="n">متوسط سعر المعتاد</th></tr></thead>
                    <tbody>@for (r of rows; track r.item_id) { <tr><td>{{ itemName(r.item_id) }}</td><td class="n">{{ r.rolls }}</td><td class="n">{{ r.normal }}</td><td class="n">{{ r.clear }}</td><td class="n">{{ r.clear_price ? fmt(r.clear_price) : '—' }}</td>
                      <td class="n">{{ fmt(r.total) }}</td><td class="n">{{ fmt(r.target) }}</td><td class="n">{{ r.average_price ? fmt(r.average_price) : '—' }}</td></tr> }</tbody></table></div></td></tr>
              }
            } @empty { <tr><td colspan="6" class="muted">لا نسخ محفوظة بعد.</td></tr> }</tbody></table></div>
          </details>
          @if (s().line_shares?.length) {
            <details class="al-more"><summary>حصص التوزيع على بنود الفواتير</summary>
            <div class="hint">التقريب على مستويين: يوزع التكاليف المشتركة أولًا على مجموعات بنود الأمر، ثم تقسم حصة كل مجموعة على بنود فواتيرها بأوزانها، ومجموع كل مجموعة محفوظ بالهللة.</div>
            <div class="grid-wrap"><table class="grid"><thead><tr><th>المجموعة</th><th>الصنف</th><th>الفاتورة / البند</th><th class="n">الأمتار</th><th class="n">الوزن</th><th class="n">حصة المجموعة</th><th class="n">حصة البند</th></tr></thead>
              <tbody>@for (r of sharesPg.rows(); track $index) {
                <tr><td>{{ r.group_label }}</td><td>{{ r.code }} — {{ r.name }}</td>
                  <td>@if (r.document_id) { <a class="link" (click)="tabs.go('/purchases/invoices/' + r.document_id)">{{ r.document_number }}</a> / {{ r.line_no }} <span class="muted ltr">{{ r.external_ref ?? '' }}</span> } @else { — }</td>
                  <td class="n">{{ r.metres ?? '—' }}</td><td class="n">{{ r.weight }}</td><td class="n">{{ fmt(r.group_share) }}</td><td class="n"><b>{{ fmt(r.share) }}</b></td></tr>
              }</tbody></table></div>
            <pager [paging]="sharesPg.paging" (changed)="sharesPg.show()" />
            </details>
          }
          <details class="al-more"><summary>اقتراح أسعار البيع من صنف مرجعي</summary>
          <div class="hint">هامش سعر الصنف المرجعي على تكلفته يُطبق على تكلفة كل صنف. اقتراح فقط؛ لا يُكتب في البطاقة إلا ما تقبله.</div>
          <div class="row-actions">
            <select class="inp" aria-label="الصنف المرجعي" (change)="pr.update(x => ({ ...x, item: +v($event) || null }))"><option value="">الصنف المرجعي</option>
              @for (i of s().items; track i.item_id) { <option [value]="i.item_id" [selected]="i.item_id === pr().item">{{ i.code }} — {{ i.name }}</option> }</select>
            <input class="inp ltr" style="width:120px" placeholder="سعره قبل الضريبة" [value]="pr().price" (input)="pr.update(x => ({ ...x, price: v($event) }))" />
            <select class="inp" aria-label="الوحدة" (change)="pr.update(x => ({ ...x, unit: v($event) }))"><option value="metre">للمتر</option><option value="yard" [selected]="pr().unit === 'yard'">للياردة</option></select>
            <button class="btn sm" (click)="suggest()"><icon name="coins" />اقتراح الأسعار</button></div>
          @if (prices(); as p) {
            @if (p.note) { <div class="banner warn">{{ p.note }}</div> }
            <div class="muted">هامش المرجع: <b class="ltr">{{ p.margin_pct }}%</b></div>
            <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">تكلفة الوحدة</th><th class="n">سعر البطاقة (جملة/تجزئة)</th><th class="n">السعر المقترح</th><th class="n">الهامش %</th><th>قبول</th></tr></thead>
              <tbody>@for (r of p.rows; track r.item_id; let k = $index) {
                <tr><td>{{ r.code }} — {{ r.name }} @if (r.item_id === pr().item) { <span class="chip">المرجع</span> }</td><td class="n">{{ fmt(r.unit_cost) }}</td>
                  <td class="n">{{ r.card_wholesale ?? '—' }} / {{ r.card_retail ?? '—' }} {{ r.card_includes_tax ? '(شامل الضريبة)' : '(قبل الضريبة)' }}</td>
                  <td class="c-input"><input class="n" [value]="r.price ?? ''" (input)="editPrice(k, v($event))" /></td><td class="n">{{ margin(r) }}</td>
                  <td><input type="checkbox" [checked]="r.take" (change)="takePrice(k, $any($event.target).checked)" [attr.aria-label]="'قبول سعر ' + r.code" /></td></tr>
              }</tbody></table></div>
            <div class="row-actions"><select class="inp" aria-label="فئة السعر" (change)="pr.update(x => ({ ...x, tier: v($event) }))"><option value="wholesale">سعر الجملة</option><option value="retail">سعر التجزئة</option></select>
              <button class="btn sm" (click)="restoreCard()"><icon name="rotate-ccw" />استعادة أسعار البطاقة</button>
              <input class="inp" type="date" aria-label="تاريخ السريان" [value]="priceDate()" (change)="priceDate.set(v($event))" />
              <button class="btn sm" (click)="previewPrices()"><icon name="eye" />قائمة قبل/بعد</button></div>
            @if (pricePreview(); as pp) {
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th>نوع السعر</th><th>الوحدة</th><th class="n">قبل</th><th class="n">بعد</th><th>يسري من</th></tr></thead>
                <tbody>@for (r of pp.rows; track r.item_id) { <tr><td>{{ r.code }} — {{ r.name }}</td><td>{{ r.tier === 'retail_price' ? 'تجزئة' : 'جملة' }}</td><td>{{ r.unit === 'yard' ? 'ياردة' : 'متر' }}</td>
                  <td class="n">{{ r.before ?? '—' }}</td><td class="n"><b>{{ r.after }}</b></td><td class="ltr">{{ r.effective_from }}</td></tr> }</tbody></table></div>
              <div class="row-actions"><button class="btn sm primary" (click)="acceptPrices()"><icon name="save" />تطبيق على بطاقات الأصناف (للمدير)</button>
                <span class="hint">لا تتغير الفواتير ولا المسودات السابقة؛ يُسجل التغيير بسببه.</span></div>
            }
          }
          </details>
          @if (comparing()) {
            <allocation-compare [startMethod]="compareMethod()" [startPrices]="editPrices()" [startPriceUnit]="cmpPriceUnit()" [shipmentId]="s().shipment.id" [shipmentNumber]="s().shipment.number" [items]="itemsForCompare()" (approvedPlan)="comparing.set(false); load()" (closed)="comparing.set(false)" />
          }
        }
        @case ('receipts') {
          @if (lastReceipt(); as done) {
            <div class="banner ok" role="status"><icon name="check" />تم الاستلام {{ done.number }}
              @if (done.entry_number) { — القيد <a class="link" (click)="tabs.go(journal(done.entry_number))">{{ done.entry_number }}</a> }
              — {{ done.lines?.[0]?.metres }} م في {{ done.lines?.[0]?.rolls }} لفة
              <button class="btn sm primary" (click)="newReceipt()"><icon name="plus" />استلام جديد</button></div>
          } @else {
          @if (!s().ready_to_receive) { <div class="banner warn" role="status">لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها. اعتمد التوزيع من تبويب التوزيع ثم عد للاستلام.</div> }
          @else if (s().cost_locked) { <div class="banner info">بدأ الاستلام: تكلفة الشحنة مقفلة، وتُستلم الكمية المتبقية من نسخة التوزيع المعتمدة نفسها.</div> }
          @else { <div class="banner info">التوزيع النهائي معتمد. أول استلام يقفل تكلفة الشحنة: لا تكاليف إضافية ولا إعادة توزيع بعده.</div> }
          <div class="fields">
              <div class="f"><label for="rc-item">الصنف</label><select id="rc-item" class="inp" (change)="rc.update(x => ({ ...x, item_id: +v($event) || null }))"><option value="">اختر</option>
                @for (i of (rc().mode === 'actual' ? s().items : grniItems()); track i.item_id) { <option [value]="i.item_id" [selected]="i.item_id === rc().item_id">{{ i.code }} — {{ i.name }}{{ i.open_metres ? ' (المتبقي ' + i.open_metres + ' م)' : '' }}</option> }</select></div>
              <div class="f"><label for="rc-wh">المستودع</label><select id="rc-wh" class="inp" (change)="rc.update(x => ({ ...x, warehouse_id: +v($event) }))">
                @for (w of cat.warehousesOf(s().shipment.branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === rc().warehouse_id">{{ w.name }}</option> }</select></div>
              <div class="f"><label for="rc-date">التاريخ</label><input id="rc-date" class="inp" type="date" [value]="rc().date" (change)="rc.update(x => ({ ...x, date: v($event) }))" /></div>
              @if (rc().mode === 'grni') {
                <div class="f"><label for="rc-cost">التكلفة التقديرية للمتر</label><input id="rc-cost" class="inp ltr" [value]="rc().estimate" (input)="rc.update(x => ({ ...x, estimate: v($event) }))" /></div>
                <div class="f"><label for="rc-ex">سبب الاستثناء</label><div class="stack"><input id="rc-ex" class="inp" [value]="rc().exception" (input)="rc.update(x => ({ ...x, exception: v($event) }))" />
                  <span class="hint">مطلوب فقط عند تجاوز أمتار أوامر الشراء على الشحنة أو غيابها، وللمدير.</span></div></div>
              }
              <div class="f" style="grid-column:1/-1"><label>أطوال اللفات الفعلية (م)</label><div class="stack">
                @for (r of rolls(); track $index; let k = $index) {
                  <div class="rolls"><span class="muted">لفة {{ k + 1 }}</span><input class="inp ltr" placeholder="الطول" [value]="r.metres" (input)="setRoll(k, 'metres', v($event))" />
                    <input class="inp ltr" placeholder="باركود (اختياري)" [value]="r.barcode" (input)="setRoll(k, 'barcode', v($event))" />
                    <input class="inp ltr" placeholder="رقم لفة المورد" [value]="r.supplier_roll_no" (input)="setRoll(k, 'supplier_roll_no', v($event))" />
                    <label class="hint"><input type="checkbox" [checked]="r.hold" (change)="setHold(k, $any($event.target).checked)" /> معزولة للفحص</label>
                    <button class="btn sm" (click)="dropRoll(k)" aria-label="حذف اللفة"><icon name="trash" /></button></div>
                }
                <div class="row-actions"><button class="btn sm" (click)="addRoll()"><icon name="plus" />إضافة لفة</button><span class="hint">المجموع: <b class="ltr">{{ rollTotal() }}</b> م · العدد من اللفات الفعلية، لا يُستنتج من الأمتار.</span></div></div></div>
            </div>
            @if (rc().mode === 'actual' && rcItem(); as it) {
              <div class="hint">المستلم ماديًا <b class="ltr">{{ it.physical_metres }}</b> م · المفوتر <b class="ltr">{{ it.billed_metres }}</b> م · مستلم غير مطابق <b class="ltr">{{ it.unmatched_metres }}</b> م · المتبقي للاستلام <b class="ltr">{{ it.open_metres }}</b> م.
                المطابقة تسوي القيمة ولا تضيف أمتارًا.</div>
            }
            @if (preview(); as pv) { @if (pv.fp !== receiptFp()) {
              <div class="banner warn" role="status">معاينة سابقة غير صالحة؛ تغيّرت المدخلات بعدها. أعد معاينة الاستلام.</div>
            } @else {
              <div class="banner info">المعاينة: {{ pv.item }} — {{ pv.metres }} م في {{ pv.rolls }} لفة. المتبقي قبل {{ pv.before }} م وبعد {{ pv.after }} م.
                {{ pv.mode === 'grni' ? 'قيد: مدين المخزون / دائن مستلم غير مفوتر بالتقدير.' : 'قيد: مدين المخزون / دائن وسيط الشحنة بحصة المستلم من التكلفة المعتمدة.' }}</div>
            @if (pv.rows?.length) {
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
                <tbody>@for (r of pv.rows; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
            }
            } }
            <div class="row-actions">@if (!closed()) { <button class="btn" (click)="previewReceipt()"><icon name="eye" />معاينة الاستلام</button>
              <button class="btn primary" [disabled]="busy() || preview()?.fp !== receiptFp()" [title]="preview()?.fp === receiptFp() ? '' : 'عاين الاستلام أولًا؛ أي تغيير يبطل المعاينة'" (click)="receive()"><icon name="package" />اعتماد الاستلام</button> }</div>
          }
          <div class="sub" style="font-weight:600">عمليات الاستلام</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>العملية</th><th>التاريخ</th><th>الصنف والمستودع</th><th class="n">الأمتار</th><th class="n">القيمة</th><th>اللفات</th><th>القيد</th></tr></thead>
            <tbody>@for (r of receiptsPg.rows(); track r.id) {
              <tr><td>{{ r.kind === 'grni_receipt' ? 'غير مفوتر' : 'مفوتر' }} {{ r.number }}</td><td class="ltr">{{ r.date }}</td>
                <td>@for (l of r.lines; track $index) { <div>{{ l.code }} — {{ l.warehouse }}</div> }</td><td class="n">{{ r.metres }}</td><td class="n">{{ fmt(r.value) }}</td>
                <td>@for (x of r.rolls; track x.id) { <span class="chip ltr">{{ x.barcode }} {{ x.metres }}م</span> }</td>
                <td>@if (r.entry_number) { <a class="link" (click)="tabs.go(journal(r.entry_number))">{{ r.entry_number }}</a> }</td></tr>
            } @empty { <tr><td colspan="7" class="muted">لا عمليات استلام بعد.</td></tr> }</tbody></table></div>
          <pager [paging]="receiptsPg.paging" (changed)="receiptsPg.show()" />
          @if (s().unbilled.length) {
            <div class="sub" style="font-weight:600">مستلم غير مفوتر</div>
            <div class="grid-wrap"><table class="grid"><thead><tr><th>السطر</th><th>الصنف</th><th class="n">الأمتار</th><th class="n">غير مطابق</th><th class="n">التقدير المفتوح</th><th>استثناء</th><th></th></tr></thead>
              <tbody>@for (g of unbilledPg.rows(); track g.id) {
                <tr><td>{{ g.id }}</td><td>{{ g.code }} — {{ g.name_ar }}</td><td class="n">{{ g.qty }}</td><td class="n">{{ g.open_qty }}</td><td class="n">{{ fmt(g.historical_open) }}</td><td>{{ g.exception_reason ?? '' }}</td>
                  <td>@if (g.historical_open !== '0.00' && !closed()) { <button class="btn sm" (click)="match(g)">مطابقة مع الفاتورة</button> }</td></tr>
              }</tbody></table></div>
            <pager [paging]="unbilledPg.paging" (changed)="unbilledPg.show()" />
          }
          <div class="sub" style="font-weight:600">لفات الشحنة</div>
          @for (g of rollGaps(); track g.item_id + '-' + g.warehouse_id) {
            <div class="banner warn" role="status"><icon name="alert" />{{ g.code }} — {{ g.warehouse ?? 'في الطريق' }}: متبقي اللفات {{ g.rolls }} م وكمية الصنف {{ g.stock }} م؛ الفرق {{ g.excess }} م صرف سابق لم يُربط بلفاته.
              لا يُعتمد متبقي اللفات متاحًا حتى المصالحة. <a class="link" (click)="tabs.go('/shipments/inspection')">مطابقة اللفات مع المخزون</a></div>
          }
          <div class="grid-wrap"><table class="grid"><thead><tr><th>الباركود</th><th>الصنف</th><th>رقم المورد</th><th>الحالة</th><th class="n">طول الاستلام</th><th class="n">المتبقي المملوك</th><th class="n">المتاح للصرف</th><th></th></tr></thead>
            <tbody>@for (r of rollsPg.rows(); track r.id) {
              <tr><td class="ltr">{{ r.barcode }}</td><td>{{ r.item_code }}</td><td>{{ r.supplier_roll_no ?? '—' }}</td><td>{{ rollState(r.status) }}</td><td class="n">{{ r.original_length }}</td><td class="n">{{ r.remaining_length }}</td>
                <td class="n" [title]="r.reserved !== '0.00' && r.reserved !== '0' ? 'محجوز لعملاء ' + r.reserved + ' م' : ''">{{ r.available_length ?? r.remaining_length }}</td>
                <td class="row-actions">@if (r.status === 'available') { <button class="btn sm" (click)="rollStatus(r, 'quarantine')">عزل للفحص</button> }
                  @if (r.status === 'quarantine') { <button class="btn sm" (click)="release(r)">إفراج كلي أو جزئي</button> }</td></tr>
            } @empty { <tr><td colspan="8" class="muted">لا لفات مستلمة بعد.</td></tr> }</tbody></table></div>
          <pager [paging]="rollsPg.paging" (changed)="rollsPg.show()" />
          <div class="hint">طول الاستلام تاريخي لا يتغير؛ المتبقي المملوك ما بقي في اللفة؛ المتاح للصرف بعد العزل وحجوزات العملاء.</div>
        }
        @case ('variances') {
          <section class="wb">
            <div class="wb-head"><b>فروقات التوزيع</b>
              <div class="hint">تكلفة بقيت في حساب الشحنة لصنف استُلم بالكامل. تحميلها على المصروفات يزيلها من الشحنة ولا يغير تكلفة المخزون المستلم.</div></div>
            @if (!residues()) { <div class="state">جارٍ التحقق…</div> }
            @else if (!residues().rows.length) { <div class="muted"><icon name="check" /> لا فروقات توزيع على هذه الشحنة.</div> }
            @else {
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">الفرق</th></tr></thead>
                <tbody>@for (r of residues().rows; track r.item_id) { <tr><td>{{ r.code }} — {{ r.name }}</td><td class="n">{{ fmt(r.amount) }}</td></tr> }</tbody>
                <tfoot><tr><td>الإجمالي</td><td class="n"><b>{{ fmt(residues().total) }}</b></td></tr></tfoot></table></div>
              @if (!closed()) {
                <div class="row-actions">
                  <select class="inp" aria-label="حساب المصروف" (change)="resAcc.set(+v($event) || null)">
                    @for (a of residues().accounts; track a.id) { <option [value]="a.id" [selected]="a.id === (resAcc() ?? residues().default_account_id)">{{ a.code }} — {{ a.name }}</option> }</select>
                  <input class="inp" style="min-width:220px" placeholder="السبب (اختياري)" [value]="resReason()" (input)="resReason.set(v($event))" />
                  <button class="btn primary" [disabled]="busy()" (click)="expenseResidues()"><icon name="check" />تحميل على المصروفات</button></div>
              }
            }
          </section>
          @if (!closed()) {
            <div class="sub" style="font-weight:600">نقص أو تعديل كمية المصدر</div>
            <div class="row-actions">
              <select class="inp" aria-label="الصنف" (change)="adj.update(x => ({ ...x, item: +v($event) || null }))"><option value="">الصنف</option>
                @for (i of s().items; track i.item_id) { <option [value]="i.item_id">{{ i.code }} — المتبقي {{ i.open_metres }} م</option> }</select>
              <select class="inp" aria-label="الإجراء" (change)="adj.update(x => ({ ...x, kind: v($event) }))">
                <option value="loss">نقص إلى خسارة</option><option value="claim">نقص بمطالبة</option><option value="amend">تعديل الكمية المقبولة</option></select>
              <input class="inp ltr" style="width:110px" [placeholder]="adj().kind === 'amend' ? 'الكمية الجديدة م' : 'أمتار النقص'" [value]="adj().metres" (input)="adj.update(x => ({ ...x, metres: v($event) }))" />
              @if (adj().kind === 'claim') { <select class="inp" aria-label="الطرف المطالب" (change)="adj.update(x => ({ ...x, party: +v($event) || null }))"><option value="">المورد أو الناقل</option>
                @for (p of cat.suppliers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select> }
              <input class="inp" style="min-width:220px" placeholder="السبب والمستند (محضر، خطاب)" [value]="adj().reason" (input)="adj.update(x => ({ ...x, reason: v($event) }))" />
              <button class="btn sm" [disabled]="busy()" (click)="adjust()"><icon name="scale" />ترحيل</button></div>
            <div class="hint">النقص ينقل حصته من وسيط الشحنة إلى الخسارة أو المطالبة ولا يحمّلها على المستلم. تعديل الكمية لا يرحّل قيدًا ولا يقل عن المستلم.</div>
          }
          <div class="sub" style="font-weight:600">مطالبات الشحنة</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>المطالبة</th><th>الطرف</th><th class="n">المبلغ</th><th class="n">المحصل</th><th class="n">المشطوب</th><th class="n">المفتوح</th><th>الحالة</th></tr></thead>
            <tbody>@for (k of claimsPg.rows(); track k.id) { <tr><td>{{ k.number }} — {{ k.reason }}</td><td>{{ k.party_name }}</td><td class="n">{{ fmt(k.amount) }}</td><td class="n">{{ fmt(k.collected) }}</td>
              <td class="n">{{ fmt(k.written_off) }}</td><td class="n">{{ fmt(k.open) }}</td><td>{{ k.status === 'closed' ? 'مغلقة' : k.status === 'partial' ? 'جزئية' : 'مفتوحة' }}</td></tr>
            } @empty { <tr><td colspan="7" class="muted">لا مطالبات.</td></tr> }</tbody></table></div>
          <pager [paging]="claimsPg.paging" (changed)="claimsPg.show()" />
          <div class="hint">التحصيل والشطب من «مطالبات الموردين والناقلين» في المشتريات.</div>
        }
        @case ('close') {
          <ul class="check">@for (c of s().checklist.items; track c.key) {
            <li [class.ok]="c.ok" [class.no]="!c.ok">{{ c.ok ? '✓' : '✗' }} {{ c.label }} @if (!c.ok && c.detail) { <span class="muted ltr">({{ c.detail }})</span> }</li> }</ul>
          <div class="row-actions">
            @if (!closed()) { <button class="btn primary" [disabled]="!s().checklist.ready" (click)="close()"><icon name="lock" />إقفال الشحنة</button> }
            @else { <button class="btn" (click)="reopen()"><icon name="rotate-ccw" />إعادة فتح بسبب</button> }</div>
          @if (rec(); as r) {
            <div class="sub" style="font-weight:600">مطابقة الشحنة مع الأستاذ</div>
            <div class="sum"><span class="chip">البضاعة P {{ fmt(r.totals.goods) }}</span><span class="chip">التكاليف المباشرة D {{ fmt(r.totals.direct) }}</span><span class="chip">التكاليف المشتركة {{ fmt(r.totals.shared) }}</span>
              <span class="chip">المؤهل {{ fmt(r.totals.eligible) }}</span><span class="chip">المستلم {{ fmt(r.receipts.cost) }} / {{ r.receipts.metres }} م</span>
              <span class="chip" [class.ok]="r.clearing.matches" [class.bad]="!r.clearing.matches">الوسيط المتوقع {{ fmt(r.clearing.expected) }} · في الأستاذ {{ fmt(r.clearing.ledger) }}</span>
              <span class="chip">غير مفوتر {{ r.grni.metres }} م / {{ fmt(r.grni.amount) }}</span><span class="chip">النقص {{ r.shortages.metres }} م / {{ fmt(r.shortages.amount) }}</span></div>
            @if (r.corrections?.length) {
              <div class="sub" style="font-weight:600">تصحيحات المورد حسب أصلها</div>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الإشعار</th><th>مرجع المورد</th><th class="n">على البضاعة P</th><th class="n">على التكاليف المباشرة D</th><th class="n">على التكاليف المشتركة</th></tr></thead>
                <tbody>@for (k of corrPg.rows(); track k.document_id) {
                  <tr><td><a class="link" (click)="tabs.go('/purchases/invoices/' + k.document_id)">{{ kind(k.kind) }} {{ k.number }}</a></td><td class="ltr">{{ k.external_ref ?? '' }}</td>
                    <td class="n">{{ fmt(k.goods) }}</td><td class="n">{{ fmt(k.direct) }}</td><td class="n">{{ fmt(k.shared) }}</td></tr>
                }</tbody></table></div>
              <pager [paging]="corrPg.paging" (changed)="corrPg.show()" />
              <div class="hint">يُصنف الإشعار من بند فاتورته الأصلية: بند بضاعة يصحح P وبند تكلفة مباشرة يصحح D. المجاميع أعلاه بعد التصحيح؛ لا يُخفض أي مبلغ مرتين.</div>
            }
            @if (r.fate.length) {
              <div class="sub" style="font-weight:600">مصير الفروق اللاحقة من قيودها الفعلية</div>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>المصدر</th><th>القيد</th><th class="n">إلى المخزون</th><th class="n">إلى تكلفة المباع</th><th class="n">من وسيط الشحنة</th></tr></thead>
                <tbody>@for (f of fatePg.rows(); track f.document_id + '-' + f.entry_number) {
                  <tr><td><a class="link" (click)="tabs.go('/purchases/invoices/' + f.document_id)">{{ kind(f.kind) }} {{ f.number }}</a></td>
                    <td><a class="link" (click)="tabs.go(journal(f.entry_number))">{{ f.entry_number }}</a></td><td class="n">{{ fmt(f.inventory) }}</td><td class="n">{{ fmt(f.cogs) }}</td><td class="n">{{ fmt(f.clearing_released) }}</td></tr>
                }</tbody></table></div>
              <pager [paging]="fatePg.paging" (changed)="fatePg.show()" />
              <div class="hint">مدين المخزون الفعلي من الشحنة = الاستلامات {{ fmt(r.receipts.cost) }} + فروق إلى المخزون {{ fmt(r.fate_totals.inventory) }} = <b>{{ fmt(r.fate_totals.inventory_debit) }}</b>؛ وإلى تكلفة المباع {{ fmt(r.fate_totals.cogs) }}. هذا ليس رصيد المخزون الحالي بعد البيع.</div>
            }
            <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">أمتار المصدر</th><th class="n">المستلم</th><th class="n">المتبقي</th><th class="n">تكلفة الوصول</th><th class="n">تكلفة المصدر المحمّلة على المستلم</th></tr></thead>
              <tbody>@for (i of recItemsPg.rows(); track i.item_id) { <tr><td>{{ i.code }} — {{ i.name }}</td><td class="n">{{ i.metres }}</td><td class="n">{{ i.received_metres }}</td><td class="n">{{ i.open_metres }}</td><td class="n">{{ fmt(i.landed) }}</td><td class="n">{{ fmt(i.taken) }}</td></tr> }</tbody></table></div>
            <pager [paging]="recItemsPg.paging" (changed)="recItemsPg.show()" />
            <div class="hint">تقرير قراءة فقط؛ الطباعة والتحديث لا ينشئان عملية.</div>
          }
          <record-files kind="shipment" [ownerId]="id()" />
          <div class="sub" style="font-weight:600">السجل</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>الإجراء</th><th>السبب</th><th>المستند</th><th>بواسطة</th><th>الوقت</th></tr></thead>
            <tbody>@for (e of eventsPg.rows(); track $index) {
              <tr><td>{{ eventLabel(e.action) }} @if (e.after?.ownership) { → {{ ownership(e.after.ownership) }} } @if (e.after?.reference) { {{ e.after.reference }} }</td><td>{{ e.reason ?? '' }}</td><td>{{ e.evidence ?? '' }}</td><td>{{ e.by_name }}</td><td class="ltr">{{ e.created_at?.slice(0, 16) }}</td></tr>
            } @empty { <tr><td colspan="5" class="muted">لا أحداث.</td></tr> }</tbody></table></div>
          <pager [paging]="eventsPg.paging" (changed)="eventsPg.show()" />
        }
      }
    }
  </div>
  <div class="actions">
    <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.go(list)"><icon name="list" />قائمة الشحنات</button>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class ShipmentCard implements OnInit {
  control = FEATURES.control;
  tabId = input.required<number>();
  id = input.required<number>();
  startTab = input<string>('main');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt; journal = journalUrl;
  tabs_ = TABS.filter((t) => FEATURES.shipmentReceiveTabs || (t[0] !== 'receipts' && t[0] !== 'variances')); logistics_ = Object.entries(LOGISTICS);
  s = signal<any>(null); loadError = signal(''); tab = signal('main'); busy = signal(false); comparing = signal(false);
  orders = signal<any[]>([]); pickOrder = signal<number | null>(null);
  shipRolls = signal<any[]>([]);
  // items of this shipment whose rolls show more than the stock holds (exits recorded before rolls followed them)
  rollGaps = signal<any[]>([]);
  rc = signal({ mode: 'actual', item_id: null as number | null, warehouse_id: 0, date: today(), estimate: '', exception: '' });
  rolls = signal<Roll[]>([{ metres: '', barcode: '', supplier_roll_no: '' }]);
  adj = signal({ item: null as number | null, kind: 'loss', metres: '', party: null as number | null, reason: '' });
  pr = signal({ item: null as number | null, price: '', unit: 'metre', tier: 'wholesale' });
  prices = signal<any>(null); claims = signal<any[]>([]);
  receipts = signal<any[]>([]); lastReceipt = signal<any>(null); preview = signal<any>(null); rec = signal<any>(null);
  priceDate = signal(today()); pricePreview = signal<any>(null);
  // the card's record lists a page at a time (the full lists stay in s()/receipts()/shipRolls()/claims()/rec())
  docsPg = new Sliced(() => this.s()?.documents); srcPg = new Sliced(() => this.s()?.sources); sharesPg = new Sliced(() => this.s()?.line_shares);
  receiptsPg = new Sliced(() => this.receipts()); unbilledPg = new Sliced(() => this.s()?.unbilled); rollsPg = new Sliced(() => this.shipRolls());
  claimsPg = new Sliced(() => this.claims()); corrPg = new Sliced(() => this.rec()?.corrections); fatePg = new Sliced(() => this.rec()?.fate);
  recItemsPg = new Sliced(() => this.rec()?.items); eventsPg = new Sliced(() => this.s()?.events);
  private request = requestId();
  closed = computed(() => !!this.s()?.shipment?.closed);
  orderChoices = computed(() => this.orders().filter((o) => !this.s()?.orders?.some((x: any) => x.id === o.id)));
  openPlan = signal<number | null>(null);
  // a composite plan's source: its document, line and description from the shipment's own source rows (B03)
  sourceLabel(id: number) { const r = this.s()?.sources.find((x: any) => x.id === id); return r ? `${this.kind(r.doc_kind)} ${r.doc_number}${r.line_no ? ' / سطر ' + r.line_no : ''} — ${r.description ?? r.external_ref ?? ''}` : String(id); }
  sourceRows(a: any, id: number) { return a.plan?.by_source?.find((b: any) => b.source_id === id)?.rows ?? []; }
  itemName(id: number) { const i = this.s()?.items.find((x: any) => x.item_id === id); return i ? `${i.code} — ${i.name}` : String(id); }
  rcItem = computed(() => this.s()?.items.find((i: any) => i.item_id === this.rc().item_id) ?? null);
  grniItems = computed(() => this.cat.fabrics().map((f) => ({ item_id: f.id, code: f.sku, name: f.name_ar })));
  rollTotal = computed(() => fmtQty(this.rolls().reduce((t, r) => t + (Number(r.metres) || 0), 0)));
  itemsForCompare = computed(() => (this.s()?.items ?? []).map((i: any) => ({ id: i.item_id, code: i.code, name_ar: i.name })));

  ngOnInit() {
    this.tab.set(TABS.some((t) => t[0] === this.startTab()) ? this.startTab() : 'main');
    this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() });
    void this.cat.load().then(() => this.load());
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  go(t: string) { this.tab.set(t); this.tabs.retarget(this.tabId(), `${LIST}/${this.id()}${t === 'main' ? '' : '?tab=' + t}`, `شحنة ${this.s()?.shipment?.number ?? ''}`); }
  ownership(x: string) { return OWNERSHIP[x] ?? x; }
  kind(k: string) { return DOC_KIND[k] ?? k; }
  sourceKind(k: string) { return ({ goods: 'بضاعة', direct: 'مباشرة', shared: 'مشتركة', ineligible: 'غير مؤهلة' } as Record<string, string>)[k] ?? k; }
  // ---- differences the distribution leaves on fully received items, charged to an expense
  residues = signal<any>(null); resAcc = signal<number | null>(null); resReason = signal('');
  private resFor = effect(() => {
    const x = this.s(), t = this.tab();
    if (t !== 'variances' || !x) return;
    untracked(async () => { try { this.residues.set(await this.api.get(`/purchasing/shipments/${this.id()}/residues`, {}, { quiet: true })); } catch { this.residues.set({ rows: [], total: '0.00', accounts: [] }); } });
  });
  async expenseResidues() {
    const r = this.residues(); if (!r?.rows?.length) return;
    const acc = this.resAcc() ?? r.default_account_id;
    const name = r.accounts.find((a: any) => a.id === acc);
    if (!(await this.ui.confirm('تحميل الفروقات على المصروفات', `يُرحّل ${fmt(r.total)} من حساب الشحنة إلى ${name ? name.code + ' — ' + name.name : 'المصروفات'}.`, 'ترحيل'))) return;
    this.busy.set(true);
    try {
      const saved = await this.api.post(`/purchasing/shipments/${this.id()}/residues/expense`, { account_id: acc ?? undefined, reason: this.resReason() || undefined, request_id: requestId() });
      this.ui.toast(`رُحّلت الفروقات${saved.entry_number ? ' — القيد ' + saved.entry_number : ''}`, 'ok');
      this.resReason.set(''); await this.load();
    } catch { /* shown */ } finally { this.busy.set(false); }
  }

  // ---- the comparison on the page: every ready method side by side, pick a column, approve or save it
  cmp = signal<any>(null); cmpError = signal(''); pick = signal<string | null>(null);
  private cmpFor = effect(() => {
    const x = this.s(), t = this.tab();
    if (t !== 'allocation' || !x || x.cost_locked || x.shipment?.closed || !x.items?.length) return;
    untracked(() => void this.loadCompare());
  });
  async loadCompare() {
    this.cmpError.set('');
    try {
      let r = await this.api.post('/purchasing/allocations/compare', { shipment_id: this.id(), method: 'financial' }, { quiet: true });
      // the reference sale prices are the item cards' wholesale prices; the edited ones start from them and stay while editing
      const items = (r.items ?? []) as any[];
      const unit: 'metre' | 'yard' = items.some((i) => i.card?.metre?.wholesale) || !items.some((i) => i.card?.yard?.wholesale) ? 'metre' : 'yard';
      this.cmpPriceUnit.set(unit);
      this.cmpItems.set(items);
      this.refPrices.set(Object.fromEntries(items.filter((i) => i.card?.[unit]?.wholesale).map((i) => [i.item_id, String(i.card[unit].wholesale)])));
      if (!Object.keys(this.editPrices()).length) this.editPrices.set({ ...this.refPrices() });
      if (this.cmpPrices().length) r = await this.api.post('/purchasing/allocations/compare', { shipment_id: this.id(), method: 'financial', prices: this.cmpPrices() }, { quiet: true });
      this.cmp.set(r);
      const ready = (r.methods ?? []).filter((m: any) => m.available).map((m: any) => m.method);
      const shown = ready.filter((m: string) => this.shownCols().includes(m));
      if (!this.pick() || !this.shownCols().includes(this.pick()!)) this.pick.set(shown.includes(this.approvedMethod()) ? this.approvedMethod() : shown[0] ?? 'financial');
    } catch (e: any) { this.cmpError.set(e?.message ?? 'تعذر حساب المقارنة'); }
  }
  cmpPriceUnit = signal<'metre' | 'yard'>('metre');
  cmpItems = signal<any[]>([]); refPrices = signal<Record<number, string>>({}); editPrices = signal<Record<number, string>>({});
  priceAnchor = signal<number | null>(null); recalc = signal(false);
  cmpPrices = computed(() => Object.entries(this.editPrices()).filter(([, v]) => Number(v) > 0).map(([id, price]) => ({ item_id: +id, price, unit: this.cmpPriceUnit() })));
  unitWord() { return this.cmpPriceUnit() === 'yard' ? 'للياردة' : 'للمتر'; }
  // cost per unit before the shared costs: the goods and direct costs over the metres (or yards)
  private costNum(itemId: number) {
    const i = this.cmpItems().find((x) => x.item_id === itemId); const m = Number(i?.metres), b = Number(i?.direct);
    if (!(m > 0) || !(b > 0)) return null;
    return this.cmpPriceUnit() === 'yard' ? (b * 0.9144) / m : b / m;
  }
  unitCostOf(itemId: number) { const c = this.costNum(itemId); return c == null ? null : fmt(c.toFixed(2)); }
  marginOf(itemId: number) { const c = this.costNum(itemId), p = Number(this.editPrices()[itemId]); return c == null || !(p > 0) ? '—' : `${(((p - c) / p) * 100).toFixed(1)}%`; }
  changed(itemId: number) { const a = this.editPrices()[itemId], b = this.refPrices()[itemId]; return !!a && Number(a) !== Number(b ?? NaN); }
  delta(itemId: number) {
    const a = Number(this.editPrices()[itemId]), b = Number(this.refPrices()[itemId]);
    if (!(b > 0)) return 'لا سعر مرجعي';
    const d = ((a - b) / b) * 100; return `${d > 0 ? '+' : ''}${d.toFixed(1)}% عن المرجعي`;
  }
  priceEdited = computed(() => Object.keys({ ...this.editPrices(), ...this.refPrices() }).some((k) => Number(this.editPrices()[+k] ?? NaN) !== Number(this.refPrices()[+k] ?? NaN)));
  // one item's price sets the others at the same margin over cost (price ÷ cost of the edited item)
  setEditPrice(itemId: number, value: string) {
    const p = Number(value), base = this.costNum(itemId);
    const next: Record<number, string> = { ...this.editPrices(), [itemId]: value };
    if (p > 0 && base) for (const i of this.cmpItems()) {
      if (i.item_id === itemId) continue;
      const c = this.costNum(i.item_id); if (c != null) next[i.item_id] = ((c / base) * p).toFixed(2);
    }
    this.priceAnchor.set(itemId); this.editPrices.set(next); void this.recompare();
  }
  resetPrices() { this.priceAnchor.set(null); this.editPrices.set({ ...this.refPrices() }); void this.recompare(); }
  private seqCmp = 0;
  async recompare() {
    const mine = ++this.seqCmp; this.recalc.set(true);
    try {
      const r = await this.api.post('/purchasing/allocations/compare', { shipment_id: this.id(), method: 'financial', prices: this.cmpPrices() }, { quiet: true });
      if (mine === this.seqCmp) this.cmp.set(r);
    } catch (e: any) { if (mine === this.seqCmp) this.cmpError.set(e?.message ?? 'تعذر حساب المقارنة'); }
    finally { if (mine === this.seqCmp) this.recalc.set(false); }
  }
  cmpPriced = computed(() => this.cmpPrices().length > 0 && this.cmpReady().some((m: any) => m.method === 'ability' || m.method === 'margin'));
  // the six methods always, in one order; those still missing inputs show as columns that say so
  cmpAll = computed(() => ['financial', 'metres', 'rolls', 'manual', 'ability', 'margin'].map((id) =>
    (this.cmp()?.methods ?? []).find((m: any) => m.method === id) ?? { method: id, available: false, reason: '', rows: [] }));
  // which methods the table shows: the first always, the other five by choice (remembered in this browser)
  allCols = ['financial', 'metres', 'rolls', 'manual', 'ability', 'margin'];
  optionalCols = this.allCols.slice(1);
  shownCols = signal<string[]>(this.loadCols());
  private loadCols(): string[] {
    try { const v = JSON.parse(localStorage.getItem('daftar.allocCols') ?? 'null'); if (Array.isArray(v)) return ['financial', ...this.allCols.filter((m) => m !== 'financial' && v.includes(m))]; } catch { /* default */ }
    return ['financial'];
  }
  setCols(cols: string[]) {
    const next = this.allCols.filter((m) => m === 'financial' || cols.includes(m));
    this.shownCols.set(next);
    try { localStorage.setItem('daftar.allocCols', JSON.stringify(next)); } catch { /* not remembered */ }
    if (!next.includes(this.pick() ?? '')) this.pick.set('financial');
  }
  toggleCol(m: string, on: boolean) { this.setCols(on ? [...this.shownCols(), m] : this.shownCols().filter((x) => x !== m)); }
  cmpShown = computed(() => this.cmpAll().filter((m: any) => this.shownCols().includes(m.method)));
  pickReady = computed(() => !!this.pick() && !!this.cmpAll().find((m: any) => m.method === this.pick())?.available);
  cmpReady = computed(() => (this.cmp()?.methods ?? []).filter((m: any) => m.available));
  // the dialog opens on the method asked for, without the choosing step
  compareMethod = signal<string | null>(null);
  openCompare(m: string | null) { this.compareMethod.set(m); this.comparing.set(true); }
  cmpWaitingList = computed(() => [...(this.cmp()?.methods ?? []).filter((m: any) => !m.available).map((m: any) => m.method as string), 'turnover']);
  cmpWaiting = computed(() => (this.cmp()?.methods ?? []).filter((m: any) => !m.available).map((m: any) => this.shortName(m.method)).join('، '));
  approvedMethod = computed(() => this.s()?.allocations?.find((a: any) => a.status === 'approved')?.method ?? null);
  hasDrafts = computed(() => (this.s()?.allocations ?? []).some((a: any) => a.status !== 'approved'));
  rowOf(mm: any, itemId: number) { return mm.rows?.find((r: any) => r.item_id === itemId) ?? null; }
  money2(v: any) { const n = Number(v); return isNaN(n) ? '—' : fmt(n.toFixed(2)); }
  shortName(m: string) { return ({ financial: 'حسب التكلفة', metres: 'حسب الأمتار', rolls: 'حسب اللفات', manual: 'مخصص موثق', ability: 'القدرة على التحمل', margin: 'توحيد الهامش', turnover: 'تخطيط التصفية', plan: 'خطة مركبة' } as Record<string, string>)[m] ?? m; }
  pickHint() {
    return ({ financial: 'كل ريال شراء يحمل النسبة نفسها؛ مناسبة للتأمين والرسوم بنسبة القيمة.', metres: 'بحسب الطول؛ مناسبة للنقل والمناولة بالمتر.', rolls: 'بحسب عدد اللفات؛ عندما تكون المناولة باللفة.',
      manual: 'حصص مدخلة من كشف موثق.', ability: 'الأعلى ربحية يحمل أكثر؛ يحتاج مبررًا عند الاعتماد.', margin: 'يوحّد نسبة مجمل الربح؛ يحتاج مبررًا عند الاعتماد.' } as Record<string, string>)[this.pick() ?? ''] ?? '';
  }
  private pricesFor(method: string) { return method === 'ability' || method === 'margin' ? { prices: this.cmpPrices() } : {}; }
  async approvePick() {
    const method = this.pick(); if (!method) return;
    let policy: string | null = '';
    if (method === 'ability' || method === 'margin') {
      policy = await this.ui.prompt('مبرر سياسة التحميل', 'هذه طريقة إدارية؛ اعتمادها كتكلفة مخزون يحتاج مبررًا.', 'المبرر', 'اعتماد', { required: true });
      if (policy === null) return;
    }
    this.busy.set(true);
    try {
      const r = await this.api.post('/purchasing/allocations', { shipment_id: this.id(), method, ...this.pricesFor(method), ...(policy ? { policy_reason: policy } : {}) });
      this.ui.toast(`اعتُمد التوزيع ${this.shortName(method)}${r?.received ? ` واستُلمت البضاعة (${r.received.number}) — رصيد الوسيط صفر` : ''}`, 'ok');
      await this.load();
    } catch { /* shown */ } finally { this.busy.set(false); }
  }
  async draftPick() {
    const method = this.pick(); if (!method) return;
    const label = await this.ui.prompt('حفظ كمسودة', 'اسم يميزها (اختياري).', 'الاسم', 'حفظ');
    if (label === null) return;
    this.busy.set(true);
    try { await this.api.post('/purchasing/allocations/draft', { shipment_id: this.id(), method, ...this.pricesFor(method), label: label || undefined }); this.ui.toast('حُفظت المسودة', 'ok'); await this.load(); }
    catch { /* shown */ } finally { this.busy.set(false); }
  }
  async discard(a: any) {
    if (!(await this.ui.confirm('حذف النسخة', `حذف نسخة التوزيع ${a.id} (${this.shortName(a.method)}) من القائمة؟ تبقى في السجل للتدقيق.`, 'حذف', true))) return;
    this.busy.set(true);
    try { await this.api.post(`/purchasing/allocations/${a.id}/discard`, {}); this.ui.toast('حُذفت النسخة', 'ok'); await this.load(); }
    catch { /* shown */ } finally { this.busy.set(false); }
  }

  // where the distribution stands, in one line, with the totals and the next step
  allocStage() {
    const x = this.s(), last = x.allocations?.[0], approved = x.allocations?.find((a: any) => a.status === 'approved');
    if (x.cost_locked && x.checklist?.items?.find((i: any) => i.key === 'clearing')?.ok) return { key: 'locked', tone: 'ok', icon: 'check', title: 'التوزيع معتمد والبضاعة مستلمة', text: `${approved ? this.methodName(approved.method) + ' · ' : ''}رصيد وسيط الشحنة صفر.` };
    if (x.cost_locked) return { key: 'locked', tone: 'lock', icon: 'lock', title: 'التوزيع مقفل', text: `بدأ الاستلام؛ يُستلم الباقي بنفس التوزيع${approved ? ' (' + this.methodName(approved.method) + ')' : ''}.` };
    if (!x.items.length) return { key: 'empty', tone: '', icon: 'alert', title: 'لا شيء للتوزيع بعد', text: 'يبدأ التوزيع بعد إضافة فاتورة البضاعة على الشحنة.' };
    if (approved) return { key: 'approved', tone: 'ok', icon: 'check', title: `معتمد: ${this.methodName(approved.method)}`, text: 'جاهزة للاستلام. يمكن تغيير الطريقة قبل أول استلام.' };
    if (last?.status === 'stale') return { key: 'stale', tone: 'warn', icon: 'alert', title: 'التوزيع يحتاج إعادة اعتماد', text: 'تغيرت تكاليف الشحنة بعد آخر اعتماد.' };
    return { key: 'none', tone: 'warn', icon: 'alert', title: 'لم يُعتمد توزيع بعد', text: 'اختر طريقة توزيع التكاليف المشتركة واعتمدها قبل الاستلام.' };
  }
  allocTotals() {
    const x = this.s(), sum = (k: string) => (x.items ?? []).reduce((a: number, i: any) => a + Number(i[k] || 0), 0);
    const sharedSources = (x.sources ?? []).filter((r: any) => r.kind === 'shared').reduce((a: number, r: any) => a + Number(r.base_amount || 0), 0);
    return { goods: sum('goods').toFixed(2), shared: sum('shared').toFixed(2), total: sum('total').toFixed(2), metres: sum('metres').toFixed(2), sharedSources: sharedSources.toFixed(2) };
  }
  sharePct(i: any) { const t = (this.s().items ?? []).reduce((a: number, x: any) => a + Number(x.shared || 0), 0); return t ? `${((Number(i.shared) / t) * 100).toFixed(1)}%` : ''; }
  allocState(s: string) { return ({ draft: 'مسودة', approved: 'معتمد', stale: 'متقادم' } as Record<string, string>)[s] ?? s; }
  rollState(s: string) { return ({ available: 'متاحة', quarantine: 'معزولة للفحص', reserved: 'محجوزة', exhausted: 'مستنفدة', returned: 'مرتجعة', in_transit: 'في الطريق' } as Record<string, string>)[s] ?? s; }
  eventLabel(a: string) { return ({ ownership: 'الملكية', close: 'إقفال', reopen: 'إعادة فتح', link_order: 'ربط أمر', unlink_order: 'فصل أمر' } as Record<string, string>)[a] ?? a; }
  perMetre(i: any) { const m = Number(i.metres); return m > 0 ? fmt((Number(i.total) / m).toFixed(4)) : '—'; }
  perYard(i: any) { const m = Number(i.metres); return m > 0 ? fmt((Number(i.total) * 0.9144 / m).toFixed(4)) : '—'; }

  async load() {
    this.loadError.set('');
    try {
      const s = await this.api.get(`/purchasing/shipments/${this.id()}`, {}, { quiet: true });
      this.s.set(s);
      this.tabs.setTitle(this.tabId(), `شحنة ${s.shipment.number}`);
      if (!this.rc().warehouse_id) this.rc.update((x) => ({ ...x, warehouse_id: this.cat.warehousesOf(s.shipment.branch_id)[0]?.id ?? 0 }));
      const [rolls, claims, receipts, rec, gaps] = await Promise.all([
        this.api.get('/purchasing/rolls', { shipment_id: this.id() }, { quiet: true }).catch(() => []),
        this.api.get('/purchasing/claims', { shipment_id: this.id() }, { quiet: true }).catch(() => []),
        this.api.get('/purchasing/receipts', { shipment_id: this.id() }, { quiet: true }).catch(() => []),
        this.api.get(`/purchasing/shipments/${this.id()}/reconciliation`, {}, { quiet: true }).catch(() => null),
        this.api.get('/purchasing/roll-gaps', {}, { quiet: true }).catch(() => []),
      ]);
      this.shipRolls.set(rolls); this.claims.set(claims); this.receipts.set(receipts); this.rec.set(rec);
      const mine = new Set((rolls as any[]).map((r) => r.item_id));
      this.rollGaps.set((gaps as any[]).filter((g) => g.out_of_step && mine.has(g.item_id)));
    } catch (e) { this.loadError.set((e as ApiError).message); }
  }
  async patch(body: any) {
    try { await this.api.patch(`/purchasing/shipments/${this.id()}`, body); await this.load(); } catch { /* shown */ }
  }
  async changeOwnership() {
    const to = await this.ui.choose('تغيير الملكية', 'يُثبت التغيير بسببه ومستنده؛ لا يرحّل قيدًا ولا ينشئ مخزونًا.', Object.entries(OWNERSHIP).filter(([id]) => this.control || id !== 'before_control').map(([id, label]) => ({ id, label })));
    if (!to || to === this.s().shipment.ownership) return;
    const reason = await this.ui.prompt('سبب تغيير الملكية', 'مثل: انتقال المخاطر وفق شروط التوريد.', 'السبب', 'متابعة', { required: true });
    if (!reason) return;
    const evidence = await this.ui.prompt('المستند المؤيد', 'رقم البوليصة أو إشعار التسليم أو العقد (اختياري).', 'المستند', 'حفظ');
    await this.patch({ ownership: to, ownership_reason: reason, ownership_evidence: evidence ?? undefined });
  }
  async loadOrders() {
    try { this.orders.set((await this.api.get('/purchase-orders', { state: 'approved', branch_id: this.s().shipment.branch_id }, { quiet: true }))
      .filter((o: any) => !this.s().shipment.supplier_id || o.party_id === this.s().shipment.supplier_id)); } catch { this.orders.set([]); }
  }
  async link() {
    try { await this.api.post(`/purchase-orders/${this.pickOrder()}/shipments`, { shipment_id: this.id() }); this.pickOrder.set(null); await this.load(); this.ui.toast('رُبط الأمر بالشحنة', 'ok'); } catch { /* shown */ }
  }
  async unlink(o: any) {
    const reason = await this.ui.prompt('فصل الأمر عن الشحنة', 'يُرفض الفصل إذا كانت فاتورة من الأمر على هذه الشحنة.', 'السبب', 'فصل', { required: true });
    if (!reason) return;
    try { await this.api.post(`/purchase-orders/${o.id}/shipments/unlink`, { shipment_id: this.id(), reason }); await this.load(); } catch { /* shown */ }
  }
  setRoll(k: number, f: keyof Roll, val: string) { this.rolls.update((rs) => rs.map((r, j) => (j === k ? { ...r, [f]: val } : r))); }
  addRoll() { this.rolls.update((rs) => [...rs, { metres: '', barcode: '', supplier_roll_no: '' }]); }
  dropRoll(k: number) { this.rolls.update((rs) => rs.filter((_, j) => j !== k)); if (!this.rolls().length) this.addRoll(); }
  setHold(k: number, on: boolean) { this.rolls.update((rs) => rs.map((r, j) => (j === k ? { ...r, hold: on } : r))); this.preview.set(null); }
  // what the receipt will do, from the shipment's own figures: nothing is saved until «ترحيل»
  receiptFp() { return JSON.stringify([this.rc(), this.rolls()]); }
  async previewReceipt() {
    const r = this.rc();
    const item = this.s().items.find((i: any) => i.item_id === r.item_id);
    const metres = this.rolls().reduce((t, x) => t + (Number(x.metres) || 0), 0);
    if (!r.item_id || !metres) { this.ui.toast('اختر الصنف وأدخل أطوال اللفات', 'bad'); return; }
    const before = Number(item?.open_metres ?? 0);
    const fp = this.receiptFp();
    try {
      // the receipt itself, run and rolled back: its real entry, nothing kept
      const dry = await this.api.post('/purchasing/receipts?dry_run=1', this.receiptBody(), { quiet: true });
      this.preview.set({ fp, mode: r.mode, item: item ? `${item.code} — ${item.name}` : '', metres: fmtQty(metres), rolls: this.rolls().filter((x) => x.metres.trim()).length,
        before: fmtQty(before), after: fmtQty(before - metres), rows: dry.preview ?? [] });
    } catch (e) { this.preview.set(null); this.ui.toast((e as Error).message, 'bad'); }
  }
  private receiptBody() {
    const r = this.rc();
    const rolls = this.rolls().filter((x) => x.metres.trim()).map((x) => ({ metres: x.metres.trim(), barcode: x.barcode.trim() || undefined, supplier_roll_no: x.supplier_roll_no.trim() || undefined,
      status: x.hold ? 'quarantine' : undefined }));
    const total = rolls.reduce((t, x) => t + Number(x.metres), 0);
    const line: any = { item_id: r.item_id, rolls };
    if (r.mode === 'grni') line.cost = (Math.round(total * Number(r.estimate || 0) * 100) / 100).toFixed(2);
    return { date: r.date, warehouse_id: r.warehouse_id, shipment_id: this.id(), mode: r.mode, lines: [line], exception_reason: r.exception || undefined };
  }
  newReceipt() { this.lastReceipt.set(null); this.preview.set(null); this.request = requestId(); this.rolls.set([{ metres: '', barcode: '', supplier_roll_no: '' }]); }
  async release(r: any) {
    const metres = await this.ui.prompt('الإفراج عن لفة معزولة', `اللفة ${r.barcode} — ${r.remaining_length} م. اترك الأمتار فارغة للإفراج الكامل؛ الإفراج الجزئي يقسم اللفة ويبقي الباقي معزولًا. لا يتغير متوسط الاقتناء ولا قيمة المخزون.`, 'الأمتار المفرج عنها', 'متابعة');
    if (metres === null) return;
    const reason = await this.ui.prompt('نتيجة الفحص', 'سبب الإفراج أو نتيجة الفحص (محضر الفحص).', 'السبب', 'إفراج', { required: true });
    if (!reason) return;
    try {
      const x = await this.api.post(`/purchasing/rolls/${r.id}/release`, { metres: metres || undefined, reason, request_id: requestId() });
      this.ui.toast(`أُفرج عن ${x.released} م؛ يبقى معزولًا ${x.still_held} م`, 'ok'); await this.load();
    } catch { /* shown */ }
  }
  methodName(m: string) {
    return ({ financial: 'التوزيع النسبي على أساس التكلفة', metres: 'الكميات المادية (الأمتار)', rolls: 'الكميات المادية (اللفات)', manual: 'التوزيع المخصص الموثق',
      ability: 'القدرة على التحمل', margin: 'توحيد نسبة مجمل الربح', turnover: 'تخطيط التصفية', plan: 'خطة مركبة' } as Record<string, string>)[m] ?? m;
  }
  fateLabel(b: string) { return ({ stock: 'المخزون', unreceived: 'غير المستلم (الوسيط)', cogs: 'تكلفة المبيعات', loss: 'الخسارة' } as Record<string, string>)[b] ?? b; }
  async receive() {
    const r = this.rc();
    if (!r.item_id) { this.ui.toast('اختر الصنف', 'bad'); return; }
    const rolls = this.rolls().filter((x) => x.metres.trim()).map((x) => ({ metres: x.metres.trim(), barcode: x.barcode.trim() || undefined, supplier_roll_no: x.supplier_roll_no.trim() || undefined,
      status: x.hold ? 'quarantine' : undefined }));
    if (!rolls.length) { this.ui.toast('أدخل طول لفة واحدة على الأقل', 'bad'); return; }
    const total = rolls.reduce((t, x) => t + Number(x.metres), 0);
    const line: any = { item_id: r.item_id, rolls };
    if (r.mode === 'grni') line.cost = (Math.round(total * Number(r.estimate || 0) * 100) / 100).toFixed(2);
    this.busy.set(true);
    try {
      const row = await this.api.postOperation('/purchasing/receipts', { date: r.date, warehouse_id: r.warehouse_id, shipment_id: this.id(), mode: r.mode, lines: [line],
        exception_reason: r.exception || undefined, request_id: this.request });
      this.ui.toast(`رُحّل الاستلام ${row.number}`, 'ok');
      this.lastReceipt.set(row); this.preview.set(null);
      await this.load();
    } catch { /* shown */ } finally { this.busy.set(false); }
  }
  // matches the estimate with the goods invoice already posted on this shipment: it releases clearing, never a second payable
  async match(g: any) {
    const metres = await this.ui.prompt('مطابقة المستلم غير المفوتر', `الأمتار المطابقة من ${g.open_qty} م غير مطابقة، مع فاتورة البضاعة المرحلة على الشحنة.`, 'الأمتار', 'معاينة', { required: true, value: g.open_qty });
    if (!metres) return;
    const supplier = this.s().shipment.supplier_id ?? this.s().documents.find((d: any) => d.kind === 'invoice')?.party_id;
    const body = { date: today(), branch_id: this.s().shipment.branch_id, party_id: supplier, grni_id: g.id, metres, against: 'shipment' };
    try {
      const dry = await this.api.post('/purchasing/grni-matches?dry_run=1', body);
      const entry = (dry.preview ?? []).map((l: any) => `${l.code} ${l.name}: ${l.debit !== '0.00' ? 'مدين ' + fmt(l.debit) : 'دائن ' + fmt(l.credit)}`).join('\n');
      const ok = await this.ui.confirm('معاينة المطابقة',
        `${dry.metres} م — التقدير ${fmt(dry.estimate)} والفعلي من فاتورة الشحنة ${fmt(dry.actual)} والفرق ${fmt(dry.difference)} يتبع الأمتار إلى المخزون أو المباع.\n${entry}`, 'ترحيل المطابقة');
      if (!ok) return;
      const row = await this.api.postOperation('/purchasing/grni-matches', { ...body, request_id: requestId() });
      this.ui.toast(`مطابقة ${row.number}`, 'ok'); await this.load();
    } catch { /* shown */ }
  }
  async rollStatus(r: any, status: string) {
    try { await this.api.post(`/purchasing/rolls/${r.id}/status`, { status }); await this.load(); } catch { /* shown */ }
  }
  async adjust() {
    const a = this.adj();
    if (!a.item || !a.metres || !a.reason.trim()) { this.ui.toast('اختر الصنف وأدخل الكمية والسبب', 'bad'); return; }
    this.busy.set(true);
    try {
      if (a.kind === 'amend') {
        const r = await this.api.post('/purchasing/quantity-amendments', { date: today(), shipment_id: this.id(), item_id: a.item, metres: a.metres, reason: a.reason });
        this.ui.toast(`عُدلت الكمية ${r.from} → ${r.to} م؛ أعد اعتماد التوزيع`, 'ok');
      } else {
        const r = await this.api.post('/purchasing/shortages', { date: today(), shipment_id: this.id(), item_id: a.item, metres: a.metres, reason: a.reason,
          outcome: a.kind, party_id: a.kind === 'claim' ? a.party : undefined, request_id: requestId() });
        this.ui.toast(`سُوّي النقص بمبلغ ${r.amount}${r.claim_id ? ' وفُتحت مطالبة' : ''}`, 'ok');
      }
      this.adj.set({ item: null, kind: 'loss', metres: '', party: null, reason: '' });
      await this.load();
    } catch { /* shown */ } finally { this.busy.set(false); }
  }
  // only the newest suggestion answers; an older one never overwrites a price typed meanwhile (B01)
  private priceSeq = 0;
  async suggest() {
    const p = this.pr();
    if (!p.item || !p.price) { this.ui.toast('اختر الصنف المرجعي وسعره', 'bad'); return; }
    const mine = ++this.priceSeq;
    try {
      const r = await this.api.post(`/purchasing/shipments/${this.id()}/prices`, { anchor_item_id: p.item, anchor_price: p.price, unit: p.unit });
      if (mine !== this.priceSeq) return;
      this.prices.set({ ...r, rows: r.rows.map((x: any) => ({ ...x, take: x.item_id !== p.item })) });
    } catch { if (mine === this.priceSeq) this.prices.set(null); }
  }
  // the margin of each row from its own price and unit cost, on the price (40 on a cost of 10 → 75%)
  margin(r: any) {
    const price = Number(r.price), cost = Number(r.unit_cost);
    if (!r.price || !isFinite(price) || price <= 0 || !isFinite(cost)) return '—';
    return (((price - cost) / price) * 100).toFixed(2);
  }
  // after prices are saved on the cards, the rows read the saved card prices again; typed prices stay as typed
  private async refreshCards() {
    const p = this.pr(), cur = this.prices();
    if (!cur || !p.item || !p.price) return;
    const mine = ++this.priceSeq;
    try {
      const r = await this.api.post(`/purchasing/shipments/${this.id()}/prices`, { anchor_item_id: p.item, anchor_price: p.price, unit: cur.unit ?? p.unit }, { quiet: true });
      if (mine !== this.priceSeq) return;
      const fresh = new Map(r.rows.map((x: any) => [x.item_id, x]));
      this.prices.set({ ...cur, rows: cur.rows.map((x: any) => { const f: any = fresh.get(x.item_id); return f ? { ...x, card_wholesale: f.card_wholesale, card_retail: f.card_retail, unit_cost: f.unit_cost } : x; }) });
    } catch { /* the rows keep their last reading */ }
  }
  editPrice(k: number, val: string) { this.prices.update((p: any) => ({ ...p, rows: p.rows.map((r: any, j: number) => (j === k ? { ...r, price: val, take: true } : r)) })); }
  takePrice(k: number, on: boolean) { this.prices.update((p: any) => ({ ...p, rows: p.rows.map((r: any, j: number) => (j === k ? { ...r, take: on } : r)) })); }
  // the scenario keeps local edits; restoring brings back each card's own price for the chosen tier
  restoreCard() {
    const tier = this.pr().tier;
    this.prices.update((p: any) => ({ ...p, rows: p.rows.map((r: any) => ({ ...r, price: (tier === 'retail' ? r.card_retail : r.card_wholesale) ?? r.price, take: false })) }));
    this.pricePreview.set(null);
  }
  private chosenPrices() { return (this.prices()?.rows ?? []).filter((r: any) => r.take && r.price); }
  async previewPrices() {
    const chosen = this.chosenPrices();
    if (!chosen.length) { this.ui.toast('لم تُقبل أسعار', 'bad'); return; }
    try {
      this.pricePreview.set(await this.api.post('/purchasing/prices/accept', { preview: true, tier: this.pr().tier, unit: this.prices().unit, effective_from: this.priceDate(),
        prices: chosen.map((r: any) => ({ item_id: r.item_id, price: r.price })) }));
    } catch { this.pricePreview.set(null); }
  }
  async acceptPrices() {
    const chosen = this.chosenPrices();
    if (!chosen.length) { this.ui.toast('لم تُقبل أسعار', 'bad'); return; }
    const reason = await this.ui.prompt('تطبيق الأسعار على البطاقات', 'سبب التغيير (يحفظ في سجل الأسعار).', 'السبب', 'تطبيق', { required: true });
    if (!reason) return;
    try {
      await this.api.post('/purchasing/prices/accept', { tier: this.pr().tier, unit: this.prices().unit, effective_from: this.priceDate(), reason, shipment_id: this.id(),
        prices: chosen.map((r: any) => ({ item_id: r.item_id, price: r.price })) });
      this.ui.toast(`حُفظت ${chosen.length} أسعار في بطاقات الأصناف`, 'ok'); this.pricePreview.set(null); await this.refreshCards();
    } catch { /* shown */ }
  }
  async close() {
    if (!(await this.ui.confirm('إقفال الشحنة', 'الإقفال لا يرحّل قيدًا. بعده لا تقبل الشحنة مستندات حتى تُعاد فتحها بسبب.', 'إقفال'))) return;
    try { await this.api.post(`/purchasing/shipments/${this.id()}/close`); this.ui.toast('أُقفلت الشحنة', 'ok'); await this.load(); } catch { /* shown */ }
  }
  async reopen() {
    const reason = await this.ui.prompt('إعادة فتح الشحنة', 'تعود الشحنة مفتوحة دون قيد.', 'السبب', 'إعادة فتح', { required: true });
    if (!reason) return;
    try { await this.api.post(`/purchasing/shipments/${this.id()}/reopen`, { reason }); await this.load(); } catch { /* shown */ }
  }
}
