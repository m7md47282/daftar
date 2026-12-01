import { Component, OnInit, inject, signal, input } from '@angular/core';
import { FEATURES } from '../core/features';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { Icon } from '../core/icon';
import { Pager } from '../core/pager';
import { Sliced } from '../purchasing/common';
import { AllocationCompare } from './allocation-compare';

@Component({
  imports: [Icon, AllocationCompare, Pager],
  selector: 'purchasing-cycle',
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">فاتورة المشتريات تبقى في حساب التصفية حتى الاستلام. التوزيع المعتمد يحدد حصة التكلفة المشتركة، والمتوسط يُحسب على مستوى الشركة. هذه شحنة تكلفة محاسبية. شحنة المتابعة بلا قيد موجودة في الشحنات ← شحنات المشتريات.</div>
    <div class="filters">
      <label>التاريخ <input class="inp num" type="date" [value]="date()" (input)="date.set($any($event.target).value)" /></label>
      <label>الفرع
        <select class="inp" [value]="branchId()" (change)="branchId.set(+$any($event.target).value)">
          @for (b of lk.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
        </select>
      </label>
      <label>المستودع
        <select class="inp" [value]="warehouseId()" (change)="warehouseId.set(+$any($event.target).value)">
          @for (w of warehouses(); track w.id) { <option [value]="w.id">{{ w.name }}</option> }
        </select>
      </label>
    </div>

    <h3>شحنة</h3>
    <div class="filters">
      <select class="inp" #sup>
        <option value="">المورد</option>
        @for (p of suppliers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
      </select>
      <input class="inp" placeholder="اسم الشحنة" #shipName />
      <select class="inp" #own>
        <option value="in_transit">{{ control ? 'في الطريق — السيطرة انتقلت' : 'في الطريق' }}</option>
        @if (control) { <option value="before_control">قبل السيطرة</option> }
        <option value="received">مستلمة</option>
      </select>
      <button class="btn sm primary" (click)="openShip(sup.value, shipName.value, own.value)"><icon name="truck" />فتح الشحنة</button>
    </div>
    @if (shipment(); as s) {
      <div class="banner">شحنة {{ s.number }} — {{ s.name }} — {{ ownership(s.ownership) }}</div>
    }

    <h3>فاتورة المورد</h3>
    <div class="filters">
      <select class="inp" [value]="itemId()" (change)="itemId.set(+$any($event.target).value); loadVal()">
        <option value="0">الصنف</option>
        @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
      </select>
      <input class="inp num" placeholder="قيمة البضاعة" #goods />
      <input class="inp num" placeholder="الأمتار" #metres />
      <input class="inp num" placeholder="تكلفة مشتركة" value="0.00" #shared />
      <input class="inp num" placeholder="ضريبة مستردة" value="0.00" #vat />
      <button class="btn sm primary" (click)="invoice(goods.value, metres.value, shared.value, vat.value)"><icon name="send" />ترحيل الفاتورة</button>
    </div>

    <h3>اعتماد التوزيع ثم الاستلام</h3>
    <div class="filters">
      <select class="inp" #method>
        <option value="financial">مالي</option>
        <option value="metres">أمتار</option>
        <option value="rolls">لفات</option>
        <option value="ability">قدرة على التحمل</option>
        <option value="margin">هامش موحد</option>
      </select>
      <button class="btn sm" (click)="approve(method.value)">اعتماد التوزيع</button>
      <button class="btn sm" [disabled]="!shipment()" (click)="comparing.set(true)"><icon name="scale" />مقارنة الطرق</button>
      <input class="inp num" placeholder="أمتار الاستلام" #recv />
      <button class="btn sm primary" (click)="receipt(recv.value)"><icon name="package" />استلام إلى المخزون</button>
    </div>
    @if (comparing() && shipment(); as s) {
      <allocation-compare [shipmentId]="s.id" [shipmentNumber]="s.number" [items]="items()"
        (approvedPlan)="afterPlan($event)" (closed)="comparing.set(false)" />
    }
    @if (shares(); as rows) {
      <div class="banner ok">@for (x of rows; track x.item_id) { صنف {{ x.item_id }}: {{ x.amount }} }</div>
    }
    @if (val(); as v) {
      <div class="banner">الكمية {{ v.quantity }} · القيمة {{ v.value }} · المتوسط {{ v.average }} · تكلفة البضاعة {{ v.cogs }} · التقريب {{ v.rounding }}</div>
    }

    <h3>المستندات</h3>
    <table class="grid"><thead><tr><th>الشحنة</th><th>النوع</th><th>الرقم</th><th>التاريخ</th><th>القيد</th></tr></thead>
      <tbody>@for (d of docsPg.rows(); track d.id) {
        <tr><td>{{ d.shipment_number || '—' }}</td><td>{{ kind(d.kind) }}</td><td class="num">{{ d.number }}</td><td class="num">{{ d.date }}</td><td class="num">{{ d.entry_number }}</td></tr>
      }</tbody></table>
    <pager [paging]="docsPg.paging" (changed)="docsPg.show()" />
    @if (msg(); as m) { <div class="banner ok">{{ m }}</div> }
  </div></div>`,
})
export class PurchasingCycle implements OnInit {
  control = FEATURES.control;
  tabId = input<number>();
  private api = inject(Api);
  lk = inject(Lookups);
  date = signal(today());
  branchId = signal(0);
  warehouseId = signal(0);
  itemId = signal(0);
  shipment = signal<any>(null);
  items = signal<any[]>([]);
  suppliers = signal<any[]>([]);
  docs = signal<any[]>([]);
  docsPg = new Sliced(() => this.docs());
  val = signal<any>(null);
  shares = signal<any[] | null>(null);
  comparing = signal(false);
  msg = signal('');

  warehouses() {
    const branch = this.branchId();
    return this.lk.warehouses().filter((w) => !branch || w.branch_id === branch);
  }

  async ngOnInit() {
    await this.lk.load();
    const first = this.lk.branches()[0];
    if (first) this.branchId.set(first.id);
    const wh = this.warehouses()[0];
    if (wh) this.warehouseId.set(wh.id);
    const [items, suppliers] = await Promise.all([
      this.api.get('/items'), this.api.get('/parties', { kind: 'supplier' }),
    ]);
    this.items.set(items);
    this.suppliers.set(suppliers);
    if (items[0]) { this.itemId.set(items[0].id); await this.loadVal(); }
    const ships = await this.api.get('/purchasing/shipments');
    const open = ships.find((s: any) => !s.closed);
    if (open) this.shipment.set(open);
    await this.reload();
  }

  ownership(v: string) {
    return ({ before_control: this.control ? 'قبل السيطرة' : 'في الطريق', in_transit: 'في الطريق', received: 'مستلمة' } as Record<string, string>)[v] ?? v;
  }
  kind(v: string) {
    return ({ invoice: 'فاتورة', receipt: 'استلام', allocation: 'توزيع' } as Record<string, string>)[v] ?? v;
  }

  private body(extra: Record<string, unknown> = {}) {
    return { date: this.date(), branch_id: this.branchId() || undefined, ...extra };
  }

  async reload() { this.docs.set(await this.api.get('/purchasing/docs')); }
  async loadVal() {
    if (!this.itemId()) { this.val.set(null); return; }
    this.val.set(await this.api.get(`/purchasing/items/${this.itemId()}`));
  }
  async openShip(party: string, name: string, ownership: string) {
    const row = await this.api.post('/purchasing/shipments', this.body({
      name, party_id: party ? +party : undefined, ownership,
    }));
    this.shipment.set(row);
    this.msg.set(`فُتحت الشحنة ${row.number}`);
  }
  async invoice(amount: string, metres: string, shared: string, vat: string) {
    const ship = this.shipment();
    if (!ship) { this.msg.set('افتح شحنة أولًا'); return; }
    const lines: any[] = [{ kind: 'goods', item_id: this.itemId(), amount, metres, vat }];
    if (shared && shared !== '0' && shared !== '0.00') lines.push({ kind: 'shared', amount: shared });
    const row = await this.api.post('/purchasing/invoices', this.body({
      party_id: ship.supplier_id, shipment_id: ship.id, lines,
    }));
    this.msg.set(`فاتورة ${row.number} قيد ${row.entry_number}`);
    await this.reload();
  }
  async approve(method: string) {
    const ship = this.shipment();
    if (!ship) return;
    const row = await this.api.post('/purchasing/allocations', { shipment_id: ship.id, method });
    this.shares.set(row.shares ?? null);
    this.msg.set(row.unchanged ? 'التوزيع المعتمد لم يتغير' : `اعتُمد التوزيع ${method}`);
  }

  afterPlan(row: any) {
    this.shares.set(row.shares ?? null);
    this.msg.set(row.method === 'plan' ? 'اعتُمدت خطة توزيع مركّبة' : `اعتُمد التوزيع ${row.method}`);
  }
  async receipt(metres: string) {
    const ship = this.shipment();
    if (!ship) return;
    const row = await this.api.post('/purchasing/receipts', {
      date: this.date(), warehouse_id: this.warehouseId(), shipment_id: ship.id,
      lines: [{ item_id: this.itemId(), metres }],
    });
    this.msg.set(`استلام ${row.number} قيد ${row.entry_number}`);
    await this.loadVal();
    await this.reload();
  }
}
