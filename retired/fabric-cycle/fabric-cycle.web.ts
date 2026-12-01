import { Component, OnInit, inject, signal, input } from '@angular/core';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { today } from '../core/fmt';
import { Icon } from '../core/icon';

@Component({
  imports: [Icon],
  selector: 'fabric-cycle',
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">هذه دورة الشحنة والاستلام والبيع على قيد اليومية نفسه. فاتورة المشتريات والبيع المباشرة ما زالت ترحّل كما هي. شحنة المتابعة التي لا تؤثر على القيود موجودة في الشحنات. لا يُحذف مستند مرحّل؛ التصحيح عكس مرتبط.</div>
    <div class="filters">
      <label>التاريخ <input class="inp num" type="date" [value]="date()" (input)="date.set($any($event.target).value)" /></label>
      <label>الفرع
        <select class="inp" [value]="branchId()" (change)="branchId.set(+$any($event.target).value)">
          @for (b of lk.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
        </select>
      </label>
    </div>

    <h3>التكلفة التقديرية للمتر</h3>
    <div class="filters">
      <select class="inp" (change)="itemId.set(+$any($event.target).value); loadVal()">
        <option value="0">الصنف</option>
        @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
      </select>
      <input class="inp num" placeholder="تقدير المتر" #est />
      <input class="inp" placeholder="سبب التعديل" #why />
      <button class="btn sm" (click)="estimate(est.value, why.value)"><icon name="save" />حفظ التقدير</button>
    </div>
    @if (val(); as v) {
      <div class="banner">الكمية {{ v.quantity }} · القيمة {{ v.value }} · المتوسط {{ v.average }} · آخر فعلي {{ v.last_actual || '—' }} · معلق {{ v.pending_qty }} / {{ v.pending_value }} · التقدير {{ v.estimate || '—' }} · إصدار {{ v.version }}</div>
    }

    <h3>توزيع تكلفة مشتركة — مقارنة، واعتماد خطة واحدة عند الاستلام</h3>
    <div class="filters">
      <select class="inp" #method>
        <option value="financial">مالي</option><option value="metres">أمتار</option><option value="rolls">لفات</option>
        <option value="ability">قدرة على التحمل</option><option value="margin">هامش موحد</option><option value="manual">يدوي</option><option value="turnover">تصريف متوقع</option>
      </select>
      <input class="inp num" placeholder="المشترك" value="500.00" #shared />
    </div>
    <div class="muted">المثال المرجعي معبأ: أ 1,500.00 و10 لفات و500 متر، ب 375.00 و5 لفات و150 متر. اليدوي 70/30 يكتب 350 و150.</div>
    <div class="filters">
      <input class="inp num" placeholder="أ مباشر" value="1500.00" #ad />
      <input class="inp num" placeholder="أ أمتار" value="500.00" #am />
      <input class="inp num" placeholder="أ لفات" value="10.00" #ar />
      <input class="inp num" placeholder="أ بيع" value="2500.00" #arev />
      <input class="inp num" placeholder="أ يدوي" value="350.00" #au />
    </div>
    <div class="filters">
      <input class="inp num" placeholder="ب مباشر" value="375.00" #bd />
      <input class="inp num" placeholder="ب أمتار" value="150.00" #bm />
      <input class="inp num" placeholder="ب لفات" value="5.00" #br />
      <input class="inp num" placeholder="ب بيع" value="750.00" #bs />
      <input class="inp num" placeholder="ب يدوي" value="150.00" #bu />
      <button class="btn sm" (click)="allocate(method.value, shared.value, ad.value, am.value, ar.value, arev.value, au.value, bd.value, bm.value, br.value, bs.value, bu.value)">اعرض الحصص</button>
    </div>
    @if (shares(); as s) {
      <div class="banner ok">{{ s.method }} — @for (x of s.shares; track x.key) { {{ x.key }}: {{ x.amount }} } @if (s.note) { · {{ s.note }} }</div>
    }

    <h3>شحنة ثم استلام</h3>
    <div class="filters">
      <select class="inp" #sup><option value="">المورد</option>@for (p of suppliers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select>
      <input class="inp num" placeholder="مبلغ البند" #goods />
      <input class="inp num" placeholder="الأمتار" #metres />
      <input class="inp num" placeholder="مشترك غير مسترد" value="0.00" #pool />
      <input class="inp num" placeholder="ضريبة مستردة" value="0.00" #vat />
      <button class="btn sm primary" (click)="shipment(sup.value, goods.value, metres.value, pool.value, vat.value)"><icon name="send" />ترحيل الشحنة</button>
    </div>
    <div class="filters">
      <input class="inp num" placeholder="تكلفة الاستلام" #rcost />
      <input class="inp num" placeholder="أمتار الاستلام" #rm />
      <button class="btn sm primary" (click)="receipt(rcost.value, rm.value)"><icon name="package" />استلام إلى المخزون</button>
    </div>

    <h3>البيع</h3>
    <div class="filters">
      <select class="inp" #mode>
        <option value="direct">بيع مع السيطرة</option>
        <option value="before">فاتورة قبل السيطرة</option>
        <option value="recognize">سيطرة على جزء</option>
        <option value="after">سيطرة قبل الفوترة</option>
        <option value="bill">فوترة الجزء المسيطر</option>
      </select>
      <select class="inp" #cus><option value="">العميل</option>@for (p of customers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }</select>
      <input class="inp num" placeholder="صافي" #net />
      <input class="inp num" placeholder="ضريبة" #svat />
      <input class="inp num" placeholder="أمتار" #sm />
      <input class="inp num" placeholder="مستند أصل" #src />
      <button class="btn sm primary" (click)="sale(mode.value, cus.value, net.value, svat.value, sm.value, src.value)"><icon name="send" />ترحيل البيع</button>
    </div>

    <h3>دفعة وتحصيل</h3>
    <div class="filters">
      <select class="inp" (change)="cashId.set(+$any($event.target).value)">
        <option value="0">الصندوق أو البنك</option>
        @for (a of cash(); track a.id) { <option [value]="a.id">{{ a.code }} {{ a.name }}</option> }
      </select>
      <input class="inp num" placeholder="إجمالي الدفعة" #gross />
      <input class="inp num" placeholder="ضريبة الدفعة" #avat />
      <button class="btn sm" (click)="advance(cus.value, gross.value, avat.value)">دفعة مقدمة</button>
      <input class="inp num" placeholder="تحصيل" #col />
      <button class="btn sm" (click)="collect(cus.value, col.value)">تحصيل</button>
    </div>

    <h3>المستندات</h3>
    <table class="grid"><thead><tr><th>رقم</th><th>النوع</th><th>التاريخ</th><th>القيد</th><th></th></tr></thead>
      <tbody>@for (d of docs(); track d.id) {
        <tr><td class="num">{{ d.number }}</td><td>{{ label(d) }}</td><td class="num">{{ d.date }}</td><td class="num">{{ d.entry_number }}</td>
          <td>@if (d.kind !== 'reversal') { <button class="btn sm" (click)="reverse(d)"><icon name="undo" />عكس</button> }</td></tr>
      }</tbody></table>
    @if (msg(); as m) { <div class="banner ok">{{ m }}</div> }
  </div></div>`,
})
export class FabricCycle implements OnInit {
  tabId = input<number>();
  private api = inject(Api);
  private ui = inject(Ui);
  lk = inject(Lookups);
  date = signal(today());
  branchId = signal(0);
  itemId = signal(0);
  cashId = signal(0);
  items = signal<any[]>([]);
  suppliers = signal<any[]>([]);
  customers = signal<any[]>([]);
  cash = signal<any[]>([]);
  docs = signal<any[]>([]);
  val = signal<any>(null);
  shares = signal<any>(null);
  msg = signal('');
  async ngOnInit() {
    await this.lk.load();
    const first = this.lk.branches()[0];
    if (first) this.branchId.set(first.id);
    const [items, suppliers, customers, cash] = await Promise.all([
      this.api.get('/items'), this.api.get('/parties', { kind: 'supplier' }), this.api.get('/parties', { kind: 'customer' }),
      this.api.get('/accounts/search', { q: '111' }),
    ]);
    this.items.set(items); this.suppliers.set(suppliers); this.customers.set(customers); this.cash.set(cash);
    await this.reload();
  }

  label(d: any) {
    const names: Record<string, string> = { shipment: 'شحنة', receipt: 'استلام', sale: 'بيع', advance: 'دفعة', collection: 'تحصيل', reversal: 'عكس' };
    const modes: Record<string, string> = { direct: 'مع السيطرة', before: 'قبل السيطرة', recognize: 'جزء سيطرة', after: 'قبل الفوترة', bill: 'فوترة' };
    return `${names[d.kind] ?? d.kind}${d.mode ? ' · ' + (modes[d.mode] ?? d.mode) : ''}`;
  }

  private body(extra: Record<string, unknown> = {}) {
    return { date: this.date(), branch_id: this.branchId() || undefined, ...extra };
  }

  async reload() { this.docs.set(await this.api.get('/fabric/docs')); }
  async loadVal() {
    if (!this.itemId()) { this.val.set(null); return; }
    this.val.set(await this.api.get(`/fabric/items/${this.itemId()}`));
  }
  async estimate(estimate: string, reason: string) {
    const version = this.val()?.version ?? 0;
    await this.api.post('/fabric/estimate', { item_id: this.itemId(), estimate, reason, version });
    await this.loadVal();
    this.msg.set('حُفظ التقدير دون قيد وبدون تغيير المتوسط');
  }
  async allocate(method: string, shared: string, ad: string, am: string, ar: string, as: string, au: string, bd: string, bm: string, br: string, bs: string, bu: string) {
    this.shares.set(await this.api.post('/fabric/allocate', {
      method, shared,
      lines: [
        { key: 'أ', direct: ad, metres: am, rolls: ar, revenue: as },
        { key: 'ب', direct: bd, metres: bm, rolls: br, revenue: bs },
      ],
      manual: { 'أ': au, 'ب': bu },
      clearance_qty: '0.00', buy: '0.00', clear_price: '0.00',
    }));
  }
  async shipment(party: string, amount: string, metres: string, shared: string, vat: string) {
    const r = await this.api.post('/fabric/shipment', this.body({
      party_id: +party, shared, vat, lines: [{ item_id: this.itemId(), amount, metres }],
    }));
    this.msg.set(`شحنة ${r.number} قيد ${r.entry_number}`);
    await this.reload();
  }
  async receipt(cost: string, metres: string) {
    const r = await this.api.post('/fabric/receipt', this.body({ lines: [{ item_id: this.itemId(), cost, metres }] }));
    this.msg.set(`استلام ${r.number} قيد ${r.entry_number}`);
    await this.loadVal(); await this.reload();
  }
  async sale(mode: string, party: string, net: string, vat: string, metres: string, source: string) {
    const r = await this.api.post('/fabric/sale', this.body({
      mode, party_id: party ? +party : undefined, item_id: this.itemId(), net, vat, metres, source_id: source ? +source : undefined,
    }));
    this.msg.set(`بيع ${r.number} قيد ${r.entry_number}`);
    await this.loadVal(); await this.reload();
  }
  async advance(party: string, gross: string, vat: string) {
    const r = await this.api.post('/fabric/advance', this.body({ party_id: +party, gross, vat, cash_account_id: this.cashId() }));
    this.msg.set(`دفعة ${r.number} قيد ${r.entry_number}`);
    await this.reload();
  }
  async collect(party: string, amount: string) {
    const r = await this.api.post('/fabric/collect', this.body({ party_id: +party, amount, cash_account_id: this.cashId() }));
    this.msg.set(`تحصيل ${r.number} قيد ${r.entry_number} دون إعادة البيع`);
    await this.reload();
  }
  async reverse(d: any) {
    const reason = await this.ui.prompt('عكس المستند', 'العكس قيد مرتبط ولا يحذف المستند.', 'السبب', 'عكس', { required: true, danger: true });
    if (!reason) return;
    const r = await this.api.post(`/fabric/${d.id}/reverse`, this.body({ reason }));
    this.msg.set(`عكس ${r.number} قيد ${r.entry_number}`);
    await this.loadVal(); await this.reload();
  }
}
