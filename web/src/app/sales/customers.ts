import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { BUYER_ID_SCHEMES, buyerIdHint, isBuyerScheme } from '../core/id-schemes';
import { requestId } from '../core/request-id';
import { partyStatementUrl } from '../core/urls';
import { DOC, PAGE_STYLES, SalesCatalog, docUrlOf, fmt, label } from './common';

// Sales → customers (handoff 2026-10-21 COM-03): one card per customer for the whole company. Saving posts nothing;
// balances are read from the documents. A card may be saved incomplete; billing readiness is checked per invoice type.
const TABS: [string, string][] = [['id', 'الهوية والاتصال'], ['billing', 'الفوترة والضريبة'], ['addresses', 'عناوين التسليم'], ['credit', 'التجارة والائتمان'],
  ['branches', 'الحسابات والفروع'], ['ledger', 'الدفتر والمستندات']];
const blankCard = () => ({ reference: '', name: '', trade_name: '', scope: 'local', phone: '', email: '', contact_name: '', rep_id: null as number | null, category: '',
  currency: 'SAR', allowed_currencies: ['SAR'] as string[], terms_days: '0', price_list_id: null as number | null, contract_discount: '', credit_limit: '0.00', credit_unlimited: false,
  credit_policy: '', branch_access: 'all', branch_ids: [] as number[], notes: '', version: 0,
  billing: { legalName: '', entityType: '', dealing: '', country: 'SA', vatStatus: '', taxNumber: '', identifierType: '', identifierNumber: '', city: '', district: '', street: '',
    buildingNumber: '', postalCode: '', additional: '', evidence: '', evidenceDate: '' } as Record<string, string>,
  addresses: [] as any[] });

@Component({
  selector: 'customer-card',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / العملاء / {{ cur() ? card().name : 'بطاقة جديدة' }}</div>
    @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
    @else if (!ready()) { <div class="state">جارٍ التحميل…</div> }
    @else {
      <div class="head"><h1>{{ cur() ? card().name : 'عميل جديد' }}</h1>
        @if (saved(); as s) { <span class="chip" [class.bad]="s.card.stopped" [class.ok]="!s.card.stopped">{{ s.card.stopped ? 'موقوف' : 'نشط' }}</span>
          <span class="chip" [class.ok]="s.readiness.standard.ready">{{ s.readiness.standard.ready ? 'جاهز للفاتورة العادية' : 'نواقص الفاتورة العادية: ' + s.readiness.standard.gaps.length }}</span> }
        @if (dirty()) { <span class="chip">تعديلات غير محفوظة</span> }</div>
      @if (saved()?.card?.stopped) { <div class="banner bad">موقوف: {{ saved().card.stop_reason }} — التحصيل وتسوية المستندات السابقة متاحان.</div> }
      <div class="tabbar" role="tablist">@for (t of tabList; track t[0]) { <button role="tab" [attr.aria-selected]="tab() === t[0]" (click)="tab.set(t[0])">{{ t[1] }}</button> }</div>
      @switch (tab()) {
        @case ('id') {
          <div class="fields">
            <div class="f"><label>رمز العميل</label><input class="inp ltr" [value]="card().reference" (input)="upd('reference', v($event))" /></div>
            <div class="f"><label>اسم التعامل</label><div class="stack"><input class="inp" [value]="card().name" (input)="upd('name', v($event))" />@if (err('name')) { <span class="err">{{ err('name') }}</span> }</div></div>
            <div class="f"><label>الاسم التجاري</label><input class="inp" [value]="card().trade_name" (input)="upd('trade_name', v($event))" /></div>
            <div class="f"><label>التصنيف الجغرافي</label><select class="inp" (change)="upd('scope', v($event))"><option value="local" [selected]="card().scope === 'local'">محلي</option><option value="foreign" [selected]="card().scope === 'foreign'">خارجي</option></select></div>
            <div class="f"><label>الجوال</label><input class="inp ltr" [value]="card().phone" (input)="upd('phone', v($event))" /></div>
            <div class="f"><label>البريد</label><input class="inp ltr" [value]="card().email" (input)="upd('email', v($event))" /></div>
            <div class="f"><label>جهة الاتصال</label><input class="inp" [value]="card().contact_name" (input)="upd('contact_name', v($event))" /></div>
            <div class="f"><label>المندوب</label><select class="inp" (change)="upd('rep_id', +v($event) || null)"><option value="">بدون</option>
              @for (r of options()?.reps ?? []; track r.id) { <option [value]="r.id" [selected]="r.id === card().rep_id" [disabled]="r.status !== 'active' && r.id !== card().rep_id">{{ r.name }}</option> }</select></div>
            <div class="f"><label>التصنيف / المجموعة</label><input class="inp" [value]="card().category" (input)="upd('category', v($event))" /></div>
            <div class="f" style="grid-column:1/-1"><label>ملاحظات</label><input class="inp" [value]="card().notes" (input)="upd('notes', v($event))" /></div>
          </div>
        }
        @case ('billing') {
          <div class="fields">
            <div class="f"><label>الاسم القانوني</label><input class="inp" [value]="bill('legalName')" (input)="setBill('legalName', v($event))" /></div>
            <div class="f"><label>نوع الكيان</label><select class="inp" (change)="setBill('entityType', v($event))"><option value="">غير مكتمل</option>
              @for (e of entities; track e[0]) { <option [value]="e[0]" [selected]="bill('entityType') === e[0]">{{ e[1] }}</option> }</select></div>
            <div class="f"><label>صفة التعامل</label><select class="inp" (change)="setBill('dealing', v($event))"><option value="">غير مكتمل</option>
              <option value="consumer" [selected]="bill('dealing') === 'consumer'">مستهلك</option><option value="business" [selected]="bill('dealing') === 'business'">منشأة</option></select></div>
            <div class="f"><label>حالة التسجيل</label><select class="inp" (change)="setBill('vatStatus', v($event))"><option value="">غير محددة</option>
              <option value="registered" [selected]="bill('vatStatus') === 'registered'">مسجل</option><option value="unregistered" [selected]="bill('vatStatus') === 'unregistered'">غير مسجل</option></select></div>
            <div class="f"><label>الرقم الضريبي</label><div class="stack"><input class="inp ltr" [value]="bill('taxNumber')" (input)="setBill('taxNumber', v($event))" />@if (err('billing.taxNumber')) { <span class="err">{{ err('billing.taxNumber') }}</span> }</div></div>
            <div class="f"><label>المعرّف البديل</label><div class="stack">
              <select class="inp" (change)="setBill('identifierType', v($event))"><option value="">اختر نوع المعرّف</option>
                @if (bill('identifierType') && !isScheme(bill('identifierType'))) { <option value="" selected>غير صالح: {{ bill('identifierType') }} — اختر نوعًا</option> }
                @for (o of idSchemes; track o[0]) { <option [value]="o[0]" [selected]="bill('identifierType') === o[0]">{{ o[1] }}</option> }</select>
              <input class="inp ltr" placeholder="الرقم (حروف وأرقام فقط)" [value]="bill('identifierNumber')" (input)="setBill('identifierNumber', v($event))" />
              @if (idHint(bill('identifierType'), bill('identifierNumber')); as h) { <span class="err">{{ h }}</span> }
              @if (err('billing.identifierType')) { <span class="err">{{ err('billing.identifierType') }}</span> }
              @if (err('billing.identifierNumber')) { <span class="err">{{ err('billing.identifierNumber') }}</span> }</div></div>
            <div class="sub">عنوان الفوترة</div>
            @for (k of addrKeys; track k[0]) { <div class="f"><label>{{ k[1] }}</label><input class="inp" [value]="bill(k[0])" (input)="setBill(k[0], v($event))" /></div> }
            <div class="f"><label>دليل التسجيل</label><input class="inp" [value]="bill('evidence')" (input)="setBill('evidence', v($event))" /></div>
            <div class="f"><label>تاريخ الدليل</label><input class="inp" type="date" [value]="bill('evidenceDate')" (change)="setBill('evidenceDate', v($event))" /></div>
          </div>
          @if (readiness(); as r) {
            <div class="sub">جاهزية الفوترة (فحص قراءة؛ لا فاتورة أو ضريبة)</div>
            <div class="hint">العادية: @if (r.standard.ready) { جاهزة } @else { @for (g of r.standard.gaps; track g.path) { <span class="chip bad">{{ g.name }}</span> } }</div>
            <div class="hint">المبسطة: @if (r.simplified.ready) { جاهزة } @else { @for (g of r.simplified.gaps; track g.path) { <span class="chip bad">{{ g.name }}</span> } }</div>
          }
          <div class="row-actions"><button class="btn sm" (click)="preview()"><icon name="search" />فحص جاهزية الفوترة</button></div>
        }
        @case ('addresses') {
          @for (a of card().addresses; track $index; let i = $index) {
            <div class="fields" style="border:1px solid var(--line-soft); border-radius:8px; padding:8px; margin-bottom:8px">
              @for (k of deliveryKeys; track k[0]) { <div class="f"><label>{{ k[1] }}</label><input class="inp" [value]="a[k[0]] ?? ''" (input)="setAddr(i, k[0], v($event))" /></div> }
              <div class="row-actions"><label><input type="radio" name="def" [checked]="a.is_default" (change)="defaultAddr(i)" /> العنوان الافتراضي</label>
                <button class="btn sm" (click)="removeAddr(i)"><icon name="trash" />حذف عنوان التسليم</button></div>
            </div>
          } @empty { <div class="muted">لا عناوين تسليم؛ العنوان يُطلب عند العملية التي تحتاجه.</div> }
          <button class="btn sm" (click)="addAddr()"><icon name="plus" />إضافة عنوان تسليم</button>
        }
        @case ('credit') {
          <div class="fields">
            <div class="f"><label>العملة الافتراضية</label><select class="inp ltr" (change)="upd('currency', v($event))">@for (k of options()?.currencies ?? []; track k.code) { <option [value]="k.code" [selected]="k.code === card().currency">{{ k.code }}</option> }</select></div>
            <div class="f"><label>العملات المسموحة</label><input class="inp ltr" [value]="card().allowed_currencies.join(',')" (input)="setAllowed(v($event))" /></div>
            <div class="f"><label>أيام السداد</label><input class="inp ltr" [value]="card().terms_days" (input)="upd('terms_days', v($event))" /></div>
            <div class="f"><label>قائمة السعر</label><select class="inp" (change)="upd('price_list_id', +v($event) || null)"><option value="">بلا قائمة مخصصة</option>
              @for (p of options()?.price_lists ?? []; track p.id) { <option [value]="p.id" [selected]="p.id === card().price_list_id">{{ p.code }} — {{ p.name }} ({{ p.currency }})</option> }</select></div>
            <div class="f"><label>الحسم التعاقدي %</label><input class="inp ltr" [value]="card().contract_discount" (input)="upd('contract_discount', v($event))" /></div>
            <div class="f"><label>حد الائتمان SAR</label><div class="stack"><input class="inp ltr" [readonly]="!options()?.can?.credit" [value]="card().credit_limit" (input)="upd('credit_limit', v($event))" />
              <span class="hint">صفر = لا ائتمان غير مغطى</span></div></div>
            <div class="f"><label>بلا حد</label><div class="stack"><label><input type="checkbox" [disabled]="!options()?.can?.credit" [checked]="card().credit_unlimited" (change)="upd('credit_unlimited', $any($event.target).checked)" /> اختيار مستقل مخول</label></div></div>
            <div class="f"><label>سياسة الائتمان</label><select class="inp" [disabled]="!options()?.can?.credit" (change)="upd('credit_policy', v($event))"><option value="">سياسة المنشأة</option>
              <option value="block" [selected]="card().credit_policy === 'block'">منع</option><option value="warn" [selected]="card().credit_policy === 'warn'">تنبيه</option></select></div>
          </div>
          @if (credit(); as x) {
            <div class="sub">التعرض الحالي</div>
            <div class="sum"><span class="chip">الحد {{ x.unlimited ? 'بلا حد' : fmt(x.limit) }}</span><span class="chip">الذمم {{ fmt(x.ar) }}</span><span class="chip">غير المفوتر {{ fmt(x.unbilled) }}</span>
              <span class="chip">متبقي الأوامر {{ fmt(x.orders) }}</span><span class="chip" [class.bad]="!x.within">التعرض {{ fmt(x.exposure) }}</span><span class="chip">المتأخر {{ fmt(x.overdue) }}</span>
              <span class="chip">المقدمات {{ fmt(x.advances) }}</span><span class="chip">حقوق الرد {{ fmt(x.credits) }}</span></div>
            <div class="hint">{{ x.note }}</div>
          }
        }
        @case ('branches') {
          <div class="fields">
            <div class="f"><label>إتاحة الفروع</label><select class="inp" (change)="upd('branch_access', v($event))"><option value="all" [selected]="card().branch_access === 'all'">كل الفروع</option>
              <option value="selected" [selected]="card().branch_access === 'selected'">فروع محددة</option></select></div>
            @if (card().branch_access === 'selected') { <div class="f" style="grid-column:1/-1"><label>الفروع</label><div class="row-actions">
              @for (b of options()?.branches ?? []; track b.id) { <label><input type="checkbox" [checked]="card().branch_ids.includes(b.id)" (change)="toggleBranch(b.id)" /> {{ b.name }}</label> }</div></div> }
          </div>
          <div class="hint">العميل كيان واحد للمنشأة؛ حساب الذمم من ربط المنشأة المؤرخ (محلي/خارجي)، ولا يُنشأ حساب أستاذ لكل عميل.</div>
        }
        @case ('ledger') {
          @if (saved(); as s) {
            <div class="sum"><span class="chip">الذمم {{ fmt(s.balances.ar) }}</span><span class="chip">المتأخر {{ fmt(s.balances.overdue) }}</span><span class="chip">غير المفوتر {{ fmt(s.balances.unbilled) }}</span>
              <span class="chip">المقدمات {{ fmt(s.balances.advance) }}</span><span class="chip">حقوق واجبة الرد {{ fmt(s.balances.credit) }}</span><span class="chip">مؤجل قبل التسليم {{ fmt(s.balances.deferred) }}</span></div>
            <div class="grid-wrap"><table class="grid"><thead><tr><th>النوع</th><th>الرقم</th><th>التاريخ</th><th>الحالة</th><th class="n">المبلغ</th></tr></thead>
              <tbody>@for (d of docs(); track d.type + d.id) { <tr><td>{{ docLabel(d.type) }}</td>
                <td>@if (docUrl(d.type, d.id); as u) { <a class="link" (click)="tabs.go(u)">{{ d.number }}</a> } @else { {{ d.number }} }</td><td class="ltr">{{ d.date }}</td><td>{{ d.status ?? '' }}</td><td class="n">{{ fmt(d.amount) }}</td></tr>
              } @empty { <tr><td colspan="5" class="muted">لا مستندات مطابقة.</td></tr> }</tbody></table></div>
            <pager [paging]="docPaging" (changed)="showDocs()" />
          } @else { <div class="muted">احفظ البطاقة أولًا.</div> }
        }
      }
      @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
      @if (dups(); as d) { @if (d.identity.length || d.similar.length) { <div class="banner info">تشابه: @for (x of d.identity; track x.id) { <span class="chip bad">هوية {{ x.name }}</span> } @for (x of d.similar; track x.id) { <span class="chip">اسم {{ x.name }}</span> } — التشابه لا يدمج عميلين.</div> } }
    }
  </div>
  <div class="actions">
    <button class="btn primary" [disabled]="busy()" (click)="save()"><icon name="save" />حفظ بطاقة العميل <span class="k">F9</span></button>
    <button class="btn" [disabled]="busy()" (click)="preview()"><icon name="search" />معاينة بيانات العميل</button>
    @if (saved(); as s) {
      @if (s.card.stopped) { <button class="btn" (click)="status('activate')">إعادة تفعيل العميل</button> } @else { <button class="btn" (click)="status('stop')">إيقاف العميل</button> }
      @if (!s.documents?.length) { <button class="btn danger" [disabled]="busy()" (click)="remove()" title="للبطاقة التي لم تُستخدم في أي عملية"><icon name="trash" />حذف العميل</button> }
      <button class="btn" [disabled]="s.card.stopped" (click)="tabs.go('/sales/quotes/new?party=' + s.card.id)">إنشاء عرض سعر</button>
      <button class="btn" [disabled]="s.card.stopped" (click)="tabs.go('/sales/orders/new?party=' + s.card.id)">إنشاء أمر بيع</button>
      <button class="btn" [disabled]="s.card.stopped" (click)="tabs.go('/sales/invoices/new?party=' + s.card.id)">إنشاء فاتورة مبيعات</button>
      <button class="btn" (click)="tabs.go('/sales/receipts/new?party=' + s.card.id)">إنشاء سند قبض</button>
      <button class="btn" (click)="tabs.go('/sales-advance-invoices?party=' + s.card.id)">تسجيل مقدم من العميل</button>
      <button class="btn" (click)="tabs.go('/sales-payment-allocation?party=' + s.card.id)">رد المبلغ للعميل</button>
      <button class="btn" (click)="tabs.go(statement(s.card.id, s.card.name))">عرض كشف حساب العميل</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class CustomerCard implements OnInit {
  idSchemes = BUYER_ID_SCHEMES; isScheme = isBuyerScheme; idHint = buyerIdHint;
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; tabList = TABS; tab = signal('id');
  entities: [string, string][] = [['individual', 'فرد'], ['establishment', 'مؤسسة'], ['company', 'شركة'], ['government', 'جهة']];
  addrKeys: [string, string][] = [['city', 'المدينة'], ['district', 'الحي'], ['street', 'الشارع'], ['buildingNumber', 'رقم المبنى'], ['postalCode', 'الرمز البريدي'], ['additional', 'الرقم الإضافي'], ['country', 'الدولة']];
  deliveryKeys: [string, string][] = [['label', 'اسم العنوان'], ['country', 'البلد'], ['city', 'المدينة'], ['district', 'الحي'], ['street', 'الشارع'], ['building', 'المبنى'], ['postal_code', 'الرمز البريدي'], ['recipient', 'المستلم'], ['phone', 'الجوال']];
  card = signal(blankCard()); saved = signal<any>(null); options = signal<any>(null); readiness = signal<any>(null); credit = signal<any>(null); dups = signal<any>(null);
  ready = signal(false); loadError = signal(''); error = signal(''); errors = signal<Record<string, string>>({}); busy = signal(false); dirty = signal(false);
  private request = requestId();
  ngOnInit() { this.tabs.register(this.tabId(), { F9: () => this.save(), stale: () => { if (!this.dirty()) void this.prepare(); } }); void this.prepare(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  err(k: string) { return this.errors()[k] ?? ''; }
  bill(k: string) { return this.card().billing[k] ?? ''; }
  setAllowed(val: string) { this.upd('allowed_currencies', val.split(',').map((x) => x.trim().toUpperCase()).filter((x) => !!x)); }
  upd(k: string, val: any) { this.card.update((c) => ({ ...c, [k]: val })); this.dirty.set(true); }
  setBill(k: string, val: string) { this.card.update((c) => ({ ...c, billing: { ...c.billing, [k]: val } })); this.dirty.set(true); }
  setAddr(i: number, k: string, val: string) { this.card.update((c) => ({ ...c, addresses: c.addresses.map((a, j) => (j === i ? { ...a, [k]: val } : a)) })); this.dirty.set(true); }
  addAddr() { this.card.update((c) => ({ ...c, addresses: [...c.addresses, { label: '', country: 'SA', city: '', street: '', is_default: !c.addresses.length }] })); }
  removeAddr(i: number) { this.card.update((c) => ({ ...c, addresses: c.addresses.filter((_, j) => j !== i) })); this.dirty.set(true); }
  defaultAddr(i: number) { this.card.update((c) => ({ ...c, addresses: c.addresses.map((a, j) => ({ ...a, is_default: j === i })) })); this.dirty.set(true); }
  toggleBranch(id: number) { this.card.update((c) => ({ ...c, branch_ids: c.branch_ids.includes(id) ? c.branch_ids.filter((x) => x !== id) : [...c.branch_ids, id] })); this.dirty.set(true); }
  docLabel(t: string) { return label(DOC, t); }
  docUrl(t: string, id: number) { return docUrlOf(t, id); }
  statement(id: number, name: string) { return partyStatementUrl('customer', id, name); }
  async prepare() {
    this.loadError.set('');
    try {
      const opts = await this.api.get('/sales/customers/options', {}, { quiet: true });
      this.options.set(opts);
      if (this.cur()) await this.reload();
      else this.card.set({ ...blankCard(), reference: opts.reference, terms_days: String(opts.settings?.payment_days ?? 0) });
      this.ready.set(true);
    } catch (e) { this.loadError.set((e as Error).message); }
  }
  // the card's documents arrive with the card; the ledger tab shows them a page at a time
  docPaging = new Paging(); docs = signal<any[]>([]);
  showDocs() { this.docs.set(this.docPaging.slice(this.saved()?.documents ?? [])); }
  async reload() {
    const s = await this.api.get(`/sales/customers/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s); this.readiness.set(s.readiness); this.showDocs();
    this.card.set({ ...blankCard(), ...s.card, terms_days: String(s.card.terms_days ?? 0), contract_discount: s.card.contract_discount ?? '', credit_policy: s.card.credit_policy ?? '',
      billing: { ...blankCard().billing, ...(s.card.billing ?? {}) }, addresses: s.addresses });
    this.credit.set(await this.api.get('/sales/credit-check', { party_id: this.cur() }, { quiet: true }).catch(() => null));
    this.dirty.set(false);
  }
  private body() { const c = this.card(); return { ...c, request_id: this.cur() ? undefined : this.request }; }
  async preview() {
    this.error.set('');
    try { const p = await this.api.post('/sales/customers/preview', { ...this.body(), id: this.cur() }, { quiet: true }); this.readiness.set(p.readiness); this.dups.set(p.duplicates); }
    catch (e) { this.fail(e); }
  }
  private fail(e: unknown) {
    const x = e as ApiError;
    this.error.set(x.message);
    if (x.details?.field) this.errors.set({ [x.details.field]: x.message });
  }
  async save() {
    this.busy.set(true); this.error.set(''); this.errors.set({});
    try {
      let body: any = this.body();
      try { body = { ...body }; await this.send(body); }
      catch (e) {
        if ((e as ApiError).code !== 'duplicate' || !(e as ApiError).message.includes('سببًا')) throw e;
        const reason = await this.ui.prompt('هوية مكررة', (e as Error).message, 'سبب استثناء التكرار', 'حفظ', { required: true });
        if (!reason) return;
        await this.send({ ...body, duplicate_reason: reason });
      }
    } catch (e) { this.fail(e); } finally { this.busy.set(false); }
  }
  private async send(body: any) {
    const s = this.cur() ? await this.api.put(`/sales/customers/${this.cur()}`, body) : await this.api.post('/sales/customers', body, { quiet: true });
    this.ui.toast(`حُفظت بطاقة العميل ${s.card.reference}`, 'ok');
    await this.cat.load(true);
    if (!this.cur()) { this.rid.set(s.card.id); this.tabs.retarget(this.tabId(), `/sales/customers/${s.card.id}`, s.card.name); }
    await this.reload();
  }
  // only a card no document, entry or voucher ever used; the server checks every use and refuses with what it found
  async remove() {
    const s = this.saved();
    if (!s) return;
    if (!(await this.ui.confirm('حذف بطاقة العميل', `ستُحذف بطاقة «${s.card.name}» (${s.card.reference}) نهائياً. الحذف متاح فقط لبطاقة لم تُستخدم في أي مستند أو قيد أو سند؛ للبطاقة المستخدمة استخدم «إيقاف العميل».`, 'حذف', true))) return;
    this.busy.set(true);
    try {
      await this.api.del(`/sales/customers/${s.card.id}`);
      this.ui.toast(`حُذفت بطاقة العميل ${s.card.reference}`, 'ok');
      await this.cat.load(true);
      this.dirty.set(false);
      this.tabs.close(this.tabId());
    } catch (e) { this.fail(e); } finally { this.busy.set(false); }
  }
  async status(action: 'stop' | 'activate') {
    const reason = await this.ui.prompt(action === 'stop' ? 'إيقاف العميل' : 'إعادة تفعيل العميل', action === 'stop' ? 'يوقف التعاملات الجديدة؛ الديون والقبض باقية.' : 'يعيد إتاحة التعامل الجديد.',
      'السبب', 'تأكيد', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/customers/${this.cur()}/status`, { action, reason }); await this.reload(); await this.cat.load(true); } catch { /* shown */ }
  }
}
