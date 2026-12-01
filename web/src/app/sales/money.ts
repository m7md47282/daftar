import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Api, openBinary, printBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { DOC, EntryPreview, PAGE_STYLES, SalesCatalog, fmt, journal, label } from './common';
import { OpenInvoicePicker, PartyPicker } from '../docs/pickers';

// Sales money (handoff file 03 FIN07–FIN13): one receipt handler for the voucher and the journal (several invoices,
// several methods, a representative's custody), advances and their slices, rights to refund, allocations, refunds,
// receipt reversals, the customer statement and aging, impairment, write-off and recovery.

const METHODS: [string, string][] = [['cash', 'نقد'], ['transfer', 'تحويل بنكي'], ['card', 'بطاقة'], ['mada', 'مدى'], ['rep', 'عهدة مندوب']];
async function run(api: Api, url: string, body: any, dry: boolean) {
  return dry ? api.post(`${url}?dry_run=1`, body, { quiet: true }) : api.postOperation(url, body, { quiet: true });
}

@Component({
  selector: 'party-pick',
  styles: [PAGE_STYLES],
  template: `<div class="f"><label>العميل</label><select class="inp" (change)="pick(+v($event) || null)"><option value="">اختر العميل</option>
    @for (c of cat.customers(); track c.id) { <option [value]="c.id" [selected]="c.id === value()">{{ c.name }}{{ c.stopped ? ' (موقوف)' : '' }}</option> }</select></div>`,
})
export class PartyPick {
  value = input<number | null>(null);
  changed = input<(id: number | null) => void>(() => {});
  cat = inject(SalesCatalog);
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  pick(id: number | null) { this.changed()(id); }
}

// ================================================================ receipt voucher

@Component({
  selector: 'sales-receipt-card',
  imports: [Icon, EntryPreview, PartyPicker, OpenInvoicePicker],
  styles: [PAGE_STYLES + `
    .auto { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg-soft, #f7f8fa); }
    .auto label { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; cursor: pointer; }
    tr.full td { background: color-mix(in srgb, var(--ok-soft) 55%, transparent); }
    tr.part td { background: var(--tone-warn-bg); }
    .chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
    .over { color: var(--tone-warn-fg); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / سندات العملاء / {{ editOf() ? 'تعديل سند القبض ' + editOf().number : 'سند قبض جديد' }}</div>
    <div class="head"><h1>{{ editOf() ? 'تعديل سند القبض ' + editOf().number : 'سند قبض' }}</h1></div>
    @if (editOf(); as e) { <div class="banner info" role="status"><icon name="pencil" />عند الاعتماد يُحذف السند {{ e.number }} (بقيد عكسي) ويُعتمد هذا مكانه في خطوة واحدة. التخصيص السابق أُعيد للفواتير لتعدله.</div> }
    <div class="muted">سند واحد يسدد عدة فواتير للعميل نفسه. اكتب المبلغ المقبوض ويوزعه النظام على الأقدم أولًا، أو عدّل التخصيص يدويًا.</div>
    <div class="fields">
      <div class="f"><label>العميل</label><party-picker kind="customer" [value]="partyObj()" (valueChange)="pickParty($event?.id ?? null)" /></div>
      <div class="f"><label>أو اختر فاتورة</label><open-invoice-picker (picked)="pickInvoice($event)" /></div>
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event))" /></div>
      <div class="f"><label>الفرع</label><select class="inp" (change)="branchId.set(+v($event) || null)">@for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branchId()">{{ b.name }}</option> }</select></div>
      <div class="f"><label>المندوب المستلم</label><select class="inp" (change)="repId.set(+v($event) || null)"><option value="">بدون</option>@for (r of cat.reps(); track r.id) { <option [value]="r.id">{{ r.name }}{{ r.custody_account_id ? '' : ' (بلا وعاء عهدة)' }}</option> }</select></div>
      <div class="f"><label>الزيادة غير المخصصة</label><select class="inp" (change)="unallocated.set(v($event))"><option value="">ترفض</option><option value="advance">تحفظ مقدمًا على العميل</option></select></div>
    </div>
    @if (invoices().length) {
      <div class="auto"><label><input type="checkbox" [checked]="autoOldest()" (change)="setAuto($any($event.target).checked)" />توزيع تلقائي حسب الأقدمية</label>
        <span class="hint">{{ autoOldest() ? 'يُسدد الأقدم استحقاقًا أولًا، والباقي على التالي.' : 'التخصيص يدوي — فعّل الخيار لإعادة التوزيع على الأقدم.' }}</span>
        <span class="spacer"></span><span>المقبوض <b class="ltr">{{ fmt(received()) }}</b> · المخصص <b class="ltr">{{ fmt(allocated()) }}</b> · مستحق العميل <b class="ltr">{{ fmt(owed()) }}</b></span>
        @if (received() - allocated() > 0.004) { <span class="over">زيادة {{ fmt(received() - allocated()) }} {{ unallocated() === 'advance' ? 'تحفظ مقدمًا' : '— اختر حفظها مقدمًا أو خفّض المبلغ' }}</span> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الفاتورة</th><th>التاريخ</th><th>الاستحقاق</th><th>العملة</th><th class="n">المتبقي</th><th class="n">المخصص الآن</th><th class="n">الباقي بعده</th><th>النتيجة</th></tr></thead>
        <tbody>@for (i of invoices(); track i.document_id) { <tr [class.full]="settle(i) === 'full'" [class.part]="settle(i) === 'part'"><td>{{ docLabel(i.kind) }} {{ i.number }}</td><td class="ltr">{{ i.date }}</td><td class="ltr">{{ i.due_date ?? '—' }}</td><td>{{ i.currency }}</td>
          <td class="n">@if (i.currency !== 'SAR') { {{ fmt(i.remaining_original) }} {{ i.currency }} <span class="muted">(دفتري {{ fmt(i.remaining) }} SAR)</span> } @else { {{ fmt(i.remaining) }} }</td>
          <td>@if (i.currency !== 'SAR') { <button class="btn sm" [disabled]="!!foreign()" (click)="pickForeign(i)">قبض بعملتها</button> }
            @else { <input class="inp n" [disabled]="!!foreign()" [value]="alloc()[i.document_id] ?? ''" (input)="setAlloc(i.document_id, v($event))" /> }</td>
          <td class="n">@if (i.currency === 'SAR') { {{ fmt(+i.remaining - +(alloc()[i.document_id] || 0)) }} }</td>
          <td>@switch (settle(i)) { @case ('full') { <span class="chip ok">تُسدد بالكامل</span> } @case ('part') { <span class="chip warn">جزئيًا</span> } @default { <span class="muted">—</span> } }</td></tr> }</tbody></table></div>
      @if (foreign(); as fx) {
        <div class="box"><h3>قبض فاتورة {{ fx.number }} بعملة {{ fx.currency }}</h3>
          <div class="hint">المتبقي {{ fmt(fx.remaining_original) }} {{ fx.currency }} بقيمة دفترية {{ fmt(fx.remaining) }} SAR. يُخفَّض الأصل بعملته وبنصيبه من القيمة الدفترية، والفرق بين ما وصل البنك بالريال والقيمة الدفترية ربح أو خسارة عملة؛ لا يعاد الإيراد ولا الضريبة.</div>
          <div class="fields"><div class="f"><label>المسدد بـ {{ fx.currency }}</label><input class="inp ltr" [value]="fxAmount()" (input)="fxAmount.set(v($event)); previewed.set(false)" /></div>
            <div class="f"><label>سعر التسوية</label><input class="inp ltr" placeholder="ريال لكل وحدة" [value]="fxRate()" (input)="setFxRate(v($event))" /></div>
            <div class="f"><label>&nbsp;</label><button class="btn sm" (click)="foreign.set(null); previewed.set(false)">إلغاء قبض العملة</button></div></div>
          <div class="hint">المبلغ الواصل بالريال يُدخل في وسيلة القبض أدناه ({{ fmt(received()) }} SAR).</div></div>
      }

    } @else if (partyId()) { <div class="state">لا فواتير مفتوحة بالريال لهذا العميل.</div> }
    <div class="sub">وسائل القبض</div>
    @for (p of parts(); track $index; let i = $index) {
      <div class="fields"><div class="f"><label>الوسيلة</label><select class="inp" (change)="setPart(i, 'method', v($event))">@for (m of methods; track m[0]) { <option [value]="m[0]" [selected]="m[0] === p.method">{{ m[1] }}</option> }</select></div>
        <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="p.amount" (input)="setPart(i, 'amount', v($event))" /></div>
        @if (p.method === 'cash' || p.method === 'transfer') { <div class="f"><label>الحساب</label><select class="inp" (change)="setPart(i, 'account_id', +v($event) || null)"><option value="">صندوق الفرع</option>
          @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === p.account_id">{{ a.code }} {{ a.name }}</option> }</select></div> }
        <div class="f"><label>المرجع</label><input class="inp ltr" [value]="p.ref" (input)="setPart(i, 'ref', v($event))" /></div>
        <div class="f"><label>مرجع فرعي</label><input class="inp ltr" placeholder="لدفعة ثانية بالمرجع نفسه" [value]="p.ref_part ?? ''" (input)="setPart(i, 'ref_part', v($event))" /></div>
        <button class="btn sm" (click)="parts.set(parts().filter((_, j) => j !== i))">حذف وسيلة القبض</button></div>
    }
    <button class="btn sm" (click)="parts.set([...parts(), { method: 'transfer', amount: '', account_id: null, ref: '' }])"><icon name="plus" />إضافة وسيلة قبض</button>
    <entry-preview [rows]="preview()" [shown]="previewed()" />
    @if (done(); as d) { <div class="banner info">@if (d.replayed) { هذه الدفعة مسجلة سابقًا في سند القبض {{ d.number }}؛ لم يُنشأ قيد جديد. } @else { اعتُمد سند القبض {{ d.number }} } @if (d.entry_number) { — القيد {{ d.entry_number }} }</div> }
    @if (error()) { <div class="banner bad">{{ error() }}@if (previous()?.entry_number) { — <a class="link" (click)="tabs.go(journal(previous().entry_number))">فتح السند السابق (القيد {{ previous().entry_number }})</a> }</div> }
  </div>
  <div class="actions"><button class="btn primary" [disabled]="busy() || !received()" (click)="go(false)"><icon name="check" />اعتماد سند القبض</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesReceiptCard implements OnInit {
  tabId = input.required<number>();
  party = input<number | null>(null);
  invoiceId = input<number | null>(null);
  editId = input<number | null>(null);
  editOf = signal<any>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; methods = METHODS; journal = journal;
  partyId = signal<number | null>(null); branchId = signal<number | null>(null); repId = signal<number | null>(null); date = signal(today()); unallocated = signal('');
  invoices = signal<any[]>([]); alloc = signal<Record<number, string>>({}); parts = signal<any[]>([{ method: 'transfer', amount: '', account_id: null, ref: '' }]);
  preview = signal<any[]>([]); previewed = signal(false); done = signal<any>(null); error = signal(''); busy = signal(false);
  allocated = computed(() => Object.values(this.alloc()).reduce((s, x) => s + (Number(x) || 0), 0));
  received = computed(() => this.parts().reduce((s, p) => s + (Number(p.amount) || 0), 0));
  private request = requestId();
  pickParty = (id: number | null) => { this.partyId.set(id); this.alloc.set({}); this.foreign.set(null); void this.loadInvoices(); };
  // a receipt on a foreign-currency invoice: one invoice, its amount in its currency, the SAR the bank received (A11)
  foreign = signal<any>(null); fxAmount = signal(''); fxRate = signal('');
  pickForeign(i: any) { this.foreign.set(i); this.alloc.set({}); this.fxAmount.set(i.remaining_original); this.fxRate.set(''); this.previewed.set(false); }
  setFxRate(r: string) {
    this.fxRate.set(r); this.previewed.set(false);
    const sar = Number(this.fxAmount()) * Number(r);
    if (r && isFinite(sar) && sar > 0) this.parts.update((ps) => ps.map((p, j) => (j === 0 ? { ...p, amount: sar.toFixed(2) } : p)));
  }
  docLabel(k: string) { return label(DOC, k); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  // a hand edit of one invoice's share switches the automatic split off
  setAlloc(id: number, val: string) { this.autoOldest.set(false); this.alloc.update((a) => ({ ...a, [id]: val })); this.previewed.set(false); }
  autoOldest = signal(true);
  setAuto(on: boolean) { this.autoOldest.set(on); if (on) this.oldest(); }
  owed = computed(() => this.invoices().filter((i) => i.currency === 'SAR').reduce((s, i) => s + Number(i.remaining), 0));
  partyObj = computed(() => { const id = this.partyId(); const c = id ? this.cat.customer(id) : null; return id ? { id, name: c?.name ?? this.partyName() } : null; });
  partyName = signal('');
  settle(i: any) { const a = Number(this.alloc()[i.document_id] || 0); return a <= 0 ? null : a >= Number(i.remaining) - 0.004 ? 'full' : 'part'; }
  // the split follows the amount received while it is automatic: the oldest due invoice first, then the next
  private autoSplit = effect(() => { this.received(); this.invoices(); if (this.autoOldest() && !this.foreign()) untracked(() => this.oldest()); });
  // an invoice picked from the list: its customer, and its remaining as the amount when none is typed yet
  async pickInvoice(i: any) {
    this.partyName.set(i.party_name);
    if (this.partyId() !== i.party_id) { this.partyId.set(i.party_id); this.alloc.set({}); this.foreign.set(null); await this.loadInvoices(); }
    const row = this.invoices().find((x) => x.document_id === i.document_id) ?? i;
    if (row.currency && row.currency !== 'SAR') { this.pickForeign(row); return; }
    if (!this.received()) this.parts.update((ps) => ps.map((p, j) => (j === 0 ? { ...p, amount: row.remaining } : p)));
    this.autoOldest.set(false);
    this.alloc.set({ [row.document_id]: String(Math.min(Number(row.remaining), this.received() || Number(row.remaining)).toFixed(2)) });
    this.previewed.set(false);
  }
  setPart(i: number, k: string, val: any) { this.parts.update((ps) => ps.map((p, j) => (j === i ? { ...p, [k]: val } : p))); this.previewed.set(false); }
  async ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.loadInvoices(), stale: () => void this.loadInvoices() });
    await this.cat.load().catch(() => null);
    this.branchId.set(this.cat.defaultBranch());
    if (this.party()) { this.partyId.set(this.party()); await this.loadInvoices(); }
    if (this.editId()) await this.loadEdit();
  }
  // editing: the voucher as saved, with what it paid added back to each invoice so the user re-splits from the start
  async loadEdit() {
    try {
      const r = await this.api.get(`/sales/receipts/${this.editId()}`, {}, { quiet: true });
      if (r.receipt.voided) { this.error.set('السند محذوف؛ لا يعدل'); return; }
      this.editOf.set(r.receipt); this.partyName.set(r.receipt.party_name);
      this.partyId.set(r.receipt.party_id); this.date.set(r.receipt.date); this.branchId.set(r.receipt.branch_id);
      if (+r.receipt.advance) this.unallocated.set('advance');
      await this.loadInvoices();
      this.parts.set(r.parts.filter((p: any) => p.status === 'confirmed').map((p: any) => ({ method: p.method, amount: p.amount, account_id: p.account_id, ref: p.ref ?? '' })));
      this.autoOldest.set(false);
      this.alloc.set(Object.fromEntries(r.allocations.map((a: any) => [a.invoice_id, a.amount])));
    } catch (e) { this.error.set(`تعذر قراءة السند: ${(e as Error).message}`); }
  }
  async loadInvoices() {
    if (!this.partyId()) { this.invoices.set([]); return; }
    try {
      const s = await this.api.get(`/sales/customers/${this.partyId()}/sources`, {}, { quiet: true });
      // while editing, what the old voucher paid counts as still owed (it is undone when the edit is approved)
      const e = this.editId() && this.editOf() ? (await this.api.get(`/sales/receipts/${this.editId()}`, {}, { quiet: true })).allocations as any[] : [];
      const list = (s.invoices as any[]).map((i) => { const a = e.find((x) => x.invoice_id === i.document_id); return a ? { ...i, remaining: (+i.remaining + +a.amount).toFixed(2) } : i; });
      for (const a of e) if (!list.some((i) => i.document_id === a.invoice_id))
        list.push({ document_id: a.invoice_id, number: a.number, kind: 'invoice', date: a.date, due_date: a.due_date, currency: 'SAR', remaining: (+(a.remaining ?? 0) + +a.amount).toFixed(2) });
      list.sort((x, y) => String(x.due_date ?? '9999').localeCompare(String(y.due_date ?? '9999')) || String(x.date).localeCompare(String(y.date)));
      this.invoices.set(list);
      // opened from an invoice («تسجيل سداد»): that invoice is paid first and its share follows the amount typed; once only
      const one = this.preselectUsed ? null : s.invoices.find((i: any) => i.document_id === this.invoiceId());
      if (one) this.preselectUsed = true;
      if (one && one.currency !== 'SAR') this.pickForeign(one);
      else if (one) { this.first.set(one.document_id); this.autoOldest.set(true); this.parts.set([{ method: 'transfer', amount: one.remaining, account_id: null, ref: '' }]); this.oldest(); }
    } catch (e) { this.error.set(`تعذر جلب الفواتير المفتوحة: ${(e as Error).message}`); }
  }
  private preselectUsed = false;
  first = signal<number | null>(null);
  oldest() {
    let left = this.received();
    const a: Record<number, string> = {};
    const f = this.first();
    const order = f ? [...this.invoices().filter((i) => i.document_id === f), ...this.invoices().filter((i) => i.document_id !== f)] : this.invoices();
    for (const i of order) { if (left <= 0 || i.currency !== 'SAR') continue; const x = Math.min(left, Number(i.remaining)); a[i.document_id] = x.toFixed(2); left = +(left - x).toFixed(2); }
    this.alloc.set(a);
  }
  // any change of the receipt's inputs makes the last preview stale; approving needs a fresh one (B05)
  private stale = effect(() => {
    this.date(); this.branchId(); this.partyId(); this.repId(); this.unallocated(); this.alloc(); this.parts(); this.foreign(); this.fxAmount();
    untracked(() => this.previewed.set(false));
  });
  previous = signal<any>(null);
  async go(dry: boolean) {
    this.busy.set(true); this.error.set(''); this.previous.set(null);
    const fx = this.foreign();
    const body = { date: this.date(), branch_id: this.branchId(), party_id: this.partyId(), rep_id: this.repId() ?? undefined, unallocated: this.unallocated() || undefined, request_id: this.request,
      sale_id: fx ? fx.document_id : undefined, currency_amount: fx ? this.fxAmount() : undefined,
      allocations: fx ? undefined : Object.entries(this.alloc()).filter(([, x]) => x && Number(x) > 0).map(([sale_id, amount]) => ({ sale_id: Number(sale_id), amount })),
      parts: this.parts().filter((p) => p.amount).map((p) => ({ ...p, account_id: p.method === 'cash' || p.method === 'transfer' ? p.account_id ?? this.cat.cashOf(this.branchId()) : undefined })) };
    try {
      const r = await run(this.api, this.editOf() ? `/sales/receipts/${this.editOf().id}/replace` : '/sales/collect', this.editOf() ? { ...body, edit_reason: 'تعديل من قائمة السندات' } : body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      if (this.editOf()) { this.ui.toast(`عُدّل السند: حُذف ${this.editOf().number} واعتُمد ${r.number} مكانه`, 'ok'); this.editOf.set(null); }
      this.done.set(r); this.ui.toast(r.replayed ? `الدفعة مسجلة سابقًا في سند القبض ${r.number}` : `اعتُمد سند القبض ${r.number}`, 'ok'); this.previewed.set(false); this.request = requestId(); this.foreign.set(null);
      // a fresh form for the next receipt: nothing typed is carried over (no second payment of the same invoice by accident)
      this.first.set(null); this.alloc.set({}); this.parts.set([{ method: 'transfer', amount: '', account_id: null, ref: '' }]); this.autoOldest.set(true);
      await this.loadInvoices();
    } catch (e) { this.error.set((e as Error).message); this.previous.set((e as any).details?.previous ?? null); this.previewed.set(false); } finally { this.busy.set(false); }
  }
}

@Component({
  selector: 'sales-receipts',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES + `
    .alloc { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; }
    .alloc a.pill, .alloc span.pill { display: inline-flex; align-items: baseline; gap: 6px; padding: 2px 9px; border-radius: 99px; background: var(--ro); font-size: 12.5px; white-space: nowrap; cursor: pointer; color: inherit; text-decoration: none; }
    .alloc a.pill:hover { background: var(--accent-soft); }
    .alloc .pill b { font-weight: 600; direction: ltr; unicode-bidi: isolate; }
    .alloc .pill.adv { background: var(--tone-warn-bg); color: var(--tone-warn-fg); cursor: default; }
    th.act, td.act { width: 1%; white-space: nowrap; text-align: center; }
    tr.void td:not(.act) { color: var(--ink-3); }
    tr.void td.amt { text-decoration: line-through; }
    .chip.muted { background: var(--ro); color: var(--ink-3); }
    .row-menu-back { position: fixed; inset: 0; z-index: 40; }
    .row-menu { position: fixed; z-index: 41; min-width: 210px; background: var(--bg, #fff); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 12px 32px rgba(15,23,42,.16); padding: 6px; display: flex; flex-direction: column; }
    .row-menu button { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; border: 0; background: none; font: inherit; text-align: start; padding: 8px 10px; border-radius: 7px; cursor: pointer; color: var(--ink); }
    .row-menu button:hover:not(:disabled) { background: var(--accent-soft); }
    .row-menu button.danger { color: var(--danger); } .row-menu button.danger:hover:not(:disabled) { background: var(--danger-soft); }
    .row-menu button:disabled { color: var(--ink-3); cursor: not-allowed; }
    .row-menu button small { flex-basis: 100%; padding-inline-start: 25px; font-size: 11.5px; color: var(--ink-3); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / سندات العملاء</div>
    <div class="head"><h1>سندات العملاء</h1><span style="flex:1"></span><button class="btn primary" (click)="tabs.go('/sales/receipts/new')"><icon name="plus" />إنشاء سند قبض</button>
      <button class="btn" (click)="tabs.go('/sales/receipt')">السندات السابقة</button>
      @if (rows().length) { <button class="btn" (click)="exportAll()"><icon name="download" />تصدير Excel</button> }</div>
    @if (error()) { <div class="banner bad">تعذر التحميل: {{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
    <div class="grid-wrap"><table class="grid"><thead><tr><th>السند</th><th>التاريخ</th><th>العميل</th><th>الحالة</th><th>سدد الفواتير</th><th>الوسائل</th><th class="n">المقبوض</th><th>القيد</th><th class="act">إجراءات</th></tr></thead>
      <tbody>@for (r of rows(); track r.id) { <tr [class.void]="r.voided"><td><a class="link" (click)="view(r)">{{ r.number }}</a></td><td class="ltr">{{ r.date }}</td><td>{{ r.party_name }}</td>
        <td>@if (r.voided) { <span class="chip muted"><icon name="ban" />محذوف</span> } @else { <span class="chip ok"><icon name="circle-check" />معتمد</span> }</td>
        <td><div class="alloc">@for (a of r.allocations; track a.id) { <a class="pill" [title]="'فتح الفاتورة ' + (a.invoice_number ?? '')" (click)="tabs.go('/sales/invoices/' + a.id)">فاتورة {{ a.invoice_number ?? a.id }} <b>{{ fmt(a.amount) }}</b></a> }
          @if (+r.advance) { <span class="pill adv">مقدم <b>{{ fmt(r.advance) }}</b></span> }
          @if (!r.allocations.length && !+r.advance) { <span class="muted">—</span> }</div></td>
        <td><div class="alloc">@for (p of r.parts; track p.id) { <span class="pill">{{ m(p.method) }} <b>{{ fmt(p.amount) }}</b>{{ p.status !== 'confirmed' ? ' (' + p.status + ')' : '' }}</span> }</div></td>
        <td class="n amt">{{ fmt(r.total) }}</td><td>@if (r.entry_number) { <a class="link" (click)="tabs.go(journal(r.entry_number))">{{ r.entry_number }}</a> }</td>
        <td class="act"><button class="btn sm" title="إجراءات السند" aria-label="إجراءات" aria-haspopup="menu" (click)="openMenu($event, r)"><icon name="more-horizontal" /></button></td></tr>
      } @empty { <tr><td colspan="9" class="muted">لا سندات.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="load()" />
    @if (menuRow(); as r) {
      <div class="row-menu-back" (click)="menuRow.set(null)"></div>
      <div class="row-menu" role="menu" [style.top.px]="menuAt().top" [style.left.px]="menuAt().left">
        <button role="menuitem" (click)="act(view, r)"><icon name="eye" />عرض</button>
        <button role="menuitem" [disabled]="!!cantChange(r)" (click)="act(edit, r)"><icon name="pencil" />تعديل@if (cantChange(r); as why) { <small>{{ why }}</small> }</button>
        <button role="menuitem" (click)="act(pdf, r)"><icon name="file-text" />عرض PDF</button>
        <button role="menuitem" (click)="act(print, r)"><icon name="printer" />طباعة</button>
        <button role="menuitem" (click)="act(exportOne, r)"><icon name="file-spreadsheet" />تصدير Excel</button>
        @for (p of cardParts(r); track p.id) { <button role="menuitem" (click)="act(settleFirst, r)"><icon name="receipt" />تسوية مزود البطاقة</button> }
        <button role="menuitem" class="danger" [disabled]="!!cantChange(r)" (click)="act(remove, r)"><icon name="trash" />حذف السند (تراجع)@if (cantChange(r); as why) { <small>{{ why }}</small> }</button>
      </div>
    }
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesReceipts implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; journal = journal; rows = signal<any[]>([]); error = signal('');
  menuRow = signal<any>(null); menuAt = signal({ top: 0, left: 0 });
  m(k: string) { return METHODS.find((x) => x[0] === k)?.[1] ?? k; }
  async ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); await this.cat.load().catch(() => null); await this.load(); }
  paging = new Paging();
  async load() { try { this.rows.set(this.paging.take(await this.api.get('/sales/receipts', this.paging.params(), { quiet: true }))); this.error.set(''); } catch (e) { this.error.set((e as Error).message); } }
  openMenu(e: MouseEvent, r: any) {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const h = 330;
    this.menuAt.set({ top: b.bottom + 4 + h > window.innerHeight ? Math.max(8, b.top - h - 4) : b.bottom + 4, left: Math.max(8, Math.min(b.left, window.innerWidth - 230)) });
    this.menuRow.set(this.menuRow() === r ? null : r);
  }
  async act(fn: (r: any) => unknown, r: any) { this.menuRow.set(null); try { await fn.call(this, r); } catch (e) { this.ui.toast((e as Error).message, 'bad'); } }
  // why the voucher cannot be changed now (the server checks the same)
  cantChange(r: any) {
    if (r.kind !== 'collection') return 'سند تأكيد؛ يُعدل من سنده الأصلي';
    if (r.voided) return 'السند محذوف';
    if (r.parts.some((p: any) => +p.reversed > 0)) return 'عليه رد تحصيل سابق';
    if (r.parts.some((p: any) => +p.settled > 0)) return 'سُوّي جزء البطاقة مع المزود';
    return null;
  }
  cardParts(r: any) { return r.voided ? [] : r.parts.filter((p: any) => (p.method === 'card' || p.method === 'mada') && p.status === 'confirmed' && +p.settled < +p.amount).slice(0, 1); }
  view(r: any) { this.tabs.go('/sales/receipts/' + r.id); }
  edit(r: any) { this.tabs.go('/sales/receipts/new?edit=' + r.id); }
  pdf(r: any) { return openBinary(this.api, `/sales/receipts/${r.id}/pdf`); }
  print(r: any) { return printBinary(this.api, `/sales/receipts/${r.id}/pdf`); }
  async remove(r: any) {
    const reason = await this.ui.prompt(`حذف سند القبض ${r.number}`, 'يُعكس قيد السند، وتعود الفواتير التي سددها مفتوحة بما سدده، ويُلغى المقدم الناتج عنه. يبقى السند في القائمة بحالة «محذوف».',
      'سبب الحذف', 'حذف السند', { danger: true, required: true });
    if (!reason) return;
    const out = await this.api.post(`/sales/receipts/${r.id}/void`, { reason }, { quiet: true });
    this.ui.toast(`حُذف سند القبض ${r.number}${out.entry_number ? ' — القيد العكسي ' + out.entry_number : ''}`, 'ok');
    await this.load();
  }
  private csv(rows: unknown[][], name: string) {
    const q = (v: unknown) => { const t = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(t) && !/^-?\d/.test(t) ? "'" + t : t).replace(/"/g, '""')}"`; };
    const blob = new Blob(['\ufeff' + rows.map((x) => x.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  }
  exportOne(r: any) {
    this.csv([['سند قبض', r.number], ['التاريخ', r.date], ['العميل', r.party_name], ['الحالة', r.voided ? 'محذوف' : 'معتمد'], [],
      ['الفاتورة', 'المبلغ المسدد'], ...r.allocations.map((a: any) => [a.invoice_number ?? a.id, a.amount]), ...(+r.advance ? [['دفعة مقدمة', r.advance]] : []), [],
      ['الوسيلة', 'المبلغ', 'المرجع'], ...r.parts.map((p: any) => [this.m(p.method), p.amount, p.ref ?? '']), [], ['المقبوض', r.total]], `سند-قبض-${r.number}.csv`);
  }
  // the export carries every voucher, not only the page on screen
  async exportAll() {
    const all: any[] = await this.api.get('/sales/receipts', {}, { quiet: true }).catch((e) => { this.ui.toast((e as Error).message, 'bad'); return null; });
    if (!all) return;
    this.csv([['السند', 'التاريخ', 'العميل', 'الحالة', 'سدد الفواتير', 'مقدم', 'الوسائل', 'المقبوض', 'القيد'],
      ...all.map((r) => [r.number, r.date, r.party_name, r.voided ? 'محذوف' : 'معتمد', r.allocations.map((a: any) => `فاتورة ${a.invoice_number ?? a.id}: ${a.amount}`).join(' | '),
        r.advance, r.parts.map((p: any) => `${this.m(p.method)} ${p.amount}`).join(' | '), r.total, r.entry_number ?? ''])], 'سندات-العملاء.csv');
  }
  async settleFirst(r: any) { const p = this.cardParts(r)[0]; if (p) await this.settle(r, p); }
  async settle(r: any, p: any) {
    const gross = await this.ui.prompt('تسوية مزود البطاقة', `إجمالي التسوية من كشف المزود (حتى ${+p.amount - +p.settled}).`, 'الإجمالي', 'متابعة', { required: true, value: String(+p.amount - +p.settled) });
    if (!gross) return;
    const fee = await this.ui.prompt('الرسوم', 'رسوم المزود المستندية؛ لا تقلل إيراد العميل أو ضريبته.', 'الرسوم', 'متابعة', { value: '0' });
    if (fee === null) return;
    const bank = this.cat.payment().find((a) => a.code === '111201')?.id ?? this.cat.payment()[0]?.id;
    try { await this.api.post('/sales/settle', { date: today(), branch_id: this.cat.defaultBranch(), payment_id: p.id, gross, fee: fee || '0', bank_account_id: bank, request_id: requestId() }); await this.load(); } catch { /* shown */ }
  }
}

// ================================================================ advances

// A refund to the customer from an advance or a credit right (fix ledger A05): the source, its available amount, the
// account and method the money leaves by (chosen, never a hidden cash box), the reference and reason; a preview of
// the entry first, and any change of the inputs makes that preview stale until it is run again.
@Component({
  selector: 'refund-panel',
  imports: [EntryPreview],
  styles: [PAGE_STYLES],
  template: `
  <div class="box" style="margin-top:8px"><h3>رد المبلغ للعميل</h3>
    <div class="hint">المصدر: {{ source().kind === 'advance' ? 'مقدم' : 'حق واجب الرد' }} {{ source().number }} — {{ source().party_name ?? '' }} · المتاح <b class="ltr">{{ fmt(source().available) }}</b> SAR
      @if (source().kind === 'advance' && +source().vat > 0) { · يستهلك صافي المقدم وضريبته بنسبة شرائحه، ويُصدر مستند تصحيح ضريبي داخلي مرتبط بالمقدم عند الاعتماد. }</div>
    <div class="fields">
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="f().date" (change)="set('date', v($event))" /></div>
      <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="f().amount" (input)="set('amount', v($event))" /></div>
      <div class="f"><label>وسيلة الدفع</label><select class="inp" (change)="set('method', v($event))">
        <option value="transfer" [selected]="f().method === 'transfer'">تحويل بنكي</option><option value="cash" [selected]="f().method === 'cash'">نقد</option><option value="cheque" [selected]="f().method === 'cheque'">شيك</option></select></div>
      <div class="f"><label>الحساب</label><select class="inp" (change)="set('account', v($event))"><option value="">اختر البنك أو الصندوق</option>
        @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="+f().account === a.id">{{ a.code }} {{ a.name }}</option> }</select></div>
      <div class="f"><label>المرجع</label><input class="inp ltr" [value]="f().ref" (input)="set('ref', v($event))" /></div>
      <div class="f"><label>السبب</label><input class="inp" [value]="f().reason" (input)="set('reason', v($event))" /></div>
    </div>
    @if (shownFp() && shownFp() !== fp()) { <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات. أعد المعاينة.</div> }
    @else { <entry-preview [rows]="preview()" [shown]="!!shownFp()" /> }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
    @if (done(); as d) { <div class="banner info">اعتُمد رد المبلغ {{ d.number }} — {{ fmt(d.amount) }}@if (d.tax_document) { · مستند التصحيح الضريبي {{ d.tax_document.icv }} ({{ d.tax_document.status === 'internal' ? 'داخلي — لم يُرسل للهيئة' : d.tax_document.status }}) }
      @if (d.entry_number) { — <a class="link" (click)="tabs.go(journal(d.entry_number))">عرض القيد {{ d.entry_number }}</a> }</div> }
    <div class="row-actions"><button class="btn" [disabled]="busy()" (click)="go(true)">معاينة رد المبلغ</button>
      <button class="btn primary" [disabled]="busy() || shownFp() !== fp()" (click)="go(false)">اعتماد رد المبلغ</button>
      <button class="btn" (click)="closed()()">إغلاق</button></div>
  </div>`,
})
export class RefundPanel {
  source = input.required<any>();
  closed = input.required<() => void>();
  posted = input<() => void>(() => {});
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; journal = journal;
  f = signal({ date: today(), amount: '', method: 'transfer', account: '', ref: '', reason: '' });
  preview = signal<any[]>([]); shownFp = signal(''); error = signal(''); busy = signal(false); done = signal<any>(null);
  private request = requestId();
  // the panel follows its source: when the parent re-reads it after a refund (or a different right is picked), the
  // amount starts from the new available and any earlier preview is dropped (final fix file §7)
  private follow = effect(() => {
    const src = this.source();
    untracked(() => { this.f.update((x) => ({ ...x, amount: src.available })); this.shownFp.set(''); this.preview.set([]); });
  });
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, value: string) { this.f.update((x) => ({ ...x, [k]: value })); }
  private body() {
    const f = this.f(), s = this.source();
    return { date: f.date, source: s.kind === 'advance' ? 'advance' : 'credit', document_id: s.document_id ?? s.id, amount: f.amount.trim(), method: f.method,
      cash_account_id: f.account ? +f.account : undefined, ref: f.ref.trim() || undefined, reason: f.reason.trim() };
  }
  fp() { return JSON.stringify(this.body()); }
  async go(dry: boolean) {
    this.error.set(''); this.busy.set(true);
    const fp = this.fp();
    try {
      const r = await run(this.api, '/sales/refunds', { ...this.body(), request_id: dry ? undefined : this.request }, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.shownFp.set(fp); return; }
      this.done.set(r); this.shownFp.set(''); this.preview.set([]); this.request = requestId();
      this.f.update((x) => ({ ...x, amount: '', ref: '', reason: '' }));
      this.ui.toast(`اعتُمد رد المبلغ ${r.number ?? ''}`, 'ok');
      this.posted()();
    } catch (e) { this.error.set((e as Error).message); if (dry) this.shownFp.set(''); } finally { this.busy.set(false); }
  }
}

@Component({
  selector: 'sales-advances',
  imports: [Icon, EntryPreview, PartyPick, RefundPanel, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / فواتير الدفعات المقدمة</div>
    <div class="head"><h1>الدفعات المقدمة</h1></div>
    <div class="muted">قبض المقدم: نقدية = صافي المقدم + ضريبته؛ لا إيراد ولا ذمة مفتوحة. التطبيق على الفاتورة النهائية يستهلك شرائح المقدم الأصلية.</div>
    <div class="fields">
      <party-pick [value]="partyId()" [changed]="pickParty" />
      <div class="f"><label>الإجمالي المقبوض</label><input class="inp ltr" [value]="gross()" (input)="gross.set(v($event)); previewed.set(false)" /></div>
      <div class="f"><label>ضريبة المقدم</label><input class="inp ltr" [value]="vat()" (input)="vat.set(v($event)); previewed.set(false)" /></div>
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event)); previewed.set(false)" /></div>
      <div class="f"><label>الأمر أو العقد</label><select class="inp" (change)="orderId.set(+v($event) || null); previewed.set(false)"><option value="">بدون</option>
        @for (o of orders(); track o.id) { <option [value]="o.id" [selected]="o.id === orderId()">{{ o.reference }} — {{ fmt(o.total) }} {{ o.currency }}</option> }</select></div>
      <div class="f"><label>حساب القبض</label><select class="inp" (change)="cash.set(+v($event) || null); previewed.set(false)"><option value="">اختر البنك أو الصندوق</option>@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === cash()">{{ a.code }} {{ a.name }}</option> }</select></div>
      <div class="f"><label>وسيلة القبض</label><select class="inp" (change)="method.set(v($event))"><option value="transfer">تحويل بنكي</option><option value="cash">نقد</option><option value="cheque">شيك</option></select></div>
      <div class="f"><label>المرجع</label><input class="inp ltr" [value]="ref()" (input)="ref.set(v($event)); previewed.set(false)" /></div>
      <div class="f"><label>طلب الدفعة</label><select class="inp" (change)="requestDoc.set(+v($event) || null)"><option value="">بدون</option>
        @for (r of list()?.requests ?? []; track r.id) { @if (r.status === 'open') { <option [value]="r.id">{{ r.reference }} — {{ fmt(r.amount) }}</option> } }</select></div>
      <div class="f"><label>نوع الفاتورة</label><select class="inp" (change)="type.set(v($event))"><option value="standard">عادية</option><option value="simplified">مبسطة</option></select></div>
    </div>
    <entry-preview [rows]="preview()" [shown]="previewed()" />
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
    <div class="row-actions"><button class="btn" (click)="go(true)">معاينة قبض المقدم</button><button class="btn primary" [disabled]="!previewed()" (click)="go(false)">اعتماد قبض المقدم</button>
      <button class="btn" (click)="newRequest()">إنشاء طلب دفعة مقدمة</button></div>
    @if (list(); as l) {
      <div class="sub">المقدمات</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>التاريخ</th><th>العميل</th><th class="n">الإجمالي</th><th class="n">الصافي</th><th class="n">الضريبة</th><th class="n">المتاح</th><th>الحالة</th><th></th></tr></thead>
        <tbody>@for (a of advances(); track a.id) { <tr><td>{{ a.kind === 'advance' ? 'مقدم' : 'زيادة قبض' }} {{ a.number }}</td><td class="ltr">{{ a.date }}</td><td>{{ a.party_name }}</td>
          <td class="n">{{ fmt(a.gross) }}</td><td class="n">{{ fmt(a.net) }}</td><td class="n">{{ fmt(a.vat) }}</td><td class="n">{{ fmt(a.available) }}</td><td>{{ a.status === 'closed' ? 'مغلق' : a.status === 'partial' ? 'مخصص جزئيًا' : 'متاح' }}</td>
          <td>@if (+a.available > 0) { <div class="row-actions"><button class="btn sm" (click)="tabs.go('/sales-payment-allocation?advance=' + a.id)">تخصيص المقدم لفاتورة</button>
            <button class="btn sm" (click)="refund(a)">رد المبلغ للعميل</button></div> }</td></tr> } @empty { <tr><td colspan="9" class="muted">لا مقدمات.</td></tr> }</tbody></table></div>
      <pager [paging]="paging" (changed)="load()" />
      @if (refunding(); as rf) { <refund-panel [source]="rf" [closed]="stopRefund" [posted]="afterRefund" /> }
      <div class="sub">طلبات الدفعات (مطالبات غير ضريبية)</div>
      @for (r of l.requests; track r.id) { <div class="hint">{{ r.reference }} — {{ r.party_name }} — {{ fmt(r.amount) }} — {{ r.status === 'open' ? 'مفتوح' : r.status === 'received' ? 'مقبوض' : 'ملغى' }}</div> }
    }
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesAdvances implements OnInit {
  tabId = input.required<number>();
  party = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt;
  partyId = signal<number | null>(null); gross = signal(''); vat = signal('0'); cash = signal<number | null>(null); requestDoc = signal<number | null>(null); type = signal('standard');
  // the advance's header (B07): its date, its order or contract, the account it reached and its bank reference
  date = signal(today()); orderId = signal<number | null>(null); method = signal('transfer'); ref = signal(''); orders = signal<any[]>([]);
  list = signal<any>(null); preview = signal<any[]>([]); previewed = signal(false); error = signal('');
  private request = requestId();
  pickParty = (id: number | null) => { this.partyId.set(id); this.orderId.set(null); this.previewed.set(false); this.paging.reset(); void this.load(); };
  // the advances arrive a page at a time (`rows`); the payment requests under them stay whole
  paging = new Paging(); advances = signal<any[]>([]);
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); await this.cat.load().catch(() => null); this.partyId.set(this.party()); await this.load(); }
  async load() {
    try {
      const l = await this.api.get('/sales/advances', { party_id: this.partyId(), ...this.paging.params() }, { quiet: true });
      this.advances.set(this.paging.take(l, (x) => x?.advances ?? [])); this.list.set(l);
    } catch (e) { this.error.set((e as Error).message); }
    this.orders.set(this.partyId() ? await this.api.get('/sales/orders', { party_id: this.partyId(), status: 'approved' }, { quiet: true }).catch(() => []) : []);
  }
  async go(dry: boolean) {
    this.error.set('');
    const branch = this.cat.defaultBranch();
    if (!this.cash()) { this.error.set('اختر حساب البنك أو الصندوق الذي وصل إليه المقدم'); return; }
    const body = { date: this.date(), branch_id: branch, party_id: this.partyId(), gross: this.gross(), vat: this.vat() || '0', cash_account_id: this.cash(),
      order_id: this.orderId() ?? undefined, ref: this.ref().trim() || undefined, method: this.method(),
      request_doc_id: this.requestDoc() ?? undefined, invoice_type: this.type(), request_id: this.request };
    try {
      const r = await run(this.api, '/sales/advances/receive', body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`اعتُمد قبض المقدم ${r.number}`, 'ok'); this.previewed.set(false); this.request = requestId(); await this.load();
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); }
  }
  async newRequest() {
    if (!this.partyId()) { this.error.set('اختر العميل'); return; }
    const amount = await this.ui.prompt('طلب دفعة مقدمة', 'مطالبة تجارية غير ضريبية؛ لا بنك ولا ذمة ولا ضريبة.', 'المبلغ', 'إنشاء', { required: true });
    if (!amount) return;
    try { await this.api.post('/sales/advances/request', { party_id: this.partyId(), branch_id: this.cat.defaultBranch(), amount }); await this.load(); } catch { /* shown */ }
  }
  refunding = signal<any>(null);
  refund(a: any) { this.refunding.set({ ...a, kind: 'advance', document_id: a.id }); }
  stopRefund = () => this.refunding.set(null);
  afterRefund = async () => {
    await this.load();
    const fresh = this.list()?.advances?.find((x: any) => x.id === this.refunding()?.document_id);
    this.refunding.set(fresh && +fresh.available > 0 ? { ...fresh, kind: 'advance', document_id: fresh.id } : null);
  };
}

// ================================================================ allocation and refunds

@Component({
  selector: 'sales-allocation',
  imports: [Icon, EntryPreview, PartyPick, RefundPanel],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / تخصيص التحصيل والمقدمات</div>
    <div class="head"><h1>تخصيص المقدمات وحقوق العملاء</h1></div>
    <div class="muted">المقدم الخاضع يسوي ضريبته المحفوظة مع الفاتورة النهائية؛ تطبيق حق إشعار لا يعكس الضريبة مرة أخرى. لا نقدية جديدة من التخصيص.</div>
    <div class="fields"><party-pick [value]="partyId()" [changed]="pickParty" /></div>
    @if (data(); as d) {
      <div class="grid-wrap"><table class="grid"><thead><tr><th></th><th>المصدر</th><th>التاريخ</th><th class="n">الصافي</th><th class="n">الضريبة</th><th class="n">المتاح</th><th></th></tr></thead>
        <tbody>@for (s of d.sources; track s.id) { <tr><td><input type="radio" name="src" [checked]="src()?.id === s.id" (change)="src.set(s); suggestDate(); previewed.set(false)" /></td>
          <td>{{ s.kind === 'advance' ? 'مقدم' : 'حق واجب الرد' }} — {{ docLabel(s.doc_kind) }} {{ s.number }}</td><td class="ltr">{{ s.date }}</td><td class="n">{{ fmt(s.net) }}</td><td class="n">{{ fmt(s.vat) }}</td><td class="n">{{ fmt(s.available) }}</td>
          <td><button class="btn sm" (click)="refund(s)">رد المبلغ للعميل</button></td></tr> } @empty { <tr><td colspan="7" class="muted">لا مصادر متاحة.</td></tr> }</tbody></table></div>
      @if (refunding(); as rf) { <refund-panel [source]="rf" [closed]="stopRefund" [posted]="afterRefund" /> }
      <div class="grid-wrap"><table class="grid"><thead><tr><th></th><th>الفاتورة</th><th>التاريخ</th><th>الاستحقاق</th><th class="n">المتبقي</th></tr></thead>
        <tbody>@for (i of d.invoices; track i.document_id) { <tr><td><input type="radio" name="inv" [checked]="target() === i.document_id" (change)="target.set(i.document_id); suggestDate(); previewed.set(false)" /></td>
          <td>{{ docLabel(i.kind) }} {{ i.number }}</td><td class="ltr">{{ i.date }}</td><td class="ltr">{{ i.due_date ?? '—' }}</td><td class="n">{{ fmt(i.remaining) }}</td></tr> } @empty { <tr><td colspan="5" class="muted">لا فواتير مفتوحة.</td></tr> }</tbody></table></div>
      <div class="fields"><div class="f"><label>تاريخ التخصيص</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event)); previewed.set(false)" /></div>
        <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="amount()" (input)="amount.set(v($event)); previewed.set(false)" /></div></div>
      <div class="muted">تاريخ التخصيص لا يسبق تاريخ المصدر ولا تاريخ الفاتورة، وبه يُرحَّل القيد.</div>
    }
    <entry-preview [rows]="preview()" [shown]="previewed()" />
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions"><button class="btn" (click)="go(true)">معاينة التخصيص</button><button class="btn primary" [disabled]="!previewed()" (click)="go(false)">اعتماد التخصيص</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesAllocation implements OnInit {
  tabId = input.required<number>();
  party = input<number | null>(null);
  invoice = input<number | null>(null);
  advance = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt;
  partyId = signal<number | null>(null); data = signal<any>(null); src = signal<any>(null); target = signal<number | null>(null); amount = signal('');
  date = signal(today());
  preview = signal<any[]>([]); previewed = signal(false); error = signal('');
  // the allocation is dated no earlier than its source and its invoice; today when both are older
  suggestDate() {
    const inv = this.data()?.invoices?.find((i: any) => i.document_id === this.target());
    this.date.set([today(), this.src()?.date, inv?.date].filter(Boolean).sort().at(-1)!);
  }
  private request = requestId();
  pickParty = (id: number | null) => { this.partyId.set(id); void this.load(); };
  docLabel(k: string) { return label(DOC, k); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() });
    await this.cat.load().catch(() => null);
    let party = this.party();
    if (!party && this.advance()) { const a = await this.api.get('/sales/advances', {}, { quiet: true }).catch(() => null); party = this.cat.customers().find((c) => c.name === a?.advances?.find((x: any) => x.id === this.advance())?.party_name)?.id ?? null; }
    this.partyId.set(party); this.target.set(this.invoice()); await this.load();
  }
  async load() {
    if (!this.partyId()) { this.data.set(null); return; }
    try { const d = await this.api.get(`/sales/customers/${this.partyId()}/sources`, {}, { quiet: true }); this.data.set(d);
      if (this.advance()) this.src.set(d.sources.find((s: any) => s.document_id === this.advance()) ?? null);
      if (this.src() || this.target()) this.suggestDate(); } catch (e) { this.error.set((e as Error).message); }
  }
  async go(dry: boolean) {
    this.error.set('');
    const s = this.src();
    if (!s || !this.target()) { this.error.set('اختر المصدر والفاتورة'); return; }
    const url = s.kind === 'advance' ? '/sales/advances/apply' : '/sales/credits/apply';
    const body = s.kind === 'advance'
      ? { date: this.date(), branch_id: this.cat.defaultBranch(), advance_id: s.document_id, sale_id: this.target(), gross: this.amount(), split: 'auto', request_id: this.request }
      : { date: this.date(), credit_document_id: s.document_id, sale_id: this.target(), amount: this.amount(), request_id: this.request };
    try {
      const r = await run(this.api, url, body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast('اعتُمد التخصيص', 'ok'); this.previewed.set(false); this.request = requestId(); await this.load();
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); }
  }
  refunding = signal<any>(null);
  refund(s: any) { this.refunding.set({ ...s, party_name: this.cat.customers().find((c) => c.id === this.partyId())?.name }); }
  stopRefund = () => this.refunding.set(null);
  afterRefund = async () => {
    await this.load();
    const fresh = this.data()?.sources?.find((x: any) => x.document_id === this.refunding()?.document_id);
    this.refunding.set(fresh && +fresh.available > 0 ? { ...fresh, party_name: this.refunding()?.party_name } : null);
  };
}

// ================================================================ settlements: statement, aging, impairment, write-off, recovery

@Component({
  selector: 'sales-settlements',
  imports: [Icon, PartyPick, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / تسويات وأرصدة العملاء</div>
    <div class="head"><h1>تسويات وأرصدة العملاء</h1></div>
    <div class="fields"><party-pick [value]="partyId()" [changed]="pickParty" />
      <div class="f"><label>حتى</label><input class="inp" type="date" [value]="to()" (change)="to.set(v($event)); paging.reset(); load()" /></div></div>
    @if (st(); as s) {
      <div class="sum"><span class="chip">الذمم {{ fmt(s.closing.receivables) }}</span><span class="chip">المقدمات {{ fmt(s.closing.advances) }}</span><span class="chip">واجب الرد {{ fmt(s.closing.refundable) }}</span>
        <span class="chip">غير المفوتر {{ fmt(s.closing.unbilled) }}</span><span class="chip">المخصص {{ fmt(s.closing.allowance) }}</span></div>
      <div class="sum">@for (k of buckets; track k) { <span class="chip">{{ k === 'current' ? 'غير مستحق' : k + ' يوم' }}: {{ fmt(s.aging[k]) }}</span> }</div>
      <div class="hint">{{ s.note }}</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>التاريخ</th><th>المستند</th><th>البند</th><th class="n">مدين</th><th class="n">دائن</th><th>القيد</th></tr></thead>
        <tbody>@for (m of moves(); track $index) { <tr><td class="ltr">{{ m.date }}</td><td>{{ docLabel(m.kind) }} {{ m.document_number ?? '' }}</td><td>{{ bucket(m.bucket) }}</td>
          <td class="n">{{ fmt(m.debit) }}</td><td class="n">{{ fmt(m.credit) }}</td><td><a class="link" (click)="tabs.go(journal(m.entry_number))">{{ m.entry_number }}</a></td></tr> }</tbody></table></div>
      <pager [paging]="paging" (changed)="loadMoves()" />
      <div class="sub">مخصص الانخفاض</div>
      @if (scope(); as sc) { <div class="hint">النطاق: ذمم مفوترة {{ sc.billed.length }} · غير مفوترة {{ sc.unbilled.length }} · الإجمالي {{ fmt(sc.gross) }} · المخصص القائم {{ fmt(sc.allowance) }} — {{ sc.note }}</div> }
      <div class="row-actions"><button class="btn" (click)="ecl()">حساب المخصص واعتماده</button><button class="btn" (click)="writeoff()">إنشاء طلب شطب</button></div>
      <div class="sub">الشطب والتحصيل اللاحق</div>
      @for (w of writeoffs(); track w.id) { <div class="row-actions"><span>شطب {{ w.document_number }} من فاتورة {{ w.source_number }}: {{ fmt(w.amount) }} (مخصص {{ w.allowance_used }}، خسارة {{ w.loss }}) — محصل {{ w.recovered }} — متبقي قانوني {{ w.legal_remaining }}</span>
        @if (+w.legal_remaining > 0) { <button class="btn sm" (click)="recover(w)">تسجيل تحصيل دين مشطوب</button> }</div> } @empty { <div class="muted">لا شطب.</div> }
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesSettlements implements OnInit {
  tabId = input.required<number>();
  party = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; journal = journal; buckets = ['current', '1-30', '31-90', '90+'];
  partyId = signal<number | null>(null); to = signal(today()); st = signal<any>(null); scope = signal<any>(null); writeoffs = signal<any[]>([]); error = signal('');
  pickParty = (id: number | null) => { this.partyId.set(id); this.paging.reset(); void this.load(); };
  // the statement's moves come a page at a time; its opening, closing and aging are over every move (server)
  paging = new Paging(); moves = signal<any[]>([]);
  private statement() { return this.api.get(`/sales/customers/${this.partyId()}/statement`, { to: this.to(), ...this.paging.params() }, { quiet: true }); }
  async loadMoves() {
    if (!this.partyId()) return;
    try { const s = await this.statement(); this.moves.set(this.paging.take(s, (x) => x?.moves ?? [])); this.st.set(s); } catch (e) { this.error.set(`تعذر تحميل الكشف: ${(e as Error).message}`); }
  }
  docLabel(k: string) { return label(DOC, k); }
  bucket(k: string) { return ({ ar: 'ذمة', advance: 'مقدم', credit: 'حق رد', unbilled: 'غير مفوتر', allowance: 'مخصص' } as Record<string, string>)[k] ?? k; }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); await this.cat.load().catch(() => null); this.partyId.set(this.party()); await this.load(); }
  async load() {
    if (!this.partyId()) return;
    this.error.set('');
    try {
      const [s, sc, w] = await Promise.all([this.statement(),
        this.api.get('/sales/ecl/scope', { party_id: this.partyId(), date: this.to() }, { quiet: true }), this.api.get('/sales/writeoffs', { party_id: this.partyId() }, { quiet: true })]);
      this.moves.set(this.paging.take(s, (x) => x?.moves ?? [])); this.st.set(s); this.scope.set(sc); this.writeoffs.set(w);
    } catch (e) { this.error.set(`تعذر تحميل الكشف: ${(e as Error).message}`); }
  }
  async ecl() {
    const target = await this.ui.prompt('المخصص المستهدف', `القائم ${this.scope()?.allowance}. الهدف نفسه دون تغير لا يرحل.`, 'المستهدف', 'متابعة', { required: true });
    if (!target) return;
    const method = await this.ui.prompt('منهج التقييم والأدلة', '', 'المنهج', 'اعتماد مخصص العميل', { required: true });
    if (!method) return;
    try { const r = await this.api.post('/sales/ecl', { date: this.to(), branch_id: this.cat.defaultBranch(), party_id: this.partyId(), target, method }); this.ui.toast(r.posted ? `فرق المخصص ${r.delta}` : 'لا تغير؛ لم يرحل شيء', 'ok'); await this.load(); } catch { /* shown */ }
  }
  async writeoff() {
    const inv = this.scope()?.billed ?? [];
    const pick = await this.ui.choose('الشطب', 'اختر الفاتورة', inv.map((i: any) => ({ id: String(i.document_id), label: `${i.number} — ${i.amount}` })));
    if (!pick) return;
    const amount = await this.ui.prompt('مبلغ الشطب', 'يستخدم المخصص أولًا؛ لا تعكس ضريبة التوريد آليًا.', 'المبلغ', 'متابعة', { required: true });
    if (!amount) return;
    const reason = await this.ui.prompt('أدلة عدم التحصيل', '', 'السبب', 'اعتماد الشطب', { required: true, danger: true });
    if (!reason) return;
    try { await this.api.post('/sales/writeoffs', { date: this.to(), sale_id: Number(pick), amount, reason }); await this.load(); } catch { /* shown */ }
  }
  async recover(w: any) {
    const amount = await this.ui.prompt('تحصيل دين مشطوب', `المتبقي القانوني ${w.legal_remaining}؛ لا مبيعات أو ضريبة جديدة.`, 'المبلغ', 'تسجيل', { required: true });
    if (!amount) return;
    try { await this.api.post('/sales/writeoffs/recover', { date: today(), writeoff_id: w.id, amount, cash_account_id: this.cat.cashOf(this.cat.defaultBranch()), request_id: requestId() }); await this.load(); } catch { /* shown */ }
  }
}

// ================================================================ credit and debit notes

@Component({
  selector: 'sales-note-card',
  imports: [Icon, EntryPreview],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / إشعارات العملاء / {{ saved()?.note?.number ?? 'إشعار جديد' }}</div>
    @if (saved(); as s) {
      <div class="head"><h1>{{ s.note.kind === 'credit_note' ? 'إشعار دائن' : 'إشعار مدين' }} {{ s.note.number }}</h1></div>
      <div class="banner info">{{ s.note.note }}</div>
      <div class="sum"><span class="chip">العميل {{ s.note.party_name }}</span>@if (s.note.invoice_id) { <a class="link" (click)="tabs.go('/sales/invoices/' + s.note.invoice_id)">الفاتورة {{ s.note.invoice_number }}</a> }
        <span class="chip">الإجمالي {{ fmt(s.note.gross) }}</span><span class="chip">حق واجب الرد {{ fmt(s.note.credit) }} (متاح {{ fmt(s.note.credit_open) }})</span><span class="chip">السبب {{ s.note.reason }}</span>
        @if (s.note.entry_number) { <a class="link" (click)="tabs.go(journal(s.note.entry_number))">عرض القيد {{ s.note.entry_number }}</a> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th>الأثر</th><th>الحساب</th><th class="n">الصافي</th><th class="n">الضريبة</th></tr></thead>
        <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.item_name ?? '—' }}</td><td>{{ l.target === 'contract' ? 'التزام عقد' : l.target === 'unbilled' ? 'حق غير مفوتر' : 'إيراد' }}</td>
          <td><span class="ltr">{{ l.account_code }}</span> {{ l.account_name }}</td><td class="n">{{ fmt(l.net) }}</td><td class="n">{{ fmt(l.vat) }}</td></tr> }</tbody></table></div>
    } @else {
      <div class="head"><h1>{{ kind() === 'debit' ? 'إشعار مدين' : 'إشعار دائن' }} جديد</h1></div>
      <div class="muted">الإشعار يصحح المقابل والضريبة من أصله؛ لا يعيد الأمتار. ما سُدد سابقًا من الفاتورة يصبح حقًا واجب الرد.</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الأصل</th><th>البند</th><th class="n">الصافي الأصلي</th><th class="n">المتاح</th><th class="n">صافي الإشعار</th><th class="n">الضريبة (فارغ = بنسبة الأصل)</th></tr></thead>
        <tbody>@for (r of rows(); track r.key) { <tr><td>{{ r.source }}</td><td>{{ r.item }}</td><td class="n">{{ fmt(r.net) }}</td><td class="n">{{ fmt(r.open) }}</td>
          <td><input class="inp n" [value]="r.input" (input)="set(r.key, 'input', v($event))" /></td><td><input class="inp n" [value]="r.vat" (input)="set(r.key, 'vat', v($event))" /></td></tr>
        } @empty { <tr><td colspan="6" class="muted">ابدأ من فاتورة أو مرتجع.</td></tr> }</tbody></table></div>
      <div class="fields"><div class="f"><label>السبب</label><input class="inp" [value]="reason()" (input)="reason.set(v($event))" /></div>
        @if (unbilled()) { <div class="f"><label>تصحيح الضريبة مستوفٍ شروطه ومستنده</label><input type="checkbox" [checked]="eligible()" (change)="eligible.set($any($event.target).checked)" /></div> }</div>
      <entry-preview [rows]="preview()" [shown]="previewed()" />
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved()) { <button class="btn" (click)="go(true)">معاينة الإشعار</button>
      <button class="btn primary" [disabled]="!previewed()" (click)="go(false)">{{ kind() === 'debit' ? 'إصدار إشعار مدين' : 'إصدار إشعار دائن' }}</button> }
    @if (saved(); as s) { <button class="btn" (click)="printPdf(s.note.id)"><icon name="printer" />طباعة الإشعار</button>
      <button class="btn" (click)="openPdf(s.note.id)"><icon name="file-text" />عرض PDF</button>
      @if (+s.note.credit_open > 0) { <button class="btn" (click)="tabs.go('/sales-payment-allocation?party=' + s.note.party_id)">تخصيص الحق لفاتورة</button>
      <button class="btn" (click)="tabs.go('/sales-payment-allocation?party=' + s.note.party_id)">رد المبلغ للعميل</button> } }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class SalesNoteCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  invoiceId = input<number | null>(null);
  returnId = input<number | null>(null);
  kind = input('credit');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  fmt = fmt; journal = journal;
  saved = signal<any>(null); rows = signal<any[]>([]); reason = signal(''); eligible = signal(false);
  preview = signal<any[]>([]); previewed = signal(false); error = signal('');
  unbilled = computed(() => this.rows().some((r) => r.delivery));
  printPdf(id: number) { return printBinary(this.api, `/sales/notes/${id}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  openPdf(id: number) { return openBinary(this.api, `/sales/notes/${id}/pdf`).catch((e) => this.ui.toast((e as Error).message, 'bad')); }
  private request = requestId();
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(key: string, k: string, val: string) { this.rows.update((rs) => rs.map((r) => (r.key === key ? { ...r, [k]: val } : r))); this.previewed.set(false); }
  async ngOnInit() {
    const read = async () => { if (this.cur()) this.saved.set(await this.api.get(`/sales/notes/${this.cur()}`, {}, { quiet: true })); };
    this.tabs.register(this.tabId(), { F5: () => void read(), stale: () => void read() });
    if (this.cur()) { this.saved.set(await this.api.get(`/sales/notes/${this.cur()}`, {}, { quiet: true })); return; }
    try {
      if (this.returnId()) {
        const r = await this.api.get(`/sales/returns/${this.returnId()}`, {}, { quiet: true });
        this.reason.set(`مرتجع ${r.ret.reference}`);
        this.rows.set(r.lines.filter((l: any) => +l.open_net > 0).map((l: any) => ({ key: 'r' + l.id, return_line_id: l.id, source: `مرتجع ${r.ret.reference}`, item: `${l.item_code} — ${l.item_name}`,
          net: l.net, open: l.open_net, input: l.open_net, vat: '', delivery: !l.invoice_line_id })));
      } else if (this.invoiceId()) {
        const inv = await this.api.get(`/sales/invoices/${this.invoiceId()}`, {}, { quiet: true });
        this.rows.set(inv.lines.map((l: any) => ({ key: 'i' + l.id, invoice_line_id: l.id, source: `فاتورة ${inv.invoice.number}`, item: `${l.item_code} — ${l.item_name}`, net: l.net,
          open: this.kind() === 'debit' ? '—' : (+l.net - +l.credited_net).toFixed(2), input: '', vat: '', delivery: false })));
      }
    } catch (e) { this.error.set((e as Error).message); }
  }
  async go(dry: boolean) {
    this.error.set('');
    const body = { kind: this.kind(), date: today(), reason: this.reason(), tax_eligible: this.eligible(), return_id: this.returnId() ?? undefined, request_id: this.request,
      lines: this.rows().filter((r) => r.input && Number(r.input) > 0).map((r) => ({ invoice_line_id: r.invoice_line_id, return_line_id: r.return_line_id, net: r.input, vat: r.vat || undefined })) };
    try {
      const r = dry ? await this.api.post('/sales/notes?dry_run=1', body, { quiet: true }) : await this.api.postOperation('/sales/notes', body, { quiet: true });
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`صدر الإشعار ${r.note.number}`, 'ok'); this.rid.set(r.note.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/notes/${r.note.id}`, `إشعار ${r.note.number}`);
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); }
  }
}
