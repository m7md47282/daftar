import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FEATURES } from '../core/features';
import { requestId } from '../core/request-id';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { today } from '../core/fmt';
import { PurchasingCatalog, cents, centsText, fmt, fmtQty, lineNet, milli } from './common';

// A new purchase invoice (/purchases/invoices/new, ?order=, ?shipment=, ?draft=), laid out as the supplier's invoice
// reads: who and when on top, the lines, the tax, the totals. Everything that can be known is filled in as it is chosen:
// the supplier's currency and payment days from its card, each item's purchase unit and a price (this supplier's last
// price for it, else the card's), the metres a unit makes, the due date. The supplier's invoice stays the source of
// what is posted: every suggestion can be overwritten. Review shows the effect from the server before posting.

export const LIST = '/purchases/invoices';
const KIND: Record<string, string> = { goods: 'بضاعة', direct: 'تكلفة على صنف محدد', shared: 'أصل — تُوزع على الأصناف', asset: 'أصل — بدون توزيع', ineligible: 'مصروف' };
const TERMS = [0, 7, 10, 15, 30, 45, 60, 90];

type Unit = { id: number; key: string; name_ar: string; conversion: 'base' | 'fixed' | 'variable'; factor: string | null };
type ILine = {
  kind: 'goods' | 'direct' | 'shared' | 'asset' | 'ineligible'; item_id: number | null; service_id: number | null; unit_id: number | null; units: Unit[];
  quantity: string; price: string; amount: string; discount: string; metres: string; description: string;
  order_line_id: number | null; ordered?: string; billed?: string; remaining?: string | null; unit_name?: string;
  order_discount?: string; discount_taken?: string; price_reason?: string;
  line_tax?: string; line_reason?: string; line_pct?: string; line_conf?: boolean;
  // where the price came from, shown under it; the discount as typed (amount or percent); details open
  hint?: string; disc_mode?: 'amount' | 'percent'; disc_value?: string; open?: boolean; label?: string;
};

function discountShare(l: ILine, now: string) {
  const d = cents(l.order_discount ?? '0') ?? 0n, taken = cents(l.discount_taken ?? '0') ?? 0n;
  const ordered = milli(l.ordered ?? '0') ?? 0n, billed = milli(l.billed ?? '0') ?? 0n, q = milli(now) ?? 0n;
  if (d === 0n || q <= 0n || ordered <= 0n) return '0';
  if (billed + q >= ordered) return centsText(d - taken);
  return centsText((d * (billed + q) * 2n + ordered) / (ordered * 2n) - taken);
}
const newLine = (kind: ILine['kind'] = 'goods'): ILine => ({ kind, item_id: null, service_id: null, unit_id: null, units: [], quantity: '', price: '', amount: '',
  discount: '0', metres: '', description: '', order_line_id: null, disc_mode: 'amount', disc_value: '' });
// a purchase tax invoice's VAT is reclaimed by default (the input rule); the share can still be changed in the extra data
const TAX0 = { definition_id: '', reason: '', deductible_percent: '100', deductible_confirmed: true, customs_reference: '', customs_date: '', customs_base: '', customs_tax: '',
  importer_confirmed: false, payment_account_id: '', non_resident: false, service: false, place_in_kingdom: false };
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const num = (s: string | null | undefined) => { const n = Number(String(s ?? '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.')); return isFinite(n) ? n : NaN; };
// half-up to two places, as text
const r2 = (n: number) => (Math.round((n + Number.EPSILON) * 100) / 100).toFixed(2);
const r3 = (n: number) => String(Math.round((n + Number.EPSILON) * 1000) / 1000);

@Component({
  selector: 'purchase-invoice-card',
  imports: [Icon],
  styles: [`
    .crumbs { color: var(--ink-3); font-size: 13px; }
    .ltr { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; }
    .err { color: var(--danger); font-size: 12.5px; }
    .hint { color: var(--ink-3); font-size: 12px; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .head h1 { font-size: 21px; margin: 0; }
    .grid3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 16px; }
    .fld { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .fld > label { font-size: 12.5px; color: var(--ink-2); display: flex; justify-content: space-between; gap: 6px; }
    .fld > label a { color: var(--accent); cursor: pointer; }
    .fld .inp { width: 100%; }
    .sep { border: 0; border-top: 1px solid var(--line-soft); margin: 4px 0; }
    .facts { display: flex; gap: 6px 14px; flex-wrap: wrap; font-size: 12.5px; color: var(--ink-3); }
    .facts b { color: var(--ink-2); font-weight: 600; }
    .sec { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
    .sec h2 { font-size: 16px; margin: 0; }
    table.items { width: 100%; border-collapse: collapse; }
    table.items th { text-align: start; font-weight: 500; font-size: 12.5px; color: var(--ink-3); padding: 8px 6px; border-bottom: 1px solid var(--line); background: var(--surface-2); }
    table.items td { padding: 8px 6px 2px; vertical-align: top; }
    table.items tr.main td { border-top: 1px solid var(--line-soft); }
    table.items .inp { width: 100%; }
    table.items .n { text-align: left; direction: ltr; }
    .c-no { width: 32px; color: var(--ink-3); text-align: center; padding-top: 16px !important; font-variant-numeric: tabular-nums; } .c-kind { width: 13%; } .c-item { width: 28%; } .c-unit { width: 12%; } .c-qty { width: 11%; } .c-price { width: 13%; } .c-net { width: 12%; text-align: left; }
    .net { padding-top: 9px; text-align: left; font-variant-numeric: tabular-nums; font-weight: 600; }
    .under { display: block; font-size: 11.5px; color: var(--ink-3); margin-top: 3px; min-height: 14px; }
    .under.warn { color: #9a6700; }
    .lnk { background: none; border: 0; color: var(--accent); cursor: pointer; padding: 6px 4px; font: inherit; font-size: 13px; }
    .lnk.del { color: var(--ink-3); }
    .details td { padding: 4px 6px 12px; }
    .dbox { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 14px; background: var(--surface-2); border-radius: 8px; padding: 10px 12px; }
    .dbox .wide { grid-column: span 2; }
    .ctl-skip { margin-top: 6px; padding: 8px 10px; border-radius: 8px; background: #fff7e6; border: 1px solid #f3d28b; color: #7a4b00; font-size: 13px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: space-between; }
    .addrow { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 4px; }
    .addrow .more { display: flex; gap: 4px; flex-wrap: wrap; }
    .taxrow { display: flex; gap: 16px; align-items: flex-end; flex-wrap: wrap; }
    .taxrow .fld { min-width: 260px; }
    .chk { display: inline-flex; align-items: center; gap: 8px; font-size: 13.5px; padding-bottom: 8px; cursor: pointer; }
    details.more-data > summary { cursor: pointer; color: var(--ink-2); font-size: 13.5px; padding: 6px 0; }
    .bottom { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 420px); gap: 24px; align-items: start; }
    .totals { display: grid; grid-template-columns: 1fr auto; gap: 8px 16px; font-variant-numeric: tabular-nums; }
    .totals span:nth-child(odd) { color: var(--ink-2); }
    .totals .grand { border-top: 1px solid var(--line); padding-top: 10px; font-size: 18px; font-weight: 700; color: var(--ink) !important; }
    .todo { border: 1px solid #f0d58a; background: #fff8e1; border-radius: 8px; padding: 10px 14px; font-size: 13px; }
    .todo ul { margin: 4px 0 0; padding-inline-start: 18px; line-height: 1.8; }
    .review { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
    .review > div { border: 1px solid var(--line); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 4px; }
    .review b { font-size: 15px; } .review small { color: var(--ink-3); }
    .copy { border: 1px solid var(--line); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    @media (max-width: 1000px) { .grid3 { grid-template-columns: repeat(2, minmax(0, 1fr)); } .dbox { grid-template-columns: repeat(2, minmax(0, 1fr)); } .review { grid-template-columns: 1fr; } }
    @media (max-width: 720px) {
      .wide-only { display: none; }
      .grid3, .bottom { grid-template-columns: 1fr; }
      table.items thead { display: none; }
      table.items tr.main { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 8px 0; border-top: 1px solid var(--line-soft); }
      table.items tr.main td { border: 0; padding: 2px; width: auto; } table.items tr.main td.c-item { grid-column: 1 / -1; } table.items td.c-no { display: none; }
    }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / فواتير المشتريات / {{ draftId() ? 'مسودة ' + draftId() : 'فاتورة جديدة' }}</div>
    @if (loadError()) { <div class="banner bad" role="alert"><icon name="alert" />{{ loadError() }} <button class="btn sm" (click)="prepare()">إعادة المحاولة</button></div> }
    @else if (!ready()) { <div class="muted">جارٍ التحميل…</div> }
    @else {
      <div class="head"><h1>فاتورة مشتريات</h1>
        <span style="display:flex;gap:6px">@if (dirty()) { <span class="chip">تعديلات غير محفوظة</span> }<span class="chip">{{ draftId() ? 'مسودة' : 'جديدة' }}</span></span></div>

      @if (step() === 'edit') {
        <div class="grid3">
          <div class="fld"><label for="pi-src">مصدر الفاتورة</label>
            <select id="pi-src" class="inp" [disabled]="!!orderId()" (change)="setSource(v($event))">
              <option value="direct" [selected]="source() === 'direct'">إدخال مباشر</option>
              <option value="order" [selected]="source() === 'order'">نسخ من أمر شراء معتمد</option></select></div>
          @if (orderId()) { <div class="fld"><label>أمر الشراء</label><div style="display:flex;gap:6px;align-items:center"><span class="chip">مرتبط بأمر الشراء {{ orderRef() }}</span>
            <button class="lnk" (click)="unlinkOrder()">فك الارتباط مع إبقاء البنود</button></div></div> }
        </div>
        @if (source() === 'order' && !orderId()) {
          <div class="copy">
            @if (!h().party_id) { <span class="hint">اختر المورد أولًا لتظهر أوامره المعتمدة.</span> }
            @else {
              <div class="fld"><label for="pi-ord">أمر شراء معتمد</label>
                <select id="pi-ord" class="inp" (focus)="loadOrders()" (change)="previewOrder(+v($event) || null)"><option value="">اختر أمر شراء لعرض المتبقي</option>
                  @for (o of orders(); track o.id) { <option [value]="o.id">{{ o.reference }} — {{ o.date }} ({{ o.currency }})</option> }</select>
                @if (ordersLoaded() && !orders().length) { <span class="hint">لا توجد أوامر معتمدة بها كميات متبقية لهذا المورد.</span> }</div>
              @if (copy(); as cp) {
                <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th>الوحدة</th><th class="n">المطلوب</th><th class="n">سبق فوترته</th><th class="n">المتبقي</th><th class="n">ينسخ الآن</th><th class="n">السعر</th></tr></thead>
                  <tbody>@for (r of cp.rows; track r.id; let k = $index) {
                    <tr><td>{{ r.name }}</td><td>{{ r.unit_name ?? '—' }}</td><td class="n">{{ fq(r.quantity) }}</td><td class="n">{{ fq(r.billed) }}</td><td class="n">{{ fq(r.remaining) }}</td>
                      <td class="c-input"><input class="n" style="width:100px" [value]="r.take" (input)="setTake(k, v($event))" [attr.aria-label]="'كمية النسخ للبند ' + (k + 1)" /></td><td class="n">{{ fmt(r.price) }}</td></tr>
                  }</tbody></table></div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn primary sm" (click)="applyCopy()"><icon name="download" />استبدال بنود الفاتورة بالكميات المحددة</button>
                  <span class="hint">النسخ يجهّز الفاتورة للمراجعة ولا يعتمدها؛ رقم فاتورة المورد وتاريخها من مستنده.</span></div>
              }
            }
          </div>
        }
        <hr class="sep" />

        <div class="grid3">
          <div class="fld"><label for="pi-party">المورد</label>
            <select id="pi-party" class="inp" [disabled]="!!orderId()" (change)="pickSupplier(+v($event) || null)">
              <option value="" [selected]="!h().party_id">اختر المورد</option>
              @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === h().party_id" [disabled]="s.stopped && s.id !== h().party_id">{{ s.name }}{{ s.stopped ? ' (موقوف)' : '' }}</option> }</select></div>
          <div class="fld"><label for="pi-ref">رقم فاتورة المورد</label><input id="pi-ref" class="inp ltr" [value]="h().external_ref" (input)="upd('external_ref', v($event))" />
            @if (err('external_ref')) { <span class="err">{{ err('external_ref') }}</span> }</div>
          <div class="fld"><label for="pi-issue">تاريخ الفاتورة</label><input id="pi-issue" class="inp" type="date" [value]="h().issue_date" (change)="setIssue(v($event))" /></div>

          <div class="fld"><label for="pi-branch">الفرع</label><select id="pi-branch" class="inp" [disabled]="!!orderId()" (change)="upd('branch_id', +v($event)); upd('shipment_id', null); upd('warehouse_id', null); loadShipments()">
            @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === h().branch_id">{{ b.name }}</option> }</select></div>
          <div class="fld"><label for="pi-cur">العملة</label><select id="pi-cur" class="inp" [disabled]="!!orderId()" (change)="changeCurrency(v($event))">
            @for (k of cat.currencies(); track k.code) { <option [value]="k.code" [selected]="k.code === h().currency">{{ k.name_ar ?? k.code }}</option> }</select></div>
          <div class="fld"><label for="pi-ship">الشحنة</label><select id="pi-ship" class="inp" (focus)="loadShipments()" (change)="pickShipment($any($event.target))">
            <option value="" [selected]="!h().shipment_id">{{ orderShipments().length ? 'من شحنات الأمر' : 'بلا شحنة — تدخل المخزون مباشرة' }}</option>
            @for (s of shipmentChoices(); track s.id) { <option [value]="s.id" [selected]="s.id === h().shipment_id">{{ s.number }} — {{ s.name }}</option> }
            @if (!orderShipments().length) { <option value="new">+ فتح شحنة جديدة لهذه الفاتورة (انتقلت ملكيتها إلينا)</option> }</select>
            @if (orderShipments().length > 1 && !h().shipment_id) { <span class="err">الأمر على أكثر من شحنة؛ اختر الشحنة صراحة</span> }
            @else if (!h().shipment_id && !orderShipments().length) {
              <select class="inp" style="margin-top:4px" aria-label="مستودع الاستلام" (change)="upd('warehouse_id', +v($event) || null)">
                @for (w of cat.warehousesOf(h().branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === warehouseId()">تُستلم في: {{ w.name }}</option> }</select>
            }
            @if (beforeControl(); as s) {
              <div class="ctl-skip"><span>الشحنة لم تُستلم بعد</span>
                <button class="btn sm" type="button" [disabled]="busy()" (click)="skipControl(s.id, s.number)">تخطّي</button></div>
            }</div>

          <div class="fld"><label for="pi-terms">شروط السداد</label>
            <select id="pi-terms" class="inp" (change)="setTerms(v($event))">
              <option value="card" [selected]="h().terms === 'card'">{{ supplier()?.terms_days != null ? 'حسب بطاقة المورد (' + termLabel(supplier()!.terms_days) + ')' : supplier() ? 'بطاقة المورد بلا أجل — اختر شرطًا' : 'حسب بطاقة المورد' }}</option>
              @for (d of TERMS; track d) { <option [value]="d" [selected]="h().terms === '' + d">{{ termLabel(d) }}</option> }
              <option value="custom" [selected]="h().terms === 'custom'">أجل خاص بهذه الفاتورة</option></select>
            @if (h().terms === 'custom') { <input class="inp ltr" style="margin-top:4px" placeholder="عدد الأيام" [value]="h().custom_days" (input)="upd('custom_days', v($event)); refreshDue()" aria-label="أيام الأجل الخاص" /> }</div>
          <div class="fld"><label for="pi-due">تاريخ الاستحقاق</label><input id="pi-due" class="inp" type="date" [value]="h().due_date" (change)="upd('due_date', v($event))" /></div>
        </div>
        @if (supplier(); as s) {
          <div class="facts"><span>المورد: <b>{{ s.scope === 'foreign' ? 'خارجي' : 'محلي' }}</b></span>
            @if (s.vat_number) { <span>الرقم الضريبي: <b class="ltr">{{ s.vat_number }}</b></span> } @else if (s.scope !== 'foreign') { <span>بلا رقم ضريبي في بطاقته</span> }
            <span>العملة والأجل من بطاقة المورد</span><span>{{ h().shipment_id ? 'على شحنة' : 'بلا شحنة' }}</span></div>
        }

        <div class="taxrow">
          <div class="fld"><label for="pi-tax">ضريبة الفاتورة</label><select id="pi-tax" class="inp" (change)="setTax('definition_id', v($event))">
            <option value="" [selected]="!tax().definition_id">اختر المعالجة الضريبية</option>
            @for (d of cat.taxes(); track d.id) { <option [value]="d.id" [selected]="'' + d.id === '' + tax().definition_id">{{ d.name_ar }} ({{ d.rate }}%)</option> }</select></div>
          @if (taxDef()?.mechanism === 'domestic') {
            <label class="chk"><input type="checkbox" [checked]="inclusive()" (change)="inclusive.set($any($event.target).checked); touch()" />الأسعار تشمل الضريبة</label>
          }
          @if (taxHint()) { <span class="hint" style="padding-bottom:8px">{{ taxHint() }}</span> }
        </div>

        <div class="sec"><h2>الأصناف</h2><span class="hint">{{ lines().length }} بنود · السعر لكل وحدة مختارة · {{ curName() }}</span></div>
        <table class="items">
          <thead><tr><th class="c-no">#</th><th class="c-kind">البند</th><th class="c-item">الصنف</th><th class="c-unit">الوحدة</th><th class="c-qty">الكمية</th><th class="c-price">سعر الوحدة</th><th class="c-net" style="text-align:left">الصافي</th><th></th></tr></thead>
          <tbody>
          @for (l of lines(); track $index; let i = $index) {
            <tr class="main">
              <td class="c-no">{{ i + 1 }}</td>
              <td class="c-kind"><select class="inp" [disabled]="!!l.order_line_id" (change)="setKind(i, v($event))" [attr.aria-label]="'نوع البند ' + (i + 1)">
                  @for (k of kinds; track k[0]) { <option [value]="k[0]" [selected]="k[0] === l.kind">{{ k[1] }}</option> }</select></td>
              <td class="c-item">
                @if (l.kind === 'goods' || l.kind === 'direct') {
                  <input class="inp" [attr.list]="l.kind === 'direct' ? 'pi-direct' : 'pi-items'" [value]="l.label ?? ''" [disabled]="!!l.order_line_id" [placeholder]="l.kind === 'direct' ? (directItems().length ? 'من أصناف الشحنة أو الفاتورة' : 'لا أصناف في الشحنة أو الفاتورة بعد') : 'ابحث بالاسم أو الرمز أو اللون'" (change)="pickItem(i, v($event))" [attr.aria-label]="'صنف البند ' + (i + 1)" />
                } @else {
                  <select class="inp" [disabled]="!!l.order_line_id" (change)="pickService(i, +v($event) || null)" [attr.aria-label]="'خدمة البند ' + (i + 1)"><option value="" [selected]="!l.service_id">بدون بطاقة خدمة</option>
                    @for (it of cat.services(); track it.id) { <option [value]="it.id" [selected]="it.id === l.service_id">{{ it.name_ar }}</option> }</select>
                }
                <span class="under">@if (l.order_line_id) { من أمر الشراء، المتبقي {{ fq(l.remaining) }} } @else if (l.kind === 'shared') { {{ h().shipment_id || orderShipments().length ? 'تُوزع على أصناف الشحنة حسب طريقة التوزيع' : 'تُوزع على أصناف الفاتورة حسب التكلفة' }} }</span></td>
              <td class="c-unit">@if (l.kind === 'goods') {
                  <select class="inp" [disabled]="!!l.order_line_id || !l.item_id" (change)="changeUnit(i, +v($event) || null)" [attr.aria-label]="'وحدة البند ' + (i + 1)">
                    @if (!l.units.length) { <option value="">—</option> }
                    @for (u of l.units; track u.id) { <option [value]="u.id" [selected]="u.id === l.unit_id">{{ u.name_ar }}</option> }</select>
                } @else { <span class="hint" style="display:block;padding-top:9px">{{ l.unit_name || '—' }}</span> }</td>
              <td class="c-qty">
                  <input class="inp n" inputmode="decimal" [value]="l.quantity" (input)="setQty(i, v($event))" [attr.aria-label]="'كمية البند ' + (i + 1)" />
                  @if (l.kind === 'goods') { <span class="under">{{ metresText(l) }}</span> }</td>
              <td class="c-price">
                  <input class="inp n" inputmode="decimal" [value]="l.price" (input)="setPrice(i, v($event))" [attr.aria-label]="'سعر البند ' + (i + 1)" />
                <span class="under" [class.warn]="l.hint?.startsWith('!')">{{ l.hint?.replace('!', '') }}</span></td>
              <td class="net">{{ net(l) }}</td>
              <td style="white-space:nowrap"><button class="lnk" (click)="setLine(i, 'open', !l.open)">تفاصيل</button>
                @if (!l.order_line_id || lines().length > 1) { <button class="lnk del" (click)="removeLine(i)" [attr.aria-label]="'حذف البند ' + (i + 1)">حذف</button> }</td>
            </tr>
            @if (l.open) {
              <tr class="details"><td colspan="8"><div class="dbox">
                @if (l.kind === 'goods' && unitOf(l)?.conversion === 'variable') {
                  <div class="fld"><label>مجموع الأمتار الفعلي للفات</label><input class="inp n" [value]="l.metres" (input)="setLine(i, 'metres', v($event))" aria-label="الطول الفعلي" /></div>
                }
                <div class="fld"><label>خصم البند</label><div style="display:flex;gap:4px">
                  <select class="inp" style="width:110px" [disabled]="!!l.order_line_id" (change)="setDiscMode(i, v($event))" aria-label="نوع خصم البند">
                    <option value="amount" [selected]="l.disc_mode !== 'percent'">مبلغ</option><option value="percent" [selected]="l.disc_mode === 'percent'">نسبة %</option></select>
                  <input class="inp n" [disabled]="!!l.order_line_id" [value]="l.order_line_id ? l.discount : l.disc_value ?? ''" (input)="setDisc(i, v($event))" aria-label="خصم البند" /></div>
                  @if (l.disc_mode === 'percent' && l.discount !== '0') { <span class="under">= {{ fmt(l.discount) }}</span> }</div>
                <div class="fld"><label>ضريبة هذا البند</label><select class="inp" (change)="setLine(i, 'line_tax', v($event))" aria-label="ضريبة البند">
                  <option value="" [selected]="!l.line_tax">نفس ضريبة الفاتورة</option>
                  @for (d of domesticTaxes(); track d.id) { <option [value]="d.id" [selected]="'' + d.id === l.line_tax">{{ d.name_ar }} ({{ d.rate }}%)</option> }</select>
                  @if (err('lines.' + i + '.tax.reason') || err('lines.' + i + '.tax')) { <span class="err">{{ err('lines.' + i + '.tax.reason') || err('lines.' + i + '.tax') }}</span> }</div>
                @if (lineDef(l); as d) {
                  @if (d.reason_required) { <div class="fld"><label>سبب المعالجة</label><input class="inp" [value]="l.line_reason ?? ''" (input)="setLine(i, 'line_reason', v($event))" /></div> }
                  @if (+d.rate > 0) { <div class="fld"><label>نسبة الخصم الضريبي %</label><input class="inp n" [value]="l.line_pct ?? '0'" (input)="setLine(i, 'line_pct', v($event))" />
                    <label class="hint"><input type="checkbox" [checked]="!!l.line_conf" (change)="setLine(i, 'line_conf', $any($event.target).checked)" /> روجعت الأهلية</label></div> }
                }
                <div class="fld wide"><label>وصف إضافي</label><input class="inp" [value]="l.description" (input)="setLine(i, 'description', v($event))" aria-label="وصف البند" /></div>
              </div></td></tr>
            }
          }
          </tbody>
        </table>
        <datalist id="pi-items">@for (it of cat.fabrics(); track it.id) { <option [value]="itemLabel(it)"></option> }</datalist>
        <datalist id="pi-direct">@for (it of directItems(); track it.id) { <option [value]="itemLabel(it)"></option> }</datalist>
        <div class="addrow">
          <button class="btn sm primary" (click)="addLine('goods')"><icon name="plus" />إضافة صنف</button>
          <button class="btn sm" (click)="addLine('ineligible')"><icon name="plus" />إضافة خدمة</button>
        </div>

        <details class="more-data" [open]="moreOpen()">
          <summary>بيانات إضافية للفاتورة</summary>
          <div class="grid3" style="padding-top:8px">
            <div class="fld"><label for="pi-date">التاريخ المحاسبي</label><input id="pi-date" class="inp" type="date" [value]="h().date" (change)="upd('date', v($event)); dateTouched = true" />
              <span class="hint">يتبع تاريخ الفاتورة ما لم تغيّره</span></div>
            @if (h().currency !== 'SAR') { <div class="fld"><label for="pi-rate">سعر الصرف إلى الريال</label><input id="pi-rate" class="inp ltr" [value]="h().rate" (input)="upd('rate', v($event))" />
              @if (err('rate')) { <span class="err">{{ err('rate') }}</span> }</div> }
            @if (taxDef(); as d) {
              @if (d.reason_required) { <div class="fld"><label for="pi-reason">سبب المعالجة الضريبية</label><input id="pi-reason" class="inp" [value]="tax().reason" (input)="setTax('reason', v($event))" /></div> }
              <div class="fld"><label for="pi-ded">نسبة الخصم الضريبي المؤهلة %</label><input id="pi-ded" class="inp ltr" [value]="tax().deductible_percent" (input)="setTax('deductible_percent', v($event))" />
                <label class="hint"><input type="checkbox" [checked]="tax().deductible_confirmed" (change)="setTax('deductible_confirmed', $any($event.target).checked)" /> روجعت أهلية الخصم ومستنداته وتسجيل المورد</label>
                @if (err('tax.deductible_percent')) { <span class="err">{{ err('tax.deductible_percent') }}</span> }</div>
              @if (d.mechanism === 'import_paid' || d.mechanism === 'import_return') {
                <div class="fld"><label>رقم البيان الجمركي</label><input class="inp ltr" [value]="tax().customs_reference" (input)="setTax('customs_reference', v($event))" /></div>
                <div class="fld"><label>تاريخ البيان</label><input class="inp" type="date" [value]="tax().customs_date" (change)="setTax('customs_date', v($event))" /></div>
                <div class="fld"><label>وعاء البيان SAR</label><input class="inp ltr" [value]="tax().customs_base" (input)="setTax('customs_base', v($event))" /></div>
                <div class="fld"><label>ضريبة البيان SAR</label><input class="inp ltr" [value]="tax().customs_tax" (input)="setTax('customs_tax', v($event))" /></div>
                <label class="chk"><input type="checkbox" [checked]="tax().importer_confirmed" (change)="setTax('importer_confirmed', $any($event.target).checked)" /> المنشأة هي المستورد</label>
                @if (d.mechanism === 'import_paid') { <div class="fld"><label>حساب سداد الجمارك</label><select class="inp" (change)="setTax('payment_account_id', v($event))"><option value="">اختر الحساب</option>
                  @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="'' + a.id === '' + tax().payment_account_id">{{ a.code }} — {{ a.name }}</option> }</select></div> }
              }
              @if (d.mechanism === 'reverse_charge') {
                <label class="chk"><input type="checkbox" [checked]="tax().non_resident" (change)="setTax('non_resident', $any($event.target).checked)" /> المورد غير مقيم</label>
                <label class="chk"><input type="checkbox" [checked]="tax().service" (change)="setTax('service', $any($event.target).checked)" /> المعاملة خدمة</label>
                <label class="chk"><input type="checkbox" [checked]="tax().place_in_kingdom" (change)="setTax('place_in_kingdom', $any($event.target).checked)" /> مكان التوريد في المملكة</label>
              }
            }
          </div>
        </details>
        <hr class="sep" />

        <div class="bottom">
          <div>@if (todo().length && tried()) { <div class="todo" role="alert"><b>قبل المراجعة</b><ul>@for (t of todo(); track t) { <li>{{ t }}</li> }</ul></div> }
            @if (error()) { <div class="banner bad" role="alert" style="margin-top:8px"><icon name="alert" />{{ error() }}</div> }</div>
          <div class="totals">
            <span>الصافي قبل الضريبة</span><span class="ltr">{{ fmt(totals().net) }} {{ h().currency }}</span>
            <span>ضريبة القيمة المضافة</span><span class="ltr">{{ totals().vat == null ? 'تُحسب في المراجعة' : fmt(totals().vat) + ' ' + h().currency }}</span>
            <span class="grand">إجمالي الفاتورة</span><span class="grand ltr">{{ fmt(totals().total) }} {{ h().currency }}</span>
          </div>
        </div>
      } @else {
        <div class="sec"><h2>مراجعة الفاتورة قبل الاعتماد</h2><span class="hint">لم يُرحَّل شيء بعد</span></div>
        <div class="review">
          <div><small>فاتورة المورد والذمة</small><b class="ltr">{{ fmt(owed() ?? totals().total) }} {{ h().currency }}</b><span>على {{ supplier()?.name ?? 'المورد' }}، الاستحقاق <span class="ltr">{{ h().due_date || '—' }}</span></span></div>
          <div><small>ضريبة القيمة المضافة</small><b class="ltr">{{ totals().vat == null ? '—' : fmt(totals().vat) + ' ' + h().currency }}</b>
            <span>{{ !taxDef() ? 'بدون ضريبة' : deductible() ? 'تُخصم من ضريبة المبيعات' : 'لا تُخصم — تُضاف إلى تكلفة البضاعة' }}</span></div>
          <div><small>السداد والاستلام</small><b>لا يوجد سداد مسجل</b><span>{{ h().shipment_id || orderShipments().length ? 'تُستلم البضاعة من الشحنة بسند استلام بعد توزيع التكاليف' : 'تدخل البضاعة المخزون مباشرة في ' + (warehouseName() ?? 'المستودع') }}</span></div>
        </div>
        @if (preview(); as p) {
          <details><summary class="hint" style="cursor:pointer">تفاصيل للمحاسب: القيد المقترح ({{ p.length }} سطور)</summary>
            <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th>الطرف</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
              <tbody>@for (r of p; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td>{{ r.party ?? '' }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
          </details>
        }
        @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
      }
    }
  </div>
  <div class="actions">
    @if (step() === 'edit') {
      <span class="hint wide-only" style="align-self:center">{{ draftId() ? 'مسودة' : 'جديدة' }} · لا يوجد سداد مسجل</span>
      <span class="spacer"></span>
      <button class="btn wide-only" (click)="tabs.go(list)"><icon name="list" />القائمة</button>
      <button class="btn" [disabled]="busy()" (click)="saveDraft()"><icon name="save" />حفظ مسودة <span class="k">F2</span></button>
      <button class="btn primary" [disabled]="busy()" (click)="review()"><icon name="eye" />مراجعة الفاتورة</button>
    } @else {
      <button class="btn" (click)="step.set('edit')"><icon name="arrow-right" />رجوع للتعديل</button>
      <span class="spacer"></span>
      <button class="btn primary" [disabled]="busy() || !preview()" (click)="run(false)"><icon name="check" />اعتماد وترحيل</button>
    }
  </div></div>`,
})
export class PurchaseInvoiceCard implements OnInit {
  tabId = input.required<number>();
  order = input<number | null>(null);
  shipment = input<number | null>(null);
  draft = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  list = LIST; fmt = fmt; KIND = KIND; TERMS = TERMS;
  kinds = Object.entries(KIND);
  ready = signal(false); loadError = signal(''); busy = signal(false); dirty = signal(false); error = signal('');
  step = signal<'edit' | 'review'>('edit'); tried = signal(false); moreOpen = signal(false);
  source = signal<'direct' | 'order'>('direct');
  h = signal({ party_id: null as number | null, external_ref: '', issue_date: today(), date: today(), due_date: '', branch_id: null as number | null,
    currency: 'SAR', rate: '1', shipment_id: null as number | null, terms: 'card', custom_days: '', warehouse_id: null as number | null });
  dateTouched = false;
  supplier = signal<any>(null);
  lines = signal<ILine[]>([newLine()]);
  tax = signal<any>({ ...TAX0 });
  inclusive = signal(false);
  orderId = signal<number | null>(null); orderRef = signal(''); orderShipments = signal<any[]>([]);
  draftId = signal<number | null>(null);
  orders = signal<any[]>([]); ordersLoaded = signal(false);
  copy = signal<{ order: any; shipments: any[]; rows: any[] } | null>(null);
  shipments = signal<any[]>([]);
  preview = signal<any[] | null>(null);
  errors = signal<Record<string, string>>({});
  private request = requestId();
  taxDef = computed(() => this.cat.taxes().find((d) => String(d.id) === String(this.tax().definition_id)) ?? null);
  domesticTaxes = computed(() => this.cat.taxes().filter((d: any) => d.mechanism === 'domestic'));
  shipmentChoices = computed(() => (this.orderShipments().length ? this.orderShipments() : this.shipments()));
  curName = computed(() => this.cat.currencies().find((k) => k.code === this.h().currency)?.name_ar ?? this.h().currency);
  // where the goods go in when there is no shipment: the chosen warehouse, else the branch's first
  warehouseId = computed(() => this.h().warehouse_id ?? this.cat.warehousesOf(this.h().branch_id)[0]?.id ?? null);
  warehouseName = computed(() => this.cat.warehousesOf(this.h().branch_id).find((w) => w.id === this.warehouseId())?.name ?? null);
  deductible = computed(() => Number(this.tax().deductible_percent) === 100 && !!this.tax().deductible_confirmed);
  // what the supplier is owed, as the server worked it out (its line in the previewed entry)
  owed = computed(() => { const p = this.preview(); if (!p) return null; const r = p.filter((x: any) => x.party && x.credit && x.credit !== '0.00'); return r.length ? centsText(r.reduce((s: bigint, x: any) => s + (cents(x.credit) ?? 0n), 0n)) : null; });
  taxHint = computed(() => {
    const s = this.supplier(), d = this.taxDef();
    if (s?.scope === 'foreign' && d?.mechanism === 'domestic') return 'راجع معالجة الفاتورة الخارجية من مستندها؛ بلد المورد وحده لا يحدد الضريبة.';
    if (d && d.mechanism !== 'domestic') return 'الضريبة حسب البيان أو الاحتساب العكسي في البيانات الإضافية.';
    return '';
  });

  ngOnInit() {
    this.tabs.register(this.tabId(), { F2: () => this.saveDraft(), beforeClose: async () => !this.dirty() || this.ui.confirm('مغادرة الفاتورة', 'توجد مدخلات غير محفوظة. هل تغادر؟', 'مغادرة', true) });
    void this.prepare();
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  fq(x: string | null | undefined) { return fmtQty(x); }
  err(k: string) { return this.errors()[k] ?? ''; }
  touch() { this.dirty.set(true); this.preview.set(null); }
  upd(k: string, val: unknown) { this.h.update((x: any) => ({ ...x, [k]: val })); this.touch(); }
  setTax(k: string, val: unknown) { this.tax.update((x: any) => ({ ...x, [k]: val })); this.touch(); }
  setLine<K extends keyof ILine>(i: number, k: K, val: ILine[K]) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); if (k !== 'open') this.touch(); }
  private patch(i: number, p: Partial<ILine>) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l))); this.touch(); }
  addLine(kind: ILine['kind']) { this.lines.update((ls) => [...ls, { ...newLine(kind), quantity: kind === 'goods' ? '' : '1' }]); this.touch(); }
  // a service card sets its line's treatment: an asset spread over the goods (shared) or an expense (ineligible); the البند column can still change it
  kindFor(svc: any): ILine['kind'] { return svc?.cost_treatment === 'inventory' ? 'shared' : svc?.cost_treatment === 'asset' ? 'asset' : 'ineligible'; }
  pickService(i: number, id: number | null) {
    const svc = id ? this.cat.services().find((x: any) => x.id === id) : null;
    const kind = svc ? this.kindFor(svc) : this.lines()[i].kind;
    const l = this.lines()[i];
    // the card's unit and purchase price start the line; the supplier's invoice price can replace it
    this.patch(i, { service_id: id, kind, unit_name: svc?.service_unit ?? '', quantity: l.quantity || '1',
      ...(svc?.purchase_price && !l.price ? { price: svc.purchase_price, hint: 'من بطاقة الخدمة' } : {}) } as Partial<ILine>);
    this.recalc(i);
  }
  removeLine(i: number) { this.lines.update((ls) => ls.filter((_, j) => j !== i)); if (!this.lines().length) this.addLine('goods'); this.touch(); }
  setKind(i: number, kind: string) {
    const svc = (k: string) => k === 'shared' || k === 'asset' || k === 'ineligible';
    this.lines.update((ls) => ls.map((l, j) => (j !== i ? l : svc(l.kind) && svc(kind)
      ? { ...l, kind: kind as ILine['kind'] } // between service treatments the service, quantity and price stay
      : { ...newLine(kind as ILine['kind']), quantity: kind === 'goods' ? '' : '1', description: l.description, open: l.open })));
    this.touch();
  }
  termLabel(d: number) { return d === 0 ? 'نفس يوم الفاتورة' : `بعد ${d} يومًا`; }
  itemLabel(it: any) { return [it.name_ar, it.sku, it.color].filter(Boolean).join(' · '); }
  unitOf(l: ILine) { return l.units.find((u) => u.id === l.unit_id) ?? null; }
  metresPer(u: Unit | null) { return !u ? null : u.conversion === 'base' ? 1 : u.conversion === 'fixed' && u.factor ? num(u.factor) : null; }
  metresText(l: ILine) {
    const u = this.unitOf(l), q = num(l.quantity);
    if (!u || !l.quantity || isNaN(q)) return '';
    if (u.conversion === 'variable') return l.metres ? `${fmtQty(l.metres)} متر` : 'الطول من التفاصيل';
    const f = this.metresPer(u);
    return f == null || u.conversion === 'base' ? '' : `${fmtQty(r3(q * f))} متر`;
  }

  // ---------------------------------------------------------------- what fills itself in
  async pickSupplier(id: number | null) {
    this.upd('party_id', id); this.supplier.set(null); this.orders.set([]); this.ordersLoaded.set(false); this.copy.set(null);
    if (!id) return;
    try {
      const s = await this.api.get('/purchasing/supplier-defaults', { party_id: id }, { quiet: true });
      if (this.h().party_id !== id) return;
      this.supplier.set(s);
      this.h.update((x) => ({ ...x, terms: s.terms_days != null ? 'card' : x.terms }));
      this.refreshDue();
      if (s.currency && s.currency !== this.h().currency) await this.changeCurrency(s.currency, true);
      if (this.lines().some((l) => l.item_id)) { this.ui.toast('تغيّر المورد؛ بقيت البنود والأسعار، طابقها مع فاتورته', 'ok'); await this.refreshPrices(); }
    } catch { /* the card's defaults are only suggestions */ }
  }
  async changeCurrency(code: string, fromCard = false) {
    if (code === this.h().currency) return;
    const priced = this.lines().some((l) => l.price || l.amount);
    if (priced && !fromCard && !(await this.ui.confirm('تغيير عملة الفاتورة', 'الأسعار المدخلة بعملة أخرى. تبقى الأصناف والكميات، وتحتاج الأسعار مراجعة بالعملة الجديدة.', 'تغيير العملة'))) return;
    this.upd('currency', code);
    if (code === 'SAR') this.upd('rate', '1');
    else {
      this.moreOpen.set(true);
      try { const r = await this.api.get(`/currencies/${code}/suggest`, { date: this.h().date }, { quiet: true }); this.upd('rate', r?.rate ? String(Number(r.rate)) : ''); } catch { this.upd('rate', ''); }
    }
    if (priced) await this.refreshPrices();
  }
  setIssue(d: string) {
    this.upd('issue_date', d);
    if (!this.dateTouched) this.upd('date', d);
    this.refreshDue();
  }
  setTerms(val: string) { this.upd('terms', val); this.refreshDue(); }
  private termDays(): number | null {
    const t = this.h().terms;
    if (t === 'card') return this.supplier()?.terms_days ?? null;
    if (t === 'custom') { const n = parseInt(this.h().custom_days, 10); return isNaN(n) ? null : n; }
    return Number(t);
  }
  refreshDue() {
    const days = this.termDays(), d = this.h().issue_date;
    if (days != null && d) this.h.update((x) => ({ ...x, due_date: addDays(d, days) }));
  }
  async pickItem(i: number, label: string) {
    const pool = this.lines()[i].kind === 'direct' ? this.directItems() : this.cat.fabrics();
    const it = pool.find((x) => this.itemLabel(x) === label.trim() || x.sku === label.trim() || x.name_ar === label.trim());
    if (!it) { this.patch(i, { item_id: null, label, units: [], unit_id: null, hint: label ? (this.lines()[i].kind === 'direct' ? '!الصنف ليس من بضاعة الشحنة أو الفاتورة' : '!لا يوجد صنف مطابق') : '' }); return; }
    this.patch(i, { item_id: it.id, label: this.itemLabel(it), hint: '' });
    if (this.lines()[i].kind === 'goods') await this.fillLine(i, null);
  }
  // the item's units, its purchase unit and a price for it; a quantity of 1 when none was typed
  private async fillLine(i: number, unitId: number | null, keepPrice = false) {
    const l = this.lines()[i];
    if (!l.item_id) return;
    try {
      const d = await this.api.get('/purchasing/line-defaults', { item_id: l.item_id, unit_id: unitId ?? undefined, party_id: this.h().party_id ?? undefined, currency: this.h().currency }, { quiet: true });
      if (this.lines()[i]?.item_id !== l.item_id) return;
      const p: Partial<ILine> = { units: d.units, unit_id: d.unit_id };
      if (!keepPrice) {
        p.price = d.price ?? '';
        p.hint = d.source === 'last' ? `آخر سعر \u2068${d.last.date.split('-').reverse().join('/')}\u2069${d.converted ? ' · من ' + d.converted : ''}` : d.source === 'card' ? 'سعر البطاقة' : d.note ? '!' + d.note : 'أدخل سعر فاتورة المورد';
      }
      if (!l.quantity && !l.order_line_id) p.quantity = '1';
      // the item's own purchase treatment, when it differs from the invoice's
      if (d.tax_definition_id && String(d.tax_definition_id) !== String(this.tax().definition_id) && this.domesticTaxes().some((x: any) => x.id === d.tax_definition_id)) p.line_tax = String(d.tax_definition_id);
      this.patch(i, p);
      this.recalc(i);
    } catch { /* keep what was typed */ }
  }
  private async refreshPrices() {
    for (let i = 0; i < this.lines().length; i++) {
      const l = this.lines()[i];
      if (l.item_id && l.kind === 'goods' && !l.order_line_id) await this.fillLine(i, l.unit_id);
    }
  }
  // A new unit with a quantity and price already there: convert both keeping the line's value, or start the price again.
  async changeUnit(i: number, unitId: number | null) {
    const l = this.lines()[i], from = this.metresPer(this.unitOf(l)), to = this.metresPer(l.units.find((u) => u.id === unitId) ?? null);
    const q = num(l.quantity), p = num(l.price);
    if (l.quantity && l.price && from && to && !isNaN(q) && !isNaN(p)) {
      const keep = await this.ui.confirm('تغيير وحدة البند', 'كيف نتعامل مع الكمية والسعر الموجودين؟ «تحويل» يحوّلهما مع ثبات إجمالي البند، و«إلغاء» يبقي الكمية ويقترح سعرًا للوحدة الجديدة.', 'تحويل مع ثبات الإجمالي');
      if (keep) {
        // the line keeps its value exactly; the rounded price is shown for reference
        this.patch(i, { unit_id: unitId, quantity: r3((q * from) / to), price: r2((p * to) / from), hint: '!حُوّلت الكمية والسعر مع ثبات قيمة البند' });
        this.refreshDiscount(i);
        return;
      }
    }
    this.patch(i, { unit_id: unitId });
    await this.fillLine(i, unitId);
  }
  setQty(i: number, val: string) { this.setLine(i, 'quantity', val); this.recalc(i); }
  setPrice(i: number, val: string) { this.patch(i, { price: val, hint: val ? 'سعر فاتورة المورد' : '' }); this.recalc(i); }
  setDiscMode(i: number, mode: string) { this.patch(i, { disc_mode: mode as 'amount' | 'percent', disc_value: '', discount: '0' }); }
  setDisc(i: number, val: string) { this.patch(i, { disc_value: val }); this.refreshDiscount(i); }
  refreshDiscount(i: number) {
    const l = this.lines()[i];
    if (l.order_line_id) return;
    const a = num(l.amount), d = num(l.disc_value);
    const disc = !l.disc_value || isNaN(d) ? '0' : l.disc_mode === 'percent' ? (isNaN(a) ? '0' : r2((a * Math.min(d, 100)) / 100)) : l.disc_value;
    this.setLine(i, 'discount', disc);
  }
  // quantity × price makes the line value; an order line's discount follows its quantity
  recalc(i: number) {
    const l = this.lines()[i];
    if (l.order_line_id && l.quantity) this.setLine(i, 'discount', discountShare(l, l.quantity));
    if (l.quantity && l.price) { const n = lineNet(l.quantity, l.price, '0'); if (n != null) this.setLine(i, 'amount', centsText(n)); }
    this.refreshDiscount(i);
  }

  // ---------------------------------------------------------------- amounts
  netOf(l: ILine) { return lineNet('1', l.amount, l.discount); }
  net(l: ILine) { const n = this.netOf(l); return n == null ? '—' : fmt(centsText(n)); }
  lineDef(l: ILine) { return l.line_tax ? this.domesticTaxes().find((d: any) => '' + d.id === l.line_tax) ?? null : null; }
  private rateOf(l: ILine): number | null {
    const d = this.lineDef(l) ?? this.taxDef();
    if (!d) return 0;
    return d.mechanism === 'domestic' ? Number(d.rate) : null;
  }
  // a tax-inclusive price is split here into net and tax; the server is sent the net
  private split(l: ILine) {
    const n = this.netOf(l);
    if (n == null) return null;
    const r = this.rateOf(l);
    if (!this.inclusive() || !r) return { net: n, gross: n };
    const net = (n * 10000n * 2n + BigInt(10000 + Math.round(r * 100))) / (BigInt(10000 + Math.round(r * 100)) * 2n);
    return { net, gross: n };
  }
  totals = computed(() => {
    let net = 0n, vat = 0n, known = true;
    for (const l of this.lines()) {
      const s = this.split(l);
      if (!s) continue;
      net += s.net;
      const r = this.rateOf(l);
      if (r == null) { known = false; continue; }
      vat += this.inclusive() && r ? s.gross - s.net : (s.net * BigInt(Math.round(r * 100)) + 5000n) / 10000n;
    }
    return { net: centsText(net), vat: known ? centsText(vat) : null, total: centsText(net + (known ? vat : 0n)) };
  });
  todo = computed(() => {
    const h = this.h(), out: string[] = [];
    if (!h.party_id) out.push('اختر المورد.');
    if (!h.external_ref.trim()) out.push('أدخل رقم فاتورة المورد.');
    if (!h.issue_date || !h.date) out.push('أكمل التواريخ.');
    if (h.terms === 'custom' && isNaN(parseInt(h.custom_days, 10))) out.push('حدد أيام الأجل الخاص.');
    if (h.currency !== 'SAR' && !(num(h.rate) > 0)) out.push('أدخل سعر الصرف إلى الريال في البيانات الإضافية.');
    const used = this.lines().filter((l) => l.amount || l.item_id || l.service_id);
    if (!used.length) out.push('أضف صنفًا واحدًا على الأقل.');
    if (!h.shipment_id && !this.orderShipments().length && used.some((l) => l.kind === 'goods') && !this.warehouseId()) out.push('اختر مستودع الاستلام في خانة الشحنة.');
    used.forEach((l, k) => {
      if ((l.kind === 'goods' || l.kind === 'direct') && !l.item_id) out.push(`اختر الصنف في البند ${k + 1}.`);
      else if (l.kind === 'asset' && !l.service_id) out.push(`اختر الخدمة في البند ${k + 1}؛ حساب الأصل يؤخذ من بطاقتها.`);
      else if (this.netOf(l) == null || (this.netOf(l) ?? 0n) < 0n) out.push(`راجع الكمية والسعر والخصم في البند ${k + 1}.`);
      if (l.kind === 'goods' && this.unitOf(l)?.conversion === 'variable' && !l.metres) out.push(`أدخل مجموع أمتار اللفات الفعلي في البند ${k + 1}.`);
      if (l.order_line_id && l.remaining != null && (milli(l.quantity) ?? 0n) > (milli(l.remaining) ?? 0n)) out.push(`كمية البند ${k + 1} تتجاوز المتبقي من أمر الشراء.`);
    });
    return out;
  });

  // ---------------------------------------------------------------- order copy
  setSource(s: string) { this.source.set(s as 'direct' | 'order'); if (s === 'order') void this.loadOrders(); else this.copy.set(null); }
  async loadOrders() {
    if (!this.h().party_id) return;
    const asked = this.h().party_id;
    try { const rows = await this.api.get('/purchase-orders/billable', { party_id: asked, branch_id: this.h().branch_id }, { quiet: true }); if (this.h().party_id === asked) { this.orders.set(rows); this.ordersLoaded.set(true); } }
    catch { this.orders.set([]); this.ordersLoaded.set(true); }
  }
  async previewOrder(id: number | null) {
    if (!id) { this.copy.set(null); return; }
    const r = await this.api.get(`/purchase-orders/${id}`, {}, { quiet: true });
    const name = (l: any) => (l.kind === 'service' ? this.cat.services() : this.cat.fabrics()).find((x) => x.id === l.item_id)?.name_ar ?? l.note ?? '—';
    this.copy.set({ order: r.order, shipments: r.shipments, rows: r.lines.filter((l: any) => (milli(l.remaining) ?? 0n) > 0n).map((l: any) => ({ ...l, name: name(l), take: l.remaining })) });
  }
  setTake(k: number, val: string) { this.copy.update((c) => c && { ...c, rows: c.rows.map((r, j) => (j === k ? { ...r, take: val } : r)) }); }
  async applyCopy() {
    const cp = this.copy();
    if (!cp) return;
    const bad = cp.rows.some((r) => r.take && ((milli(r.take) ?? -1n) < 0n || (milli(r.take) ?? 0n) > (milli(r.remaining) ?? 0n)));
    const picked = cp.rows.filter((r) => (milli(r.take) ?? 0n) > 0n);
    if (bad || !picked.length) { this.ui.toast('اختر كمية موجبة واحدة على الأقل، ولا تتجاوز الكميات المتبقية', 'bad'); return; }
    if (this.lines().some((l) => l.item_id || l.amount) && !(await this.ui.confirm('استبدال بنود الفاتورة', 'ستُستبدل البنود الحالية بالكميات المحددة من الأمر.', 'استبدال'))) return;
    this.useOrder(cp.order, cp.shipments, picked.map((r) => ({ ...r, remaining_all: r.remaining, remaining: r.take })));
    this.ui.toast(`نُسخت الكميات المحددة من ${cp.order.reference}؛ رقم فاتورة المورد وتاريخها باقيان كما أدخلتهما`, 'ok');
    this.copy.set(null);
  }
  // The chosen order lines become this invoice's lines; quantity = what is copied now, the discount in proportion.
  private useOrder(o: any, shipments: any[], rows: any[]) {
    this.orderId.set(o.id); this.orderRef.set(o.reference); this.source.set('order');
    const open = shipments.filter((s: any) => !s.closed);
    this.orderShipments.set(open);
    this.h.update((x) => ({ ...x, party_id: o.party_id, branch_id: o.branch_id, currency: o.currency, rate: o.currency === 'SAR' ? '1' : x.rate || o.rate,
      shipment_id: open.length === 1 ? open[0].id : null }));
    const lines: ILine[] = rows.map((l: any) => {
      const qty = l.remaining as string;
      const amount = lineNet(qty, l.price ?? '0', '0');
      const base = { order_discount: l.discount, discount_taken: l.discount_taken ?? '0.00', ordered: l.quantity, billed: l.billed } as ILine;
      const fabric = this.cat.fabrics().find((x) => x.id === l.item_id);
      return { ...newLine(), ...base, kind: l.kind === 'service' ? this.kindFor(this.cat.services().find((x: any) => x.id === l.item_id) ?? { cost_treatment: 'inventory' }) : 'goods', item_id: l.kind === 'fabric' ? l.item_id : null, service_id: l.kind === 'service' ? l.item_id : null,
        unit_id: l.unit_id, units: l.unit_id ? [{ id: l.unit_id, key: '', name_ar: l.unit_name, conversion: 'base', factor: null }] : [], unit_name: l.unit_name,
        quantity: qty, price: l.price ?? '', amount: amount == null ? '' : centsText(amount), discount: discountShare(base, qty), description: l.note ?? '',
        order_line_id: l.id, remaining: l.remaining_all ?? l.remaining, label: fabric ? this.itemLabel(fabric) : l.name, hint: 'من أمر الشراء',
        line_tax: undefined } as ILine;
    });
    const taxes = [...new Set(rows.map((l: any) => l.tax_definition_id).filter(Boolean))];
    if (taxes.length > 1) for (const ln of lines) { const src = rows.find((x: any) => x.id === ln.order_line_id); if (src?.tax_definition_id) { ln.line_tax = String(src.tax_definition_id); ln.line_reason = src.tax_reason ?? ''; } }
    this.lines.set(lines);
    if (taxes.length === 1 && !this.tax().definition_id) this.tax.update((x: any) => ({ ...x, definition_id: String(taxes[0]), deductible_percent: '0', deductible_confirmed: false }));
    // the order's units, with what they make in metres, for the conversion shown under each quantity
    lines.forEach((ln, i) => { if (ln.item_id && ln.kind === 'goods') void this.fillLine(i, ln.unit_id, true); });
    this.touch();
  }
  unlinkOrder() {
    this.orderId.set(null); this.orderRef.set(''); this.orderShipments.set([]); this.source.set('direct');
    this.lines.update((ls) => ls.map((l) => ({ ...l, order_line_id: null, order_discount: undefined, discount_taken: undefined, ordered: undefined, billed: undefined, remaining: undefined, disc_mode: 'amount', disc_value: l.discount === '0' ? '' : l.discount })));
    this.touch();
  }

  // ---------------------------------------------------------------- loading
  async prepare() {
    this.loadError.set('');
    try {
      await this.cat.load();
      this.h.update((x) => ({ ...x, branch_id: x.branch_id ?? this.cat.lk.branches()[0]?.id ?? null }));
      // the standard 15% unless the person picks another treatment
      const std = this.domesticTaxes().find((d: any) => +d.rate === 15);
      if (std) this.tax.update((x: any) => ({ ...x, definition_id: String(std.id) }));
      if (this.draft()) await this.loadDraft(this.draft()!);
      else if (this.order()) {
        const r = await this.api.get(`/purchase-orders/${this.order()}`, {}, { quiet: true });
        if (r.order.state !== 'approved') this.ui.toast('الأمر غير معتمد', 'bad');
        else {
          const rows = r.lines.filter((l: any) => (milli(l.remaining) ?? 0n) > 0n);
          if (!rows.length) this.ui.toast(`الأمر ${r.order.reference} مفوتر بالكامل`, 'bad');
          else { this.useOrder(r.order, r.shipments, rows); await this.pickSupplierInfo(r.order.party_id); }
        }
      }
      if (this.shipment() && !this.h().shipment_id) {
        const s = await this.api.get(`/purchasing/shipments/${this.shipment()}`, {}, { quiet: true });
        this.h.update((x) => ({ ...x, shipment_id: s.shipment.id, branch_id: s.shipment.branch_id }));
        if (!this.h().party_id && s.shipment.supplier_id) await this.pickSupplier(s.shipment.supplier_id);
        await this.loadShipments();
      }
      this.dirty.set(false);
      this.ready.set(true);
    } catch (e) { this.loadError.set((e as ApiError).message); }
  }
  // the supplier's facts without changing what the order set (currency, lines)
  private async pickSupplierInfo(id: number) {
    try { const s = await this.api.get('/purchasing/supplier-defaults', { party_id: id }, { quiet: true }); this.supplier.set(s); this.refreshDue(); } catch { /* optional */ }
  }
  // goods sit on a shipment: one can be opened here for this invoice (it posts nothing by itself)
  async pickShipment(sel: HTMLSelectElement) {
    if (sel.value !== 'new') { this.upd('shipment_id', +sel.value || null); return; }
    const h = this.h();
    if (!h.party_id) { sel.value = ''; this.ui.toast('اختر المورد أولًا', 'bad'); return; }
    try {
      const name = [this.supplier()?.name ?? 'شحنة', h.external_ref].filter(Boolean).join(' — ');
      // the supplier invoices it, so the goods are ours (control passed); they enter stock with their own receipt
      const s = await this.api.post('/purchasing/shipments', { name, party_id: h.party_id, branch_id: h.branch_id, ownership: 'in_transit' });
      await this.loadShipments();
      if (!this.shipments().some((x) => x.id === s.id)) this.shipments.update((xs) => [...xs, s]);
      this.upd('shipment_id', s.id);
      this.ui.toast(`فُتحت الشحنة ${s.number} لهذه الفاتورة`, 'ok');
    } catch { sel.value = ''; }
  }
  // A shipment still «before control» blocks the invoice; skipping treats its goods as received (recorded on the shipment's history).
  beforeControl = computed(() => { if (!FEATURES.control) return null; const id = this.h().shipment_id; const s = id ? this.shipmentChoices().find((x: any) => x.id === id) : null; return s?.ownership === 'before_control' ? s : null; });
  async skipControl(id: number, number?: string) {
    const ok = await this.ui.confirm('تخطّي', `اعتبار بضاعة الشحنة ${number ?? id} مستلمة؟`, 'تخطّي');
    if (!ok) return false;
    const ref = this.h().external_ref?.trim();
    try {
      await this.api.patch(`/purchasing/shipments/${id}`, { ownership: 'received', ownership_reason: 'اعتُبرت مستلمة عند تسجيل فاتورة المورد', ownership_evidence: ref ? `فاتورة المورد ${ref}` : undefined });
    } catch { return false; }
    const mark = (xs: any[]) => xs.map((x) => (x.id === id ? { ...x, ownership: 'received' } : x));
    this.shipments.update(mark); this.orderShipments.update(mark);
    this.error.set(''); this.ui.toast('اعتُبرت البضاعة مستلمة', 'ok');
    return true;
  }
  // a cost on one item («direct») is for goods of this purchase: the chosen shipment's items and this invoice's goods lines
  shipItems = signal<number[]>([]);
  private shipItemsFor = effect(() => {
    const id = this.h().shipment_id;
    untracked(async () => {
      if (!id) { this.shipItems.set([]); return; }
      try { const r = await this.api.get(`/purchasing/shipments/${id}`, {}, { quiet: true }); if (this.h().shipment_id === id) this.shipItems.set((r.items ?? []).map((k: any) => k.item_id)); }
      catch { this.shipItems.set([]); }
    });
  });
  directItems = computed(() => {
    const ids = new Set([...this.shipItems(), ...this.lines().filter((l) => l.kind === 'goods' && l.item_id).map((l) => l.item_id!)]);
    return this.cat.fabrics().filter((x) => ids.has(x.id));
  });
  async loadShipments() {
    try {
      const all = await this.api.get('/purchasing/shipments', { status: 'open' }, { quiet: true });
      this.shipments.set(all.filter((s: any) => s.branch_id === this.h().branch_id && (!this.h().party_id || !s.supplier_id || s.supplier_id === this.h().party_id)));
    } catch { this.shipments.set([]); }
  }
  private async loadDraft(id: number) {
    const all = await this.api.get('/purchasing/drafts', { kind: 'invoice' }, { quiet: true });
    const d = all.find((x: any) => x.id === id);
    if (!d) throw new ApiError('المسودة غير موجودة أو رُحّلت', 404);
    this.draftId.set(id);
    const b = d.body ?? {};
    const date = String(d.date).slice(0, 10);
    this.h.set({ party_id: d.party_id, external_ref: d.external_ref ?? '', date, issue_date: b.issue_date ?? date, due_date: b.due_date ?? '',
      branch_id: d.branch_id, currency: d.currency, rate: b.rate ?? '1', shipment_id: d.shipment_id, terms: b.terms ?? 'card', custom_days: b.custom_days ?? '', warehouse_id: b.warehouse_id ?? null });
    this.dateTouched = !!b.issue_date && b.issue_date !== date;
    if (b.ui_lines) this.lines.set(b.ui_lines.map((l: ILine) => ({ disc_mode: 'amount', disc_value: l.discount && l.discount !== '0' ? l.discount : '', ...l, units: l.units ?? [] })));
    if (b.tax_ui) this.tax.set(b.tax_ui);
    this.inclusive.set(!!b.inclusive);
    if (b.order_id) { this.orderId.set(b.order_id); this.orderRef.set(b.order_reference ?? ''); this.orderShipments.set(b.order_shipments ?? []); this.source.set('order'); }
    if (d.party_id) await this.pickSupplierInfo(d.party_id);
    if (b.due_date) this.h.update((x) => ({ ...x, due_date: b.due_date }));
    await this.loadShipments();
  }

  // ---------------------------------------------------------------- saving
  private payload() {
    const h = this.h(), t = this.tax(), d = this.taxDef();
    const sent = (l: ILine, v: string) => {
      // with tax-inclusive prices the line value and its discount go as their net
      const r = this.rateOf(l);
      if (!this.inclusive() || !r) return v;
      const x = cents(v);
      if (x == null) return v;
      const k = BigInt(10000 + Math.round(r * 100));
      return centsText((x * 10000n * 2n + k) / (k * 2n));
    };
    const lines = this.lines().filter((l) => l.amount || l.item_id || l.service_id).map((l) => {
      const unit = this.unitOf(l);
      return {
        // «أصل — بدون توزيع» is an ineligible (outside the shipment) line posted to the service's asset account
        kind: l.kind === 'asset' ? 'ineligible' : l.kind, asset: l.kind === 'asset' || undefined, item_id: l.kind === 'goods' || l.kind === 'direct' ? l.item_id : undefined,
        service_id: (l.kind === 'shared' || l.kind === 'ineligible' || l.kind === 'asset') && l.service_id ? l.service_id : undefined,
        unit_id: l.kind === 'goods' && l.unit_id ? l.unit_id : undefined,
        quantity: l.order_line_id || (l.kind === 'goods' && l.unit_id) ? l.quantity : undefined,
        metres: l.kind === 'goods' && (!l.unit_id || unit?.conversion === 'variable') && l.metres ? l.metres : l.kind === 'goods' && !l.unit_id ? '0' : undefined,
        amount: sent(l, l.amount), discount: sent(l, l.discount || '0'), description: l.description || undefined,
        order_line_id: l.order_line_id ?? undefined, price_reason: l.price_reason || undefined,
        tax: l.line_tax ? { definition_id: +l.line_tax, reason: l.line_reason || undefined, deductible_percent: l.line_pct || '0', deductible_confirmed: !!l.line_conf } : undefined,
      };
    });
    const tax = d ? {
      definition_id: d.id, reason: t.reason || undefined, deductible_percent: t.deductible_percent || '0', deductible_confirmed: t.deductible_confirmed,
      nature: d.mechanism === 'reverse_charge' ? 'service' : 'goods',
      ...(d.mechanism === 'import_paid' || d.mechanism === 'import_return'
        ? { customs: { reference: t.customs_reference, date: t.customs_date, base: t.customs_base, tax: t.customs_tax, importer_confirmed: t.importer_confirmed } } : {}),
      ...(d.mechanism === 'import_paid' && t.payment_account_id ? { payment_account_id: +t.payment_account_id } : {}),
      ...(d.mechanism === 'reverse_charge' ? { rcm: { non_resident: t.non_resident, service: t.service, place_in_kingdom: t.place_in_kingdom } } : {}),
    } : undefined;
    return {
      date: h.date, branch_id: h.branch_id, party_id: h.party_id, external_ref: h.external_ref || undefined, currency: h.currency,
      rate: h.currency === 'SAR' ? undefined : h.rate, shipment_id: h.shipment_id ?? undefined, order_id: this.orderId() ?? undefined,
      issue_date: h.issue_date || undefined, due_date: h.due_date || undefined, lines, tax,
      // no shipment: the goods enter stock with the invoice
      ...(!h.shipment_id && !this.orderShipments().length ? { receive_now: true, warehouse_id: this.warehouseId() ?? undefined } : {}),
    };
  }
  // Review: what is missing is listed first; then the server works out the effect without posting.
  async review() {
    this.tried.set(true);
    if (this.todo().length) return;
    await this.run(true);
    if (this.preview()) this.step.set('review');
  }
  async run(dry: boolean) {
    this.busy.set(true); this.error.set(''); this.errors.set({});
    try {
      const body = { ...this.payload(), request_id: dry ? undefined : this.request };
      const url = this.draftId() && !dry ? null : '/purchasing/invoices' + (dry ? '?dry_run=1' : '');
      let row: any;
      if (url && !dry) row = await this.api.postOperation(url, body as any, { quiet: true });
      else if (url) row = await this.api.post(url, body, { quiet: true });
      else { await this.saveDraft(true); row = await this.api.post(`/purchasing/drafts/${this.draftId()}/approve-post`, {}, { quiet: true }); }
      if (dry) { this.preview.set(row.preview ?? []); return; }
      this.dirty.set(false);
      this.ui.toast(`رُحّلت فاتورة المشتريات ${row.number}${row.entry_number ? ' — القيد ' + row.entry_number : ''}`, 'ok');
      await this.tabs.close(this.tabId());
      this.tabs.go(`${LIST}/${row.id}`);
    } catch (e) {
      const err = e as ApiError;
      this.step.set('edit');
      if (err.code === 'before_control' && err.details?.shipment_id) {
        this.busy.set(false);
        if (await this.skipControl(+err.details.shipment_id, err.details.shipment_number)) { await this.run(dry); if (dry && this.preview()) this.step.set('review'); }
        else this.error.set(err.message);
        return;
      }
      // a billed price or discount that differs from the order needs its reason on that line (and a manager)
      const m = /^lines\.(\d+)\.price_reason$/.exec(err.details?.field ?? '');
      if (err.code === 'price_variance' && m) {
        const k = this.lines().filter((l) => l.amount || l.item_id || l.service_id)[+m[1]];
        const reason = await this.ui.prompt('فرق عن أمر الشراء', err.message, 'سبب الفرق (اتفاق مع المورد، تعديل سعر موثق)', 'حفظ السبب', { required: true });
        if (reason && k) { this.lines.update((ls) => ls.map((l) => (l === k ? { ...l, price_reason: reason } : l))); this.error.set('أُضيف سبب الفرق؛ اضغط المراجعة مرة أخرى'); this.busy.set(false); return; }
      }
      this.error.set(err.message);
      if (err.details?.field) { this.errors.set({ [err.details.field]: err.message }); if (/^(rate|tax\.)/.test(err.details.field)) this.moreOpen.set(true); }
    } finally { this.busy.set(false); }
  }
  async saveDraft(quiet = false) {
    const p = this.payload();
    const body = {
      id: this.draftId() ?? undefined, kind: 'invoice', date: p.date, branch_id: p.branch_id, party_id: p.party_id ?? undefined, shipment_id: p.shipment_id,
      external_ref: p.external_ref, currency: p.currency, rate: p.rate,
      body: { lines: p.lines, tax: p.tax, order_id: p.order_id, issue_date: p.issue_date, due_date: p.due_date, terms: this.h().terms, custom_days: this.h().custom_days,
        receive_now: (p as any).receive_now, warehouse_id: (p as any).warehouse_id,
        inclusive: this.inclusive(), ui_lines: this.lines(), tax_ui: this.tax(), rate: this.h().rate, order_reference: this.orderRef(), order_shipments: this.orderShipments() },
    };
    try {
      const d = await this.api.post('/purchasing/drafts', body, { quiet });
      if (!this.draftId()) { this.draftId.set(d.id); this.tabs.retarget(this.tabId(), `${LIST}/new?draft=${d.id}`, `مسودة فاتورة ${d.id}`); }
      this.dirty.set(false);
      if (!quiet) this.ui.toast('حُفظت المسودة دون ترحيل', 'ok');
    } catch (e) { if (quiet) throw e; }
  }
}
