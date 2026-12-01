import { Component, computed, OnInit, inject, input, signal } from '@angular/core';
import { FEATURES } from '../core/features';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { Icon } from '../core/icon';
import { Pager } from '../core/pager';
import { Sliced } from '../purchasing/common';
import { AllocationCompare } from './allocation-compare';

const SCREENS = [
  { id: 'S01', title: 'طلب شراء' },
  { id: 'S02', title: 'الشحنة' },
  { id: 'S03', title: 'الاستلام' },
  { id: 'S04', title: 'فاتورة المورد' },
  { id: 'S05', title: 'التوزيع' },
  { id: 'S07', title: 'غير الموزَّع' },
  { id: 'S08', title: 'مطابقة غير مفوتر' },
  { id: 'S09', title: 'التسوية' },
  { id: 'S10', title: 'المقدمات' },
  { id: 'S11', title: 'إشعارات المورد' },
  { id: 'S12', title: 'بطاقة الصنف' },
  { id: 'S13', title: 'اللفات' },
  { id: 'S14', title: 'كشف المورد' },
  { id: 'S15', title: 'المرتجع' },
  { id: 'S16', title: 'الإقفال والحالات' },
] as const;

@Component({
  imports: [Icon, AllocationCompare, Pager],
  selector: 'purchasing-desk',
  styles: [`
    .strip { display: flex; gap: 4px; flex-wrap: wrap; margin-bottom: 12px; }
    .strip button { font-size: 12px; }
    .strip button.on { background: var(--accent); color: #fff; border-color: var(--accent); }
    h3 { margin: 16px 0 8px; font-size: 14px; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">كل شاشة ترحّل عبر خدمة المشتريات نفسها. المعاينة تُحسب على الخادم بـ dry_run، ولا تُعاد كتابة قيد من الشاشة.</div>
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
      <label>المورد
        <select class="inp" [value]="'' + partyId()" (change)="partyId.set(+$any($event.target).value)">
          <option value="0">—</option>
          @for (p of suppliers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
        </select>
      </label>
      <label>الشحنة
        <select class="inp" [value]="'' + shipId()" (change)="pickShip(+$any($event.target).value)">
          <option value="0">—</option>
          @for (s of ships(); track s.id) { <option [value]="s.id">{{ s.number }} — {{ s.name }}</option> }
        </select>
      </label>
    </div>
    <div class="strip">
      @for (s of screens; track s.id) {
        <button class="btn sm" [class.on]="screen() === s.id" (click)="open(s.id)">{{ s.id }} {{ s.title }}</button>
      }
    </div>
    @if (msg(); as m) { <div class="banner ok">{{ m }}</div> }

    @switch (screen()) {
      @case ('S01') {
        <h3>طلب / عرض / أمر — لا قيد</h3>
        <div class="filters">
          <select class="inp" #planKind>
            <option value="request">طلب شراء</option>
            <option value="quote">عرض سعر</option>
            <option value="order">أمر شراء</option>
          </select>
          <input class="inp" placeholder="ملاحظة" #planNote />
          <button class="btn sm primary" (click)="savePlan(planKind.value, planNote.value)">حفظ الخطة</button>
        </div>
      }
      @case ('S02') {
        <h3>فتح شحنة وتتبع النقل</h3>
        <div class="filters">
          <input class="inp" placeholder="اسم الشحنة" #shipName />
          <select class="inp" #own>
            <option value="in_transit">{{ control ? 'في الطريق — السيطرة انتقلت' : 'في الطريق' }}</option>
            @if (control) { <option value="before_control">قبل السيطرة</option> }
          </select>
          <button class="btn sm primary" (click)="openShip(shipName.value, own.value)">فتح الشحنة</button>
        </div>
        @if (ship(); as s) {
          <div class="filters">
            <input class="inp" placeholder="الناقل" [value]="s.carrier || ''" #car />
            <input class="inp" placeholder="بوليصة" [value]="s.bill_of_lading || ''" #bl />
            <select class="inp" #log>
              <option value="planned">مخطط</option>
              <option value="shipped">شحنت</option>
              <option value="arrived">وصلت</option>
              <option value="cleared">فُسحت</option>
              <option value="delivered">سُلّمت</option>
            </select>
            <button class="btn sm" (click)="patchShip({ carrier: car.value, bill_of_lading: bl.value, logistics_status: log.value })">حفظ النقل</button>
          </div>
        }
      }
      @case ('S03') {
        <h3>استلام إلى المخزون أو غير مفوتر</h3>
        <div class="filters">
          <select class="inp" [value]="itemId()" (change)="itemId.set(+$any($event.target).value)">
            @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
          </select>
          <input class="inp num" placeholder="الأمتار" #recvM />
          <input class="inp" placeholder="باركود اللفة" #bar />
          <select class="inp" #mode><option value="actual">فعلي</option><option value="grni">غير مفوتر</option></select>
          <input class="inp num" placeholder="أصل غير مفوتر" value="" #orig />
          <button class="btn sm primary" (click)="receipt(recvM.value, bar.value, mode.value, orig.value)">ترحيل الاستلام</button>
        </div>
      }
      @case ('S04') {
        <h3>فاتورة المورد</h3>
        <div class="filters">
          <select class="inp" [value]="itemId()" (change)="itemId.set(+$any($event.target).value)">
            @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
          </select>
          <input class="inp num" placeholder="قيمة البضاعة" #g />
          <input class="inp num" placeholder="الأمتار" #m />
          <input class="inp num" placeholder="مشترك" value="0.00" #sh />
          <select class="inp" aria-label="بطاقة خدمة للتكلفة المشتركة" (focus)="loadServices()" (change)="serviceId.set(+$any($event.target).value || null)">
            <option value="" [selected]="!serviceId()">بدون بطاقة خدمة</option>
            @for (sv of services(); track sv.id) { <option [value]="sv.id" [selected]="sv.id === serviceId()">{{ sv.sku }} — {{ sv.name_ar }}</option> }
          </select>
          <input class="inp num" placeholder="ضريبة" value="0.00" [hidden]="!!tx().definition_id" #vat />
          <input class="inp ltr" style="width:80px" aria-label="العملة" placeholder="SAR" [value]="tx().currency" (input)="setTx('currency', $any($event.target).value.toUpperCase())" />
          @if (tx().currency && tx().currency !== 'SAR') { <input class="inp num" style="width:110px" aria-label="سعر الصرف" placeholder="سعر الصرف" [value]="tx().rate" (input)="setTx('rate', $any($event.target).value)" /> }
          <button class="btn sm primary" (click)="invoice(g.value, m.value, sh.value, vat.value)">ترحيل الفاتورة</button>
        </div>
        <div class="filters" style="margin-top:8px">
          <label for="tx-def">المعالجة الضريبية</label>
          <select id="tx-def" class="inp" (focus)="loadTaxes()" (change)="setTx('definition_id', $any($event.target).value)">
            <option value="" [selected]="!tx().definition_id">بدون تعريف (إدخال يدوي قديم)</option>
            @for (d of taxDefs(); track d.id) { <option [value]="d.id" [selected]="String(d.id) === String(tx().definition_id)">{{ d.code }} — {{ d.name_ar }} ({{ d.rate }}%)</option> }
          </select>
          @if (taxDef(); as d) {
            @if (d.reason_required) { <input class="inp" placeholder="سبب الصفرية/الإعفاء/خارج النطاق" [value]="tx().reason" (input)="setTx('reason', $any($event.target).value)" /> }
            <input class="inp num" style="width:90px" aria-label="نسبة الخصم المؤهلة" placeholder="خصم %" [value]="tx().deductible_percent" (input)="setTx('deductible_percent', $any($event.target).value)" />
            <label><input type="checkbox" [checked]="tx().deductible_confirmed" (change)="setTx('deductible_confirmed', $any($event.target).checked)" /> روجعت أهلية الخصم ومستنداته</label>
          }
        </div>
        @if (taxDef()?.mechanism === 'import_paid' || taxDef()?.mechanism === 'import_return') {
          <div class="filters" style="margin-top:8px">
            <input class="inp ltr" placeholder="رقم البيان الجمركي" [value]="tx().customs_reference" (input)="setTx('customs_reference', $any($event.target).value)" />
            <input class="inp ltr" type="date" aria-label="تاريخ البيان" [value]="tx().customs_date" (input)="setTx('customs_date', $any($event.target).value)" />
            <input class="inp num" placeholder="وعاء البيان SAR" [value]="tx().customs_base" (input)="setTx('customs_base', $any($event.target).value)" />
            <input class="inp num" placeholder="ضريبة البيان SAR" [value]="tx().customs_tax" (input)="setTx('customs_tax', $any($event.target).value)" />
            <label><input type="checkbox" [checked]="tx().importer_confirmed" (change)="setTx('importer_confirmed', $any($event.target).checked)" /> المنشأة هي المستورد وفق البيان</label>
            @if (taxDef()?.mechanism === 'import_paid') {
              <select class="inp" aria-label="حساب سداد VAT عند الجمارك" (change)="setTx('payment_account_id', $any($event.target).value)">
                @for (a of payAccounts(); track a.id) { <option [value]="a.id" [selected]="String(a.id) === String(tx().payment_account_id)">{{ a.code }} — {{ a.name }}</option> }
              </select>
            }
          </div>
          <div class="muted">VAT في قيد الفاتورة: {{ taxDef()?.mechanism === 'import_paid' ? (tx().customs_tax || '0.00') + ' (مقابل البنك/الصندوق، خارج رصيد المورد)' : '0.00' }} ·
            إفصاح مسودة الإقرار: {{ taxDef()?.mechanism === 'import_return' ? (tx().customs_tax || '0.00') : '0.00' }}</div>
        }
        @if (taxDef()?.mechanism === 'reverse_charge') {
          <div class="filters" style="margin-top:8px">
            <label><input type="checkbox" [checked]="tx().non_resident" (change)="setTx('non_resident', $any($event.target).checked)" /> المورد غير مقيم لهذه المعاملة</label>
            <label><input type="checkbox" [checked]="tx().service" (change)="setTx('service', $any($event.target).checked)" /> المعاملة خدمة</label>
            <label><input type="checkbox" [checked]="tx().place_in_kingdom" (change)="setTx('place_in_kingdom', $any($event.target).checked)" /> مكان التوريد في المملكة</label>
            <span class="muted">بنود الخدمة تُدخل في «مشترك»؛ قيمة البضاعة صفر.</span>
          </div>
        }
      }
      @case ('S05') {
        <h3>اعتماد التوزيع</h3>
        <div class="filters">
          <select class="inp" #method>
            <option value="financial">مالي</option>
            <option value="metres">أمتار</option>
            <option value="rolls">لفات</option>
            <option value="ability">قدرة</option>
            <option value="margin">هامش</option>
          </select>
          <button class="btn sm" (click)="approve(method.value)">اعتماد</button>
          <button class="btn sm" [disabled]="!ship()" (click)="comparing.set(true)"><icon name="scale" />مقارنة الطرق</button>
        </div>
        @if (comparing() && ship(); as s) {
          <allocation-compare [shipmentId]="s.id" [shipmentNumber]="s.number" [items]="items()"
            (approvedPlan)="msg.set('اعتُمد التوزيع'); comparing.set(false)" (closed)="comparing.set(false)" />
        }
      }
      @case ('S07') {
        <h3>تكلفة مؤهلة بلا شحنة</h3>
        <table class="grid"><thead><tr><th>المستند</th><th>المورد</th><th class="n">المتبقي</th><th></th></tr></thead>
          <tbody>
            @for (u of unallocPg.rows(); track u.id) {
              <tr>
                <td>{{ u.document_number }}</td><td>{{ u.party_name }}</td><td class="n">{{ u.remaining_base }}</td>
                <td><button class="btn sm" [disabled]="!shipId()" (click)="reclass(u.id, u.remaining_base)">إلى الشحنة الحالية</button></td>
              </tr>
            }
          </tbody>
        </table>
        <pager [paging]="unallocPg.paging" (changed)="unallocPg.show()" />
      }
      @case ('S08') {
        <h3>مطابقة بضاعة مستلمة غير مفوترة</h3>
        <div class="filters">
          <input class="inp num" placeholder="معرّف السطر" #gid />
          <input class="inp num" placeholder="الأمتار" #gm />
          <input class="inp num" placeholder="سعر المطابقة" #gr />
          <button class="btn sm primary" (click)="matchGrni(gid.value, gm.value, gr.value)">مطابقة</button>
        </div>
      }
      @case ('S09') {
        <h3>تسوية ذمم المورد</h3>
        <table class="grid"><thead><tr><th>النوع</th><th>المستند</th><th>العملة</th><th class="n">المتبقي</th><th class="n">القيمة</th><th></th></tr></thead>
          <tbody>
            @for (l of lotsPg.rows(); track l.id) {
              <tr>
                <td>{{ l.kind }}</td><td>{{ l.document_number }}</td><td>{{ l.currency }}</td>
                <td class="n">{{ l.remaining_original }}</td><td class="n">{{ l.carrying_base }}</td>
                <td>
                  @if (l.kind === 'payable') {
                    <button class="btn sm" (click)="pay(l)">سداد</button>
                  }
                  @if (l.kind === 'credit') {
                    <button class="btn sm" (click)="collect(l)">تحصيل</button>
                  }
                </td>
              </tr>
            }
          </tbody>
        </table>
        <pager [paging]="lotsPg.paging" (changed)="lotsPg.show()" />
      }
      @case ('S10') {
        <h3>دفعة مقدمة ثم تطبيق أو إلغاء</h3>
        <div class="filters">
          <input class="inp num" placeholder="المبلغ" #adv />
          <input class="inp" placeholder="العملة" value="SAR" #cur />
          <input class="inp num" placeholder="السعر" #rate />
          <button class="btn sm primary" (click)="advance(adv.value, cur.value, rate.value)">ترحيل المقدم</button>
        </div>
        <table class="grid"><thead><tr><th>المستند</th><th>العملة</th><th class="n">المتبقي</th><th></th></tr></thead>
          <tbody>
            @for (l of advPg.rows(); track l.id) {
                <tr>
                  <td>{{ l.document_number }}</td><td>{{ l.currency }}</td><td class="n">{{ l.remaining_original }}</td>
                  <td><button class="btn sm" (click)="cancelAdv(l)">إلغاء المتبقي</button></td>
                </tr>
            }
          </tbody>
        </table>
        <pager [paging]="advPg.paging" (changed)="advPg.show()" />
      }
      @case ('S11') {
        <h3>إشعار دائن أو مدين — بلا حركة أمتار في النطاق السعري</h3>
        <div class="filters">
          <select class="inp" #nk><option value="credit">دائن</option><option value="debit">مدين</option></select>
          <input class="inp num" placeholder="المبلغ" #na />
          <select class="inp" #ns>
            <option value="price">سعر فقط</option>
            <option value="metres">أمتار</option>
            <option value="rolls">لفات</option>
            <option value="source">المصدر كاملًا</option>
          </select>
          <button class="btn sm primary" (click)="note(nk.value, na.value, ns.value)">ترحيل الإشعار</button>
        </div>
      }
      @case ('S12') {
        <h3>بطاقة تقدير مؤرخة</h3>
        <div class="filters">
          <select class="inp" [value]="itemId()" (change)="itemId.set(+$any($event.target).value); loadVal()">
            @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
          </select>
          <input class="inp num" placeholder="التقدير" #est />
          <input class="inp" placeholder="السبب" #why />
          <button class="btn sm primary" (click)="setCard(est.value, why.value)">حفظ البطاقة</button>
          <button class="btn sm" (click)="replay()">إعادة احتساب</button>
        </div>
        @if (val(); as v) {
          <div class="banner">الكمية {{ v.quantity }} · القيمة {{ v.value }} · المتوسط {{ v.average }} · معلّق {{ v.pending_value }}</div>
        }
      }
      @case ('S13') {
        <h3>اللفات</h3>
        <table class="grid"><thead><tr><th>باركود</th><th>رقم المورد</th><th>الحالة</th><th class="n">المتبقي</th><th></th></tr></thead>
          <tbody>
            @for (r of rollsPg.rows(); track r.id) {
              <tr>
                <td>{{ r.barcode }}</td><td>{{ r.supplier_roll_no || '—' }}</td><td>{{ r.status }}</td>
                <td class="n">{{ r.remaining_length }}</td>
                <td>
                  <button class="btn sm" (click)="rollStatus(r.id, 'quarantine')">حجر</button>
                  <button class="btn sm" (click)="rollStatus(r.id, 'available')">إتاحة</button>
                </td>
              </tr>
            }
          </tbody>
        </table>
        <pager [paging]="rollsPg.paging" (changed)="rollsPg.show()" />
      }
      @case ('S14') {
        <h3>كشف المورد كما في التاريخ</h3>
        <div class="filters">
          <button class="btn sm primary" (click)="loadStatement()">تحديث الكشف</button>
        </div>
        @if (statement(); as st) {
          <div class="banner">القيمة {{ st.carrying_base }} · 0–30 {{ st.aging['0-30'] }} · 31–60 {{ st.aging['31-60'] }} · 61–90 {{ st.aging['61-90'] }} · +90 {{ st.aging['90+'] }}</div>
          <table class="grid"><thead><tr><th>النوع</th><th>المستند</th><th>التاريخ</th><th class="n">المتبقي</th><th>الوعاء</th></tr></thead>
            <tbody>@for (i of stPg.rows(); track i.lot_id) {
              <tr><td>{{ i.kind }}</td><td>{{ i.document_number }}</td><td class="num">{{ i.issued }}</td>
                <td class="n">{{ i.remaining_original }}</td><td>{{ i.bucket }}</td></tr>
            }</tbody>
          </table>
          <pager [paging]="stPg.paging" (changed)="stPg.show()" />
        }
      }
      @case ('S15') {
        <h3>مرتجع كمية ثم إشعار مالي منفصل</h3>
        <div class="filters">
          <select class="inp" [value]="itemId()" (change)="itemId.set(+$any($event.target).value)">
            @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name_ar }}</option> }
          </select>
          <input class="inp num" placeholder="الأمتار" #rm />
          <input class="inp num" placeholder="المطالبة" #cl />
          <button class="btn sm primary" (click)="ret(rm.value, cl.value)">مرتجع كمي</button>
        </div>
      }
      @case ('S16') {
        <h3>إقفال الشحنة والحالات الاختيارية</h3>
        <div class="filters">
          <button class="btn sm primary" [disabled]="!shipId()" (click)="closeShip()">إقفال الشحنة</button>
        </div>
        <div class="banner info">الاعتماد المستندي وبضاعة الأمانة مطفأتان حتى يفعّلهما ملف المنشأة. لا تُرسمل تكلفة التمويل بالاسم.</div>
      }
    }
  </div></div>`,
})
export class PurchasingDesk implements OnInit {
  control = FEATURES.control;
  tabId = input<number>();
  screens = SCREENS;
  private api = inject(Api);
  lk = inject(Lookups);
  date = signal(today());
  branchId = signal(0);
  warehouseId = signal(0);
  partyId = signal(0);
  itemId = signal(0);
  shipId = signal(0);
  screen = signal<string>('S02');
  ships = signal<any[]>([]);
  ship = signal<any>(null);
  items = signal<any[]>([]);
  suppliers = signal<any[]>([]);
  lots = signal<any[]>([]);
  unallocated = signal<any[]>([]);
  rolls = signal<any[]>([]);
  val = signal<any>(null);
  statement = signal<any>(null);
  // the lists a page at a time
  unallocPg = new Sliced(() => this.unallocated()); lotsPg = new Sliced(() => this.lots());
  advPg = new Sliced(() => this.lots().filter((l) => l.kind === 'advance')); rollsPg = new Sliced(() => this.rolls());
  stPg = new Sliced(() => this.statement()?.items);
  comparing = signal(false);
  msg = signal('');
  taxDefs = signal<any[]>([]); payAccounts = signal<any[]>([]); String = String;
  services = signal<any[]>([]); serviceId = signal<number | null>(null);
  // service cards open to purchase, for the shared (shipment-eligible) cost line
  async loadServices() {
    if (this.services().length) return;
    try { this.services.set((await this.api.get('/products', { kind: 'service', status: 'active' }, { quiet: true })).rows.filter((r: any) => r.purchasable)); } catch { /* the plain amount stays available */ }
  }
  tx = signal<any>({ definition_id: '', currency: 'SAR', rate: '', reason: '', deductible_percent: '', deductible_confirmed: false, customs_reference: '', customs_date: today(),
    customs_base: '', customs_tax: '', importer_confirmed: false, payment_account_id: '', non_resident: false, service: false, place_in_kingdom: false });
  taxDef = computed(() => this.taxDefs().find((d) => String(d.id) === String(this.tx().definition_id)) ?? null);
  setTx(k: string, v: unknown) { this.tx.update((x: any) => ({ ...x, [k]: v })); }
  async loadTaxes() {
    try {
      const o = await this.api.get('/tax/options', { date: this.date() }, { quiet: true });
      this.taxDefs.set(o.definitions); this.payAccounts.set(o.accounts.payment);
      if (!this.tx().payment_account_id && o.defaults.payment) this.setTx('payment_account_id', String(o.defaults.payment.id));
    } catch { /* the plain VAT box stays available */ }
  }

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
    if (items[0]) this.itemId.set(items[0].id);
    if (suppliers[0]) this.partyId.set(suppliers[0].id);
    await this.reload();
  }

  open(id: string) { this.screen.set(id); this.refresh(); }
  private body(extra: Record<string, unknown> = {}) {
    return { date: this.date(), branch_id: this.branchId() || undefined, party_id: this.partyId() || undefined, ...extra };
  }
  async reload() {
    this.ships.set(await this.api.get('/purchasing/shipments'));
    if (this.shipId()) {
      const s = this.ships().find((x) => x.id === this.shipId());
      if (s) this.ship.set(s);
    }
  }
  async refresh() {
    const id = this.screen();
    if (id === 'S07') this.unallocated.set(await this.api.get('/purchasing/unallocated'));
    if (id === 'S09' || id === 'S10') this.lots.set(await this.api.get('/purchasing/lots', { party_id: this.partyId() || undefined }));
    if (id === 'S12') await this.loadVal();
    if (id === 'S13') this.rolls.set(await this.api.get('/purchasing/rolls', { item_id: this.itemId() || undefined, shipment_id: this.shipId() || undefined }));
    if (id === 'S14') await this.loadStatement();
  }
  pickShip(id: number) {
    this.shipId.set(id);
    this.ship.set(this.ships().find((s) => s.id === id) ?? null);
  }
  async savePlan(kind: string, note: string) {
    const row = await this.api.post('/purchasing/plans', this.body({ kind, note, status: 'draft' }));
    this.msg.set(`حُفظت الخطة ${row.number}`);
  }
  async openShip(name: string, ownership: string) {
    const row = await this.api.post('/purchasing/shipments', this.body({ name, ownership }));
    this.ship.set(row); this.shipId.set(row.id); this.msg.set(`فُتحت الشحنة ${row.number}`);
    await this.reload();
  }
  async patchShip(patch: Record<string, string>) {
    if (!this.shipId()) return;
    const row = await this.api.patch(`/purchasing/shipments/${this.shipId()}`, patch);
    this.ship.set(row); this.msg.set('حُفظ تتبع النقل');
    await this.reload();
  }
  async invoice(amount: string, metres: string, shared: string, vat: string) {
    const ship = this.ship();
    if (!ship) { this.msg.set('افتح شحنة أولًا'); return; }
    const t = this.tx(), def = this.taxDef();
    const lines: any[] = [];
    if (amount && Number(amount) > 0) lines.push({ kind: 'goods', item_id: this.itemId(), amount, metres, ...(def ? {} : { vat }) });
    if (shared && shared !== '0' && shared !== '0.00') lines.push({ kind: 'shared', amount: shared, ...(this.serviceId() ? { service_id: this.serviceId() } : {}) });
    const tax = def ? {
      definition_id: def.id, reason: t.reason || undefined, deductible_percent: t.deductible_percent || undefined, deductible_confirmed: t.deductible_confirmed,
      nature: def.mechanism === 'reverse_charge' ? 'service' : 'goods',
      ...(def.mechanism === 'import_paid' || def.mechanism === 'import_return'
        ? { customs: { reference: t.customs_reference, date: t.customs_date, base: t.customs_base, tax: t.customs_tax, importer_confirmed: t.importer_confirmed } } : {}),
      ...(def.mechanism === 'import_paid' ? { payment_account_id: t.payment_account_id || undefined } : {}),
      ...(def.mechanism === 'reverse_charge' ? { rcm: { non_resident: t.non_resident, service: t.service, place_in_kingdom: t.place_in_kingdom } } : {}),
    } : undefined;
    const row = await this.api.post('/purchasing/invoices', this.body({
      party_id: this.partyId() || ship.supplier_id, shipment_id: ship.id, lines, tax,
      ...(t.currency && t.currency !== 'SAR' ? { currency: t.currency, rate: t.rate } : {}),
    }));
    this.msg.set(`فاتورة ${row.number} قيد ${row.entry_number}`);
  }
  async approve(method: string) {
    if (!this.shipId()) return;
    const row = await this.api.post('/purchasing/allocations', { shipment_id: this.shipId(), method });
    this.msg.set(row.unchanged ? 'التوزيع المعتمد لم يتغير' : `اعتُمد التوزيع`);
  }
  async receipt(metres: string, barcode: string, mode: string, original: string) {
    const lines: any[] = [{ item_id: this.itemId(), metres, ...(barcode ? { rolls: [{ metres, barcode }] } : {}), ...(original ? { original } : {}) }];
    const row = await this.api.post('/purchasing/receipts', {
      date: this.date(), warehouse_id: this.warehouseId(), shipment_id: this.shipId() || undefined, mode, lines,
    });
    this.msg.set(`استلام ${row.number}`);
    await this.loadVal();
  }
  async reclass(scopeId: number, amount: string) {
    const row = await this.api.post('/purchasing/unallocated/reclass', this.body({
      scope_id: scopeId, shares: [{ shipment_id: this.shipId(), amount }],
    }));
    this.msg.set(`أُعيد التصنيف ${row.number}`);
    await this.refresh();
  }
  async matchGrni(id: string, metres: string, rate: string) {
    const row = await this.api.post('/purchasing/grni-matches', this.body({
      grni_id: +id, metres, rate: rate || undefined,
    }));
    this.msg.set(`مطابقة ${row.number} — اقتناء ${row.historical_acquisition_base}`);
  }
  async pay(lot: any) {
    const row = await this.api.post('/purchasing/payments', this.body({
      payable_id: lot.id, amount: lot.remaining_original, cash_account_id: this.lk.branches().find((b) => b.id === this.branchId())?.cash_account_id,
      currency: lot.currency,
    }));
    this.msg.set(`سداد ${row.number}`);
    await this.refresh();
  }
  async collect(lot: any) {
    const row = await this.api.post('/purchasing/credits/collect', this.body({
      credit_id: lot.id, amount: lot.remaining_original, cash_account_id: this.lk.branches().find((b) => b.id === this.branchId())?.cash_account_id,
      currency: lot.currency,
    }));
    this.msg.set(`تحصيل ${row.number}`);
    await this.refresh();
  }
  async advance(amount: string, currency: string, rate: string) {
    const cash = this.lk.branches().find((b) => b.id === this.branchId())?.cash_account_id;
    const row = await this.api.post('/purchasing/advances', this.body({
      amount, currency, rate: rate || undefined, cash_account_id: cash,
    }));
    this.msg.set(`مقدم ${row.number}`);
    await this.refresh();
  }
  async cancelAdv(lot: any) {
    const cash = this.lk.branches().find((b) => b.id === this.branchId())?.cash_account_id;
    const row = await this.api.post('/purchasing/advances/cancel', this.body({ advance_id: lot.id, cash_account_id: cash }));
    this.msg.set(`أُلغي المقدم ${row.number}`);
    await this.refresh();
  }
  async note(kind: string, amount: string, scope: string) {
    const row = await this.api.post('/purchasing/notes', this.body({ kind, amount, scope }));
    this.msg.set(`إشعار ${row.number} — ${row.lot_kind}`);
  }
  async loadVal() {
    if (!this.itemId()) { this.val.set(null); return; }
    this.val.set(await this.api.get(`/purchasing/items/${this.itemId()}`));
  }
  async setCard(estimate: string, reason: string) {
    await this.api.post('/purchasing/cards', this.body({ item_id: this.itemId(), estimate, reason }));
    this.msg.set('حُفظت البطاقة');
    await this.loadVal();
  }
  async replay() {
    const row = await this.api.post('/purchasing/recalculate', this.body({ item_id: this.itemId() }));
    this.msg.set(row.journal === false ? 'لا فرق لإعادة الاحتساب' : `أُعيد الاحتساب ${row.number}`);
    await this.loadVal();
  }
  async rollStatus(id: number, status: string) {
    await this.api.post(`/purchasing/rolls/${id}/status`, { status });
    this.msg.set(`حالة اللفة ${status}`);
    await this.refresh();
  }
  async loadStatement() {
    if (!this.partyId()) { this.statement.set(null); return; }
    this.statement.set(await this.api.get('/purchasing/statement', { party_id: this.partyId(), date: this.date() }));
  }
  async ret(metres: string, claim: string) {
    const row = await this.api.post('/purchasing/returns', this.body({
      warehouse_id: this.warehouseId(), item_id: this.itemId(), metres, claim,
    }));
    this.msg.set(`مرتجع ${row.number}`);
  }
  async closeShip() {
    const row = await this.api.post(`/purchasing/shipments/${this.shipId()}/close`);
    this.msg.set(row.closed ? 'أُقفلت الشحنة' : 'لم تُقفل');
    await this.reload();
  }
}
