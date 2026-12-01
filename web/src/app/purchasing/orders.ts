import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { BILLING, ExportAll, ORDER_STATE, PAGE_STYLES, PurchasingCatalog, centsText, fmt, fmtQty, lineNet } from './common';
import { RecordFiles } from './record-files';

// Purchases → purchase orders (handoff file 03): the list (/purchases/orders), a new order (/purchases/orders/new),
// one order (/purchases/orders/<id>) and its print view (?mode=print). An order posts nothing; invoices bill its lines.

const LIST = '/purchases/orders';
const ROUTE: Record<string, string> = { undecided: 'يحدد لاحقًا', direct: 'شراء مباشر', shipment: 'عبر شحنة' };

@Component({
  selector: 'purchase-order-list',
  imports: [Icon, ExportAll, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / أوامر الشراء</div>
    <div class="head"><h1>أوامر الشراء</h1><span style="flex:1"></span>
      <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />أمر شراء جديد <span class="k">F2</span></button></div>
    <div class="muted">الأمر اتفاق تخطيطي بالكميات والوحدات والأسعار؛ لا يرحّل قيدًا ولا يحرك مخزونًا ولا يفتح ذمة مورد. الفوترة من الفواتير المعتمدة فقط.</div>
    <div class="filters" role="search">
      <input class="inp" style="min-width:240px" placeholder="رقم الأمر أو المورد أو مرجعه" aria-label="بحث" [value]="f().q" (input)="set('q', v($event))" (keydown.enter)="search()" />
      <select class="inp" aria-label="المورد" (change)="set('party_id', v($event))"><option value="">كل الموردين</option>
        @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="'' + s.id === f().party_id">{{ s.name }}</option> }</select>
      <select class="inp" aria-label="الفرع" (change)="set('branch_id', v($event))"><option value="">كل الفروع</option>
        @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="'' + b.id === f().branch_id">{{ b.name }}</option> }</select>
      <select class="inp" aria-label="الحالة" (change)="set('state', v($event))"><option value="">كل الحالات</option>
        @for (s of states; track s[0]) { <option [value]="s[0]" [selected]="s[0] === f().state">{{ s[1] }}</option> }</select>
      <select class="inp" aria-label="حالة الفوترة" (change)="set('billing', v($event))"><option value="">كل حالات الفوترة</option>
        @for (b of billings; track b[0]) { <option [value]="b[0]" [selected]="b[0] === f().billing">{{ b[1] }}</option> }</select>
      <label><input type="checkbox" [checked]="f().overdue === '1'" (change)="set('overdue', $any($event.target).checked ? '1' : '')" /> المتأخر استلامه</label>
      <label>من <input class="inp" type="date" [value]="f().from" (change)="set('from', v($event))" /></label>
      <label>إلى <input class="inp" type="date" [value]="f().to" (change)="set('to', v($event))" /></label>
      <button class="btn sm primary" (click)="search()"><icon name="search" />بحث</button><export-all name="أوامر الشراء" [full]="exportFull" />
      <button class="btn sm" (click)="reset()"><icon name="rotate-ccw" />إعادة تعيين</button>
    </div>
    @if (state() === 'loading') { <div class="state">جارٍ التحميل…</div> }
    @else if (state() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل الأوامر: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    @else if (!rows().length) { <div class="state">لا توجد أوامر مطابقة.</div> }
    @else {
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الأمر / التاريخ</th><th>المورد / الفرع</th><th>حالة الأمر</th><th>حالة الفوترة</th><th>الشحنات المرتبطة</th><th>التسليم المتوقع</th><th class="n">الإجمالي التقديري</th><th>المسار</th><th>الإجراءات</th></tr></thead>
        <tbody>
          @for (r of rows(); track r.id) {
            <tr>
              <td><a class="link" (click)="open(r.id)">{{ r.reference }}</a><div class="muted ltr">{{ r.date }}</div></td>
              <td>{{ r.party_name ?? '— لم يحدد' }}<div class="muted">{{ r.branch_name }}</div></td>
              <td><span class="chip" [class.ok]="r.state === 'approved'" [class.bad]="r.state === 'cancelled'">{{ stateLabel(r.state) }}</span></td>
              <td>@if (r.billing) { <span class="chip" [class.ok]="r.billing === 'billed'">{{ billing(r.billing) }}</span> } @else { <span class="muted">—</span> }</td>
              <td>@for (s of r.shipments; track s.id) { <a class="link" (click)="tabs.go('/purchases/shipments/' + s.id)">{{ s.number }}</a>&nbsp; } @empty { <span class="muted">—</span> }</td>
              <td><span class="ltr">{{ r.expected_date ?? '—' }}</span> @if (r.overdue) { <span class="chip bad">متأخر</span> }</td>
              <td class="n">{{ fmt(r.total) }} <span class="muted">{{ r.currency }}</span></td>
              <td>{{ route(r.route) }}</td>
              <td><div class="row-actions">
                <button class="btn sm" (click)="open(r.id)"><icon name="eye" />{{ r.state === 'draft' ? 'عرض / تعديل' : 'عرض' }}</button>
                <button class="btn sm" (click)="copy(r)"><icon name="copy" />نسخ</button>
              </div></td>
            </tr>
          }
        </tbody>
      </table></div>
      <pager [paging]="paging" (changed)="load()" />
    }
  </div>
  <div class="actions">
    <button class="btn primary" (click)="tabs.go(list + '/new')"><icon name="plus" />أمر جديد</button>
    <button class="btn" (click)="load()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class PurchaseOrderList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt;
  states = Object.entries(ORDER_STATE);
  f = signal({ q: '', party_id: '', branch_id: '', state: '', from: '', to: '', billing: '', overdue: '' });
  billings = Object.entries({ unbilled: 'غير مفوتر', partial: 'مفوتر جزئيًا', billed: 'مفوتر بالكامل', closed: 'أُلغي متبقيه' });
  rows = signal<any[]>([]); state = signal<'loading' | 'ready' | 'failed'>('loading'); error = signal(''); paging = new Paging();
  ngOnInit() { this.tabs.register(this.tabId(), { F2: () => this.tabs.go(`${LIST}/new`), F5: () => this.load(), stale: () => this.load() }); void this.cat.load(); void this.load(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: string) { this.f.update((x) => ({ ...x, [k]: val })); }
  reset() { this.f.set({ q: '', party_id: '', branch_id: '', state: '', from: '', to: '', billing: '', overdue: '' }); this.search(); }
  search() { this.paging.reset(); void this.load(); }
  stateLabel(s: string) { return ORDER_STATE[s] ?? s; }
  billing(s: string) { return BILLING[s] ?? s; }
  route(s: string) { return ROUTE[s] ?? s; }
  open(id: number) { this.tabs.go(`${LIST}/${id}`); }
  async load() {
    if (!this.rows().length) this.state.set('loading');
    try { this.rows.set(this.paging.take(await this.api.get('/purchase-orders', { ...this.f(), ...this.paging.params() }, { quiet: true }))); this.state.set('ready'); }
    catch (e) { this.error.set((e as Error).message); this.state.set('failed'); }
  }
  // the export holds every matching order (read whole, without page params)
  exportFull = async () => {
    const page = this.rows();
    this.rows.set(await this.api.get('/purchase-orders', this.f(), { quiet: true }));
    return () => this.rows.set(page);
  };
  async copy(r: any) {
    try { const made = await this.api.post(`/purchase-orders/${r.id}/copy`); this.ui.toast(`أُنشئت مسودة ${made.order.reference} من ${r.reference}`, 'ok'); this.open(made.order.id); }
    catch { /* shown */ }
  }
}

type Line = {
  id: number | null; kind: 'fabric' | 'service'; item_id: number | null; unit_id: number | null; quantity: string; price: string; discount: string;
  tax_definition_id: number | null; tax_reason: string; deductible_percent: string; planned_metres: string; planned_rolls: string; note: string;
  price_source: 'manual' | 'card'; units: any[]; hint: string; billed?: string; remaining?: string | null;
};
type Head = {
  reference: string; date: string; party_id: number | null; branch_id: number | null; warehouse_id: number | null; description: string;
  valid_until: string; expected_date: string; terms_mode: 'supplier' | 'custom'; terms_days: string; currency: string; rate: string;
  route: 'undecided' | 'direct' | 'shipment'; delivery_address: string; payment_conditions: string; delivery_conditions: string; notes: string;
};
const emptyLine = (): Line => ({ id: null, kind: 'fabric', item_id: null, unit_id: null, quantity: '', price: '', discount: '0', tax_definition_id: null, tax_reason: '',
  deductible_percent: '100', planned_metres: '', planned_rolls: '', note: '', price_source: 'manual', units: [], hint: '' });

@Component({
  selector: 'purchase-order-card',
  imports: [Icon, RecordFiles],
  styles: [PAGE_STYLES + `
    .lines td.c-input select, .lines td.c-input input { min-width: 90px; }
    .lines td.c-input input.wide { min-width: 160px; }
    .totals { display: flex; gap: 16px; justify-content: flex-end; flex-wrap: wrap; font-size: 14px; }
    .print { background: #fff; color: #000; padding: 24px; border: 1px solid var(--line); border-radius: 8px; }
    .print h2 { margin: 0 0 8px; }
    .print table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .print td, .print th { border: 1px solid #999; padding: 4px 6px; text-align: right; }
    @media print { .actions, .crumbs, .noprint { display: none !important; } }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / أوامر الشراء / {{ oid() ? (saved()?.order?.reference ?? '') : 'أمر جديد' }}</div>
    @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
    @else if (!ready()) { <div class="muted">جارٍ التحميل…</div> }
    @else if ((mode() === 'print' || mode() === 'print-internal') && saved(); as s) {
      <div class="print">
        <h2>أمر شراء {{ s.order.reference }} @if (mode() === 'print-internal') { — نسخة داخلية }</h2>
        <div>التاريخ: <span class="ltr">{{ s.order.date }}</span> · الحالة: {{ stateLabel(s.order.state) }}</div>
        <div>المورد: {{ s.order.snapshot?.party_name ?? s.order.party_name ?? '—' }} @if (s.order.snapshot?.legal_name) { ({{ s.order.snapshot.legal_name }}) } · الفرع: {{ s.order.snapshot?.branch_name ?? s.order.branch_name }}</div>
        <div>العملة: {{ s.order.currency }} · شروط السداد: {{ s.order.terms_days ?? '—' }} يومًا @if (s.order.expected_date) { · التسليم المتوقع: <span class="ltr">{{ s.order.expected_date }}</span> }</div>
        <table style="margin-top:10px"><thead><tr><th>#</th><th>الصنف / الخدمة</th><th>الوحدة</th><th>الكمية</th><th>السعر</th><th>الخصم</th><th>القيمة</th></tr></thead>
          <tbody>@for (l of s.lines; track l.id) {
            <tr><td>{{ l.line_no }}</td><td>{{ l.item_code }} — {{ l.item_name }}@if (l.note) { <div>{{ l.note }}</div> }</td><td>{{ l.unit_name }}</td>
              <td class="ltr">{{ fmtQty(l.quantity) }}</td><td class="ltr">{{ fmt(l.price) }}</td><td class="ltr">{{ fmt(l.discount) }}</td><td class="ltr">{{ fmt(l.net) }}</td></tr>
          }</tbody></table>
        <div style="margin-top:8px">الإجمالي قبل الضريبة: <b class="ltr">{{ fmt(s.order.total) }}</b> {{ s.order.currency }}</div>
        @if (s.order.payment_conditions) { <div>شروط السداد: {{ s.order.payment_conditions }}</div> }
        @if (s.order.delivery_conditions) { <div>شروط التسليم: {{ s.order.delivery_conditions }}</div> }
        @if (mode() === 'print-internal') {
          <table style="margin-top:10px"><thead><tr><th>#</th><th>الضريبة</th><th>نسبة الخصم المؤهلة</th><th>المفوتر</th><th>الملغى</th><th>المتبقي</th><th>المستلم م</th><th>مصدر السعر</th></tr></thead>
            <tbody>@for (l of s.lines; track l.id) {
              <tr><td>{{ l.line_no }}</td><td>{{ l.tax_code ?? '—' }}</td><td class="ltr">{{ l.deductible_percent }}%</td><td class="ltr">{{ fmtQty(l.billed) }}</td><td class="ltr">{{ fmtQty(l.cancelled) }}</td>
                <td class="ltr">{{ fmtQty(l.remaining) }}</td><td class="ltr">{{ l.received_metres ?? '—' }}</td><td>{{ l.price_source === 'card' ? 'بطاقة الصنف' : 'يدوي' }}</td></tr>
            }</tbody></table>
          @if (s.order.notes) { <div>ملاحظات داخلية: {{ s.order.notes }}</div> }
          @if (s.order.remainder_cancel_reason) { <div>إلغاء المتبقي: {{ s.order.remainder_cancel_reason }}</div> }
          <div>الفواتير: @for (d of s.invoices; track d.id) { {{ d.number }} } @empty { — } · الشحنات: @for (sh of s.shipments; track sh.id) { {{ sh.number }} } @empty { — }</div>
        }
        <div class="muted" style="margin-top:8px">{{ mode() === 'print-internal' ? 'نسخة داخلية للمراجعة؛ لا ترسل للمورد.' : 'نسخة المورد للمستند المحفوظ؛ ليست إرسالًا أو توقيعًا.' }}</div>
      </div>
    } @else {
      <div class="head">
        <h1>{{ oid() ? 'أمر الشراء ' + (saved()?.order?.reference ?? '') : 'أمر شراء جديد' }}</h1>
        @if (saved(); as s) {
          <span class="chip" [class.ok]="s.order.state === 'approved'" [class.bad]="s.order.state === 'cancelled'">{{ stateLabel(s.order.state) }}</span>
          @if (s.order.billing) { <span class="chip">{{ billingLabel(s.order.billing) }}</span> }
          @if (s.order.copied_from) { <span class="chip">منسوخ من أمر سابق</span> }
        }
        @if (dirty()) { <span class="chip">تعديلات غير محفوظة</span> }
      </div>
      @if (saved()?.order?.state === 'cancelled') { <div class="banner bad">أُلغي الأمر: {{ saved().order.cancel_reason }}</div> }
      @if (readonly() && saved()?.order?.state === 'approved') { <div class="banner info">الأمر معتمد ولا يُعدل. لنسخة معدلة استخدم «نسخ» لمسودة جديدة.</div> }
      <div class="fields">
        <div class="f"><label for="po-ref">رقم الأمر</label><div class="stack"><input id="po-ref" class="inp ltr" [readonly]="readonly()" [value]="h().reference" (input)="upd('reference', v($event))" />
          @if (err('reference')) { <span class="err">{{ err('reference') }}</span> } @else if (!readonly()) { <span class="hint">مقترح وقابل للتعديل قبل الاعتماد</span> }</div></div>
        <div class="f"><label for="po-date">التاريخ</label><div class="stack"><input id="po-date" class="inp" type="date" [readonly]="readonly()" [value]="h().date" (change)="upd('date', v($event))" />@if (err('date')) { <span class="err">{{ err('date') }}</span> }</div></div>
        <div class="f"><label for="po-party">المورد</label><div class="stack"><select id="po-party" class="inp" [disabled]="readonly()" (change)="pickSupplier(+v($event) || null)">
          <option value="" [selected]="!h().party_id">اختر المورد</option>
          @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === h().party_id" [disabled]="s.stopped && s.id !== h().party_id">{{ s.name }}{{ s.stopped ? ' (موقوف)' : '' }}</option> }</select>
          @if (err('party_id')) { <span class="err">{{ err('party_id') }}</span> }
          @if (supInfo(); as si) {
            <div class="hint">@if (si.error) { معلومات المورد غير متاحة: {{ si.error }} } @else {
              {{ si.legal_name ?? si.name }} · الرقم الضريبي <span class="ltr">{{ si.tax_number ?? '—' }}</span> · العملة {{ si.currency ?? 'SAR' }} · الشروط {{ si.terms }}
              · ذمة مفتوحة <b class="ltr">{{ si.payable }}</b> · مقدمات <b class="ltr">{{ si.advance }}</b> {{ si.contact ? '· ' + si.contact : '' }}
              <a class="link" (click)="tabs.go('/purchases/suppliers/' + h().party_id)">بطاقة المورد</a> }</div>
          }
          @if (!readonly()) { <div class="row-actions"><button class="btn sm" (click)="openNew('/purchases/suppliers/new')"><icon name="plus" />مورد جديد</button></div> }</div></div>
        <div class="f"><label for="po-branch">الفرع</label><select id="po-branch" class="inp" [disabled]="readonly()" (change)="upd('branch_id', +v($event)); upd('warehouse_id', null)">
          @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === h().branch_id">{{ b.name }}</option> }</select></div>
        <div class="f"><label for="po-wh">المستودع المتوقع</label><select id="po-wh" class="inp" [disabled]="readonly()" (change)="upd('warehouse_id', +v($event) || null)">
          <option value="" [selected]="!h().warehouse_id">يحدد لاحقًا</option>
          @for (w of cat.warehousesOf(h().branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === h().warehouse_id">{{ w.name }}</option> }</select></div>
        <div class="f"><label for="po-route">المسار</label><select id="po-route" class="inp" [disabled]="readonly()" (change)="upd('route', v($event))">
          @for (r of routes; track r[0]) { <option [value]="r[0]" [selected]="r[0] === h().route">{{ r[1] }}</option> }</select></div>
        <div class="f"><label for="po-cur">العملة</label><select id="po-cur" class="inp ltr" [disabled]="readonly()" (change)="setCurrency(v($event))">
          @for (k of cat.currencies(); track k.code) { <option [value]="k.code" [selected]="k.code === h().currency">{{ k.code }}</option> }</select></div>
        <div class="f"><label for="po-rate">سعر الصرف</label><div class="stack"><input id="po-rate" class="inp ltr" [readonly]="readonly() || h().currency === 'SAR'" [value]="h().rate" (input)="upd('rate', v($event))" />
          <span class="hint">تخطيطي؛ لا يلزم الفاتورة</span>@if (err('rate')) { <span class="err">{{ err('rate') }}</span> }</div></div>
        <div class="f"><label for="po-terms">شروط السداد</label><div class="stack"><select id="po-terms" class="inp" [disabled]="readonly()" (change)="upd('terms_mode', v($event))">
          <option value="supplier" [selected]="h().terms_mode === 'supplier'">من بطاقة المورد</option><option value="custom" [selected]="h().terms_mode === 'custom'">مدة لهذا الأمر</option></select>
          <input class="inp ltr" aria-label="أيام السداد" [readonly]="readonly() || h().terms_mode === 'supplier'" [value]="h().terms_days" (input)="upd('terms_days', v($event))" />
          @if (err('terms_days')) { <span class="err">{{ err('terms_days') }}</span> }</div></div>
        <div class="f"><label for="po-valid">صالح حتى</label><div class="stack"><input id="po-valid" class="inp" type="date" [readonly]="readonly()" [value]="h().valid_until" (change)="upd('valid_until', v($event))" />@if (err('valid_until')) { <span class="err">{{ err('valid_until') }}</span> }</div></div>
        <div class="f"><label for="po-exp">التسليم المتوقع</label><div class="stack"><input id="po-exp" class="inp" type="date" [readonly]="readonly()" [value]="h().expected_date" (change)="upd('expected_date', v($event))" />
          @if (err('expected_date')) { <span class="err">{{ err('expected_date') }}</span> } @else if (!h().expected_date && !readonly()) { <span class="hint">بلا موعد متوقع</span> }</div></div>
        <div class="f"><label for="po-desc">الوصف</label><input id="po-desc" class="inp" [readonly]="readonly()" [value]="h().description" (input)="upd('description', v($event))" /></div>
      </div>

      @if (!readonly()) {
        <div class="row-actions">
          <input class="inp" style="min-width:220px" placeholder="بحث الصنف: الاسم أو الرمز أو الباركود" aria-label="بحث الأصناف" [value]="itemQ()" (input)="itemQ.set(v($event))" />
          <select class="inp" aria-label="التصنيف" (change)="itemCat.set(+v($event) || null)"><option value="">كل التصنيفات</option>
            @for (k of categories(); track k.id) { <option [value]="k.id">{{ k.name }}</option> }</select>
          <button class="btn sm" (click)="openNew('/products/items/new')"><icon name="plus" />قماش جديد</button>
          <button class="btn sm" (click)="openNew('/products/items/new?kind=service')"><icon name="plus" />خدمة جديدة</button>
          <button class="btn sm" (click)="refreshLists()"><icon name="refresh" />تحديث القوائم</button>
          <span class="hint">البحث والتصنيف يغيران الخيارات فقط؛ لا يحذفان بندًا مختارًا.</span>
        </div>
      }
      <div class="grid-wrap"><table class="grid lines">
        <thead><tr><th>#</th><th>النوع</th><th>الصنف / الخدمة</th><th>الوحدة</th><th class="n">الكمية</th><th class="n">السعر</th><th class="n">خصم البند</th><th>الضريبة</th><th class="n">القيمة</th>
          @if (saved()?.order?.state === 'approved') { <th class="n">المفوتر</th><th class="n">المتبقي</th> }<th>وصف</th>@if (!readonly()) { <th></th> }</tr></thead>
        <tbody>
          @for (l of lines(); track $index; let i = $index) {
            <tr>
              <td>{{ i + 1 }}</td>
              <td class="c-input"><select [disabled]="readonly()" (change)="setKind(i, v($event))"><option value="fabric" [selected]="l.kind === 'fabric'">قماش</option><option value="service" [selected]="l.kind === 'service'">خدمة</option></select></td>
              <td class="c-input"><select [disabled]="readonly()" (change)="setItem(i, +v($event) || null)" [attr.aria-label]="'صنف البند ' + (i + 1)">
                <option value="" [selected]="!l.item_id">اختر</option>
                @for (it of options(l); track it.id) { <option [value]="it.id" [selected]="it.id === l.item_id">{{ it.sku }} — {{ it.name_ar }}</option> }
                @if (l.item_id && !known(l)) { <option [value]="l.item_id" selected>{{ itemLabel(i) }}</option> }</select></td>
              <td class="c-input">@if (l.kind === 'service') { <span style="padding:0 8px" class="muted">{{ serviceUnit(l) }}</span> }
                @else { <select [disabled]="readonly()" (change)="setUnit(i, +v($event) || null)"><option value="" [selected]="!l.unit_id">—</option>
                  @for (u of l.units; track u.id) { <option [value]="u.id" [selected]="u.id === l.unit_id">{{ u.name_ar }}</option> }
                  @if (l.unit_id && !l.units.length) { <option [value]="l.unit_id" selected>{{ unitLabel(i) }}</option> }</select> }</td>
              <td class="c-input"><input class="n" [readonly]="readonly()" [value]="l.quantity" (input)="setLine(i, 'quantity', v($event))" /></td>
              <td class="c-input"><input class="n" [readonly]="readonly()" [value]="l.price" (input)="setLine(i, 'price', v($event)); setLine(i, 'price_source', 'manual')" [title]="l.hint" /></td>
              <td class="c-input"><input class="n" [readonly]="readonly()" [value]="l.discount" (input)="setLine(i, 'discount', v($event))" /></td>
              <td class="c-input"><select [disabled]="readonly()" (change)="setLine(i, 'tax_definition_id', +v($event) || null)"><option value="" [selected]="!l.tax_definition_id">—</option>
                @for (t of cat.taxes(); track t.id) { <option [value]="t.id" [selected]="t.id === l.tax_definition_id">{{ t.code }} ({{ t.rate }}%)</option> }</select></td>
              <td class="n">{{ net(l) }}</td>
              @if (saved()?.order?.state === 'approved') { <td class="n">{{ fq(l.billed) }}</td><td class="n">{{ fq(l.remaining) }}</td> }
              <td class="c-input"><input class="wide" [readonly]="readonly()" [value]="l.note" (input)="setLine(i, 'note', v($event))" /></td>
              @if (!readonly()) { <td><button class="btn sm" (click)="removeLine(i)" aria-label="حذف البند"><icon name="trash" /></button></td> }
            </tr>
            @if (needsReason(l)) {
              <tr><td></td><td colspan="10"><div class="row-actions"><label [attr.for]="'po-tr-' + i">سبب المعالجة الضريبية ({{ taxCode(l) }})</label>
                <input class="inp wide" [id]="'po-tr-' + i" [readonly]="readonly()" [value]="l.tax_reason" (input)="setLine(i, 'tax_reason', v($event))"
                  placeholder="سبب الصفري أو الإعفاء أو خارج النطاق — يُحفظ مع البند ويُقترح في الفاتورة" /></div></td></tr>
            }
            @if (lineErr(i)) { <tr><td></td><td colspan="10"><span class="err">{{ lineErr(i) }}</span></td></tr> }
            @if (l.hint && !readonly()) { <tr><td></td><td colspan="10"><span class="hint">{{ l.hint }}</span></td></tr> }
          }
        </tbody>
      </table></div>
      @if (!readonly()) { <div><button class="btn sm" (click)="addLine()"><icon name="plus" />إضافة بند</button></div> }
      @if (err('lines')) { <span class="err">{{ err('lines') }}</span> }
      <div class="totals"><span>الكميات: {{ qtySummary() }}</span><span>الإجمالي قبل الضريبة: <b class="ltr">{{ total() }}</b> {{ h().currency }}</span></div>
      @if (est(); as e) {
        <div class="totals">
          @if (e.missing) { <span class="err">{{ e.missing }}</span> }
          @else {
            <span>قبل الخصم: <b class="ltr">{{ e.gross }}</b></span><span>خصومات البنود: <b class="ltr">{{ e.discount }}</b></span><span>الصافي: <b class="ltr">{{ e.net }}</b></span>
            <span>ضريبة يطالب بها المورد: <b class="ltr">{{ e.vat }}</b></span>@if (e.outside !== '0.00') { <span class="muted">ضريبة استيراد/احتساب عكسي خارج مبلغ المورد: <b class="ltr">{{ e.outside }}</b></span> }
            <span>مبلغ المورد التقديري: <b class="ltr">{{ e.supplier }}</b> {{ h().currency }}</span>
            @if (h().currency !== 'SAR') { <span>بالريال تقديريًا: <b class="ltr">{{ e.sar ?? '—' }}</b> بسعر {{ h().rate || '—' }}</span> }
          }
          <span class="muted">تقدير للمراجعة؛ اعتماد الأمر لا يرحّل شيئًا.</span>
        </div>
      }

      <div class="fields">
        <div class="sub">الشروط والملاحظات</div>
        <div class="f"><label for="po-pay">شروط السداد (نص)</label><input id="po-pay" class="inp" [readonly]="readonly()" [value]="h().payment_conditions" (input)="upd('payment_conditions', v($event))" /></div>
        <div class="f"><label for="po-del">شروط التسليم</label><input id="po-del" class="inp" [readonly]="readonly()" [value]="h().delivery_conditions" (input)="upd('delivery_conditions', v($event))" /></div>
        <div class="f"><label for="po-addr">عنوان التسليم</label><input id="po-addr" class="inp" [readonly]="readonly()" [value]="h().delivery_address" (input)="upd('delivery_address', v($event))" /></div>
        <div class="f" style="grid-column:1/-1"><label for="po-notes">ملاحظات داخلية</label><input id="po-notes" class="inp" [readonly]="readonly()" [value]="h().notes" (input)="upd('notes', v($event))" /></div>
      </div>

      @if (saved(); as s) {
        @if (s.order.state === 'approved') {
          <div class="sub" style="font-weight:600">الشحنات والفواتير</div>
          <div class="row-actions">
            @for (sh of s.shipments; track sh.id) {
              <span class="chip"><a class="link" (click)="tabs.go('/purchases/shipments/' + sh.id)">شحنة {{ sh.number }}</a> {{ sh.name }}{{ sh.closed ? ' (مقفلة)' : '' }}
                @if (!sh.closed) { <button class="btn sm" (click)="unlink(sh)">فصل</button> }</span>
            } @empty { <span class="muted">غير مرتبط بشحنة.</span> }
            <select class="inp" aria-label="شحنة مفتوحة" (focus)="loadShipments()" (change)="linkTo.set(+v($event) || null)"><option value="">ربط بشحنة مفتوحة…</option>
              @for (sh of openShipments(); track sh.id) { <option [value]="sh.id">{{ sh.number }} — {{ sh.name }}</option> }</select>
            <button class="btn sm" [disabled]="!linkTo()" (click)="link()"><icon name="link" />ربط</button>
            <button class="btn sm" (click)="newShipment()"><icon name="truck" />فتح شحنة لهذا الأمر</button>
          </div>
          <div class="row-actions">
            @for (d of s.invoices; track d.id) { <span class="chip"><a class="link" (click)="tabs.go('/purchases/invoices/' + d.id)">فاتورة {{ d.number }}</a> {{ d.external_ref ?? '' }}{{ d.reversed_by ? ' (معكوسة)' : '' }}</span> }
            @empty { <span class="muted">لا فواتير بعد.</span> }
          </div>
          @if (s.order.remainder_cancelled_at) { <div class="banner info">أُلغي متبقي الأمر: {{ s.order.remainder_cancel_reason }}</div> }
        }
        <record-files kind="purchase_order" [ownerId]="s.order.id" />
      }
    }
  </div>
  <div class="actions noprint">
    @if (mode() === 'print') {
      <button class="btn primary" (click)="print()"><icon name="printer" />طباعة</button>
      <button class="btn" (click)="tabs.go(list + '/' + oid())"><icon name="arrow-right" />رجوع للأمر</button>
    } @else {
      @if (!readonly()) {
        <button class="btn" [disabled]="busy()" (click)="save(false)"><icon name="save" />حفظ المسودة <span class="k">F2</span></button>
        <button class="btn primary" [disabled]="busy()" (click)="save(true)"><icon name="check" />حفظ واعتماد</button>
        @if (oid()) { <button class="btn" [disabled]="busy()" (click)="remove()"><icon name="trash" />حذف المسودة</button> }
      }
      @if (saved()?.can?.invoice) { <button class="btn primary" (click)="invoice()"><icon name="file-text" />فاتورة من المتبقي</button> }
      @if (oid()) {
        <button class="btn" (click)="prepare()"><icon name="refresh" />تحديث <span class="k">F5</span></button>
        <button class="btn" (click)="copy()"><icon name="copy" />نسخ</button>
        <button class="btn" (click)="tabs.go(list + '/' + oid() + '?mode=print')"><icon name="printer" />طباعة للمورد</button>
        <button class="btn" (click)="tabs.go(list + '/' + oid() + '?mode=print-internal')"><icon name="printer" />طباعة داخلية</button>
        @if (saved()?.can?.cancel_remainder) { <button class="btn" (click)="cancelRemainder()"><icon name="x" />إلغاء المتبقي</button> }
        @if (saved()?.order?.state === 'approved') { <button class="btn" (click)="cancel()"><icon name="x" />إلغاء الأمر</button> }
      }
    }
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.go(list)"><icon name="list" />القائمة</button>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class PurchaseOrderCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the order this card shows; set from the address, then by the first save
  oid = signal<number | null>(null);
  mode = input<string>('');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt; fmtQty = fmtQty;
  routes = Object.entries(ROUTE);
  ready = signal(false); loadError = signal(''); busy = signal(false); dirty = signal(false);
  saved = signal<any>(null);
  h = signal<Head>({ reference: '', date: today(), party_id: null, branch_id: null, warehouse_id: null, description: '', valid_until: '', expected_date: '',
    terms_mode: 'supplier', terms_days: '', currency: 'SAR', rate: '1', route: 'undecided', delivery_address: '', payment_conditions: '', delivery_conditions: '', notes: '' });
  lines = signal<Line[]>([emptyLine()]);
  errors = signal<Record<string, string>>({});
  openShipments = signal<any[]>([]); linkTo = signal<number | null>(null);
  readonly = computed(() => !!this.saved() && this.saved().order.state !== 'draft');
  total = computed(() => fmt(centsText(this.lines().reduce((s, l) => s + (lineNet(l.quantity, l.price, l.discount) ?? 0n), 0n))));
  // the order's estimate per line and treatment (spec D10): 10 × 13 at 15% → net 130, VAT 19.50, supplier 149.50.
  // Import and reverse-charge VAT is not owed to the supplier; a missing price or treatment says so instead of zero.
  est = computed(() => {
    const ls = this.lines().filter((l) => l.item_id || l.quantity || l.price);
    if (!ls.length) return null;
    let gross = 0n, disc = 0n, vat = 0n, outside = 0n;
    for (const [i, l] of ls.entries()) {
      const g = lineNet(l.quantity, l.price, '0');
      if (g == null) return { missing: `البند ${i + 1}: الكمية أو السعر ناقص؛ لا إجمالي تقديري` } as any;
      const d = lineNet('1', l.discount || '0', '0') ?? 0n;
      gross += g; disc += d;
      if (!l.tax_definition_id) return { missing: `البند ${i + 1}: اختر المعالجة الضريبية لحساب الضريبة` } as any;
      const t = this.cat.taxes().find((x: any) => x.id === l.tax_definition_id);
      const amount = ((g - d) * BigInt(Math.round(Number(t?.rate ?? 0) * 100)) + 5000n) / 10000n;
      if (t?.mechanism === 'domestic') vat += amount; else outside += amount;
    }
    const net = gross - disc, supplier = net + vat;
    const r = Number(this.h().rate);
    return { missing: null, gross: fmt(centsText(gross)), discount: fmt(centsText(disc)), net: fmt(centsText(net)), vat: fmt(centsText(vat)),
      outside: centsText(outside), supplier: fmt(centsText(supplier)), sar: r > 0 ? fmt((Number(centsText(supplier)) * r).toFixed(2)) : null };
  });
  qtySummary = computed(() => {
    const by = new Map<string, number>();
    for (const l of this.lines()) {
      const name = l.kind === 'service' ? this.serviceUnit(l) : l.units.find((u) => u.id === l.unit_id)?.name_ar ?? '';
      if (!name || !l.quantity) continue;
      by.set(name, (by.get(name) ?? 0) + Number(l.quantity));
    }
    return [...by].map(([k, q]) => `${fmtQty(q)} ${k}`).join(' · ') || '—';
  });

  ngOnInit() {
    this.oid.set(this.id());
    this.tabs.register(this.tabId(), { F5: () => this.oid() && !this.dirty() && this.prepare(), stale: () => this.refreshSaved(), F2: () => !this.readonly() && this.save(false), beforeClose: async () => !this.dirty() || this.ui.confirm('مغادرة الأمر', 'توجد تعديلات غير محفوظة. هل تغادر دون حفظ؟', 'مغادرة', true) });
    void this.prepare();
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  fq(x: string | null | undefined) { return fmtQty(x); }
  stateLabel(s: string) { return ORDER_STATE[s] ?? s; }
  billingLabel(s: string) { return BILLING[s] ?? s; }
  err(k: string) { return this.errors()[k] ?? ''; }
  lineErr(i: number) { const e = this.errors(); return Object.entries(e).filter(([k]) => k.startsWith(`lines.${i}.`)).map(([, m]) => m).join(' · '); }
  // a treatment that asks for a reason (zero-rated, exempt, out of scope) shows the line's own reason field (A12)
  needsReason(l: Line) { const t = this.cat.taxes().find((x: any) => x.id === l.tax_definition_id); return !!t?.reason_required || !!l.tax_reason; }
  taxCode(l: Line) { return this.cat.taxes().find((x: any) => x.id === l.tax_definition_id)?.code ?? ''; }
  known(l: Line) { return (l.kind === 'service' ? this.cat.services() : this.cat.fabrics()).some((x) => x.id === l.item_id); }
  itemLabel(i: number) { const s = this.saved()?.lines?.[i]; return s ? `${s.item_code} — ${s.item_name}` : String(this.lines()[i].item_id); }
  unitLabel(i: number) { return this.saved()?.lines?.[i]?.unit_name ?? ''; }
  serviceUnit(l: Line) { return this.cat.services().find((s) => s.id === l.item_id)?.service_unit ?? 'خدمة'; }
  net(l: Line) { const n = lineNet(l.quantity, l.price, l.discount); return n == null ? '—' : fmt(centsText(n)); }

  async prepare() {
    this.loadError.set('');
    try {
      await this.cat.load();
      if (this.oid()) await this.fill(await this.api.get(`/purchase-orders/${this.oid()}`, {}, { quiet: true }));
      else {
        const b = await this.api.get('/purchase-orders/new', {}, { quiet: true });
        this.h.update((x) => ({ ...x, reference: b.reference, date: b.date, branch_id: b.branch_id, terms_days: String(b.terms_days ?? '') }));
      }
      this.ready.set(true);
    } catch (e) { this.loadError.set((e as ApiError).message); }
  }
  // an invoice posted from this order elsewhere changes what is billed: a clean order reads again; one with unsaved edits
  // keeps them and refreshes only the billed and remaining quantities and the linked documents
  async refreshSaved() {
    if (!this.oid()) return;
    if (!this.dirty()) { await this.prepare(); return; }
    try {
      const r = await this.api.get(`/purchase-orders/${this.oid()}`, {}, { quiet: true });
      this.saved.set(r);
      this.lines.update((ls) => ls.map((l) => { const x = r.lines.find((y: any) => y.id === l.id); return x ? { ...l, billed: x.billed, remaining: x.remaining } : l; }));
    } catch { /* the refresh button says why */ }
  }
  private async fill(r: any) {
    this.saved.set(r);
    this.tabs.setTitle(this.tabId(), `أمر ${r.order.reference}`);
    const o = r.order;
    if (o.party_id) queueMicrotask(() => void this.loadSupInfo(o.party_id));
    this.h.set({ reference: o.reference, date: o.date, party_id: o.party_id, branch_id: o.branch_id, warehouse_id: o.warehouse_id, description: o.description ?? '',
      valid_until: o.valid_until ?? '', expected_date: o.expected_date ?? '', terms_mode: o.terms_mode, terms_days: o.terms_days == null ? '' : String(o.terms_days),
      currency: o.currency, rate: o.rate, route: o.route, delivery_address: o.delivery_address ?? '', payment_conditions: o.payment_conditions ?? '',
      delivery_conditions: o.delivery_conditions ?? '', notes: o.notes ?? '' });
    const lines: Line[] = [];
    for (const l of r.lines) {
      const units = l.kind === 'fabric' && l.item_id && o.state === 'draft' ? (await this.cat.unitsOf(l.item_id).catch(() => ({ allowed: [] }))).allowed : (l.unit_id ? [{ id: l.unit_id, name_ar: l.unit_name }] : []);
      lines.push({ id: l.id, kind: l.kind, item_id: l.item_id, unit_id: l.unit_id, quantity: l.quantity ?? '', price: l.price ?? '', discount: l.discount ?? '0',
        tax_definition_id: l.tax_definition_id, tax_reason: l.tax_reason ?? '', deductible_percent: l.deductible_percent ?? '100', planned_metres: l.planned_metres ?? '',
        planned_rolls: l.planned_rolls == null ? '' : String(l.planned_rolls), note: l.note ?? '', price_source: l.price_source, units, hint: '', billed: l.billed, remaining: l.remaining });
    }
    this.lines.set(lines.length ? lines : [emptyLine()]);
    this.dirty.set(false);
  }
  upd<K extends keyof Head>(k: K, val: Head[K] | string) { this.h.update((x) => ({ ...x, [k]: val })); this.dirty.set(true); }
  // item search and category filter narrow the choices only; a chosen item always stays in its line's list (D11)
  itemQ = signal(''); itemCat = signal<number | null>(null);
  categories = computed(() => {
    const seen = new Map<number, string>();
    for (const it of [...this.cat.fabrics(), ...this.cat.services()]) if (it.category_id) seen.set(it.category_id, it.category_name ?? `تصنيف ${it.category_id}`);
    return [...seen].map(([id, name]) => ({ id, name }));
  });
  options(l: Line) {
    const all = l.kind === 'service' ? this.cat.services() : this.cat.fabrics();
    const q = this.itemQ().trim().toLowerCase(), k = this.itemCat();
    return all.filter((it: any) => it.id === l.item_id || ((!k || it.category_id === k) && (!q || [it.sku, it.name_ar, it.name_en, it.barcode, ...(it.unit_barcodes ?? []), it.color, it.model]
      .some((x: any) => x && String(x).toLowerCase().includes(q)))));
  }
  // a card made from the order opens in its own tab; refreshing the lists keeps the order's header, lines and prices
  openNew(url: string) { this.tabs.go(url); }
  async refreshLists() { await this.cat.load(true); this.ui.toast('حُدّثت قوائم الموردين والأصناف والخدمات', 'ok'); }
  supInfo = signal<any>(null);
  // the supplier's card and balances for reading inside the order; a read failure says «غير متاح», never zero
  async loadSupInfo(id: number, s?: any) {
    try {
      s ??= await this.api.get(`/suppliers/${id}`, {}, { quiet: true });
      const card = s.card;
      const lots: any[] = await this.api.get('/purchasing/lots', { party_id: id }, { quiet: true });
      const sum = (k: string) => fmt(lots.filter((l) => l.kind === k && l.currency === (card.currency ?? 'SAR')).reduce((t, l) => t + Number(l.remaining_original), 0).toFixed(2));
      if (this.h().party_id === id) this.supInfo.set({ ...card, terms: card.terms_mode === 'custom' ? `${card.terms_days ?? '—'} يومًا` : `${s.terms_default ?? '—'} يومًا (افتراضي)`,
        payable: sum('payable'), advance: sum('advance'), contact: [card.contact_name, card.phone].filter(Boolean).join(' ') });
    } catch (e) { this.supInfo.set({ error: (e as Error).message }); }
  }
  async pickSupplier(id: number | null) {
    this.upd('party_id', id);
    this.supInfo.set(null);
    if (!id) return;
    try {
      const s = await this.api.get(`/suppliers/${id}`, {}, { quiet: true });
      const card = s.card;
      void this.loadSupInfo(id, s);
      // the supplier suggests currency and terms only; it never changes the branch, warehouse or lines
      if (card.currency && !this.dirtyCurrency) this.setCurrency(card.currency, false);
      if (this.h().terms_mode === 'supplier') this.upd('terms_days', card.terms_mode === 'custom' ? String(card.terms_days ?? '') : String(s.terms_default ?? this.h().terms_days));
    } catch { /* the supplier stays chosen */ }
  }
  private dirtyCurrency = false;
  async setCurrency(code: string, byUser = true) {
    if (byUser) this.dirtyCurrency = true;
    this.upd('currency', code);
    if (code === 'SAR') { this.upd('rate', '1'); return; }
    try { const r = await this.api.get(`/currencies/${code}/suggest`, { date: this.h().date }, { quiet: true }); if (r?.rate) this.upd('rate', r.rate); } catch { this.upd('rate', ''); }
    for (let i = 0; i < this.lines().length; i++) if (this.lines()[i].price_source === 'card') this.setLine(i, 'hint', 'سعر البطاقة بالريال؛ أدخل سعر التعاقد بعملة الأمر');
  }
  setLine<K extends keyof Line>(i: number, k: K, val: Line[K]) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); this.dirty.set(true); }
  addLine() { this.lines.update((ls) => [...ls, emptyLine()]); this.dirty.set(true); }
  removeLine(i: number) { this.lines.update((ls) => ls.filter((_, j) => j !== i)); if (!this.lines().length) this.addLine(); this.dirty.set(true); }
  setKind(i: number, kind: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...emptyLine(), id: l.id, kind: kind as Line['kind'], note: l.note } : l))); this.dirty.set(true); }
  async setItem(i: number, itemId: number | null) {
    const l = this.lines()[i];
    this.setLine(i, 'item_id', itemId);
    if (!itemId) return;
    if (l.kind === 'fabric') {
      const p = await this.cat.unitsOf(itemId);
      this.setLine(i, 'units', p.allowed);
      const unit = p.allowed.find((u: any) => u.id === p.purchase_unit_id) ?? p.allowed[0];
      this.setLine(i, 'unit_id', unit?.id ?? null);
    }
    await this.suggest(i);
  }
  async setUnit(i: number, unitId: number | null) { this.setLine(i, 'unit_id', unitId); await this.suggest(i); }
  // the card's purchase price for this unit, only into an empty or still-suggested price
  private async suggest(i: number) {
    const l = this.lines()[i];
    if (!l.item_id || (l.price && l.price_source === 'manual')) return;
    try {
      const s = await this.api.get('/purchase-orders/price', { item_id: l.item_id, unit_id: l.unit_id, currency: this.h().currency }, { quiet: true });
      if (s.price) { this.setLine(i, 'price', s.price); this.setLine(i, 'price_source', 'card'); }
      if (s.tax_definition_id && !l.tax_definition_id) this.setLine(i, 'tax_definition_id', s.tax_definition_id);
      this.setLine(i, 'hint', s.note ?? (s.price ? 'سعر مقترح من البطاقة؛ يمكن تعديله' : ''));
    } catch { /* no suggestion */ }
  }
  private body() {
    const h = this.h();
    return {
      ...h, revision: this.saved()?.order?.revision,
      lines: this.lines().filter((l) => l.item_id || l.quantity || l.price).map((l) => ({
        id: l.id, kind: l.kind, item_id: l.item_id, unit_id: l.kind === 'service' ? null : l.unit_id, quantity: l.quantity, price: l.price, discount: l.discount,
        tax_definition_id: l.tax_definition_id, tax_reason: l.tax_reason, deductible_percent: l.deductible_percent, planned_metres: l.planned_metres,
        planned_rolls: l.planned_rolls, note: l.note, price_source: l.price_source,
      })),
    };
  }
  async save(approve: boolean) {
    this.busy.set(true); this.errors.set({});
    let saved: any = null;
    try {
      saved = this.oid() ? await this.api.put(`/purchase-orders/${this.oid()}`, this.body()) : await this.api.post('/purchase-orders', this.body());
      await this.fill(saved);
      if (!this.oid()) { this.oid.set(saved.order.id); this.tabs.retarget(this.tabId(), `${LIST}/${saved.order.id}`, `أمر ${saved.order.reference}`); }
      if (approve) {
        const ok = await this.api.post(`/purchase-orders/${saved.order.id}/approve`, { revision: saved.order.revision });
        await this.fill(ok);
        this.ui.toast(`اعتُمد أمر الشراء ${ok.order.reference}`, 'ok');
      } else this.ui.toast('حُفظت المسودة', 'ok');
    } catch (e) {
      const d = (e as ApiError).details;
      if (d?.field) this.errors.set({ [d.field]: (e as Error).message });
      if (saved && approve) this.ui.toast('حُفظت المسودة، ولم يُعتمد الأمر', 'info');
    } finally { this.busy.set(false); }
  }
  async remove() {
    if (!(await this.ui.confirm('حذف المسودة', 'تُحذف مسودة الأمر نهائيًا. الأمر المعتمد لا يُحذف بل يُلغى بسبب.', 'حذف', true))) return;
    try { await this.api.del(`/purchase-orders/${this.oid()}`); this.dirty.set(false); this.ui.toast('حُذفت المسودة', 'ok'); this.tabs.go(LIST); } catch { /* shown */ }
  }
  async cancel() {
    const reason = await this.ui.prompt('إلغاء أمر الشراء', 'يُرفض الإلغاء إذا فوتر الأمر أو بقي مرتبطًا بشحنة مفتوحة؛ لأمر مفوتر جزئيًا استخدم «إلغاء المتبقي».', 'سبب الإلغاء', 'إلغاء الأمر', { danger: true, required: true });
    if (!reason) return;
    try { await this.fill(await this.api.post(`/purchase-orders/${this.oid()}/cancel`, { reason, revision: this.saved()?.order?.revision })); this.ui.toast('أُلغي الأمر', 'ok'); } catch { /* shown */ }
  }
  async cancelRemainder() {
    const reason = await this.ui.prompt('إلغاء متبقي الأمر', 'يُلغى ما لم يُفوتر من كل بند؛ تبقى الفواتير والاستلامات كما هي ويخرج الأمر من الأوامر المفتوحة.', 'السبب', 'إلغاء المتبقي', { danger: true, required: true });
    if (!reason) return;
    try { await this.fill(await this.api.post(`/purchase-orders/${this.oid()}/cancel-remainder`, { reason, revision: this.saved()?.order?.revision })); this.ui.toast('أُلغي متبقي الأمر', 'ok'); } catch { /* shown */ }
  }
  async copy() {
    try { const made = await this.api.post(`/purchase-orders/${this.oid()}/copy`); this.ui.toast(`أُنشئت مسودة ${made.order.reference}`, 'ok'); this.tabs.go(`${LIST}/${made.order.id}`); } catch { /* shown */ }
  }
  invoice() { this.tabs.go(`/purchases/invoices/new?order=${this.oid()}`); }
  print() { window.print(); }
  async loadShipments() {
    try {
      const all = await this.api.get('/purchasing/shipments', { status: 'open' }, { quiet: true });
      const o = this.saved()?.order;
      this.openShipments.set(all.filter((s: any) => s.branch_id === o?.branch_id && (!s.supplier_id || s.supplier_id === o?.party_id) && !this.saved().shipments.some((x: any) => x.id === s.id)));
    } catch { this.openShipments.set([]); }
  }
  async link() {
    try { await this.api.post(`/purchase-orders/${this.oid()}/shipments`, { shipment_id: this.linkTo(), revision: this.saved()?.order?.revision }); this.linkTo.set(null); await this.fill(await this.api.get(`/purchase-orders/${this.oid()}`)); this.ui.toast('رُبط الأمر بالشحنة', 'ok'); } catch { /* shown */ }
  }
  async unlink(sh: any) {
    const reason = await this.ui.prompt('فصل الأمر عن الشحنة', 'يُرفض الفصل إذا كانت فاتورة من الأمر على هذه الشحنة.', 'السبب', 'فصل', { required: true });
    if (!reason) return;
    try { await this.api.post(`/purchase-orders/${this.oid()}/shipments/unlink`, { shipment_id: sh.id, reason }); await this.fill(await this.api.get(`/purchase-orders/${this.oid()}`)); } catch { /* shown */ }
  }
  newShipment() { this.tabs.go(`/purchases/shipments/new?order=${this.oid()}`); }
}
