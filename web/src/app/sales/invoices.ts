import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Api, ApiError, openBinary, printBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { docUrl } from '../core/urls';
import { RollPicker } from './fulfil';
import { LiveTotals, SearchPick, customerOptions, PAGE_STYLES, PATH, SalesCatalog, SalesLines, TOTALS_BAR_STYLES, emptySalesLine, fmt, fmtQty, journal, label, linePayload, type RowAction, type SalesLine } from './common';

// Sales → invoices (FIN03/FIN05): one screen for the three paths. With delivery: revenue, VAT and the stock exit at once.
// Before delivery: the receivable and VAT now, the consideration waits as a contract liability until control passes.
// For a delivery already recognised: only the unbilled right becomes a receivable. Nothing posts on opening the form.

type OLine = { order_line_id: number; label: string; unit: string; remaining_bill: string; remaining_exec: string; qty: string; rolls: string; kind: string };

@Component({
  selector: 'sales-invoice-card',
  imports: [RollPicker, Icon, SalesLines, SearchPick],
  styles: [PAGE_STYLES + TOTALS_BAR_STYLES + `
    .sub { margin-top: 10px; padding-top: 14px; font-size: 15px; }
    .issue { display: flex; gap: 12px 28px; flex-wrap: wrap; align-items: center; padding-top: 12px; border-top: 1px solid var(--line-soft); }
    .issue .f { display: flex; align-items: center; gap: 10px; } .issue .f input.inp { width: 160px; }
    .issue label.check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
    .print { background:#fff; color:#000; padding:24px; border:1px solid var(--line); border-radius:8px } .print table { width:100%; border-collapse:collapse } .print td, .print th { border:1px solid #999; padding:4px }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / فواتير المبيعات / {{ saved() ? saved().invoice.number : 'فاتورة جديدة' }}</div>
    @if (mode() === 'print' && saved(); as s) {
      <div class="banner">الفاتورة الضريبية تُطبع بنموذجها المعتمد (بيانات البائع والمشتري ورمز QR وفق متطلبات الهيئة).
        <button class="btn primary" (click)="printPdf(s.invoice.id)"><icon name="printer" />طباعة</button>
        <button class="btn" (click)="openPdf(s.invoice.id)"><icon name="file-text" />عرض PDF</button></div>
    } @else if (saved(); as s) {
      <div class="head"><h1>فاتورة المبيعات {{ s.invoice.number }}</h1><span class="chip">{{ path(s.invoice.path) }}</span>
        <span class="chip" [class.ok]="s.invoice.paid === 'paid'">{{ s.invoice.paid === 'paid' ? 'مسددة' : s.invoice.paid === 'partial' ? 'مسددة جزئيًا' : 'مفتوحة' }}</span>
        @if (s.invoice.tax_label) { <span class="chip">{{ s.invoice.tax_label }}</span> }
        @if (s.invoice.quote; as q) { <a class="chip" style="cursor:pointer" (click)="tabs.go('/sales/quotes/' + q.id)"><icon name="file-text" />من عرض السعر {{ q.reference }}</a> }@if (s.invoice.written_off) { <span class="chip bad">مشطوبة</span> }</div>
      <div class="sum"><span class="chip">العميل {{ s.invoice.party_name }}</span><span class="chip">الإجمالي {{ fmt(s.invoice.gross) }} {{ s.invoice.currency }}</span>
        @if (s.invoice.currency !== 'SAR') { <span class="chip">بالريال {{ fmt(s.invoice.gross_sar) }} (سعر {{ s.invoice.rate }})</span> }
        <span class="chip ok">المبلغ المتبقي للسداد {{ fmt(s.invoice.remaining) }}</span><span class="chip">الاستحقاق {{ s.invoice.due_date ?? '—' }}</span>
        @if (s.invoice.entry_number) { <a class="link" (click)="tabs.go(journal(s.invoice.entry_number))">عرض القيد {{ s.invoice.entry_number }}</a> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>#</th><th>المسار</th><th>البند</th><th class="n">الكمية</th><th class="n">الأمتار</th><th class="n">السعر</th><th class="n">الخصم</th><th class="n">الصافي</th><th class="n">الضريبة</th>
        <th class="n">المتبقي للتنفيذ</th><th class="n">المحرر من الالتزام</th><th class="n">الإشعارات</th></tr></thead>
        <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.line_no }}</td><td>{{ path(l.path) }}</td><td>{{ l.item_code }} — {{ l.item_name }}</td><td class="n">{{ fmtQty(l.qty) }} {{ l.unit_name }}</td>
          <td class="n">{{ fmtQty(l.metres) }}</td><td class="n">{{ fmt(l.price) }}</td><td class="n">{{ fmt(l.discount) }}</td><td class="n">{{ fmt(l.net) }}</td><td class="n">{{ fmt(l.vat) }}</td>
          <td class="n">{{ fmtQty(l.to_execute) }}</td><td class="n">{{ fmt(l.released_net) }}</td><td class="n">{{ fmt(l.credited_net) }}</td></tr> }</tbody></table></div>
      <div class="row-actions">التخصيصات: @for (a of s.allocations; track a.id) { <span class="chip">{{ a.source_kind === 'receipt' ? 'قبض' : a.source_kind === 'advance' ? 'مقدم' : 'حق' }} {{ a.source_number }}: {{ fmt(a.amount) }}@if (+a.reversed) { (مردود {{ a.reversed }}) }</span> } @empty { — }</div>
      <div class="row-actions">الوفاء: @for (d of s.dispatches; track d.id) { <a class="link" (click)="tabs.go('/sales/dispatch/' + d.id)">صرف {{ d.reference }}</a> }
        @for (d of s.deliveries; track d.id) { <a class="link" (click)="tabs.go('/sales/deliveries/' + d.id)">تسليم {{ d.reference }}</a> }
        @for (r of s.returns; track r.id) { <a class="link" (click)="tabs.go('/sales/returns/' + r.id)">مرتجع {{ r.reference }}</a> }
        @for (n of s.notes; track n.id) { <a class="link" (click)="tabs.go('/sales/notes/' + n.id)">{{ n.kind === 'credit_note' ? 'إشعار دائن' : 'إشعار مدين' }} {{ n.number }}</a> }</div>
    } @else {
      <div class="head"><h1>فاتورة مبيعات جديدة</h1></div>
      @if (fromQuote(); as q) { <div class="banner info" role="status"><icon name="file-text" />من عرض السعر {{ q.reference }} — البنود والأسعار منه، وتبقى الفاتورة مرتبطة به. راجع المستودع واللفات ثم أصدرها.</div> }
      @if (copiedFrom()) { <div class="banner" role="status"><icon name="copy" />نسخة من الفاتورة {{ copiedFrom() }} — راجع البنود والتاريخ ثم أصدرها. اللفات تُختار من جديد.</div> }
      <div class="fields">
        <div class="f"><label>المسار</label><select class="inp" [disabled]="!!partId()" (change)="setPath(v($event))">
          <option value="direct" [selected]="h().path === 'direct'">بيع مع التسليم</option><option value="before" [selected]="h().path === 'before'">فاتورة قبل التسليم</option>
          <option value="after" [selected]="h().path === 'after'">فاتورة عن تسليم سابق</option></select></div>
        <div class="f"><label>العميل</label><search-pick [options]="custOpts()" [value]="h().party_id" [disabled]="!!orderId() || !!partId()" placeholder="ابحث عن عميل" (picked)="pickParty($event)" /></div>
        <div class="f"><label>نوع الفاتورة الضريبية</label><select class="inp" (change)="upd('invoice_type', v($event))"><option value="standard" [selected]="h().invoice_type === 'standard'">عادية</option>
          <option value="simplified" [selected]="h().invoice_type === 'simplified'">مبسطة</option></select></div>
        <div class="f"><label>تاريخ الإصدار</label><input class="inp" type="date" [value]="h().date" (change)="upd('date', v($event))" /></div>
        <div class="f"><label>تاريخ الاستحقاق</label><input class="inp" type="date" [value]="h().due_date" (change)="upd('due_date', v($event))" /></div>
        <div class="f"><label>الفرع</label><select class="inp" [disabled]="!!orderId() || !!partId()" (change)="upd('branch_id', +v($event) || null)">
          @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === h().branch_id">{{ b.name }}</option> }</select></div>
        <div class="f"><label>العملة</label><select class="inp ltr" [disabled]="!!orderId() || h().path === 'after'" (change)="upd('currency', v($event))">@for (k of cat.currencies(); track k) { <option [value]="k" [selected]="k === h().currency">{{ k }}</option> }</select></div>
        <div class="f"><label>سعر الصرف</label><input class="inp ltr" [readonly]="h().currency === 'SAR'" [value]="h().rate" (input)="upd('rate', v($event))" /></div>
        @if (h().path === 'direct') { <div class="f"><label>المستودع</label><select class="inp" (change)="upd('warehouse_id', +v($event) || null)"><option value="">اختر</option>
          @for (w of cat.warehousesOf(h().branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === h().warehouse_id">{{ w.name }}</option> }</select></div> }
        <div class="f"><label>المندوب</label><select class="inp" (change)="upd('rep_id', +v($event) || null)"><option value="">بدون</option>@for (r of cat.reps(); track r.id) { <option [value]="r.id" [selected]="r.id === h().rep_id">{{ r.name }}</option> }</select></div>
        <div class="f"><label>مرجع العميل</label><input class="inp" [value]="h().ref" (input)="upd('ref', v($event))" /></div>
        <div class="f"><label>سبب المعالجة الضريبية</label><input class="inp" placeholder="للصفري/المعفى/خارج النطاق" [value]="h().tax_reason" (input)="upd('tax_reason', v($event))" /></div>
      </div>
      @if (h().path === 'after') {
        <div class="banner info">تُفوتر دفعة التسليم المعترف بها: إعادة تصنيف الحق غير المفوتر إلى ذمة؛ لا صرف أو إيراد أو ضريبة ثانية.</div>
        @if (part(); as p) { <div class="sum"><span class="chip">الدفعة {{ p.part.reference }}</span>@for (l of p.lines; track l.id) { @if (!l.billed) { <span class="chip">{{ l.item_code }} {{ fmtQty(l.metres) }} م = {{ fmt(+l.unbilled_net + +l.unbilled_vat) }}</span> } }</div> }
      }
      @if (orderLines().length) {
        <div class="sub">سطور الأمر {{ order()?.order?.reference }}</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">المتبقي للفوترة</th><th class="n">المتبقي للتنفيذ</th><th class="n">كمية هذه الفاتورة</th>@if (h().path === 'direct') { <th>اللفات (معرف:طول)</th> }</tr></thead>
          <tbody>@for (l of orderLines(); track l.order_line_id; let i = $index) { <tr><td>{{ l.label }} <span class="muted">{{ l.unit }}</span></td><td class="n">{{ fmtQty(l.remaining_bill) }}</td><td class="n">{{ fmtQty(l.remaining_exec) }}</td>
            <td><input class="inp n" [value]="l.qty" (input)="setOL(i, 'qty', v($event))" /></td>
            @if (h().path === 'direct') { <td><input class="inp ltr" [value]="l.rolls" (input)="setOL(i, 'rolls', v($event))" /></td> }</tr> }</tbody></table></div>
      }
      @if (h().path !== 'after' || true) {
        <div class="sub">{{ orderLines().length || h().path === 'after' ? 'بنود إضافية (خدمات مستقلة)' : 'البنود' }}</div>
        <!-- the invoice's totals above its lines, always current; each line shows its own net, tax and total (no review step) -->
        <div class="tbar" aria-live="polite">
          <div class="t"><span>قبل الخصم</span><b>{{ fmt(live.totals().gross) }}</b></div>
          <div class="t"><span>الخصومات</span><b>{{ fmt((+live.totals().line_discounts + +live.totals().header_discount).toFixed(2)) }}</b></div>
          <div class="t"><span>الصافي</span><b>{{ fmt(live.totals().net) }}</b></div>
          <div class="t"><span>الضريبة</span><b>{{ fmt(live.totals().vat) }}</b></div>
          <div class="t grand"><span>إجمالي الفاتورة</span><b>{{ fmt(live.totals().total) }} {{ h().currency }}</b></div>
          <div class="state" [class.err]="!!live.error()">@if (live.error()) { <icon name="alert" />{{ live.error() }} } @else if (orderLines().length) { سطور الأمر تُضاف بأسعار الأمر عند الإصدار }
            @else if (live.partial()) { بنود ناقصة لا تدخل الإجمالي بعد } @else { <icon name="circle-check" />يتحدث تلقائيًا }</div>
        </div>
        <sales-lines [(lines)]="lines" [rolls]="h().path === 'direct'" [stock]="false" [partyId]="h().party_id" [branchId]="h().branch_id" [currency]="h().currency" [date]="h().date" [calc]="lineCalc" />
        @if (h().path === 'direct') {
          <!-- the warehouse is the only stock choice: metres leave it on their own (minus allowed). Only a line sold by the roll
               names its rolls, since a roll's length is what is sold -->
          @for (l of lines(); track $index; let i = $index) { @if (isFabric(l) && byRoll(l)) {
            @if (h().warehouse_id) {
              <div class="sub">اللفات المباعة — البند {{ i + 1 }} {{ itemLabel(l) }}</div>
              <roll-picker [itemId]="l.item_id" [warehouseId]="h().warehouse_id" [want]="wantOf(l)" [picks]="picksOf(l)" (picksChange)="setRolls(i, $event)" />
            }
          } }
        }
      }
      <div class="issue"><div class="f"><label>خصم على الفاتورة كلها</label><input class="inp ltr" [value]="h().header_discount" (input)="upd('header_discount', v($event))" /></div>
        <label class="check"><input type="checkbox" [checked]="cash()" (change)="cash.set($any($event.target).checked)" />تسجيل القبض مع الإصدار</label></div>
      @if (cash()) {
        <div class="fields">
          <div class="f"><label>نقد / تحويل</label><input class="inp ltr" [value]="cashAmount()" (input)="cashAmount.set(v($event))" /></div>
          <div class="f"><label>حساب القبض</label><select class="inp" (change)="cashAccount.set(+v($event) || null)"><option value="">صندوق الفرع</option>@for (a of cat.payment(); track a.id) { <option [value]="a.id">{{ a.code }} {{ a.name }}</option> }</select></div>
          <div class="f"><label>بطاقة / مدى</label><input class="inp ltr" [value]="cardAmount()" (input)="cardAmount.set(v($event))" /></div>
          <div class="f"><label>مرجع البطاقة</label><input class="inp ltr" [value]="cardRef()" (input)="cardRef.set(v($event))" /></div>
        </div>
      }
      @if (gaps().length) { <div class="banner bad">بيانات الفوترة تحتاج إكمالًا: @for (g of gaps(); track g.path) { <span class="chip bad">{{ g.name }}</span> }
        <a class="link" (click)="tabs.go('/sales/customers/' + h().party_id)">إكمال بطاقة العميل</a></div> }
    }
    @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
    @if (h().path === 'direct' && (negative() === 'policy_off' || negative() === 'not_permitted') && negative(); as ng) {
      <div class="box"><h3>البيع بالسالب</h3>
        @if (ng === 'policy_off') { <div class="hint">سياسة الشركة الحالية لا تسمح بالبيع فوق الحر. يغيرها المدير من <a class="link" (click)="tabs.go('/settings-sales')">إعدادات البيع بالسالب</a>؛ لا يُستعمل سبب المعالجة الضريبية بدلًا منها.</div> }
        @else if (ng === 'not_permitted') { <div class="hint">السياسة تسمح بالبيع بالسالب استثناءً للمدير المخول فقط؛ اطلب من المدير اعتماد هذا البيع.</div> }
      </div>
    }
  </div>
  <div class="actions">
    @if (!saved()) {
      <button class="btn primary" [disabled]="busy()" (click)="go(false)">{{ cash() ? 'إصدار الفاتورة وتسجيل القبض' : 'إصدار الفاتورة' }}</button>
    } @else {
      @if (saved(); as s) {
        <button class="btn" [disabled]="!!s.can.dispatch" [title]="s.can.dispatch ?? ''" (click)="tabs.go('/sales/dispatch/new?invoice=' + s.invoice.id)">صرف هذه الفاتورة</button>
        <button class="btn" [disabled]="!!s.can.receipt" [title]="s.can.receipt ?? ''" (click)="tabs.go('/sales/receipts/new?party=' + s.invoice.party_id + '&invoice=' + s.invoice.id)">إنشاء سند قبض</button>
        <button class="btn" [disabled]="!!s.can.receipt" (click)="tabs.go('/sales-payment-allocation?party=' + s.invoice.party_id + '&invoice=' + s.invoice.id)">تخصيص المقدم لفاتورة</button>
        <button class="btn" [disabled]="!!s.can.receipt" (click)="tabs.go('/sales-payment-allocation?party=' + s.invoice.party_id + '&invoice=' + s.invoice.id + '&source=credit')">تخصيص الحق لفاتورة</button>
        <button class="btn" [disabled]="!!s.can.return" [title]="s.can.return ?? ''" (click)="tabs.go('/sales/returns/new?invoice=' + s.invoice.id)">إنشاء طلب مرتجع</button>
        <button class="btn" [disabled]="!!s.can.credit_note" (click)="tabs.go('/sales/notes/new?invoice=' + s.invoice.id + '&kind=credit')">إنشاء إشعار دائن</button>
        <button class="btn" [disabled]="!!s.can.credit_note" (click)="tabs.go('/sales/notes/new?invoice=' + s.invoice.id + '&kind=debit')">إنشاء إشعار مدين</button>
        <button class="btn" (click)="tabs.go('/sales-einvoicing')">السجل الضريبي</button>
        <button class="btn" (click)="printPdf(s.invoice.id)"><icon name="printer" />طباعة الفاتورة</button>
      }
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class SalesInvoiceCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  party = input<number | null>(null);
  orderId = input<number | null>(null);
  partId = input<number | null>(null);
  // «نسخ» from the invoices list: a new invoice prefilled from this one (customer, terms, lines), editable before issue
  copyId = input<number | null>(null);
  copiedFrom = signal<number | null>(null);
  // «إنشاء فاتورة مبيعات» from a quote: the invoice is filled from it and stays linked to it (as an invoice bills a purchase order)
  quoteId = input<number | null>(null);
  fromQuote = signal<any>(null);
  mode = input('');
  // the printed invoice is always the server's tax-invoice PDF (article 53 fields and the QR image)
  printPdf(id: number) { return printBinary(this.api, `/sales/invoices/${id}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  openPdf(id: number) { return openBinary(this.api, `/sales/invoices/${id}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty; journal = journal;
  h = signal<any>({ path: 'direct', party_id: null, invoice_type: 'standard', date: today(), due_date: '', branch_id: null, currency: 'SAR', rate: '1', warehouse_id: null, rep_id: null, ref: '',
    tax_reason: '', header_discount: '0', negative_reason: '' });
  // why a direct sale beyond free stock was refused: the policy, the permission, or a missing justification (A09)
  negative = signal<string | null>(null);
  // any change of a line (item, quantity, unit, rolls) makes the last preview stale
  private staleLines = effect(() => { this.lines(); this.orderLines(); untracked(() => this.previewed.set(false)); });
  // the live totals and per-line figures of the lines typed on this page
  live = new LiveTotals(this.api, this.cat, () => ({ lines: this.lines(), header: this.h().header_discount, date: this.h().date, active: !this.saved() }));
  lineCalc = (i: number) => this.live.line(i);
  lines = signal<SalesLine[]>([]); orderLines = signal<OLine[]>([]); order = signal<any>(null); part = signal<any>(null); saved = signal<any>(null);
  cash = signal(false); cashAmount = signal(''); cashAccount = signal<number | null>(null); cardAmount = signal(''); cardRef = signal('');
  preview = signal<any[]>([]); previewed = signal(false); gaps = signal<any[]>([]); error = signal(''); busy = signal(false);
  private request = requestId();
  path(p: string) { return label(PATH, p); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  // a line sold in rolls (a variable-length unit) must name its rolls; metres and yards leave the warehouse on their own
  byRoll(l: SalesLine) { return this.cat.item(l.item_id)?.units?.find((u: any) => u.id === l.unit_id)?.conversion === 'variable'; }
  isFabric(l: SalesLine) { return !!l.item_id && this.cat.item(l.item_id)?.kind !== 'service'; }
  itemLabel(l: SalesLine) { const i = this.cat.item(l.item_id); return i ? `${i.sku ?? ''} ${i.name_ar ?? ''}` : ''; }
  wantOf(l: SalesLine) { const f = this.cat.item(l.item_id)?.units?.find((u: any) => u.id === l.unit_id)?.factor; return f && l.qty ? (Number(l.qty) * Number(f)).toFixed(4).replace(/\.?0+$/, '') : ''; }
  picksOf(l: SalesLine) { return l.rolls.trim() ? l.rolls.split(/[,،]+/).map((p) => { const [roll_id, metres] = p.trim().split(':'); return { roll_id: Number(roll_id), metres }; }).filter((p) => p.roll_id) : []; }
  setRolls(i: number, picks: { roll_id: number; metres: string }[]) {
    this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, rolls: picks.map((p) => `${p.roll_id}:${p.metres}`).join(', ') } : l))); this.previewed.set(false);
  }
  upd(k: string, val: any) {
    this.h.update((x) => ({ ...x, [k]: val })); this.previewed.set(false);
    // another warehouse means other rolls: the rolls picked from the previous one are dropped (final fix file §8)
    if (k === 'warehouse_id') this.lines.update((ls) => ls.map((l) => ({ ...l, rolls: '' })));
  }
  setPath(p: string) { this.upd('path', p); }
  custOpts = computed(() => customerOptions(this.cat.customers()));
  // choosing a customer brings his currency, rep and payment terms: the due date is the issue date plus his days
  pickParty(id: number | null) {
    const c = this.cat.customer(id);
    this.h.update((x) => ({ ...x, party_id: id, currency: c?.currency ?? x.currency, rep_id: x.rep_id ?? c?.rep_id ?? null, due_date: dueFrom(x.date, c?.terms_days) }));
  }
  setOL(i: number, k: 'qty' | 'rolls', val: string) { this.orderLines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); this.previewed.set(false); }
  async ngOnInit() {
    // a receipt, note or delivery elsewhere changes what this invoice shows: it reads again when shown (B04)
    const read = async () => { if (this.cur()) this.saved.set(await this.api.get(`/sales/invoices/${this.cur()}`, {}, { quiet: true })); };
    this.tabs.register(this.tabId(), { F5: () => void read(), stale: () => void read() });
    await this.cat.load().catch(() => null);
    if (this.cur()) { this.saved.set(await this.api.get(`/sales/invoices/${this.cur()}`, {}, { quiet: true })); return; }
    const c = this.cat.customer(this.party());
    this.h.update((x) => ({ ...x, branch_id: this.cat.defaultBranch(), party_id: this.party(), currency: c?.currency ?? 'SAR', rep_id: c?.rep_id ?? null }));
    if (!this.orderId() && !this.partId()) this.lines.set([emptySalesLine()]);
    try {
      if (this.quoteId()) {
        const q = await this.api.get(`/sales/quotes/${this.quoteId()}`, {}, { quiet: true });
        if (q.can?.invoice) this.error.set(q.can.invoice);
        this.fromQuote.set(q.quote);
        const cust = this.cat.customer(q.quote.party_id);
        this.h.update((x) => ({ ...x, path: 'direct', party_id: q.quote.party_id, branch_id: q.quote.branch_id ?? x.branch_id, currency: q.quote.currency ?? 'SAR', rate: q.quote.rate ?? '1',
          rep_id: q.quote.rep_id ?? cust?.rep_id ?? null, header_discount: q.quote.header_discount ?? '0', due_date: dueFrom(x.date, q.quote.terms_days ?? cust?.terms_days) }));
        const fromQ = (q.lines as any[]).filter((l) => l.alternative_of == null && l.item_id).map((l) => ({ ...emptySalesLine(), item_id: l.item_id, unit_id: l.unit_id ?? null,
          qty: String(Number(l.qty)), price: l.price, price_label: `من العرض ${q.quote.reference}`, discount_type: l.discount_type ?? 'amount',
          discount_value: Number(l.discount_value) ? l.discount_value : '', tax_definition_id: l.tax_definition_id ?? null, tax_inclusive: !!l.tax_inclusive }));
        if (fromQ.length) this.lines.set(fromQ);
      }
      if (this.copyId()) {
        const src = await this.api.get(`/sales/invoices/${this.copyId()}`, {}, { quiet: true });
        const i = src.invoice;
        const cust = this.cat.customer(i.party_id);
        this.copiedFrom.set(i.number);
        // a copy is always a fresh sale: an invoice for an earlier delivery becomes a direct one; rolls are picked again
        this.h.update((x) => ({ ...x, path: i.path === 'before' ? 'before' : 'direct', party_id: i.party_id, branch_id: i.branch_id ?? x.branch_id, invoice_type: i.invoice_type ?? 'standard',
          currency: i.currency ?? 'SAR', rate: i.rate ?? '1', rep_id: i.rep_id ?? cust?.rep_id ?? null, ref: '', tax_reason: '', header_discount: '0' }));
        const copied = (src.lines as any[]).filter((l) => l.item_id).map((l) => ({ ...emptySalesLine(), item_id: l.item_id, unit_id: l.unit_snapshot?.id ?? l.unit_id ?? null,
          qty: String(Number(l.qty)), price: l.price, price_label: 'منسوخ', discount_type: l.discount_type ?? 'amount',
          discount_value: Number(l.discount_value) ? l.discount_value : '', tax_definition_id: l.tax_definition_id ?? null, tax_inclusive: !!l.tax_inclusive }));
        if (copied.length) this.lines.set(copied);
      }
      if (this.orderId()) {
        const o = await this.api.get(`/sales/orders/${this.orderId()}`, {}, { quiet: true });
        this.order.set(o);
        this.h.update((x) => ({ ...x, party_id: o.order.party_id, branch_id: o.order.branch_id, currency: o.order.currency, rate: o.order.rate, rep_id: o.order.rep_id, warehouse_id: o.order.warehouse_id }));
        this.orderLines.set(o.lines.filter((l: any) => Number(l.progress.remaining_bill) > 0).map((l: any) => ({ order_line_id: l.id, label: `${l.item_code} — ${l.item_name}`, unit: l.unit_name,
          remaining_bill: l.progress.remaining_bill, remaining_exec: l.progress.remaining_exec, qty: l.progress.remaining_bill, rolls: '', kind: l.kind })));
      }
      if (this.partId()) {
        const p = await this.api.get(`/sales/deliveries/${this.partId()}`, {}, { quiet: true });
        this.part.set(p);
        this.h.update((x) => ({ ...x, path: 'after', party_id: p.part.party_id, branch_id: p.part.branch_id }));
      }
    } catch (e) { this.error.set(`تعذر قراءة المصدر: ${(e as Error).message}`); }
  }
  private body() {
    const h = this.h();
    const parts: any[] = [];
    if (this.cash() && this.cashAmount()) parts.push({ method: 'cash', amount: this.cashAmount(), account_id: this.cashAccount() ?? this.cat.cashOf(h.branch_id) });
    if (this.cash() && this.cardAmount()) parts.push({ method: 'card', amount: this.cardAmount(), ref: this.cardRef() });
    const fromOrder = this.orderLines().filter((l) => l.qty && Number(l.qty) > 0).map((l) => ({ order_line_id: l.order_line_id, qty: l.qty,
      rolls: l.rolls.trim() ? l.rolls.split(/[,،]+/).map((p) => { const [roll_id, metres] = p.trim().split(':'); return { roll_id: Number(roll_id), metres }; }) : undefined }));
    const extra = this.lines().filter((l) => l.item_id).map((l) => linePayload(l, true));
    return { path: h.path, party_id: h.party_id, branch_id: h.branch_id, invoice_type: h.invoice_type, date: h.date, due_date: h.due_date || undefined, currency: h.currency,
      rate: h.currency === 'SAR' ? undefined : h.rate, warehouse_id: h.warehouse_id ?? undefined, rep_id: h.rep_id ?? undefined, ref: h.ref || undefined, tax_reason: h.tax_reason || undefined,
      negative_reason: h.path === 'direct' && h.negative_reason.trim() ? h.negative_reason.trim() : undefined,
      header_discount: h.header_discount || '0', delivery_part_ids: this.partId() ? [this.partId()] : undefined, lines: [...fromOrder, ...extra],
      receipt: parts.length ? { parts } : undefined, request_id: this.request, quote_id: this.fromQuote()?.id ?? undefined };
  }
  async go(dry: boolean): Promise<void> {
    this.busy.set(true); this.error.set(''); this.gaps.set([]);
    try {
      const r = dry ? await this.api.post('/sales/invoices?dry_run=1', this.body(), { quiet: true }) : await this.api.postOperation('/sales/invoices', this.body(), { quiet: true });
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`صدرت الفاتورة ${r.invoice.number} — معتمدة داخليًا`, 'ok');
      this.rid.set(r.invoice.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/invoices/${r.invoice.id}`, `فاتورة ${r.invoice.number}`);
    } catch (e) {
      const x = e as ApiError; this.error.set(x.message); if (x.details?.gaps) this.gaps.set(x.details.gaps); this.previewed.set(false);
      if (x.details?.negative) this.negative.set(x.details.negative);
      // selling below zero needs no extra step: when the company allows it, the sale goes ahead with a standard reason
      if (x.details?.negative === 'reason_missing' && !this.h().negative_reason.trim()) {
        this.h.update((h) => ({ ...h, negative_reason: 'بيع بالسالب — الكمية أكبر من المتاح في المستودع' }));
        this.error.set(''); this.negative.set(null); this.busy.set(false);
        return this.go(dry);
      }
    } finally { this.busy.set(false); }
  }
}

// the invoices list opens the engine invoice, or the older invoice screen for invoices posted there
export const invoiceRowUrl = (r: any) => (r.source === 'legacy' ? docUrl('sale', r.number) : `/sales/invoices/${r.id}`);

// the issue date plus a customer's payment days (none: due on the day)
export const dueFrom = (date: string, days: unknown) => { const n = Number(days ?? 0); if (!date) return ''; const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + (isFinite(n) ? n : 0)); return d.toISOString().slice(0, 10); };

// ---------------------------------------------------------------- the invoices list: one menu per row (2026-11-18)

const engine = (r: any) => r.source !== 'legacy';
const pdfUrl = (r: any) => (engine(r) ? `/sales/invoices/${r.id}/pdf` : `/invoices/id/${r.id}/pdf`);
const owed = (r: any) => ['open', 'partial', 'overdue'].includes(r.status);
// why the invoice cannot be deleted now (the server checks the same and more); null when it may be
const cantDelete = (r: any) =>
  r.status === 'cancelled' ? 'محذوفة سابقًا'
  : r.status === 'paid' || r.status === 'partial' || Number(r.paid_amount) > 0 ? 'عليها سداد؛ اعكس سند القبض أولًا'
  : r.tax_status && !['internal', 'not_submitted', 'rejected'].includes(r.tax_status) ? 'أُرسلت للهيئة؛ صححها بإشعار دائن'
  : null;

// the invoice's lines as a spreadsheet (one file per invoice)
async function exportInvoice(r: any, api: Api) {
  const d = await api.get(`/sales/invoices/${r.id}`, {}, { quiet: true });
  const i = d.invoice;
  const q = (v: unknown) => { const t = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(t) && !/^-?\d/.test(t) ? "'" + t : t).replace(/"/g, '""')}"`; };
  const rows: unknown[][] = [
    ['فاتورة مبيعات', i.number], ['التاريخ', i.date], ['العميل', i.party_name], ['الاستحقاق', i.due_date ?? ''], [],
    ['#', 'رمز الصنف', 'الصنف', 'الوحدة', 'الكمية', 'السعر', 'الخصم', 'الصافي', 'الضريبة', 'الإجمالي'],
    ...d.lines.map((l: any, n: number) => [n + 1, l.item_code, l.item_name, l.unit_name ?? '', l.qty, l.price, l.discount, l.net, l.vat, l.total]),
    [], ['الصافي', i.net], ['الضريبة', i.vat], ['الإجمالي', i.gross], ['المتبقي', i.remaining],
  ];
  const blob = new Blob(['\ufeff' + rows.map((x) => x.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `فاتورة-مبيعات-${i.number}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

export const INVOICE_ACTIONS: RowAction[] = [
  { key: 'view', label: 'عرض', icon: 'eye', run: (r, l) => l.tabs.go(invoiceRowUrl(r)) },
  { key: 'pay', label: 'تسجيل سداد', icon: 'hand-coins', hidden: (r) => !engine(r),
    disabled: (r) => (r.status === 'cancelled' ? 'الفاتورة محذوفة' : !owed(r) ? 'الفاتورة مدفوعة بالكامل' : null),
    run: (r, l) => l.tabs.go(`/sales/receipts/new?party=${r.party_id}&invoice=${r.id}`) },
  { key: 'pdf', label: 'عرض PDF', icon: 'file-text', run: (r, l) => openBinary(l.api, pdfUrl(r)) },
  { key: 'print', label: 'طباعة', icon: 'printer', run: (r, l) => printBinary(l.api, pdfUrl(r)) },
  { key: 'export', label: 'تصدير Excel', icon: 'file-spreadsheet', hidden: (r) => !engine(r), run: (r, l) => exportInvoice(r, l.api) },
  { key: 'copy', label: 'نسخ إلى فاتورة جديدة', icon: 'copy', hidden: (r) => !engine(r), run: (r, l) => l.tabs.go(`/sales/invoices/new?copy=${r.id}`) },
  { key: 'delete', label: 'حذف', icon: 'trash', danger: true, hidden: (r) => !engine(r), disabled: cantDelete,
    run: async (r, l) => {
      const reason = await l.ui.prompt(`حذف الفاتورة ${r.number}`,
        'تُلغى الفاتورة بقيد عكسي وتعود الكميات المباعة للمخزون. تبقى في القائمة بحالة «محذوفة» للمراجعة.', 'سبب الحذف', 'حذف الفاتورة', { danger: true, required: true });
      if (!reason) return;
      const out = await l.api.post(`/sales/invoices/${r.id}/cancel`, { reason }, { quiet: true });
      l.ui.toast(`حُذفت الفاتورة ${r.number}${out.entry_number ? ` — القيد العكسي ${out.entry_number}` : ''}`, 'ok');
      await l.load();
    } },
];
// the button beside the menu: pay while something is owed, otherwise open it
export const invoiceQuick = (r: any) => (r.status === 'cancelled' ? 'view' : engine(r) && owed(r) ? 'pay' : 'view');
