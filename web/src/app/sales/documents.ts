import { Component, OnInit, computed, inject, input, model, signal } from '@angular/core';
import { FEATURES } from '../core/features';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { SearchPick, customerOptions, BILL, CREDIT, DOC, EXEC, ORDER_STATE, PAGE_STYLES, QUOTE_STATE, SalesCatalog, SalesLines, docUrlOf, emptySalesLine, fmt, fmtQty, label, linePayload, type SalesLine } from './common';

// Sales → quotes (COM-05) and sales orders (COM-06/07/08). Saving, submitting, accepting, converting and approving post
// nothing: no entry, receivable, VAT, reservation or stock. The order shows its two remainders (to execute, to bill).

export type Head = { reference: string; date: string; valid_until: string; party_id: number | null; prospect_name: string; prospect_contact: string; branch_id: number | null;
  rep_id: number | null; currency: string; rate: string; terms_days: string; payment_terms: string; delivery_terms: string; need_date: string; notes: string; header_discount: string;
  warehouse_id: number | null; recipient: string; control_terms: string };
export const blankHead = (): Head => ({ reference: '', date: today(), valid_until: '', party_id: null, prospect_name: '', prospect_contact: '', branch_id: null, rep_id: null, currency: 'SAR',
  rate: '1', terms_days: '', payment_terms: '', delivery_terms: '', need_date: '', notes: '', header_discount: '0', warehouse_id: null, recipient: '', control_terms: 'delivery' });

@Component({
  selector: 'sales-head',
  imports: [SearchPick],
  styles: [PAGE_STYLES],
  template: `
  <div class="fields">
    <div class="f"><label>الرقم</label><input class="inp ltr" [readonly]="readonly()" placeholder="يقترح عند الحفظ" [value]="head().reference" (input)="upd('reference', v($event))" /></div>
    <div class="f"><label>التاريخ</label><input class="inp" type="date" [readonly]="readonly()" [value]="head().date" (change)="upd('date', v($event))" /></div>
    @if (kind() === 'quote') { <div class="f"><label>صالح حتى</label><input class="inp" type="date" [readonly]="readonly()" [value]="head().valid_until" (change)="upd('valid_until', v($event))" /></div> }
    <div class="f"><label>العميل</label><search-pick [options]="custOpts()" [value]="head().party_id" [disabled]="readonly() || lockParty()" placeholder="ابحث عن عميل" (picked)="pickParty($event)" /></div>
    @if (kind() === 'quote' && !head().party_id) {
      <div class="f"><label>اسم المحتمل</label><input class="inp" [readonly]="readonly()" [value]="head().prospect_name" (input)="upd('prospect_name', v($event))" /></div>
      <div class="f"><label>اتصال المحتمل</label><input class="inp" [readonly]="readonly()" [value]="head().prospect_contact" (input)="upd('prospect_contact', v($event))" /></div>
    }
    <div class="f"><label>الفرع</label><select class="inp" [disabled]="readonly() || lockParty()" (change)="upd('branch_id', +v($event) || null)">
      @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === head().branch_id">{{ b.name }}</option> }</select></div>
    <div class="f"><label>المندوب</label><select class="inp" [disabled]="readonly()" (change)="upd('rep_id', +v($event) || null)"><option value="">بدون</option>
      @for (r of cat.reps(); track r.id) { <option [value]="r.id" [selected]="r.id === head().rep_id" [disabled]="r.status !== 'active'">{{ r.name }}</option> }</select></div>
    <div class="f"><label>العملة</label><select class="inp ltr" [disabled]="readonly() || lockParty()" (change)="upd('currency', v($event))">@for (k of cat.currencies(); track k) { <option [value]="k" [selected]="k === head().currency">{{ k }}</option> }</select></div>
    <div class="f"><label>سعر الصرف المرجعي</label><input class="inp ltr" [readonly]="readonly() || head().currency === 'SAR'" [value]="head().rate" (input)="upd('rate', v($event))" /></div>
    <div class="f"><label>أيام السداد</label><input class="inp ltr" [readonly]="readonly()" [value]="head().terms_days" (input)="upd('terms_days', v($event))" /></div>
    @if (kind() === 'order') {
      <div class="f"><label>المستودع المقترح</label><select class="inp" [disabled]="readonly()" (change)="upd('warehouse_id', +v($event) || null)"><option value="">يحدد لاحقًا</option>
        @for (w of cat.warehousesOf(head().branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === head().warehouse_id">{{ w.name }}</option> }</select></div>
      @if (control) { <div class="f"><label>شرط السيطرة</label><select class="inp" [disabled]="readonly()" (change)="upd('control_terms', v($event))">
        <option value="delivery" [selected]="head().control_terms === 'delivery'">عند التسليم للعميل</option><option value="shipment" [selected]="head().control_terms === 'shipment'">عند الشحن (عقد مؤيد)</option></select></div> }
      <div class="f"><label>المستلم</label><input class="inp" [readonly]="readonly()" [value]="head().recipient" (input)="upd('recipient', v($event))" /></div>
    } @else {
      <div class="f"><label>شروط السداد</label><input class="inp" [readonly]="readonly()" [value]="head().payment_terms" (input)="upd('payment_terms', v($event))" /></div>
      <div class="f"><label>شروط التسليم</label><input class="inp" [readonly]="readonly()" [value]="head().delivery_terms" (input)="upd('delivery_terms', v($event))" /></div>
    }
    <div class="f"><label>تاريخ الاحتياج</label><input class="inp" type="date" [readonly]="readonly()" [value]="head().need_date" (change)="upd('need_date', v($event))" /></div>
    <div class="f"><label>خصم المستند</label><input class="inp ltr" [readonly]="readonly()" [value]="head().header_discount" (input)="upd('header_discount', v($event))" /></div>
    <div class="f" style="grid-column:1/-1"><label>ملاحظات</label><input class="inp" [readonly]="readonly()" [value]="head().notes" (input)="upd('notes', v($event))" /></div>
  </div>`,
})
export class SalesHead {
  control = FEATURES.control;
  head = model.required<Head>();
  kind = input<'quote' | 'order'>('quote');
  readonly = input(false);
  lockParty = input(false);
  cat = inject(SalesCatalog);
  custOpts = computed(() => customerOptions(this.cat.customers()));
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  upd(k: keyof Head, val: any) { this.head.update((h) => ({ ...h, [k]: val })); }
  // choosing a customer suggests his currency, terms and rep; values the person typed stay
  pickParty(id: number | null) {
    const c = this.cat.customer(id);
    this.head.update((h) => ({ ...h, party_id: id, currency: c?.currency ?? h.currency, terms_days: h.terms_days || String(c?.terms_days ?? ''), rep_id: h.rep_id ?? c?.rep_id ?? null }));
  }
}

export function headPayload(h: Head, kind: 'quote' | 'order') {
  return {
    reference: h.reference || undefined, date: h.date, valid_until: kind === 'quote' ? h.valid_until || undefined : undefined, party_id: h.party_id ?? undefined,
    prospect: kind === 'quote' && !h.party_id ? { name: h.prospect_name, contact: h.prospect_contact } : undefined, branch_id: h.branch_id, rep_id: h.rep_id ?? undefined,
    currency: h.currency, rate: h.currency === 'SAR' ? undefined : h.rate, terms_days: h.terms_days || undefined, payment_terms: h.payment_terms || undefined,
    delivery_terms: h.delivery_terms || undefined, need_date: h.need_date || undefined, notes: h.notes || undefined, header_discount: h.header_discount || '0',
    warehouse_id: h.warehouse_id ?? undefined, recipient: h.recipient || undefined, control_terms: kind === 'order' ? h.control_terms : undefined,
  };
}
export function lineFromServer(l: any): SalesLine {
  return { id: l.id, line_key: l.line_key ?? null, item_id: l.item_id, unit_id: l.unit_id, qty: l.qty, price: l.price, price_source: l.price_source ?? { type: 'manual' },
    price_label: l.price_source?.type === 'list' ? `${l.price_source.code} إصدار ${l.price_source.version}` : l.price_source?.type === 'card' ? 'سعر البطاقة' : 'يدوي',
    discount_type: l.discount_type, discount_value: l.discount_value, tax_definition_id: l.tax_definition_id, tax_inclusive: !!l.tax_inclusive,
    planned: (l.planned_lengths ?? []).join(', '), note: l.note ?? '', alternative_of: null, warehouse_id: l.warehouse_id ?? null, rolls: '', quote_line_id: l.quote_line_id ?? null };
}

const TOTALS = `
  @if (totals(); as t) { <div class="sum"><span class="chip">قبل الخصم {{ fmt(t.gross) }}</span><span class="chip">خصومات البنود {{ fmt(t.line_discounts) }}</span>
    <span class="chip">خصم المستند {{ fmt(t.header_discount) }}</span><span class="chip">الصافي {{ fmt(t.net) }}</span><span class="chip">الضريبة {{ fmt(t.vat) }}</span><span class="chip ok">الإجمالي {{ fmt(t.total) }}</span>
    @for (q of t.quantities; track q.unit) { <span class="chip">{{ fmtQty(q.qty) }} {{ q.unit }}</span> } @if (t.metres && t.metres !== '0') { <span class="chip">{{ fmtQty(t.metres) }} م</span> }</div> }`;

// ================================================================ order

@Component({
  selector: 'order-card',
  imports: [Icon, SalesHead, SalesLines],
  styles: [PAGE_STYLES + `.print { background:#fff; color:#000; padding:24px; border:1px solid var(--line); border-radius:8px } .print table { width:100%; border-collapse:collapse } .print td, .print th { border:1px solid #999; padding:4px }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / أوامر البيع / {{ saved()?.order?.reference ?? 'أمر جديد' }}</div>
    @if (mode() === 'print' && saved(); as s) {
      <div class="print"><h2>{{ s.order.label }}</h2><div>رقم {{ s.order.reference }} إصدار {{ s.order.revision }} · التاريخ {{ s.order.date }} · العميل {{ s.order.party_name }}</div>
        <table style="margin-top:8px"><thead><tr><th>#</th><th>البند</th><th>الوحدة</th><th>الكمية</th><th>السعر</th><th>الخصم</th><th>الصافي</th><th>الضريبة</th></tr></thead>
          <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.line_no }}</td><td>{{ l.item_name }}</td><td>{{ l.unit_name }}</td><td>{{ l.qty }}</td><td>{{ l.price }}</td><td>{{ l.discount }}</td><td>{{ l.net }}</td><td>{{ l.vat }}</td></tr> }</tbody></table>
        <div style="margin-top:8px">الصافي {{ s.order.net }} · الضريبة {{ s.order.vat }} · الإجمالي <b>{{ s.order.total }}</b></div></div>
    } @else {
      <div class="head"><h1>{{ saved() ? 'أمر البيع ' + saved().order.reference : 'أمر بيع جديد' }}</h1>
        @if (saved(); as s) {
          <span class="chip" [class.ok]="s.order.status === 'approved'">الاعتماد: {{ label(ORDER, s.order.status) }}</span>
          <span class="chip" [class.bad]="s.order.credit_status === 'blocked'">الائتمان: {{ label(CREDIT, s.order.credit_status) }}</span>
          <span class="chip">التنفيذ: {{ label(EXEC, s.order.execution) }}</span><span class="chip">الفوترة: {{ label(BILL, s.order.billing) }}</span>
          <span class="chip" [class.bad]="s.order.remainder_status !== 'active'">الباقي: {{ s.order.remainder_status === 'active' ? 'نشط' : s.order.remainder_status === 'cancelled' ? 'ملغى الباقي' : 'مغلق' }}</span>
          <span class="chip">إصدار {{ s.order.revision }}</span>
          @if (s.order.quote_reference) { <a class="link" (click)="tabs.go('/sales/quotes/' + s.order.quote_id)">من العرض {{ s.order.quote_reference }}</a> }
        }</div>
      <div class="muted">حفظ الأمر واعتماده لا يرحلان قيدًا ولا يحركان مخزونًا. الحجز والصرف والفاتورة أحداث مستقلة.</div>
      <sales-head kind="order" [(head)]="head" [readonly]="ro()" [lockParty]="lockParty()" />
      <sales-lines [(lines)]="lines" [readonly]="ro()" [partyId]="head().party_id" [branchId]="head().branch_id" [currency]="head().currency" [date]="head().date" />
      ${TOTALS}
      @if (saved(); as s) {
        <div class="sub">جدول التقدم بجوار كل سطر</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">الأمر</th><th class="n">المحجوز النشط</th><th class="n">المصروف</th><th class="n">المسلم</th><th class="n">المفوتر</th>
          <th class="n">المردود</th><th class="n">الملغى من الباقي</th><th class="n">المتبقي للتنفيذ</th><th class="n">المتبقي للفوترة</th></tr></thead>
          <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.item_code }} — {{ l.item_name }} <span class="muted">{{ l.unit_name }}</span></td>
            <td class="n">{{ fmtQty(l.progress.ordered) }}</td><td class="n">{{ fmtQty(l.progress.reserved) }}</td><td class="n">{{ fmtQty(l.progress.dispatched) }}</td><td class="n">{{ fmtQty(l.progress.delivered) }}</td>
            <td class="n">{{ fmtQty(l.progress.billed) }}</td><td class="n">{{ fmtQty(l.progress.returned) }}</td><td class="n">{{ fmtQty(l.progress.cancelled) }}</td>
            <td class="n"><b>{{ fmtQty(l.progress.remaining_exec) }}</b></td><td class="n"><b>{{ fmtQty(l.progress.remaining_bill) }}</b></td></tr> }</tbody></table></div>
        @if (s.documents.length) { <div class="row-actions">المستندات المرتبطة: @for (d of s.documents; track d.type + d.id) {
          @if (docUrl(d.type, d.id); as u) { <a class="link" (click)="tabs.go(u)">{{ docLabel(d.type) }} {{ d.number }}</a> } @else { <span>{{ docLabel(d.type) }} {{ d.number }}</span> } }</div> }
        @if (s.exceptions.length) { <div class="row-actions">الاستثناءات: @for (e of s.exceptions; track e.id) { <span class="chip" [class.ok]="e.status === 'approved'" [class.bad]="e.status === 'rejected'">{{ e.kind }} {{ e.amount_limit }} حتى {{ e.valid_until }} — {{ e.status }} ({{ e.used }}/{{ e.uses }})</span> }</div> }
      }
      @if (credit(); as x) {
        <div class="sub">فحص الائتمان</div>
        <div class="sum"><span class="chip">الحد {{ x.unlimited ? 'بلا حد' : fmt(x.limit) }}</span><span class="chip">الذمم {{ fmt(x.ar) }}</span><span class="chip">غير المفوتر {{ fmt(x.unbilled) }}</span>
          <span class="chip">متبقي الأوامر {{ fmt(x.orders) }}</span><span class="chip">هذه العملية {{ fmt(x.adding) }}</span><span class="chip" [class.bad]="!x.within" [class.ok]="x.within">بعدها {{ fmt(x.after) }}</span>
          @if (!x.within) { <span class="chip bad">التجاوز {{ fmt(x.over) }}</span> }</div>
      }
      @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
    }
  </div>
  <div class="actions">
    @if (!saved() || !ro()) { <button class="btn primary" [disabled]="busy()" (click)="save()"><icon name="save" />حفظ أمر البيع</button>
      <button class="btn" (click)="preview()">معاينة أمر البيع</button><button class="btn" (click)="draft()">حفظ مسودة</button> }
    @if (saved(); as s) {
      <button class="btn" (click)="check()">فحص الائتمان</button>
      @if (cat.settings().separate_approver) { <button class="btn" [disabled]="!!s.can.submit" (click)="act('submit')">إرسال الأمر للاعتماد</button> }
      <button class="btn" [disabled]="!!s.can.approve || busy()" [title]="s.can.approve ?? ''" (click)="act('approve')">اعتماد أمر البيع</button>
      <button class="btn" (click)="exception()">طلب استثناء تجاري</button>
      <button class="btn" [disabled]="!!s.can.revise" (click)="revise()">إنشاء إصدار معدل للأمر</button>
      <button class="btn" [disabled]="!!s.can.cancel_remainder" [title]="s.can.cancel_remainder ?? ''" (click)="cancelRemainder()">إلغاء المتبقي</button>
      <button class="btn" [disabled]="!!s.can.reserve" [title]="s.can.reserve ?? ''" (click)="tabs.go('/sales/reservations/new?order=' + s.order.id)">إنشاء حجز لفات</button>
      <button class="btn" [disabled]="!!s.can.dispatch" [title]="s.can.dispatch ?? ''" (click)="tabs.go('/sales/dispatch/new?order=' + s.order.id)">صرف البضاعة</button>
      <button class="btn" [disabled]="!!s.can.invoice" [title]="s.can.invoice ?? ''" (click)="tabs.go('/sales/invoices/new?order=' + s.order.id)">إنشاء فاتورة من الأمر</button>
      <button class="btn" (click)="tabs.go('/sales/orders/' + s.order.id + '?mode=print')"><icon name="printer" />طباعة أمر البيع</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class OrderCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  party = input<number | null>(null);
  draftId = input<number | null>(null);
  mode = input('');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty; label = label; ORDER = ORDER_STATE; CREDIT = CREDIT; EXEC = EXEC; BILL = BILL;
  head = signal<Head>(blankHead()); lines = signal<SalesLine[]>([emptySalesLine()]); saved = signal<any>(null); totals = signal<any>(null); credit = signal<any>(null);
  error = signal(''); busy = signal(false); draft_ = signal<number | null>(null);
  lockParty = computed(() => !!this.saved() && this.saved().lines.some((l: any) => Number(l.progress.billed) > 0 || Number(l.progress.dispatched) > 0));
  private request = requestId();
  ro() { return !!this.saved() && !!this.saved().can.edit; }
  docLabel(t: string) { return label(DOC, t); }
  docUrl(t: string, id: number) { return docUrlOf(t, id); }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload(), stale: () => this.cur() && this.reload() });
    await this.cat.load().catch(() => null);
    this.head.update((h) => ({ ...h, branch_id: this.cat.defaultBranch(), party_id: this.party() }));
    if (this.party()) { const c = this.cat.customer(this.party()); this.head.update((h) => ({ ...h, currency: c?.currency ?? 'SAR', rep_id: c?.rep_id ?? null, terms_days: String(c?.terms_days ?? '') })); }
    if (this.draftId()) {
      try { const d = await this.api.get(`/sales/drafts/${this.draftId()}`, {}, { quiet: true });
        if (d.result_id) { this.tabs.go(`/sales/orders/${d.result_id}`); return; }
        this.head.set(d.payload.head); this.lines.set(d.payload.lines); this.draft_.set(d.id); } catch { /* shown */ }
    }
    if (this.cur()) await this.reload();
  }
  async reload() {
    const s = await this.api.get(`/sales/orders/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s);
    const o = s.order;
    this.head.set({ ...blankHead(), reference: o.reference, date: o.date, party_id: o.party_id, branch_id: o.branch_id, rep_id: o.rep_id, currency: o.currency, rate: o.rate,
      terms_days: o.terms_days == null ? '' : String(o.terms_days), need_date: o.need_date ?? '', notes: o.notes ?? '', header_discount: o.header_discount, warehouse_id: o.warehouse_id,
      recipient: o.recipient ?? '', control_terms: o.control_terms });
    this.lines.set(s.lines.map((l: any) => ({ ...lineFromServer(l), locked: Number(l.progress.billed) > 0 || Number(l.progress.dispatched) > 0 || Number(l.progress.reserved) > 0 })));
    this.totals.set(s.totals ?? { header_discount: o.header_discount, net: o.net, vat: o.vat, total: o.total, quantities: [] });
  }
  private body() { return { ...headPayload(this.head(), 'order'), lines: this.lines().map((l) => linePayload(l)), draft_id: this.draft_() ?? undefined }; }
  async preview() {
    this.error.set('');
    try { const p = await this.api.post('/sales/orders/preview', this.body(), { quiet: true }); this.totals.set(p.totals); this.credit.set(p.credit); } catch (e) { this.error.set((e as Error).message); this.totals.set(null); }
  }
  async draft() {
    try { const d = await this.api.post('/sales/drafts', { id: this.draft_() ?? undefined, kind: 'order', title: this.head().reference || 'أمر', payload: { head: this.head(), lines: this.lines() } });
      this.draft_.set(d.id); this.ui.toast(`حُفظت المسودة ${d.id}`, 'ok'); } catch { /* shown */ }
  }
  async save() {
    this.busy.set(true); this.error.set('');
    try {
      const s = this.cur() ? await this.api.put(`/sales/orders/${this.cur()}`, this.body()) : await this.api.post('/sales/orders', { ...this.body(), request_id: this.request }, { quiet: true });
      this.ui.toast(`حُفظ أمر البيع ${s.order.reference}`, 'ok');
      if (!this.cur()) { this.rid.set(s.order.id); this.tabs.retarget(this.tabId(), `/sales/orders/${s.order.id}`, s.order.reference); }
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async check() { try { this.credit.set(await this.api.get('/sales/credit-check', { order_id: this.cur() }, { quiet: true })); } catch (e) { this.error.set(`تعذر قراءة التعرض الحالي: ${(e as Error).message}`); } }
  async act(a: 'submit' | 'approve') {
    this.busy.set(true); this.error.set('');
    try { await this.api.post(`/sales/orders/${this.cur()}/${a}`, { revision: this.saved()?.order?.revision }, { quiet: true }); await this.reload(); this.ui.toast(a === 'approve' ? 'اعتُمد أمر البيع؛ لا قيد أو كمية' : 'أُرسل للاعتماد', 'ok'); }
    catch (e) { this.error.set((e as Error).message); if ((e as ApiError).details?.credit) this.credit.set((e as ApiError).details.credit); } finally { this.busy.set(false); }
  }
  async exception() {
    const amount = await this.ui.prompt('طلب استثناء ائتمان', 'المبلغ الأقصى المسموح بتجاوزه لهذا الأمر بإصداره الحالي.', 'المبلغ الأقصى', 'متابعة', { required: true });
    if (!amount) return;
    const until = await this.ui.prompt('صلاحية الاستثناء', 'آخر تاريخ يصلح فيه الاستثناء.', 'صالح حتى', 'متابعة', { type: 'date', required: true });
    if (!until) return;
    const reason = await this.ui.prompt('سبب الاستثناء', 'يعتمده مستخدم مخول؛ لا يرفع حد البطاقة.', 'السبب', 'إرسال', { required: true });
    if (!reason) return;
    try { await this.api.post('/sales/exceptions', { order_id: this.cur(), kind: 'credit', amount_limit: amount, valid_until: until, reason }); this.ui.toast('أُرسل طلب الاستثناء', 'ok'); await this.reload(); } catch { /* shown */ }
  }
  async revise() {
    const reason = await this.ui.prompt('إصدار معدل', 'يحفظ صورة الإصدار الحالي، ويفتح الأمر للتعديل ثم إعادة الاعتماد. الجزء المنفذ لا يتغير.', 'السبب', 'إنشاء', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/orders/${this.cur()}/revise`, { reason }); await this.reload(); } catch { /* shown */ }
  }
  async cancelRemainder() {
    const reason = await this.ui.prompt('إلغاء المتبقي', 'يلغي ما لم ينفذ ولم يفوتر ويحرر حجوزاته؛ لا يعكس فاتورة أو قبضًا أو تسليمًا.', 'السبب', 'إلغاء المتبقي', { required: true, danger: true });
    if (!reason) return;
    try { const r = await this.api.post(`/sales/orders/${this.cur()}/cancel-remainder`, { reason }); this.ui.toast(`أُلغي المتبقي؛ حجوزات محررة: ${r.released_reservations.length}`, 'ok'); await this.reload(); } catch { /* shown */ }
  }
}

// ================================================================ commercial exceptions

@Component({
  selector: 'sales-exceptions',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / الاعتمادات والاستثناءات التجارية</div>
    <div class="head"><h1>الاعتمادات والاستثناءات التجارية</h1></div>
    <div class="muted">الموافقة تسمح بإجراء محدد لعميل وأمر وإصدار ومبلغ ومدة؛ لا تنشئ قيدًا ولا ترفع حد البطاقة.</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>#</th><th>العميل</th><th>الأمر</th><th>النوع</th><th class="n">المبلغ الأقصى</th><th>حتى</th><th>الاستخدام</th><th>السبب</th><th>الحالة</th><th></th></tr></thead>
      <tbody>@for (e of rows(); track e.id) { <tr><td>{{ e.id }}</td><td>{{ e.party_name }}</td><td>@if (e.order_id) { <a class="link" (click)="tabs.go('/sales/orders/' + e.order_id)">{{ e.order_reference }}</a> }</td>
        <td>{{ e.kind }}</td><td class="n">{{ fmt(e.amount_limit) }}</td><td class="ltr" [class.bad]="e.expired">{{ e.valid_until }}</td><td>{{ e.used }}/{{ e.uses }}</td><td>{{ e.reason }}</td>
        <td><span class="chip" [class.ok]="e.status === 'approved'" [class.bad]="e.status === 'rejected'">{{ e.status }}</span> {{ e.decision_reason ?? '' }}</td>
        <td>@if (e.status === 'requested') { <div class="row-actions"><button class="btn sm" (click)="decide(e, true)">اعتماد الاستثناء التجاري</button><button class="btn sm" (click)="decide(e, false)">رفض الاستثناء التجاري</button></div> }</td></tr>
      } @empty { <tr><td colspan="10" class="muted">لا طلبات.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="load()" />
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesExceptions implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  fmt = fmt; rows = signal<any[]>([]);
  ngOnInit() { void this.load(); }
  paging = new Paging();
  async load() { try { this.rows.set(this.paging.take(await this.api.get('/sales/exceptions', this.paging.params(), { quiet: true }))); } catch { this.rows.set([]); } }
  async decide(e: any, approve: boolean) {
    const reason = await this.ui.prompt(approve ? 'اعتماد الاستثناء' : 'رفض الاستثناء', '', 'السبب', approve ? 'اعتماد' : 'رفض', { required: !approve });
    if (reason === null) return;
    try { await this.api.post(`/sales/exceptions/${e.id}/decide`, { approve, reason }); await this.load(); } catch { /* shown */ }
  }
}
