import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { requestId } from '../core/request-id';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { journalUrl } from '../core/urls';
import { PAGE_STYLES, PurchasingCatalog, fmt } from '../purchasing/common';

// Accounting → journal entries with a context (handoff file 10): /accounting/journal?kind=supplierPayment|customerReceipt|shipmentCost.
// Each kind runs the source operation itself — a supplier payment against its invoice, a customer receipt against its
// invoice, or a shipment cost paid directly — so the sub-ledger and the ledger move together. The ordinary entry stays
// at /accounting/journal. Preview computes the entry and leaves nothing; approve posts once (one request key per form).

type Kind = 'supplierPayment' | 'customerReceipt' | 'shipmentCost';
const KINDS: [string, string][] = [['ordinary', 'قيد عادي'], ['customerReceipt', 'قبض من عميل'], ['supplierPayment', 'دفع لمورد'], ['shipmentCost', 'تكلفة شحنة مدفوعة']];

@Component({
  selector: 'context-journal',
  imports: [Icon],
  styles: [PAGE_STYLES + `.fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } .checks label { display: block; margin: 4px 0; }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المحاسبة / القيود المحاسبية / {{ label() }}</div>
    <div class="head"><h1>{{ done() ? 'تم اعتماد القيد' : 'قيد جديد' }}</h1>
      <label>نوع القيد <select class="inp" (change)="switchKind(v($event))">@for (k of kinds; track k[0]) { <option [value]="k[0]" [selected]="k[0] === kind()">{{ k[1] }}</option> }</select></label></div>
    @if (done(); as d) {
      <div class="banner ok"><icon name="check" />اعتُمدت العملية {{ d.number }} @if (d.entry_number) { — القيد <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> }
        @if (d.needs_allocation) { · الشحنة تحتاج إعادة توزيع: <a class="link" (click)="tabs.go('/purchases/shipments/' + f().shipment_id + '?tab=allocation')">فتح التوزيع</a> }</div>
      <div class="row-actions"><button class="btn primary" (click)="reset()"><icon name="plus" />قيد جديد</button></div>
    } @else {
      @if (drafts().length) {
        <div class="row-actions"><span class="muted">مسودات هذا النوع:</span>
          @for (d of drafts(); track d.id) { <button class="btn sm" [class.primary]="d.id === draftId()" (click)="openDraft(d)">مسودة {{ d.id }} — {{ d.body?.form?.amount || '…' }} <span class="ltr">{{ d.date?.slice(0, 10) }}</span></button> }</div>
      }
      <div class="fields">
        <div class="f"><label for="cj-date">التاريخ</label><input id="cj-date" class="inp" type="date" [value]="f().date" (change)="set('date', v($event))" /></div>
        <div class="f"><label for="cj-branch">الفرع</label><select id="cj-branch" class="inp" (change)="set('branch_id', +v($event))">@for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === f().branch_id">{{ b.name }}</option> }</select></div>
        @if (kind() === 'supplierPayment') {
          <div class="f"><label for="cj-sup">المورد</label><select id="cj-sup" class="inp" (change)="pickParty(+v($event) || null)"><option value="">اختر المورد</option>
            @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === f().party_id">{{ s.name }}</option> }</select></div>
          <div class="f"><label for="cj-inv">الفاتورة</label><select id="cj-inv" class="inp" (change)="set('open_id', +v($event) || null)"><option value="">فواتير المورد ذات المتبقي</option>
            @for (o of open(); track o.id) { <option [value]="o.id" [selected]="o.id === f().open_id">{{ o.document_number }} — المتبقي {{ fmt(o.remaining_original) }} {{ o.currency }}</option> }</select></div>
          @if (chosen()?.currency && chosen()?.currency !== 'SAR') { <div class="f"><label for="cj-rate">سعر السداد</label><input id="cj-rate" class="inp ltr" [value]="f().rate" (input)="set('rate', v($event))" /></div> }
          <div class="f"><label for="cj-ref">رقم التحويل/الشيك</label><input id="cj-ref" class="inp ltr" [value]="f().reference" (input)="set('reference', v($event))" /></div>
        }
        @if (kind() === 'customerReceipt') {
          <div class="f"><label for="cj-cus">العميل</label><select id="cj-cus" class="inp" (change)="pickParty(+v($event) || null)"><option value="">اختر العميل</option>
            @for (s of customers(); track s.id) { <option [value]="s.id" [selected]="s.id === f().party_id">{{ s.name }}</option> }</select></div>
          <div class="f"><label for="cj-sinv">الفاتورة</label><select id="cj-sinv" class="inp" (change)="set('open_key', v($event) || null)"><option value="">فواتير العميل ذات المتبقي</option>
            @for (o of open(); track o.key) { <option [value]="o.key" [selected]="o.key === f().open_key">{{ o.number }} — المتبقي {{ o.currency !== 'SAR' ? fmt(o.remaining_original) + ' ' + o.currency + ' (دفتريًا ' + fmt(o.remaining) + ' ريال)' : fmt(o.remaining) }}</option> }</select></div>
          @if (sale()?.currency && sale()?.currency !== 'SAR') {
            <div class="f"><label for="cj-fxa">المسدد بـ {{ sale().currency }}</label><input id="cj-fxa" class="inp ltr" [value]="f().currency_amount ?? ''" (input)="set('currency_amount', v($event))" /></div>
          }
        }
        @if (kind() === 'shipmentCost') {
          <div class="f"><label for="cj-ship">الشحنة</label><select id="cj-ship" class="inp" (change)="set('shipment_id', +v($event) || null); set('item_id', null)"><option value="">الشحنات المفتوحة</option>
            @for (s of costCat()?.shipments ?? []; track s.id) { <option [value]="s.id" [selected]="s.id === f().shipment_id" [disabled]="!!s.blocked">{{ s.number }} — {{ s.name }}{{ s.blocked ? ' (' + s.blocked + ')' : '' }}</option> }</select></div>
          @if (pickedShip()?.note) { <div class="hint" style="grid-column:1/-1">{{ pickedShip().note }}</div> }
          <div class="f"><label for="cj-type">نوع التكلفة</label><select id="cj-type" class="inp" (change)="set('cost_type', v($event))">@for (t of costCat()?.cost_types ?? []; track t.key) { <option [value]="t.key" [selected]="t.key === f().cost_type">{{ t.label }}</option> }</select></div>
          <div class="f"><label for="cj-scope">التحميل</label><select id="cj-scope" class="inp" (change)="set('scope', v($event)); set('item_id', null)"><option value="shared" [selected]="f().scope === 'shared'">تكاليف مشتركة</option><option value="direct" [selected]="f().scope === 'direct'">مباشرة على صنف</option></select></div>
          @if (f().scope === 'direct') { <div class="f"><label for="cj-item">الصنف المستفيد</label><select id="cj-item" class="inp" (change)="set('item_id', +v($event) || null)"><option value="">من أصناف الشحنة</option>
            @for (i of shipItems(); track i.id) { <option [value]="i.id" [selected]="i.id === f().item_id">{{ i.code }} — {{ i.name }}</option> }</select></div> }
          <div class="f"><label for="cj-sref">مرجع مستند التكلفة</label><input id="cj-sref" class="inp ltr" [value]="f().reference" (input)="set('reference', v($event))" /></div>
        }
        <div class="f"><label for="cj-amt">{{ sale()?.currency && sale()?.currency !== 'SAR' ? 'المستلم فعليًا بالريال' : 'المبلغ' }}{{ kind() === 'shipmentCost' ? ' (ريال)' : '' }}</label><input id="cj-amt" class="inp ltr" [value]="f().amount" (input)="set('amount', v($event))" /></div>
        <div class="f"><label for="cj-cash">البنك / الصندوق</label><select id="cj-cash" class="inp" (change)="set('cash', +v($event))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === f().cash">{{ a.code }} — {{ a.name }}</option> }</select></div>
        <div class="f" style="grid-column:1/-1"><label for="cj-desc">البيان</label><input id="cj-desc" class="inp" [value]="f().description" (input)="set('description', v($event))" /></div>
      </div>
      @if (kind() === 'shipmentCost') {
        <div class="checks">
          <label><input type="checkbox" [checked]="f().eligible" (change)="set('eligible', $any($event.target).checked)" /> المبلغ تكلفة اقتناء مؤهلة لهذه الشحنة</label>
          <label><input type="checkbox" [checked]="f().notBefore" (change)="set('notBefore', $any($event.target).checked)" /> لم تُسجل هذه التكلفة بفاتورة أو مستند آخر</label>
          <label><input type="checkbox" [checked]="f().noVat" (change)="set('noVat', $any($event.target).checked)" /> المستند بلا ضريبة مدخلات قابلة للخصم (وإلا تُسجل فاتورة تكلفة ثم تُسدد)</label>
        </div>
      }
      @if (kind() === 'supplierPayment') { <div class="hint">يسدد فاتورة المورد من مصدرها؛ السداد من سندات الموردين أو من هنا ينفذ العملية نفسها، ورقم التحويل لا يُسجل مرتين.</div> }
      @if (kind() === 'customerReceipt') { <div class="hint">يقبض على فاتورة العميل في المساعد؛ القبض غير المخصص أو المقدم من مستنده المختص. فاتورة بعملة أجنبية: أدخل المسدد بعملتها وما استلمه البنك بالريال، والفرق ربح أو خسارة صرف.</div> }
      @if (preview(); as p) {
        <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th>الطرف</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
          <tbody>@for (r of p; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td>{{ r.party ?? '' }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
      }
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
    }
  </div>
  <div class="actions">
    @if (!done()) {
      <button class="btn" [disabled]="busy()" (click)="saveDraft()"><icon name="save" />حفظ مسودة</button>
      @if (draftId()) { <button class="btn" [disabled]="busy()" (click)="dropDraft()"><icon name="trash" />حذف المسودة</button> }
      <button class="btn" [disabled]="busy()" (click)="run(true)"><icon name="eye" />معاينة القيد</button>
      <button class="btn primary" [disabled]="busy() || !preview()" (click)="run(false)" [title]="preview() ? '' : 'عاين القيد أولًا؛ أي تغيير يبطل المعاينة'"><icon name="check" />اعتماد القيد</button>
    }
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class ContextJournal implements OnInit {
  tabId = input.required<number>();
  kindIn = input<string>('supplierPayment');
  shipment = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  kinds = KINDS; fmt = fmt; journal = journalUrl;
  kind = signal<Kind>('supplierPayment');
  f = signal<any>({});
  open = signal<any[]>([]); customers = signal<any[]>([]); costCat = signal<any>(null);
  preview = signal<any[] | null>(null); done = signal<any>(null); error = signal(''); busy = signal(false);
  drafts = signal<any[]>([]); draftId = signal<number | null>(null);
  private request = requestId();
  label = computed(() => KINDS.find((k) => k[0] === this.kind())?.[1] ?? '');
  chosen = computed(() => this.open().find((o) => o.id === this.f().open_id) ?? null);
  // the customer invoice chosen for a receipt (its currency decides whether the receipt states a currency amount)
  sale = computed(() => (this.kind() === 'customerReceipt' ? this.open().find((o) => o.key === this.f().open_key) ?? null : null));
  pickedShip = computed(() => (this.costCat()?.shipments ?? []).find((s: any) => s.id === this.f().shipment_id) ?? null);
  shipItems = computed(() => this.pickedShip()?.items ?? []);

  async ngOnInit() {
    this.kind.set((['supplierPayment', 'customerReceipt', 'shipmentCost'].includes(this.kindIn()) ? this.kindIn() : 'supplierPayment') as Kind);
    await this.cat.load();
    this.reset();
    if (this.kind() === 'customerReceipt') this.customers.set(await this.api.get('/parties', { kind: 'customer' }, { quiet: true }).catch(() => []));
    if (this.kind() === 'shipmentCost') {
      this.costCat.set(await this.api.get('/purchasing/cash-costs/catalog', {}, { quiet: true }).catch((e: ApiError) => { this.error.set(e.message); return null; }));
      if (this.shipment()) this.set('shipment_id', this.shipment());
      if (this.costCat()?.default_account_id) this.set('cash', this.costCat().default_account_id);
    }
    await this.loadDrafts();
  }
  // A draft keeps the form as typed; it posts nothing, moves no balance and keeps no request key.
  private get draftKind() { return `journal:${this.kind()}`; }
  async loadDrafts() { this.drafts.set(await this.api.get('/purchasing/drafts', { kind: this.draftKind }, { quiet: true }).catch(() => [])); }
  async saveDraft() {
    const f = this.f();
    this.busy.set(true); this.error.set('');
    try {
      const row = await this.api.post('/purchasing/drafts', { id: this.draftId() ?? undefined, kind: this.draftKind, date: f.date, branch_id: f.branch_id,
        party_id: this.kind() === 'supplierPayment' ? f.party_id ?? undefined : undefined, shipment_id: f.shipment_id ?? undefined, body: { form: f } }, { quiet: true });
      this.draftId.set(row.id); this.ui.toast(`حُفظت المسودة ${row.id}`, 'ok'); await this.loadDrafts();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async openDraft(d: any) {
    this.draftId.set(d.id); this.preview.set(null); this.done.set(null);
    const form = d.body?.form ?? {};
    this.f.set({ ...this.f(), ...form });
    if (form.party_id && this.kind() !== 'shipmentCost') { const keep = form.open_id, key = form.open_key; await this.pickParty(form.party_id); this.set('open_id', keep); this.set('open_key', key); }
  }
  async dropDraft() {
    if (!this.draftId() || !(await this.ui.confirm('حذف المسودة', 'تُحذف مسودة القيد؛ لا أثر محاسبي لها.', 'حذف', true))) return;
    try { await this.api.del(`/purchasing/drafts/${this.draftId()}`); this.draftId.set(null); await this.loadDrafts(); } catch { /* shown */ }
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: unknown) { this.f.update((x) => ({ ...x, [k]: val })); this.preview.set(null); }
  reset() {
    this.request = requestId();
    this.done.set(null); this.preview.set(null); this.error.set('');
    this.f.set({ date: today(), branch_id: this.cat.lk.branches()[0]?.id ?? null, party_id: null, open_id: null, amount: '', rate: '', reference: '',
      description: '', cash: this.cat.payment()[0]?.id ?? 0, shipment_id: this.shipment() ?? null, cost_type: 'freight', scope: 'shared', item_id: null,
      eligible: false, notBefore: false, noVat: false });
  }
  async switchKind(k: string) {
    await this.tabs.close(this.tabId());
    this.tabs.go(k === 'ordinary' ? '/accounting/journal' : `/accounting/journal?kind=${k}`);
  }
  async pickParty(id: number | null) {
    this.set('party_id', id); this.set('open_id', null); this.set('open_key', null); this.open.set([]);
    if (!id) return;
    try {
      this.open.set(this.kind() === 'supplierPayment'
        ? await this.api.get('/purchasing/lots', { party_id: id, kind: 'payable' }, { quiet: true })
        : await this.api.get('/sales/open', { party_id: id }, { quiet: true }));
    } catch (e) { this.error.set((e as Error).message); }
  }
  private call(dry: boolean) {
    const f = this.f();
    const base = { date: f.date, branch_id: f.branch_id, request_id: dry ? undefined : this.request };
    if (this.kind() === 'supplierPayment') {
      const lot = this.chosen();
      if (!lot) throw new Error('اختر فاتورة المورد');
      return (dry ? this.api.post.bind(this.api) : this.api.postOperation.bind(this.api) as any)(`/purchasing/payments${dry ? '?dry_run=1' : ''}`, { ...base, party_id: f.party_id, payable_id: lot.id, amount: f.amount, currency: lot.currency,
        rate: lot.currency === 'SAR' ? undefined : f.rate, cash_account_id: f.cash, external_ref: f.reference || undefined }, { quiet: true });
    }
    if (this.kind() === 'customerReceipt') {
      const s = this.sale();
      if (!s) throw new Error('اختر فاتورة العميل');
      // an invoice of the sales invoice screen is collected against that invoice; a sales-cycle invoice by its own handler
      if (s.source === 'invoice') {
        return this.api.post(`/invoices/${s.invoice_id}/collect${dry ? '?dry_run=1' : ''}`, { date: f.date, amount: f.amount, cash_account_id: f.cash, ref: f.reference || undefined,
          request_id: dry ? undefined : this.request }, { quiet: true });
      }
      return this.api.post(`/sales/collect${dry ? '?dry_run=1' : ''}`, { ...base, party_id: f.party_id, sale_id: s.document_id, currency_amount: s.currency !== 'SAR' ? f.currency_amount : undefined,
        parts: [{ method: 'transfer', amount: f.amount, account_id: f.cash, status: 'confirmed', ref: f.reference }] }, { quiet: true });
    }
    return (dry ? this.api.post.bind(this.api) : this.api.postOperation.bind(this.api) as any)(`/purchasing/cash-costs${dry ? '?dry_run=1' : ''}`, { ...base, shipment_id: f.shipment_id, cost_type: f.cost_type, scope: f.scope,
      item_id: f.scope === 'direct' ? f.item_id : undefined, reference: f.reference, amount: f.amount, cash_account_id: f.cash, description: f.description,
      eligibility_confirmed: f.eligible, not_previously_recorded_confirmed: f.notBefore, no_recoverable_vat_confirmed: f.noVat }, { quiet: true });
  }
  async run(dry: boolean) {
    this.busy.set(true); this.error.set('');
    try {
      const row: any = await this.call(dry);
      if (dry) this.preview.set(row.preview ?? []);
      else {
        this.done.set(row); this.ui.toast('اعتُمد القيد', 'ok');
        // the posted operation replaces its draft
        if (this.draftId()) { await this.api.del(`/purchasing/drafts/${this.draftId()}`).catch(() => null); this.draftId.set(null); await this.loadDrafts(); }
      }
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
}
