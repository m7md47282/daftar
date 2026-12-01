import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { journalUrl } from '../core/urls';
import { DOC_KIND, ExportAll, PAGE_STYLES, PurchasingCatalog, Sliced, fmt, fmtQty } from './common';

// Purchases → purchase invoices on the purchasing engine (handoff file 05): the list (/purchases/invoices), a new invoice
// (/purchases/invoices/new, ?order=<id>, ?shipment=<id>, ?draft=<id>) and one posted document (/purchases/invoices/<id>).
// Posting writes the document, the supplier's lot, the journal entry and the shipment sources in one transaction.

const LIST = '/purchases/invoices';
const KIND: Record<string, string> = { goods: 'بضاعة', direct: 'تكلفة مباشرة على صنف', shared: 'تكلفة مشتركة للشحنة', ineligible: 'مصروف غير مؤهل' };

@Component({
  selector: 'purchase-invoice-list',
  imports: [Icon, ExportAll, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / فواتير المشتريات</div>
    <div class="head"><h1>فواتير المشتريات</h1><span style="flex:1"></span>
      <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />فاتورة جديدة <span class="k">F2</span></button></div>
    <div class="muted">فواتير البضاعة والخدمات على محرك المشتريات. الفاتورة المرحلة لا تُعدل؛ التصحيح بإشعار مورد أو مرتجع.</div>
    <div class="filters" role="search">
      <input class="inp" style="min-width:240px" placeholder="رقم الفاتورة أو رقم فاتورة المورد أو المورد" aria-label="بحث" [value]="f().q" (input)="set('q', v($event))" (keydown.enter)="search()" />
      <select class="inp" aria-label="المورد" (change)="set('party_id', v($event))"><option value="">كل الموردين</option>
        @for (s of cat.suppliers(); track s.id) { <option [value]="s.id">{{ s.name }}</option> }</select>
      <label>من <input class="inp" type="date" [value]="f().from" (change)="set('from', v($event))" /></label>
      <label>إلى <input class="inp" type="date" [value]="f().to" (change)="set('to', v($event))" /></label>
      <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><export-all name="فواتير المشتريات" [full]="exportFull" />
    </div>
    @if (drafts.all().length) {
      <div class="sub" style="font-weight:600">مسودات لم تُرحل</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>المسودة</th><th>التاريخ</th><th>المورد</th><th>رقم فاتورة المورد</th><th>الشحنة</th><th></th></tr></thead>
        <tbody>@for (d of drafts.rows(); track d.id) {
          <tr><td>مسودة {{ d.id }}</td><td class="ltr">{{ d.date }}</td><td>{{ d.party_name ?? '—' }}</td><td class="ltr">{{ d.external_ref ?? '—' }}</td><td>{{ d.shipment_number ?? '—' }}</td>
            <td><button class="btn sm" (click)="tabs.go(list + '/new?draft=' + d.id)"><icon name="pencil" />متابعة</button></td></tr>
        }</tbody></table></div>
      <pager [paging]="drafts.paging" (changed)="drafts.show()" />
    }
    @if (state() === 'loading') { <div class="state">جارٍ التحميل…</div> }
    @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل الفواتير: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (!rows().length) { <div class="state">لا توجد فواتير مطابقة.</div> }
    @else {
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الفاتورة / التاريخ</th><th>رقم فاتورة المورد</th><th>المورد</th><th>الحالة</th><th>الشحنة</th><th>أمر الشراء</th><th class="n">مبلغ المورد</th><th class="n">المتبقي</th><th>الاستحقاق</th><th>القيد</th><th></th></tr></thead>
        <tbody>
          @for (r of rows(); track r.id) {
            <tr>
              <td><a class="link" (click)="tabs.go(list + '/' + r.id)">{{ r.number }}</a> <span class="muted ltr">{{ r.date }}</span></td>
              <td class="ltr">{{ r.external_ref ?? '—' }}</td>
              <td>{{ r.party_name ?? '—' }}</td>
              <td>@if (r.pay_status) { <span class="chip" [class.ok]="r.pay_status === 'paid'" [class.bad]="r.pay_status === 'overdue'" [class.warn]="r.pay_status === 'partial'" [class.muted]="r.pay_status === 'reversed'">{{ pay(r.pay_status) }}</span> }
                @if (r.returned) { <span class="chip">مسترجعة</span> }</td>
              <td>@if (r.shipment_id) { <a class="link" (click)="tabs.go('/purchases/shipments/' + r.shipment_id)">{{ r.shipment_number }}</a> } @else { — }</td>
              <td>@if (r.order_id) { <a class="link" (click)="tabs.go('/purchases/orders/' + r.order_id)">{{ r.order_reference }}</a> } @else { — }</td>
              <td class="n">{{ fmt(r.amount) }} <span class="muted">{{ r.currency }}</span></td>
              <td class="n">{{ fmt(r.remaining) }}</td>
              <td class="ltr">{{ r.due_date ?? '—' }}</td>
              <td>@if (r.entry_number) { <a class="link" (click)="tabs.go(journal(r.entry_number))">{{ r.entry_number }}</a> } @else { — }</td>
              <td>@if (r.payable_id && (r.pay_status === 'open' || r.pay_status === 'partial' || r.pay_status === 'overdue')) {
                <button class="btn sm" (click)="tabs.go('/purchases/vouchers?party=' + r.party_id + '&pay=' + r.payable_id)"><icon name="wallet" />سداد</button> }</td>
            </tr>
          }
        </tbody>
      </table></div>
      <pager [paging]="paging" (changed)="load()" />
    }
  </div>
  <div class="actions">
    <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />فاتورة جديدة</button>
    <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class PurchaseInvoiceList implements OnInit {
  pay(st: string) { return ({ open: 'غير مدفوعة', partial: 'مدفوعة جزئيًا', paid: 'مدفوعة', overdue: 'متأخرة', reversed: 'معكوسة' } as Record<string, string>)[st] ?? st; }
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt; journal = journalUrl;
  f = signal({ q: '', party_id: '', from: '', to: '' });
  rows = signal<any[]>([]); drafts = new Sliced(); paging = new Paging(); state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal('');
  ngOnInit() { this.tabs.register(this.tabId(), { F2: () => this.tabs.go(`${LIST}/new`), F5: () => this.load(), stale: () => this.load() }); void this.cat.load(); void this.load(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try {
      const [rows, drafts] = await Promise.all([
        this.api.get('/purchasing/docs', { kind: 'invoice', ...this.f(), ...this.paging.params() }, { quiet: true }),
        this.api.get('/purchasing/drafts', { kind: 'invoice' }, { quiet: true }),
      ]);
      this.rows.set(this.paging.take(rows)); this.drafts.set(drafts.map((d: any) => ({ ...d, date: String(d.date).slice(0, 10) })), true); this.state.set('ready');
    } catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  search() { this.paging.reset(); void this.load(); }
  // the export holds every matching invoice: the whole list is read without page params and shown for the moment of the export
  exportFull = async () => {
    const page = this.rows();
    this.rows.set(await this.api.get('/purchasing/docs', { kind: 'invoice', ...this.f() }, { quiet: true }));
    const drafts = this.drafts.full();
    return () => { this.rows.set(page); drafts(); };
  };
}

// The new-invoice screen lives in invoice-card.ts.
export { PurchaseInvoiceCard } from './invoice-card';

// One posted purchasing document as it was issued: lines, units, tax, shipment shares, entry. Reading never recomputes.
@Component({
  selector: 'purchase-doc-view',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / {{ kindLabel(d()?.kind) }} {{ d()?.number ?? '' }}</div>
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
    @else if (!d()) { <div class="muted">جارٍ التحميل…</div> }
    @else {
      <div class="head"><h1>{{ kindLabel(d().kind) }} {{ d().number }}</h1>
        <span class="chip ok">مرحّل</span>@if (d().reversed_by) { <span class="chip bad">معكوس</span> }@if (d().kind === 'reversal') { <span class="chip">عكس لمستند سابق</span> }</div>
      <div class="sum">
        <span class="chip">التاريخ: <span class="ltr">{{ d().date }}</span></span>
        <span class="chip">المورد: {{ d().supplier_snapshot?.name ?? d().party_name ?? '—' }}</span>
        @if (d().external_ref) { <span class="chip">رقم المورد: <span class="ltr">{{ d().external_ref }}</span></span> }
        <span class="chip">العملة: {{ d().currency }} @if (d().currency !== 'SAR') { · السعر <span class="ltr">{{ d().fx_rate / 1000000 }}</span> }</span>
        @if (d().due_date) { <span class="chip">الاستحقاق: <span class="ltr">{{ d().due_date }}</span></span> }
        @if (d().shipment_id) { <span class="chip">الشحنة: <a class="link" (click)="tabs.go('/purchases/shipments/' + d().shipment_id)">{{ d().shipment_number }}</a></span> }
        @if (d().order_id) { <span class="chip">أمر الشراء: <a class="link" (click)="tabs.go('/purchases/orders/' + d().order_id)">{{ d().order_reference ?? d().order_id }}</a></span> }
        @if (d().entry_number) { <span class="chip">القيد: <a class="link" (click)="tabs.go(journal(d().entry_number))">{{ d().entry_number }}</a></span> }
      </div>
      @if (d().lines?.length) {
        <div class="grid-wrap"><table class="grid">
          <thead><tr><th>#</th><th>النوع</th><th>الصنف / الخدمة</th><th>الوحدة والكمية</th><th class="n">الأمتار</th><th class="n">الصافي</th><th class="n">الخصم</th><th class="n">الضريبة</th><th class="n">بالريال</th><th>الشحنة</th></tr></thead>
          <tbody>@for (l of d().lines; track l.id) {
            <tr><td>{{ l.line_no }}</td><td>{{ lineKind(l.kind) }}</td>
              <td>{{ l.item_snapshot?.sku ?? l.item_code ?? '' }} {{ l.item_snapshot?.name_ar ?? l.item_name ?? l.description ?? '—' }}</td>
              <td>@if (l.unit_snapshot) { <span class="ltr">{{ fq(l.unit_snapshot.quantity) }}</span> {{ l.unit_snapshot.unit?.name_ar }} } @else if (l.order_quantity) { <span class="ltr">{{ fq(l.order_quantity) }}</span> } @else { — }</td>
              <td class="n">{{ l.metres === '0.00' ? '—' : l.metres }}</td><td class="n">{{ fmt(l.original_net) }}</td><td class="n">{{ fmt(l.original_discount) }}</td><td class="n">{{ fmt(l.original_tax) }}</td><td class="n">{{ fmt(l.net_base) }}</td>
              <td>@for (s of l.shipments; track s.id) { {{ s.shipment_number ?? 'غير موزع' }} ({{ fmt(s.base_amount) }}) }</td></tr>
          }</tbody></table></div>
      }
      @if (d().note; as n) {
        <div class="sub" style="font-weight:600">أصل الإشعار وما يصححه</div>
        <div class="sum">
          @if (n.source) { <span class="chip">الفاتورة الأصلية: <a class="link" (click)="tabs.go('/purchases/invoices/' + n.source.id)">{{ kindLabel('invoice') }} {{ n.source.number }}</a>
            @if (n.source.external_ref) { — <span class="ltr">{{ n.source.external_ref }}</span> } · <span class="ltr">{{ n.source.date }}</span></span> }
          @else if (n.return_document) { <span class="chip">مرتجعه: <a class="link" (click)="tabs.go('/purchases/invoices/' + n.return_document.id)">{{ kindLabel('supplier_return') }} {{ n.return_document.number }}</a></span> }
          @else { <span class="chip bad">إشعار قديم بلا فاتورة أصل مسجلة</span> }
          <span class="chip">النوع: {{ n.kind === 'credit' ? 'تخفيض (دائن)' : 'زيادة (مدين)' }} · {{ n.price_only ? 'تصحيح قيمة بلا كمية' : 'تصحيح كمية ' + n.metres + ' م' }}</span>
          @if (n.net) { <span class="chip">الصافي: <span class="ltr">{{ fmt(n.net) }}</span> {{ d().currency }}</span> }
          <span class="chip">إجمالي أثر المورد: <span class="ltr">{{ fmt(n.supplier_total) }}</span></span>
          <span class="chip">الضريبة القابلة للخصم: <span class="ltr">{{ fmt(n.deductible_vat) }}</span></span>
          @if (n.entry_number) { <span class="chip">قيد الإشعار: <a class="link" (click)="tabs.go(journal(n.entry_number))">{{ n.entry_number }}</a></span> }
          @if (n.reason) { <span class="chip">البيان: {{ n.reason }}</span> }
        </div>
        @if (n.items.length) {
          <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th>يصحح</th><th class="n">على البضاعة P</th><th class="n">على التكاليف المباشرة D</th><th class="n">على التكاليف المشتركة</th><th>الشحنة</th></tr></thead>
            <tbody>@for (i of n.items; track $index) {
              <tr><td>{{ i.code }} — {{ i.name }}</td><td>{{ component(i.component) }}</td><td class="n">{{ fmt(i.goods) }}</td><td class="n">{{ fmt(i.direct) }}</td><td class="n">{{ fmt(i.shared) }}</td>
                <td><a class="link" (click)="tabs.go('/purchases/shipments/' + i.shipment_id + '?tab=close')">الشحنة</a></td></tr>
            }</tbody></table></div>
        }
        @if (n.source_lines.length) {
          <div class="hint">بنود الفاتورة الأصلية التي يتوزع عليها الإشعار بنسبة صافيها: @for (l of n.source_lines; track l.line_no) { #{{ l.line_no }} {{ lineKind(l.kind) }} {{ l.code ?? '' }} ({{ fmt(l.net) }}) · }</div>
        }
      }
      @if (d().buckets?.length) {
        <div class="muted">مصير الفرق من قيوده الفعلية: @for (b of d().buckets; track b.id) { {{ bucket(b.bucket) }} {{ fmt(b.amount) }} · }</div>
      }
    }
  </div>
  <div class="actions">
    @if (d()?.kind === 'invoice' && !d()?.reversed_by) { <button class="btn" [disabled]="busy()" (click)="reverse()"><icon name="undo" />عكس الفاتورة</button> }
    @if ((d()?.kind === 'apply_advance' || d()?.kind === 'offset') && !d()?.reversed_by) { <button class="btn" [disabled]="busy()" (click)="reverseApplication()"><icon name="undo" />{{ d().kind === 'offset' ? 'عكس المقاصة' : 'عكس التخصيص' }}</button> }
    @if (d()?.reverses) { <button class="btn" (click)="tabs.go('/purchases/invoices/' + d().reverses)"><icon name="file-text" />المستند المعكوس</button> }
    @if (d()?.reversed_by) { <button class="btn" (click)="tabs.go('/purchases/invoices/' + d().reversed_by)"><icon name="file-text" />مستند العكس</button> }
    @for (a of followUps(); track a.label) { <button class="btn" [title]="a.hint ?? ''" (click)="tabs.go(a.url)"><icon [name]="a.icon" />{{ a.label }}</button> }
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.go('/purchases/invoices')"><icon name="list" />فواتير المشتريات</button>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class PurchaseDocView implements OnInit {
  // what can follow this document from its own source, carrying its supplier and shipment; each opens its own handler
  followUps() {
    const x = this.d();
    if (!x || x.reversed_by) return [];
    const party = x.party_id ? `?party=${x.party_id}` : '';
    const out: { label: string; url: string; icon: string; hint?: string }[] = [];
    if (x.kind === 'invoice') {
      if (x.remaining && Number(x.remaining) > 0) out.push({ label: 'سداد', url: `/purchases/vouchers${party}`, icon: 'wallet', hint: `المتبقي ${x.remaining}` });
      out.push({ label: 'تخصيص مقدم أو حق', url: `/purchases/payment-allocation${party}`, icon: 'link' });
      out.push({ label: 'إشعار على الفاتورة', url: `/purchases/notes${party}`, icon: 'file-pen' });
      out.push({ label: 'مرتجع', url: `/purchases/returns${party}`, icon: 'undo' });
    }
    if (x.kind === 'supplier_advance' || x.kind === 'supplier_credit_note') out.push({ label: 'تخصيص أو استرداد', url: `/purchases/payment-allocation${party}`, icon: 'link' });
    if (x.shipment_id) {
      out.push({ label: 'التوزيع', url: `/purchases/shipments/${x.shipment_id}?tab=allocation`, icon: 'scale' });
      if (['invoice', 'cash_cost', 'customs'].includes(x.kind)) out.push({ label: 'الاستلام', url: `/purchases/shipments/${x.shipment_id}?tab=receipts`, icon: 'package' });
    }
    return out;
  }
  tabId = input.required<number>();
  id = input.required<number>();
  api = inject(Api); tabs = inject(Tabs); ui = inject(Ui);
  d = signal<any>(null); error = signal(''); busy = signal(false);
  // an invoice nothing depends on yet reverses by a reversal document; otherwise the server says which correction applies
  async reverse() {
    const reason = await this.ui.prompt('عكس فاتورة المشتريات', 'يُعكس قيدها وتُغلق ذمتها وتُرد كمياتها إلى أمر الشراء. يُرفض العكس إذا سُددت أو خُصصت أو استُلم شيء منها؛ التصحيح عندئذ بإشعار أو مرتجع.', 'السبب', 'عكس', { danger: true, required: true });
    if (!reason) return;
    this.busy.set(true);
    try { const r = await this.api.post(`/purchasing/docs/${this.id()}/reverse`, { reason }); this.ui.toast(`عُكست الفاتورة بالمستند ${r.number}`, 'ok'); await this.ngOnInit(); }
    catch { /* shown */ } finally { this.busy.set(false); }
  }
  // an isolated allocation: the advance (or credit) and the payable come back by what it moved; no cash, quantity or VAT.
  // The server refuses, naming the dependency, when the allocation also changed shipment cost or a tax conversion.
  async reverseApplication() {
    const what = this.d().kind === 'offset' ? 'المقاصة' : 'التخصيص';
    let preview = '';
    try {
      const p = await this.api.post(`/purchasing/docs/${this.id()}/reverse-application?dry_run=1`, { reason: 'معاينة' }, { quiet: true });
      preview = (p.preview ?? []).map((r: any) => `${r.code} ${r.name}: ${Number(r.debit) ? 'مدين ' + r.debit : 'دائن ' + r.credit}`).join('؛ ');
    } catch (e) { this.ui.toast((e as Error).message, 'bad'); return; }
    const reason = await this.ui.prompt(`عكس ${what}`, `قيد العكس: ${preview}. يعود المقدم أو الحق والذمة بالمبلغ نفسه؛ لا نقد ولا كمية ولا ضريبة.`, 'السبب', 'عكس', { danger: true, required: true });
    if (!reason) return;
    this.busy.set(true);
    try { const r = await this.api.post(`/purchasing/docs/${this.id()}/reverse-application`, { reason }); this.ui.toast(`عُكس ${what} بالمستند ${r.number}`, 'ok'); await this.ngOnInit(); }
    catch { /* shown */ } finally { this.busy.set(false); }
  }
  component(k: string) { return ({ goods: 'البضاعة', direct: 'تكلفة مباشرة', shared: 'تكلفة مشتركة', mixed: 'بضاعة وتكلفة مباشرة' } as Record<string, string>)[k] ?? k; }
  fmt = fmt; journal = journalUrl;
  async ngOnInit() {
    try {
      const d = await this.api.get(`/purchasing/docs/${this.id()}`, {}, { quiet: true });
      this.d.set(d);
      this.tabs.setTitle(this.tabId(), `${this.kindLabel(d.kind)} ${d.number}`);
    } catch (e) { this.error.set((e as Error).message); }
  }
  fq(x: string) { return fmtQty(x); }
  kindLabel(k?: string) { return k ? DOC_KIND[k] ?? k : 'مستند'; }
  lineKind(k: string) { return KIND[k] ?? k; }
  bucket(b: string) { return ({ stock: 'المخزون', cogs: 'تكلفة المبيعات', unreceived: 'غير المستلم (الوسيط)', clearing: 'المنقول من وسيط الشحنة', return: 'مرتجع', damage: 'تلف', rounding: 'تقريب' } as Record<string, string>)[b] ?? b; }
}
