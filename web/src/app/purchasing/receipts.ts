import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { requestId } from '../core/request-id';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { journalUrl } from '../core/urls';
import { PAGE_STYLES, PurchasingCatalog, Sliced, fmt } from './common';

// Receipts (/shipments/receipts) and inspection (/shipments/inspection), spec 2026-10-20 C §10 and §12. The list shows
// each receipt with its shipment, items, warehouse, lengths, value, rolls and entry; a new receipt starts from a
// chosen shipment and opens that shipment's receipts tab. Inspection lists held rolls and releases all or part of one.
@Component({
  selector: 'receipt-list',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الشحنات / {{ mode() === 'inspection' ? 'الفحص والعزل والإفراج' : 'استلام الشحنات واللفات' }}</div>
    <div class="head"><h1>{{ mode() === 'inspection' ? 'الفحص والعزل والإفراج' : 'استلام الشحنات واللفات' }}</h1><span style="flex:1"></span>
      @if (mode() === 'receipts') {
        <select class="inp" aria-label="الشحنة" (change)="pick.set(+v($event) || null)"><option value="">اختر شحنة مفتوحة…</option>
          @for (s of shipments(); track s.id) { <option [value]="s.id">{{ s.number }} — {{ s.name }}</option> }</select>
        <button class="btn primary" [disabled]="!pick()" (click)="tabs.go('/purchases/shipments/' + pick() + '?tab=receipts')"><icon name="plus" />استلام جديد</button>
      }</div>
    <div class="muted">{{ mode() === 'inspection'
      ? 'اللفة المعزولة تبقى ضمن كمية وقيمة المنشأة ولا تُصرف قبل الإفراج. الإفراج الجزئي يقسم اللفة؛ لا شراء ولا ربح ولا تغيير متوسط.'
      : 'كل استلام بمرجعه وشحنته وأطوال لفاته الفعلية وقيده. الاستلام لا يتجاوز المتبقي من مصدر الشحنة.' }}</div>
    @if (mode() === 'receipts') {
      <div class="filters" role="search">
        <input class="inp" placeholder="رقم الاستلام أو الشحنة أو الباركود" aria-label="بحث" [value]="f().q" (input)="set('q', v($event))" (keydown.enter)="search()" />
        <select class="inp" aria-label="الشحنة" (change)="set('shipment_id', v($event))"><option value="">كل الشحنات</option>
          @for (s of allShipments(); track s.id) { <option [value]="s.id">{{ s.number }} — {{ s.name }}</option> }</select>
        <select class="inp" aria-label="الصنف" (change)="set('item_id', v($event))"><option value="">كل الأصناف</option>
          @for (i of cat.fabrics(); track i.id) { <option [value]="i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select>
        <label>من <input class="inp" type="date" [value]="f().from" (change)="set('from', v($event))" /></label>
        <label>إلى <input class="inp" type="date" [value]="f().to" (change)="set('to', v($event))" /></label>
        <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button>
      </div>
    }
    @if (state() === 'loading') { <div class="state">جارٍ التحميل…</div> }
    @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (mode() === 'receipts') {
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الاستلام</th><th>التاريخ</th><th>الشحنة</th><th>الصنف والمستودع</th><th class="n">الأمتار</th><th class="n">القيمة</th><th>اللفات</th><th>القيد</th></tr></thead>
        <tbody>@for (r of rows(); track r.id) {
          <tr><td>{{ r.kind === 'grni_receipt' ? 'غير مفوتر' : 'مفوتر' }} {{ r.number }}</td><td class="ltr">{{ r.date }}</td>
            <td>@if (r.shipment_id) { <a class="link" (click)="tabs.go('/purchases/shipments/' + r.shipment_id + '?tab=receipts')">{{ r.shipment_number }} — {{ r.shipment_name }}</a> } @else { — }</td>
            <td>@for (l of r.lines; track $index) { <div>{{ l.code }} — {{ l.name }} · {{ l.warehouse }}</div> }</td>
            <td class="n">{{ r.metres }}</td><td class="n">{{ fmt(r.value) }}</td>
            <td>@for (x of r.rolls; track x.id) { <span class="chip ltr" [class.bad]="x.status === 'quarantine'">{{ x.barcode }} {{ x.metres }}م</span> }</td>
            <td>@if (r.entry_number) { <a class="link" (click)="tabs.go(journal(r.entry_number))">{{ r.entry_number }}</a> }</td></tr>
        } @empty { <tr><td colspan="8" class="muted">لا عمليات استلام مطابقة.</td></tr> }</tbody></table></div>
      <pager [paging]="paging" (changed)="loadRows()" />
      <div class="sum"><span class="chip">الأمتار {{ totalMetres() }}</span><span class="chip">القيمة {{ fmt(totalValue()) }}</span></div>
    } @else {
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الباركود</th><th>الصنف</th><th>الشحنة</th><th>المستودع</th><th class="n">المتبقي م</th><th></th></tr></thead>
        <tbody>@for (r of held.rows(); track r.id) {
          <tr><td class="ltr">{{ r.barcode }}</td><td>{{ r.item_code }} — {{ r.item_name }}</td><td>{{ r.shipment_number ?? '—' }}</td><td>{{ warehouse(r.warehouse_id) }}</td>
            <td class="n">{{ r.remaining_length }}</td><td><button class="btn sm" (click)="release(r)">إفراج كلي أو جزئي</button></td></tr>
        } @empty { <tr><td colspan="6" class="muted">لا لفات معزولة.</td></tr> }</tbody></table></div>
      <pager [paging]="held.paging" (changed)="held.show()" />
      <div class="sub" style="font-weight:600">مطابقة اللفات مع المخزون</div>
      <div class="hint">لكل صنف ومستودع: طول الاستلام التاريخي، والمتبقي المملوك في اللفات، والمتاح للصرف (بعد العزل والحجز)، مقابل كمية الصنف. زيادة اللفات على الكمية صرفٌ سابق لم يُربط بلفاته؛
        يصالحها المدير من مستند الالتقاط، فتُربط الأمتار بحركة الصرف الأصلية نفسها، دون قيد أو حركة مخزون أو تكلفة. لا تُكرر المصالحة.</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th>المستودع</th><th class="n">طول الاستلام</th><th class="n">المتبقي المملوك</th><th class="n">معزول</th><th class="n">المتاح للصرف</th><th class="n">كمية الصنف</th><th class="n">الزيادة</th><th>صرف سابق بلا لفات</th><th></th></tr></thead>
        <tbody>@for (g of gaps.rows(); track g.item_id + '-' + g.warehouse_id) {
          <tr><td>{{ g.code }} — {{ g.name }}</td><td>{{ g.warehouse ?? 'في الطريق' }}</td><td class="n">{{ g.received }}</td><td class="n">{{ g.rolls }}</td><td class="n">{{ g.held }}</td><td class="n">{{ g.available }}</td><td class="n">{{ g.stock }}</td>
            <td class="n" [class.bad]="g.out_of_step">{{ g.out_of_step ? g.excess : '—' }}</td>
            <td>@for (e of g.exits; track e.event_id) { <span class="chip">{{ exitKind(e.kind) }} #{{ e.seq }}: {{ e.untracked }} م من {{ e.metres }}</span> } @empty { — }</td>
            <td>@if (g.out_of_step) { <button class="btn sm" [disabled]="busy()" (click)="reconcile(g)">معاينة المصالحة</button> }</td></tr>
        } @empty { <tr><td colspan="10" class="muted">لا لفات.</td></tr> }</tbody></table></div>
      <pager [paging]="gaps.paging" (changed)="gaps.show()" />
    }
  </div>
  <div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button><span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class ReceiptList implements OnInit {
  tabId = input.required<number>();
  mode = input<'receipts' | 'inspection'>('receipts');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; journal = journalUrl;
  f = signal({ q: '', shipment_id: '', item_id: '', from: '', to: '' });
  rows = signal<any[]>([]); held = new Sliced(); gaps = new Sliced(); paging = new Paging(); sums = signal({ metres: 0, value: '0.00' }); shipments = signal<any[]>([]); allShipments = signal<any[]>([]);
  pick = signal<number | null>(null);
  state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal('');
  // the footer sums every matching receipt, not only the page on screen (the server sends both with the page)
  totalMetres = computed(() => Number(this.sums().metres).toLocaleString('en-US', { maximumFractionDigits: 4 }));
  totalValue = computed(() => this.sums().value);

  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.cat.load().then(() => this.load()); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  warehouse(id: number) { return this.cat.lk.warehouses().find((w) => w.id === id)?.name ?? '—'; }
  async load() {
    this.state.set('loading');
    try {
      if (this.mode() === 'inspection') {
        this.held.set(await this.api.get('/purchasing/rolls', { status: 'quarantine' }, { quiet: true }), true);
        this.gaps.set(await this.api.get('/purchasing/roll-gaps', {}, { quiet: true }), true);
      }
      else {
        const [rows, ships] = await Promise.all([
          this.api.get('/purchasing/receipts', { ...this.f(), ...this.paging.params() }, { quiet: true }),
          this.api.get('/purchasing/shipments', {}, { quiet: true }),
        ]);
        this.setRows(rows); this.allShipments.set(ships); this.shipments.set(ships.filter((s: any) => !s.closed));
      }
      this.state.set('ready');
    } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  search() { this.paging.reset(); void this.load(); }
  private setRows(r: any) {
    this.rows.set(this.paging.take(r));
    this.sums.set(Array.isArray(r) ? { metres: r.reduce((t: number, x: any) => t + Number(x.metres), 0), value: r.reduce((t: number, x: any) => t + Number(x.value), 0).toFixed(2) }
      : { metres: Number(r?.metres ?? 0), value: r?.value ?? '0.00' });
  }
  async loadRows() {
    try { this.setRows(await this.api.get('/purchasing/receipts', { ...this.f(), ...this.paging.params() }, { quiet: true })); }
    catch (e) { this.ui.toast((e as Error).message, 'bad'); }
  }
  exitKind(k: string) { return ({ issue: 'صرف', damage: 'إتلاف', supplier_return: 'مرتجع مورد', source_return: 'مرتجع مصدر' } as Record<string, string>)[k] ?? k; }
  // The rolls the exit would have taken (available rolls in order) are suggested; the server previews the repair
  // (before/after) in a rolled-back run, then the manager confirms with the reason and the picking document. The request
  // key makes a retry answer the same repair instead of a second one.
  busy = signal(false);
  async reconcile(g: any) {
    const picks = g.suggested as { roll_id: number; metres: string }[];
    const body = { item_id: g.item_id, warehouse_id: g.warehouse_id, picks, reason: 'معاينة' };
    this.busy.set(true);
    try {
      const pv = await this.api.post('/purchasing/rolls/reconcile?dry_run=1', body, { quiet: true });
      const list = pv.rolls.map((p: any) => `${g.list.find((r: any) => r.id === p.roll_id)?.barcode ?? p.roll_id}: ${p.metres} م`).join('، ');
      const reason = await this.ui.prompt('مصالحة اللفات — معاينة',
        `قبل: متبقي اللفات ${pv.before.rolls} م وكمية الصنف ${pv.before.stock} م (زيادة ${pv.before.excess}). بعد: ${pv.after.rolls} م وزيادة ${pv.after.excess}. تُخصم من اللفات: ${list}، وتُربط بحركة الصرف الأصلية. لا قيد ولا حركة مخزون ولا تكلفة. إن اختلف مستند الالتقاط فلا تعتمد هذه المعاينة.`,
        'السبب', 'متابعة', { required: true });
      if (!reason) return;
      const evidence = await this.ui.prompt('مستند الالتقاط', 'رقم مستند الصرف أو الالتقاط المؤيد.', 'المستند', 'اعتماد المصالحة', { required: true });
      if (!evidence) return;
      const done = await this.api.post('/purchasing/rolls/reconcile', { ...body, reason, evidence, request_id: requestId() });
      this.ui.toast(`صولحت ${done.reconciled} م؛ الزيادة الآن ${done.after?.excess ?? '0'} م`, 'ok'); await this.load();
    } catch (e) { this.ui.toast((e as Error).message, 'bad'); } finally { this.busy.set(false); }
  }
  async release(r: any) {
    const metres = await this.ui.prompt('الإفراج عن لفة معزولة', `اللفة ${r.barcode} — ${r.remaining_length} م. اترك الأمتار فارغة للإفراج الكامل.`, 'الأمتار المفرج عنها', 'متابعة');
    if (metres === null) return;
    const reason = await this.ui.prompt('نتيجة الفحص', 'سبب الإفراج أو نتيجة الفحص (محضر الفحص).', 'السبب', 'إفراج', { required: true });
    if (!reason) return;
    try {
      const x = await this.api.post(`/purchasing/rolls/${r.id}/release`, { metres: metres || undefined, reason, request_id: requestId() });
      this.ui.toast(`أُفرج عن ${x.released} م؛ يبقى معزولًا ${x.still_held} م`, 'ok'); await this.load();
    } catch { /* shown */ }
  }
}
