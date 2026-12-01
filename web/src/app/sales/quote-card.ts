import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Api, openBinary, printBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { requestId } from '../core/request-id';
import { PAGE_STYLES, QUOTE_STATE, SalesCatalog, SearchPick, customerOptions, emptySalesLine, fmt, fmtQty, itemOptions, linePayload, type RowAction, type SalesLine } from './common';
import { blankHead, headPayload, lineFromServer, type Head } from './documents';

// Sales → quote (2026-11-18): the quote is to the sales invoice what the purchase order is to the purchase invoice. One page
// in the purchase-invoice layout: the customer, the lines with their net and total worked out as you type (the server's
// own math, asked quietly a moment after each change — no preview button), the totals bar, and from a saved quote:
// edit, PDF, print and «إنشاء فاتورة مبيعات», which opens a new invoice filled from the quote and linked to it.

type Calc = { lines: any[]; totals: any } | null;

@Component({
  selector: 'quote-card',
  imports: [Icon, SearchPick],
  styles: [PAGE_STYLES + `
    td input.need { border-color: var(--req-line) !important; background: var(--req) !important; }
    .card { border: 1px solid var(--line-soft); border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; background: var(--panel, #fff); }
    .card h2 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .card h2 .hint { font-weight: 400; margin-inline-start: auto; font-size: 12.5px; }
    table.lines td { padding: 8px 8px; height: auto; vertical-align: top; line-height: 34px; }
    table.lines td .hint, table.lines td .muted { line-height: 1.4; margin-top: 5px; font-size: 11.5px; }
    table.lines td .link-btn { line-height: 34px; }
    table.lines td.tax { min-width: 118px; } table.lines td.tax select { min-width: 110px; }
    .icons { display: flex; gap: 4px; align-items: center; min-height: 34px; }
    .ib { width: 30px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel, #fff); color: var(--ink-2); cursor: pointer; padding: 0; }
    .ib:hover, .ib.on { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-soft); }
    .ib.danger:hover { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-soft); }
    .ib:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    table.lines td.c-input input, table.lines td.c-input select { height: 34px; }
    table.lines td.n { white-space: nowrap; }
    .fields { grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); }
    table.lines td.c-input select, table.lines td.c-input input { width: 100%; min-width: 70px; }
    table.lines td.item select { min-width: 220px; }
    table.lines td.n b { font-weight: 600; }
    table.lines tr.alt td { background: var(--bg-soft, #f6f7f9); }
    table.lines tr.more td { background: var(--bg-soft, #f8f9fb); border-top: 0; }
    .more-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px 14px; padding: 4px 2px; }
    .more-grid label { font-size: 12.5px; color: var(--ink-2); display: block; margin-bottom: 3px; }
    .link-btn { border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; padding: 2px 4px; }
    .link-btn.danger { color: var(--ink-3); } .link-btn.danger:hover { color: var(--danger); }
    .adders { display: flex; gap: 8px; flex-wrap: wrap; }
    details.extra { border-top: 1px solid var(--line-soft); padding-top: 12px; }
    details.extra > summary { cursor: pointer; font-weight: 600; }
    .bar { background: var(--bg-soft, #f7f8fa); border: 1px solid var(--line-soft); border-radius: 10px; padding: 10px 18px; display: flex; gap: 10px 32px; align-items: center; flex-wrap: wrap; }
    .bar .t { display: flex; flex-direction: column; gap: 2px; } .bar .t span { font-size: 12px; color: var(--ink-2); } .bar .t b { font-size: 15px; direction: ltr; unicode-bidi: isolate; }
    .bar .grand b { font-size: 20px; color: var(--accent); }
    .bar .state { padding: 0; font-size: 12px; color: var(--ink-3); margin-inline-start: auto; text-align: start; display: flex; align-items: center; gap: 6px; }
    .bar .state.err { color: var(--danger); }
    .chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
    .links { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .print { background:#fff; color:#000; padding:24px; border:1px solid var(--line); border-radius:8px } .print table { width:100%; border-collapse:collapse } .print td, .print th { border:1px solid #999; padding:4px }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / عروض الأسعار / {{ saved()?.quote?.reference ?? 'عرض جديد' }}</div>
    <div class="head"><h1>{{ saved() ? 'عرض السعر ' + saved().quote.reference : 'عرض سعر جديد' }}</h1>
      @if (saved(); as s) {
        <span class="chip" [class.ok]="s.quote.status === 'accepted'" [class.bad]="s.quote.expired || s.quote.status === 'rejected'">{{ s.quote.expired ? 'منتهي' : st(s.quote.status) }}</span>
        @if (s.quote.version > 1) { <span class="chip">إصدار {{ s.quote.version }}</span> }
        @if (s.invoices.length) { <span class="chip ok"><icon name="file-text" />مفوتر ({{ s.invoices.length }})</span> }
        @if (editing() && !!s.can.edit) { <span class="chip warn">تعديل ينشئ إصدارًا جديدًا</span> }
      } @else { <span class="chip">جديد</span> }</div>
    <div class="muted">عرض السعر لا ينشئ قيدًا ولا ذمة ولا حجزًا. منه تُصدر فاتورة المبيعات مباشرة، كما تُفوتر أوامر الشراء.</div>

    <div class="card"><h2><icon name="users" />العميل والعرض</h2>
      <div class="fields">
        <div class="f"><label>العميل</label><search-pick [options]="custOpts()" [value]="head().party_id" [disabled]="ro()" placeholder="ابحث عن عميل — أو اتركه لعميل محتمل" (picked)="pickParty($event)" /></div>
        @if (!head().party_id) {
          <div class="f"><label>اسم العميل المحتمل</label><input class="inp" [readonly]="ro()" [value]="head().prospect_name" (input)="upd('prospect_name', v($event))" /></div>
          <div class="f"><label>جواله / بريده</label><input class="inp ltr" [readonly]="ro()" [value]="head().prospect_contact" (input)="upd('prospect_contact', v($event))" /></div>
        }
        <div class="f"><label>تاريخ العرض</label><input class="inp" type="date" [readonly]="ro()" [value]="head().date" (change)="upd('date', v($event))" /></div>
        <div class="f"><label>صالح حتى</label><input class="inp" type="date" [readonly]="ro()" [value]="head().valid_until" (change)="upd('valid_until', v($event))" /></div>
        <div class="f"><label>الفرع</label><select class="inp" [disabled]="ro()" (change)="upd('branch_id', +v($event) || null)">
          @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === head().branch_id">{{ b.name }}</option> }</select></div>
        <div class="f"><label>المندوب</label><select class="inp" [disabled]="ro()" (change)="upd('rep_id', +v($event) || null)"><option value="">بدون</option>
          @for (r of cat.reps(); track r.id) { <option [value]="r.id" [selected]="r.id === head().rep_id" [disabled]="r.status !== 'active'">{{ r.name }}</option> }</select></div>
        <div class="f"><label>العملة</label><select class="inp ltr" [disabled]="ro()" (change)="upd('currency', v($event))">@for (k of cat.currencies(); track k) { <option [value]="k" [selected]="k === head().currency">{{ k }}</option> }</select></div>
        @if (head().currency !== 'SAR') { <div class="f"><label>سعر الصرف المرجعي</label><input class="inp ltr" [readonly]="ro()" [value]="head().rate" (input)="upd('rate', v($event))" /></div> }
      </div>
    </div>

    <div class="card"><h2><icon name="package" />الأصناف <span class="hint">{{ counted() }} بند · الأسعار لكل وحدة · {{ head().currency }}</span></h2>
      <div class="bar" aria-live="polite">
        <div class="t"><span>قبل الخصم</span><b>{{ fmt(totals()?.gross ?? '0') }}</b></div>
        <div class="t"><span>الخصومات</span><b>{{ fmt((+(totals()?.line_discounts ?? 0) + +(totals()?.header_discount ?? 0)).toFixed(2)) }}</b></div>
        <div class="t"><span>الصافي</span><b>{{ fmt(totals()?.net ?? '0') }}</b></div>
        <div class="t"><span>الضريبة</span><b>{{ fmt(totals()?.vat ?? '0') }}</b></div>
        <div class="t grand"><span>إجمالي العرض</span><b>{{ fmt(totals()?.total ?? '0') }} {{ head().currency }}</b></div>
        <div class="state" [class.err]="calcState() === 'error'">@if (calcState() === 'error') { <icon name="alert" />{{ calcError() }} } @else if (partial()) { بنود ناقصة لا تدخل الإجمالي بعد } @else { <icon name="circle-check" />يتحدث تلقائيًا }</div>
      </div>
      <div class="grid-wrap"><table class="grid lines">
        <thead><tr><th>#</th><th>الصنف / الخدمة</th><th>الوحدة</th><th class="n">الكمية</th><th class="n">سعر الوحدة</th><th class="n">الخصم</th><th>نسبة الضريبة</th><th class="n">الصافي</th><th class="n">الضريبة</th><th class="n">الإجمالي</th><th></th></tr></thead>
        <tbody>@for (l of lines(); track $index; let i = $index) {
          <tr [class.alt]="l.alternative_of !== null">
            <td>{{ i + 1 }}@if (l.alternative_of !== null) { <div class="hint">بديل {{ l.alternative_of + 1 }}</div> }</td>
            <td class="c-input item"><search-pick [options]="itemOpts()" [value]="l.item_id" [disabled]="ro()" placeholder="ابحث عن صنف أو خدمة" (picked)="pickItem(i, $event)" />
              @if (l.price_label && l.item_id) { <div class="hint">{{ l.price_label }}</div> }</td>
            <td class="c-input">@if (cat.item(l.item_id)?.kind === 'service') { <span class="muted">{{ cat.item(l.item_id)?.service_unit }}</span> } @else {
              <select class="inp" [disabled]="ro()" (change)="upd2(i, 'unit_id', +v($event) || null)"><option value="">—</option>
                @for (u of cat.item(l.item_id)?.units ?? []; track u.id) { <option [value]="u.id" [selected]="u.id === l.unit_id">{{ u.name_ar }}</option> }</select> }</td>
            <td class="c-input"><input class="inp n" inputmode="decimal" [readonly]="ro()" [value]="l.qty" (focus)="sel($event)" (input)="upd2(i, 'qty', v($event))" /></td>
            <td class="c-input"><input class="inp n" inputmode="decimal" [readonly]="ro()" [class.need]="!!l.item_id && l.price === ''" [placeholder]="l.item_id ? 'أدخل السعر' : ''" [value]="l.price" (focus)="sel($event)" (input)="manualPrice(i, v($event))" /></td>
            <td class="c-input"><input class="inp n" inputmode="decimal" [readonly]="ro()" [placeholder]="l.discount_type === 'percent' ? '%' : '0'" [value]="l.discount_value" (input)="upd2(i, 'discount_value', v($event))" /></td>
            <td class="c-input tax"><select class="inp" [disabled]="ro()" (change)="upd2(i, 'tax_definition_id', +v($event) || null)"><option value="">—</option>
              @for (t of cat.taxes(); track t.id) { <option [value]="t.id" [selected]="t.id === l.tax_definition_id">{{ t.rate }}%</option> }</select></td>
            <td class="n">{{ calcLine(i)?.net != null ? fmt(calcLine(i).net) : '—' }}</td>
            <td class="n">{{ calcLine(i)?.vat != null ? fmt(calcLine(i).vat) : '—' }}</td>
            <td class="n"><b>{{ calcLine(i)?.net != null ? fmt(+calcLine(i).net + +calcLine(i).vat) : '—' }}</b></td>
            <td><div class="icons">
              <button class="ib" [class.on]="open().has(i)" [title]="open().has(i) ? 'إخفاء التفاصيل' : 'تفاصيل البند'" [attr.aria-label]="open().has(i) ? 'إخفاء التفاصيل' : 'تفاصيل البند'" [attr.aria-expanded]="open().has(i)" (click)="toggle(i)"><icon [name]="open().has(i) ? 'chevron-up' : 'chevron-down'" /></button>
              @if (!ro()) { <button class="ib danger" title="حذف البند" aria-label="حذف البند" (click)="remove(i)"><icon name="trash" /></button> }</div></td>
          </tr>
          @if (open().has(i)) {
            <tr class="more"><td></td><td colspan="10"><div class="more-grid">
              <div><label>نوع الخصم</label><select class="inp" [disabled]="ro()" (change)="upd2(i, 'discount_type', v($event))">
                <option value="amount" [selected]="l.discount_type === 'amount'">مبلغ على البند</option><option value="percent" [selected]="l.discount_type === 'percent'">نسبة %</option>
                @if (cat.settings().unit_discount) { <option value="unit" [selected]="l.discount_type === 'unit'">للوحدة</option> }</select></div>
              <div><label>السعر</label><label style="display:flex;gap:6px;align-items:center;color:var(--ink)"><input type="checkbox" [disabled]="ro()" [checked]="l.tax_inclusive" (change)="upd2(i, 'tax_inclusive', $any($event.target).checked)" />شامل الضريبة</label></div>
              @if (isRoll(l)) { <div><label>أطوال اللفات المخططة</label><input class="inp ltr" placeholder="40, 60" [readonly]="ro()" [value]="l.planned" (input)="upd2(i, 'planned', v($event))" /></div> }
              <div><label>ملاحظة البند</label><input class="inp" [readonly]="ro()" [value]="l.note" (input)="upd2(i, 'note', v($event))" /></div>
              @if (!ro()) { <div><label>&nbsp;</label><button class="btn sm" (click)="suggest(i)"><icon name="refresh" />إعادة اقتراح السعر</button>
                @if (l.alternative_of === null) { <button class="btn sm" (click)="addAlt(i)"><icon name="copy" />بديل للعميل</button> }</div> }
            </div></td></tr>
          }
        }</tbody>
      </table></div>
      @if (!ro()) { <div class="adders"><button class="btn primary sm" (click)="add()"><icon name="plus" />إضافة بند</button></div> }
      <details class="extra" [open]="!!(head().payment_terms || head().delivery_terms || head().notes || +head().header_discount)"><summary>شروط وبيانات إضافية للعرض</summary>
        <div class="fields" style="margin-top:8px">
          <div class="f"><label>خصم على العرض كله</label><input class="inp ltr" [readonly]="ro()" [value]="head().header_discount" (input)="upd('header_discount', v($event))" /></div>
          <div class="f"><label>أيام السداد</label><input class="inp ltr" [readonly]="ro()" [value]="head().terms_days" (input)="upd('terms_days', v($event))" /></div>
          <div class="f"><label>شروط السداد</label><input class="inp" [readonly]="ro()" [value]="head().payment_terms" (input)="upd('payment_terms', v($event))" /></div>
          <div class="f"><label>شروط التسليم</label><input class="inp" [readonly]="ro()" [value]="head().delivery_terms" (input)="upd('delivery_terms', v($event))" /></div>
          <div class="f"><label>تاريخ الاحتياج</label><input class="inp" type="date" [readonly]="ro()" [value]="head().need_date" (change)="upd('need_date', v($event))" /></div>
          <div class="f"><label>رقم العرض</label><input class="inp ltr" [readonly]="ro() || !!saved()" placeholder="يقترح عند الحفظ" [value]="head().reference" (input)="upd('reference', v($event))" /></div>
          <div class="f" style="grid-column:1/-1"><label>ملاحظات تظهر للعميل</label><input class="inp" [readonly]="ro()" [value]="head().notes" (input)="upd('notes', v($event))" /></div>
        </div></details>
    </div>

    @if (saved(); as s) {
      @if (s.invoices.length || s.orders.length || s.versions.length > 1) {
        <div class="card"><h2><icon name="link" />المرتبط بالعرض</h2>
          @if (s.invoices.length) { <div class="links">فواتير المبيعات: @for (i of s.invoices; track i.id) { <a class="link" (click)="tabs.go('/sales/invoices/' + i.id)">فاتورة {{ i.number }}@if (i.gross) { — {{ fmt(i.gross) }} }</a> }</div> }
          @if (s.orders.length) { <div class="links">أوامر البيع: @for (o of s.orders; track o.id) { <a class="link" (click)="tabs.go('/sales/orders/' + o.id)">{{ o.reference }}</a> }</div> }
          @if (s.versions.length > 1) { <div class="links">الإصدارات: @for (x of s.versions; track x.id) { <a class="link" [class.muted]="x.id === s.quote.id" (click)="tabs.go('/sales/quotes/' + x.id)">{{ x.version }} ({{ st(x.status) }})</a> }</div> }
        </div>
      }
    }
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }

  </div>
  <div class="actions">
    @if (!saved() || editing()) {
      <button class="btn primary" [disabled]="busy() || !counted()" (click)="save()"><icon name="save" />{{ saved() ? (saved().can.edit ? 'حفظ إصدار جديد' : 'حفظ التعديل') : 'حفظ عرض السعر' }}</button>
      @if (saved()) { <button class="btn" (click)="cancelEdit()"><icon name="x" />إلغاء التعديل</button> }
      @else { <button class="btn" (click)="draft()"><icon name="file-pen" />حفظ مسودة</button> }
    } @else if (saved(); as s) {
      <button class="btn primary" [disabled]="!!s.can.invoice" [title]="s.can.invoice ?? ''" (click)="tabs.go('/sales/invoices/new?quote=' + s.quote.id)"><icon name="file-plus" />إنشاء فاتورة مبيعات</button>
      <button class="btn" [disabled]="!!s.can.revise && !!s.can.edit" (click)="startEdit()"><icon name="pencil" />تعديل</button>
      <button class="btn" (click)="pdf()"><icon name="file-text" />PDF</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة</button>
      @if (!s.can.submit) { <button class="btn" (click)="decide('submit')"><icon name="send" />تقديم للعميل</button> }
      @if (!s.can.accept) { <button class="btn" (click)="decide('accept')"><icon name="check" />قبول العميل</button> }
      @if (!s.can.reject) { <button class="btn" (click)="decide('reject')"><icon name="x" />رفض العميل</button> }
      @if (!s.can.renew && s.quote.expired) { <button class="btn" (click)="renew()"><icon name="refresh" />تجديد الصلاحية</button> }
      @if (!s.can.convert) { <button class="btn" (click)="toOrder()"><icon name="clipboard-check" />إنشاء أمر بيع</button> }
      <button class="btn" (click)="copy()"><icon name="copy" />نسخ</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class QuoteCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  party = input<number | null>(null);
  draftId = input<number | null>(null);
  mode = input('');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty;
  head = signal<Head>(blankHead()); lines = signal<SalesLine[]>([emptySalesLine()]); saved = signal<any>(null);
  error = signal(''); busy = signal(false); draft_ = signal<number | null>(null); editing = signal(false); open = signal(new Set<number>());
  calc = signal<Calc>(null); calcState = signal<'idle' | 'busy' | 'partial' | 'error'>('idle'); calcError = signal('');
  private request = requestId();
  st(s: string) { return QUOTE_STATE[s] ?? s; }
  custOpts = computed(() => customerOptions(this.cat.customers()));
  itemOpts = computed(() => itemOptions(this.cat.items()));
  sel(e: Event) { (e.target as HTMLInputElement).select(); }
  ro() { return !!this.saved() && !this.editing(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  counted = computed(() => this.lines().filter((l) => this.complete(l) && l.alternative_of === null).length);
  // shown at once from the page's own arithmetic; the server's exact figures replace it as soon as they arrive (fresh)
  fresh = signal(true);
  // a line started but missing its item, quantity or price: it waits outside the totals
  partial = computed(() => this.lines().some((l) => (l.item_id || l.qty || l.price) && !this.complete(l)));
  estimate = computed(() => {
    const rate = (id: number | null) => Number(this.cat.taxes().find((t: any) => t.id === id)?.rate ?? 0) / 100;
    const rows = this.lines().map((l) => {
      if (!this.complete(l)) return null;
      const qty = Number(l.qty), gross = qty * Number(l.price), d = Number(l.discount_value) || 0;
      const disc = l.discount_type === 'percent' ? gross * d / 100 : l.discount_type === 'unit' ? qty * d : d;
      const base = gross - disc, r = rate(l.tax_definition_id);
      const net = l.tax_inclusive ? base / (1 + r) : base;
      return { gross, disc, net, vat: net * r, counted: l.alternative_of === null };
    });
    const c = rows.filter((x) => x && x.counted) as any[];
    const gross = c.reduce((a, x) => a + x.gross, 0), disc = c.reduce((a, x) => a + x.disc, 0), net0 = c.reduce((a, x) => a + x.net, 0), vat0 = c.reduce((a, x) => a + x.vat, 0);
    const header = Math.min(Number(this.head().header_discount) || 0, net0);
    const k = net0 > 0 ? (net0 - header) / net0 : 1;
    const f2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
    return { lines: rows.map((x) => (x ? { net: f2(x.net * k), vat: f2(x.vat * k) } : null)),
      totals: { gross: f2(gross), line_discounts: f2(disc), header_discount: f2(header), net: f2(net0 - header), vat: f2(vat0 * k), total: f2(net0 - header + vat0 * k) } };
  });
  totals = computed(() => {
    if (this.saved() && !this.editing()) return this.calc()?.totals ?? { net: this.saved().quote.net, vat: this.saved().quote.vat, total: this.saved().quote.total };
    return this.fresh() && this.calc() ? this.calc()!.totals : this.estimate().totals;
  });

  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload(), stale: () => this.cur() && !this.editing() && this.reload() });
    await this.cat.load().catch(() => null);
    this.head.update((h) => ({ ...h, branch_id: this.cat.defaultBranch(), party_id: this.party() }));
    if (this.party()) this.pickParty(this.party());
    if (this.draftId()) await this.restore();
    if (this.cur()) { await this.reload(); if (this.mode() === 'edit') this.startEdit(); }
  }
  async restore() {
    try { const d = await this.api.get(`/sales/drafts/${this.draftId()}`, {}, { quiet: true });
      if (d.result_id) { this.ui.toast('اكتملت العملية سابقًا؛ افتح العرض الناتج', 'info'); this.tabs.go(`/sales/quotes/${d.result_id}`); return; }
      this.head.set(d.payload.head); this.lines.set(d.payload.lines); this.draft_.set(d.id); } catch { /* shown */ }
  }
  async reload() {
    const s = await this.api.get(`/sales/quotes/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s);
    const q = s.quote;
    this.head.set({ ...blankHead(), reference: q.reference, date: q.date, valid_until: q.valid_until ?? '', party_id: q.party_id, prospect_name: q.prospect?.name ?? '', prospect_contact: q.prospect?.contact ?? '',
      branch_id: q.branch_id, rep_id: q.rep_id, currency: q.currency, rate: q.rate, terms_days: q.terms_days == null ? '' : String(q.terms_days), payment_terms: q.payment_terms ?? '',
      delivery_terms: q.delivery_terms ?? '', need_date: q.need_date ?? '', notes: q.notes ?? '', header_discount: q.header_discount });
    const ids = s.lines.map((l: any) => l.id);
    this.lines.set(s.lines.map((l: any) => ({ ...lineFromServer(l), alternative_of: l.alternative_of == null ? null : ids.indexOf(l.alternative_of) })));
    // a saved quote shows its stored lines; the live calculation only runs while editing
    this.calc.set({ lines: s.lines, totals: s.totals ?? { net: q.net, vat: q.vat, total: q.total } }); this.calcState.set('idle');
  }

  // ---- the lines
  complete(l: SalesLine) { return !!l.item_id && Number(l.qty) > 0 && l.price !== '' && !isNaN(Number(l.price)); }
  unit(l: SalesLine) { return (this.cat.item(l.item_id)?.units ?? []).find((u: any) => u.id === l.unit_id) ?? null; }
  isRoll(l: SalesLine) { return this.unit(l)?.conversion === 'variable'; }
  upd(k: keyof Head, val: any) { this.head.update((h) => ({ ...h, [k]: val })); }
  upd2(i: number, k: keyof SalesLine, val: any) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); if (k === 'unit_id' || k === 'qty') void this.suggest(i, true, true); }
  manualPrice(i: number, val: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, price: val, price_source: { type: 'manual' }, price_label: 'سعر يدوي' } : l))); }
  pickParty(id: number | null) {
    const c = this.cat.customer(id);
    this.head.update((h) => ({ ...h, party_id: id, currency: c?.currency ?? h.currency, terms_days: h.terms_days || String(c?.terms_days ?? ''), rep_id: h.rep_id ?? c?.rep_id ?? null }));
  }
  async pickItem(i: number, id: number | null) {
    const it = this.cat.item(id);
    const unit = it?.kind === 'service' ? null : (it?.units?.find((u: any) => u.key === 'metre') ?? it?.units?.[0] ?? null);
    this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, item_id: id, unit_id: unit?.id ?? null, tax_definition_id: it?.sale_tax_id ?? l.tax_definition_id ?? this.defaultTax(), qty: l.qty || '1', planned: '', price: '', price_label: '' } : l)));
    if (id) await this.suggest(i, true);
    // picking on the last line opens the next empty one, like the invoice
    if (i === this.lines().length - 1) this.add();
  }
  // the suggested price for the customer, list and date; a typed price stays unless the person asks again
  async suggest(i: number, silent = false, keepManual = false) {
    const l = this.lines()[i];
    if (!l?.item_id) return;
    if (keepManual && l.price && l.price_source?.type === 'manual') return;
    try {
      const h = this.head();
      const s = await this.api.get('/sales/price-suggest', { party_id: h.party_id, branch_id: h.branch_id, item_id: l.item_id, unit_id: l.unit_id, currency: h.currency, date: h.date || undefined, qty: l.qty || undefined }, { quiet: true });
      if (s.price == null) { if (!silent) this.ui.toast(`${s.label}: ${(s.reasons ?? []).join('، ')}`, 'info'); return; }
      this.lines.update((ls) => ls.map((x, j) => (j === i ? { ...x, price: s.price, price_source: s.source, price_label: s.label, tax_inclusive: !!s.inclusive } : x)));
    } catch { /* the price stays as typed */ }
  }
  // the item's own sale tax, else the company's standard VAT, so a line never waits on a tax pick
  defaultTax() { return this.cat.defaultTax(); }
  add() { this.lines.update((ls) => [...ls, emptySalesLine()]); }
  addAlt(i: number) { this.lines.update((ls) => [...ls, { ...ls[i], id: null, line_key: null, alternative_of: i, locked: false }]); }
  remove(i: number) {
    this.lines.update((ls) => { const left = ls.filter((_, j) => j !== i).map((l) => ({ ...l, alternative_of: l.alternative_of === i ? null : l.alternative_of != null && l.alternative_of > i ? l.alternative_of - 1 : l.alternative_of })); return left.length ? left : [emptySalesLine()]; });
    this.open.set(new Set());
  }
  toggle(i: number) { this.open.update((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; }); }

  // ---- the live calculation: the complete lines go to the server's preview a moment after the last change
  private sent = new Map<number, number>(); // line index in the page → index in the request
  calcLine(i: number) {
    const k = this.sent.get(i);
    const server = k == null ? null : this.calc()?.lines?.[k] ?? null;
    if (this.saved() && !this.editing()) return server;
    return this.fresh() && server ? server : this.estimate().lines[i];
  }
  private body() {
    const ls = this.lines();
    const keep = ls.map((l, i) => [l, i] as const).filter(([l]) => this.complete(l));
    const at = new Map(keep.map(([, i], k) => [i, k]));
    const lines = keep.map(([l]) => ({ ...linePayload(l), alternative_of: l.alternative_of != null && at.has(l.alternative_of) ? at.get(l.alternative_of) : undefined }));
    return { at, payload: { ...headPayload(this.head(), 'quote'), lines, draft_id: this.draft_() ?? undefined } };
  }
  private timer: any; private seq = 0;
  private live = effect(() => {
    this.head(); this.lines(); const ed = this.editing(); const sv = this.saved();
    if (sv && !ed) return;
    untracked(() => { this.fresh.set(false); clearTimeout(this.timer); this.timer = setTimeout(() => void this.recalc(), 250); });
  });
  async recalc() {
    const { at, payload } = this.body();
    if (!payload.lines.length) { this.calc.set(null); this.sent = new Map(); this.fresh.set(true); this.calcState.set(this.lines().some((l) => l.item_id || l.qty || l.price) ? 'partial' : 'idle'); return; }
    const n = ++this.seq;
    try {
      const r = await this.api.post('/sales/quotes/preview', payload, { quiet: true });
      if (n !== this.seq) return;
      this.sent = at; this.calc.set({ lines: r.lines, totals: r.totals }); this.fresh.set(true);
      this.calcState.set(this.lines().some((l) => (l.item_id || l.qty || l.price) && !this.complete(l)) ? 'partial' : 'idle');
    } catch (e) { if (n === this.seq) { this.calcState.set('error'); this.calcError.set((e as Error).message); } }
  }

  // ---- saving and the saved quote's actions
  startEdit() { this.editing.set(true); this.error.set(''); void this.recalc(); }
  async cancelEdit() { this.editing.set(false); await this.reload(); }
  async draft() {
    try { const d = await this.api.post('/sales/drafts', { id: this.draft_() ?? undefined, kind: 'quote', title: this.head().reference || 'عرض', payload: { head: this.head(), lines: this.lines() } });
      this.draft_.set(d.id); this.ui.toast(`حُفظت المسودة ${d.id}`, 'ok'); } catch { /* shown */ }
  }
  async save() {
    this.busy.set(true); this.error.set('');
    const { payload } = this.body();
    try {
      const s = this.saved();
      let out: any;
      if (s && s.can.edit) {
        // a submitted or used quote is never changed in place: the change is its next version
        const reason = await this.ui.prompt('تعديل عرض السعر', 'العرض مقدم أو مستخدم؛ يحفظ التعديل إصدارًا جديدًا ويبقى السابق مرتبطًا بما صدر منه.', 'سبب التعديل', 'حفظ الإصدار', { required: true });
        if (!reason) return;
        out = await this.api.post(`/sales/quotes/${this.cur()}/revise`, { ...payload, reason, mode: 'revise' }, { quiet: true });
        this.ui.toast(`حُفظ الإصدار ${out.quote.version} من العرض ${out.quote.reference}`, 'ok');
        this.editing.set(false); this.tabs.go(`/sales/quotes/${out.quote.id}`); return;
      }
      out = this.cur() ? await this.api.put(`/sales/quotes/${this.cur()}`, payload) : await this.api.post('/sales/quotes', { ...payload, request_id: this.request }, { quiet: true });
      this.ui.toast(`حُفظ عرض السعر ${out.quote.reference}`, 'ok');
      if (!this.cur()) { this.rid.set(out.quote.id); this.tabs.retarget(this.tabId(), `/sales/quotes/${out.quote.id}`, out.quote.reference); }
      this.editing.set(false);
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async decide(action: 'submit' | 'accept' | 'reject') {
    let extra: any = {};
    if (action === 'accept') { const reference = await this.ui.prompt('قبول العميل', 'مرجع القبول (بريد، رسالة، أمر شراء العميل…).', 'مرجع القبول', 'تسجيل', { required: true }); if (!reference) return; extra = { reference }; }
    if (action === 'reject') { const reason = await this.ui.prompt('رفض العميل', 'سبب الرفض.', 'السبب', 'تسجيل', { required: true }); if (!reason) return; extra = { reason }; }
    try { await this.api.post(`/sales/quotes/${this.cur()}/decision`, { action, ...extra }); await this.reload(); } catch { /* shown */ }
  }
  async renew() {
    const valid_until = await this.ui.prompt('تجديد الصلاحية', 'ينشأ إصدار جديد بالصلاحية الجديدة.', 'صالح حتى', 'تجديد', { type: 'date', required: true });
    if (!valid_until) return;
    try { const s = await this.api.post(`/sales/quotes/${this.cur()}/revise`, { reason: 'تجديد الصلاحية', mode: 'renew', valid_until }); this.tabs.go(`/sales/quotes/${s.quote.id}`); } catch { /* shown */ }
  }
  pdf() { return openBinary(this.api, `/sales/quotes/${this.cur()}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  print() { return printBinary(this.api, `/sales/quotes/${this.cur()}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  // the quote's open quantities into a draft sales order (for customers who need an order before the invoice)
  async toOrder() {
    const lines = (this.saved()?.lines ?? []).filter((l: any) => l.alternative_of == null && Number(l.remaining) > 0).map((l: any) => ({ quote_line_id: l.id, qty: l.remaining }));
    if (!lines.length) { this.ui.toast('لا كمية متبقية للتحويل', 'info'); return; }
    try { const o = await this.api.post(`/sales/quotes/${this.cur()}/convert`, { lines, request_id: requestId() }); this.ui.toast(`أنشئ أمر البيع ${o.order.reference} (مسودة)`, 'ok'); this.tabs.go(`/sales/orders/${o.order.id}`); }
    catch (e) { this.error.set((e as Error).message); }
  }
  async copy() { try { const s = await this.api.post(`/sales/quotes/${this.cur()}/copy`); this.tabs.go(`/sales/quotes/${s.quote.id}?mode=edit`); } catch { /* shown */ } }
}

// the quotes list: one menu per row
const live = (r: any) => ['saved', 'submitted', 'accepted'].includes(r.state);
export const QUOTE_ACTIONS: RowAction[] = [
  { key: 'view', label: 'عرض', icon: 'eye', run: (r, l) => l.tabs.go(`/sales/quotes/${r.id}`) },
  { key: 'invoice', label: 'إنشاء فاتورة مبيعات', icon: 'file-plus',
    disabled: (r) => (!r.party_id ? 'العميل محتمل؛ اختر بطاقة العميل في العرض' : !live(r) ? 'العرض منتهي أو مرفوض أو ليس الأحدث' : null),
    run: (r, l) => l.tabs.go(`/sales/invoices/new?quote=${r.id}`) },
  { key: 'edit', label: 'تعديل', icon: 'pencil', disabled: (r) => (['superseded', 'cancelled'].includes(r.status) ? 'ليس الإصدار الأحدث' : null), run: (r, l) => l.tabs.go(`/sales/quotes/${r.id}?mode=edit`) },
  { key: 'pdf', label: 'عرض PDF', icon: 'file-text', run: (r, l) => openBinary(l.api, `/sales/quotes/${r.id}/pdf`) },
  { key: 'print', label: 'طباعة', icon: 'printer', run: (r, l) => printBinary(l.api, `/sales/quotes/${r.id}/pdf`) },
  { key: 'copy', label: 'نسخ إلى عرض جديد', icon: 'copy', run: async (r, l) => { const s = await l.api.post(`/sales/quotes/${r.id}/copy`); l.tabs.go(`/sales/quotes/${s.quote.id}?mode=edit`); } },
];
