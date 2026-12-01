import { Component, OnInit, inject, signal, input } from '@angular/core';
import { FEATURES } from '../core/features';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

@Component({
  imports: [Icon, Pager],
  selector: 'sales-cycle',
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">البيع والحجز والقبض على قيد اليومية ومحرك المخزون نفسه. فاتورة البيع اليومية من المبيعات ← فاتورة مبيعات، والشحنة بلا قيد من الشحنات ← شحنات المبيعات. اختيار نقد لا يثبت قبضًا، ومدى المؤكد مطالبة مزود حتى التسوية. لا يُرسل شيء إلى الهيئة.</div>
    <div class="filters">
      <label>التاريخ <input class="inp num" type="date" [value]="date()" (input)="date.set($any($event.target).value)" /></label>
      <label>الفرع
        <select class="inp" [value]="branchId()" (change)="branchId.set(+$any($event.target).value)">
          @for (b of lk.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
        </select>
      </label>
      <label>المستودع
        <select class="inp" [value]="warehouseId()" (change)="warehouseId.set(+$any($event.target).value)">
          @for (w of lk.warehouses(); track w.id) { <option [value]="w.id">{{ w.name }}</option> }
        </select>
      </label>
    </div>
    <div class="filters">
      <select class="inp" (change)="itemId.set(+$any($event.target).value)">
        <option value="0">الصنف</option>
        @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
      </select>
      <select class="inp" #cus><option value="">العميل</option>@for (p of customers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select>
      <select class="inp" (change)="cashId.set(+$any($event.target).value)">
        <option value="0">الصندوق أو البنك</option>
        @for (a of cash(); track a.id) { <option [value]="a.id">{{ a.code }} {{ a.name }}</option> }
      </select>
    </div>

    <h3>عرض وحجز وصرف الناقل</h3>
    <div class="filters">
      <input class="inp num" placeholder="أمتار" #qm />
      <button class="btn sm" (click)="plan('quote', cus.value, qm.value)">عرض سعر</button>
      <button class="btn sm" (click)="plan('order', cus.value, qm.value)">أمر بيع</button>
      <button class="btn sm" (click)="reserve(cus.value, qm.value)">حجز</button>
      <input class="inp num" placeholder="رقم الحجز" #rid />
      <button class="btn sm" (click)="release(rid.value, qm.value)">فك حجز</button>
      <button class="btn sm" (click)="dispatch(cus.value, qm.value)"><icon name="wallet" />صرف للناقل</button>
    </div>

    <h3>البيع</h3>
    <div class="filters">
      <select class="inp" #mode>
        <option value="direct">{{ control ? 'مع السيطرة' : 'مع التسليم' }}</option>
        <option value="before">{{ control ? 'فاتورة قبل السيطرة' : 'فاتورة قبل التسليم' }}</option>
        <option value="recognize">{{ control ? 'سيطرة على جزء' : 'تسليم جزء' }}</option>
        <option value="after">{{ control ? 'سيطرة قبل الفوترة' : 'تسليم قبل الفوترة' }}</option>
        <option value="bill">فوترة الجزء</option>
      </select>
      <select class="inp" #kind>
        <option value="simplified">مبسطة لفرد</option>
        <option value="standard">عادية</option>
      </select>
      <input class="inp num" placeholder="صافي" #net />
      <input class="inp num" placeholder="ضريبة" #vat />
      <input class="inp num" placeholder="أمتار" #sm />
      <input class="inp num" placeholder="مستند أصل" #src />
      <input class="inp" style="width:80px" placeholder="العملة" value="SAR" aria-label="عملة البيع" #cur />
      <input class="inp num" style="width:100px" placeholder="سعر الصرف" aria-label="سعر صرف البيع" #fxr />
      <button class="btn sm primary" (click)="sale(mode.value, kind.value, cus.value, net.value, vat.value, sm.value, src.value, cur.value, fxr.value)"><icon name="send" />ترحيل</button>
    </div>

    <h3>مقدم وقبض وتسوية</h3>
    <div class="filters">
      <input class="inp num" placeholder="إجمالي المقدم" #gross />
      <input class="inp num" placeholder="ضريبة المقدم" #avat />
      <button class="btn sm" (click)="advance(cus.value, kind.value, gross.value, avat.value)">دفعة مقدمة</button>
      <input class="inp num" placeholder="مستند المقدم" #aid />
      <input class="inp num" placeholder="مستند الفاتورة" #sid />
      <button class="btn sm" (click)="apply(aid.value, sid.value, gross.value, avat.value)">تطبيق المقدم</button>
    </div>
    <div class="filters">
      <select class="inp" #method>
        <option value="cash">نقد</option><option value="transfer">تحويل</option><option value="mada">مدى</option>
      </select>
      <select class="inp" #status>
        <option value="confirmed">مؤكد</option><option value="pending">معلق</option><option value="failed">فاشل</option>
      </select>
      <input class="inp num" placeholder="المبلغ" #col />
      <input class="inp" placeholder="مرجع" #ref />
      <input class="inp num" placeholder="المسدد بعملة الفاتورة" aria-label="المبلغ المسدد بعملة الفاتورة الأجنبية" #fxa />
      <button class="btn sm" (click)="collect(cus.value, sid.value, method.value, status.value, col.value, ref.value, fxa.value)"><icon name="hand-coins" />قبض</button>
      <input class="inp num" placeholder="رسم التسوية" #fee />
      <button class="btn sm" (click)="settle(ref.value, col.value, fee.value)">تسوية مدى</button>
    </div>

    <h3>إشعار ومرتجع</h3>
    <div class="filters">
      <button class="btn sm" (click)="note(sid.value, cus.value, net.value, vat.value)">إشعار دائن بلا كمية</button>
      <button class="btn sm" (click)="back(sid.value, sm.value)"><icon name="package" />استلام مرتجع</button>
    </div>

    <h3>المستندات</h3>
    <table class="grid"><thead><tr><th>رقم</th><th>النوع</th><th>التاريخ</th><th>القيد</th></tr></thead>
      <tbody>@for (d of docs(); track d.id) {
        <tr><td class="num">{{ d.id }}</td><td>{{ d.kind }} {{ d.mode || '' }} / {{ d.number }}</td><td class="num">{{ d.date }}</td><td class="num">{{ d.entry_number }}</td></tr>
      }</tbody></table>
    <pager [paging]="paging" (changed)="reload()" />
    @if (msg(); as m) { <div class="banner ok">{{ m }}</div> }
  </div></div>`,
})
export class SalesCycle implements OnInit {
  control = FEATURES.control;
  tabId = input<number>();
  private api = inject(Api);
  lk = inject(Lookups);
  date = signal(today());
  branchId = signal(0);
  warehouseId = signal(0);
  itemId = signal(0);
  cashId = signal(0);
  items = signal<any[]>([]);
  customers = signal<any[]>([]);
  cash = signal<any[]>([]);
  docs = signal<any[]>([]);
  msg = signal('');

  async ngOnInit() {
    await this.lk.load();
    const branch = this.lk.branches()[0];
    if (branch) this.branchId.set(branch.id);
    const warehouse = this.lk.warehouses()[0];
    if (warehouse) this.warehouseId.set(warehouse.id);
    const [items, customers, cash] = await Promise.all([
      this.api.get('/items'), this.api.get('/parties', { kind: 'customer' }), this.api.get('/accounts/search', { q: '111' }),
    ]);
    this.items.set(items); this.customers.set(customers); this.cash.set(cash);
    await this.reload();
  }

  private body(extra: Record<string, unknown> = {}) {
    return { date: this.date(), branch_id: this.branchId() || undefined, warehouse_id: this.warehouseId() || undefined, item_id: this.itemId() || undefined, ...extra };
  }
  private done(label: string, r: any) {
    this.msg.set(`${label} ${r.number ?? r.id}${r.entry_number ? ' قيد ' + r.entry_number : ''}`);
  }
  paging = new Paging();
  async reload() { this.docs.set(this.paging.take(await this.api.get('/sales/docs', this.paging.params()))); }
  async plan(kind: string, party: string, metres: string) {
    const r = await this.api.post('/sales/plan', this.body({ kind, party_id: +party, metres }));
    this.done(kind === 'quote' ? 'عرض' : 'أمر', r); await this.reload();
  }
  async reserve(party: string, metres: string) {
    const r = await this.api.post('/sales/reservations', this.body({ party_id: +party, metres }));
    this.msg.set(`حجز ${r.id}`); await this.reload();
  }
  async release(id: string, metres: string) {
    await this.api.post('/sales/reservations/release', { id: +id, metres });
    this.msg.set('فُك الحجز دون قيد');
  }
  async dispatch(party: string, metres: string) {
    const r = await this.api.post('/sales/dispatch', this.body({ party_id: +party, metres }));
    this.done('صرف', r); await this.reload();
  }
  // a sale in another currency states its amounts in that currency with the documented rate of the sale date
  async sale(mode: string, invoiceType: string, party: string, net: string, vat: string, metres: string, source: string, currency = 'SAR', rate = '') {
    const cur = (currency || 'SAR').trim().toUpperCase();
    const r = await this.api.post('/sales/sale', this.body({
      mode, invoice_type: invoiceType, party_id: party ? +party : undefined, net, vat, metres, gross: source && mode === 'bill' ? String((Number(net) || 0) + (Number(vat) || 0)) : undefined,
      source_id: source ? +source : undefined, currency: cur, rate: cur === 'SAR' ? undefined : rate,
    }));
    this.done('بيع', r); await this.reload();
  }
  async advance(party: string, invoiceType: string, gross: string, vat: string) {
    const r = await this.api.post('/sales/advance', this.body({ party_id: +party, invoice_type: invoiceType, gross, vat, cash_account_id: this.cashId() }));
    this.done('مقدم', r); await this.reload();
  }
  async apply(advance: string, sale: string, gross: string, vat: string) {
    const r = await this.api.post('/sales/apply-advance', this.body({ advance_id: +advance, sale_id: +sale, gross, vat }));
    this.done('تطبيق', r); await this.reload();
  }
  // amount: what the bank received in SAR; currencyAmount: what it settles of a foreign invoice (blank for SAR)
  async collect(party: string, sale: string, method: string, status: string, amount: string, ref: string, currencyAmount = '') {
    const r = await this.api.post('/sales/collect', this.body({
      party_id: +party, sale_id: sale ? +sale : undefined, currency_amount: currencyAmount || undefined,
      parts: [{ method, status, amount, account_id: this.cashId() || undefined, ref }],
    }));
    this.done('قبض', r); await this.reload();
  }
  async settle(payment: string, gross: string, fee: string) {
    const r = await this.api.post('/sales/settle', this.body({ payment_id: +payment, gross, fee, bank_account_id: this.cashId() }));
    this.done('تسوية', r); await this.reload();
  }
  async note(sale: string, _party: string, net: string, vat: string) {
    const r = await this.api.post('/sales/credit-note', this.body({ sale_id: +sale, net, vat, invoice_type: 'simplified' }));
    this.done('إشعار', r); await this.reload();
  }
  async back(sale: string, metres: string) {
    const r = await this.api.post('/sales/return', this.body({ sale_id: +sale, metres }));
    this.done('مرتجع', r); await this.reload();
  }
}
