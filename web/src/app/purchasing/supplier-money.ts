import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { requestId } from '../core/request-id';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { journalUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Pager } from '../core/pager';
import { today } from '../core/fmt';
import { DOC_KIND, ExportAll, PAGE_STYLES, PurchasingCatalog, Sliced, fmt } from './common';
import { RecordFiles } from './record-files';

// Purchases → the supplier's money on the purchasing engine (handoff file 09). One screen per menu entry, all on the
// supplier's open lots (invoices, advances, credit balances): vouchers (pay, advance, refund, return an advance),
// allocation (apply an advance, offset a credit), balances (open lots and the as-of statement), quantity returns and
// value notes. Every action posts through the engine and refreshes the lots it touched.

type Mode = 'vouchers' | 'allocation' | 'settlements' | 'returns' | 'notes' | 'claims';
const TITLE: Record<Mode, string> = {
  vouchers: 'سندات الموردين', allocation: 'تخصيص الدفعات والمقدمات', settlements: 'تسويات وأرصدة الموردين', returns: 'مرتجعات المشتريات', notes: 'إشعارات المورد الدائنة والمدينة', claims: 'مطالبات الموردين والناقلين',
};
const HINT: Record<Mode, string> = {
  vouchers: 'السداد يخفض ذمة فاتورة محددة؛ الزيادة لا تصبح مقدمًا تلقائيًا. المقدم أصل مستقل بلا فاتورة أو ضريبة مفترضة.',
  allocation: 'تخصيص مقدم أو رصيد دائن لفاتورة من المورد والعملة نفسيهما، دون صرف نقد جديد.',
  settlements: 'مكونات رصيد المورد كما هي: ذمم الفواتير، والمقدمات، والأرصدة الدائنة؛ لا تُجمع العملات المختلفة.',
  returns: 'المرتجع حركة كمية تخرج الأمتار بتكلفة الصرف وتثبت مطالبة المورد بسعر المصدر؛ الفرق مستقل عن فروق الصرف.',
  notes: 'الإشعار تصحيح قيمة على فاتورة محددة دون حركة كمية؛ يخفض ذمة تلك الفاتورة وضريبتها، والتكلفة تتبع مصير الكمية. التخفيض بعد السداد ينشئ رصيدًا دائنًا.',
  claims: 'مطالبة لكل طرف ومصدر: ما يستحق للمنشأة على المورد أو الناقل، وما حُصّل وما شُطب منه؛ لا تقفل مطالبة بتحصيل أخرى.',
};
const LOT: Record<string, string> = { payable: 'ذمة فاتورة', advance: 'دفعة مقدمة', credit: 'رصيد دائن' };

@Component({
  selector: 'supplier-money',
  imports: [Icon, RecordFiles, ExportAll, Pager],
  styles: [PAGE_STYLES + `.forms { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; }
    .box { border: 1px solid var(--line-soft); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: var(--panel); }
    .box h3 { margin: 0; font-size: 14px; }
    .box.paybox { grid-column: 1 / -1; }
    .box label.auto { display: flex; align-items: center; gap: 8px; font-weight: 600; cursor: pointer; }
    .box tr.full td { background: color-mix(in srgb, var(--ok-soft) 60%, transparent); } .box tr.part td { background: var(--tone-warn-bg); } .box .f { grid-template-columns: 110px minmax(0,1fr); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المشتريات / {{ title() }}</div>
    <div class="head"><h1>{{ title() }}</h1></div>
    <div class="muted">{{ hint() }}</div>
    <div class="filters">
      <select class="inp" aria-label="المورد" style="min-width:240px" (change)="pickSupplier(+v($event) || null)"><option value="">اختر المورد</option>
        @for (s of cat.suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === party()">{{ s.name }}</option> }</select>
      <label>التاريخ <input class="inp" type="date" [value]="date()" (change)="date.set(v($event))" /></label>
      <label>الفرع <select class="inp" (change)="branch.set(+v($event))">@for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }</select></label>
      <button class="btn sm" [disabled]="!party()" (click)="load()"><icon name="refresh" />تحديث</button><export-all [name]="title()" [full]="exportFull" />
    </div>
    @if (!party()) { <div class="state">اختر المورد لعرض أرصدته ومستنداته.</div> }
    @else {
      @if (lotsState() === 'failed') { <div class="banner bad" role="alert"><icon name="alert" />تعذر تحميل أرصدة المورد: {{ lotsError() }} @if (lotsShown()) { — المعروض قراءة سابقة لا تُعتمد } <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
      @if (lotsState() === 'loading' && lotsShown()) { <div class="banner info" role="status">جارٍ تحديث أرصدة المورد — المعروض قراءة سابقة</div> }
      <div class="grid-wrap"><table class="grid"><thead><tr><th>النوع</th><th>المستند</th><th>التاريخ</th><th>العملة</th><th class="n">الأصل</th><th class="n">المتبقي</th><th class="n">القيمة الدفترية SAR</th></tr></thead>
        <tbody>@for (l of lotsPg.rows(); track l.id) {
          <tr [class.sel]="l.id === selected()?.id" class="click" (click)="selected.set(l)"><td>{{ lot(l.kind) }}</td><td>{{ kind(l.document_kind) }} {{ l.document_number }}</td><td class="ltr">{{ l.date ?? '' }}</td><td>{{ l.currency }}</td>
            <td class="n">{{ fmt(l.original) }}</td><td class="n">{{ fmt(l.remaining_original) }}</td><td class="n">{{ fmt(l.carrying_base) }}</td></tr>
        } @empty { <tr><td colspan="7" class="muted">{{ lotsState() === 'loading' ? 'جارٍ تحميل أرصدة المورد…' : lotsState() === 'failed' ? 'تعذرت القراءة؛ لا يُستنتج رصيد صفر.' : 'لا توجد أرصدة مفتوحة لهذا المورد.' }}</td></tr> }</tbody></table></div>
      <pager [paging]="lotsPg.paging" (changed)="lotsPg.show()" />
      @if (mode() === 'settlements') {
        <div class="sum">@for (t of totals(); track t.key) { <span class="chip">{{ t.label }}: <b class="ltr">{{ fmt(t.amount) }}</b> {{ t.currency }}</span> }</div>
        <div class="row-actions"><button class="btn sm" (click)="statement()"><icon name="scroll" />الأرصدة المفتوحة كما في التاريخ</button>
          <label>من <input class="inp" type="date" [value]="from()" (change)="from.set(v($event))" /></label>
          <button class="btn sm" (click)="fullStatement()"><icon name="scroll" />كشف الحركات التفصيلي</button></div>
        @if (full(); as f) {
          <div class="sum">@for (b of f.closing; track b.kind + b.currency) { <span class="chip">{{ lot(b.kind) }} {{ b.currency }}: <b class="ltr">{{ fmt(b.original) }}</b> (SAR {{ fmt(b.sar) }})</span> }</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>التاريخ</th><th>الرصيد</th><th>المصدر</th><th>الحركة</th><th>مرجع المورد</th><th>القيد</th><th class="n">الأصل</th><th>العملة</th><th class="n">SAR</th><th class="n">الرصيد بعدها</th></tr></thead>
            <tbody>@if (stmtPg.paging.page() === 1) { @for (b of f.opening; track b.kind + b.currency) { <tr class="muted"><td>رصيد أول المدة</td><td>{{ lot(b.kind) }}</td><td></td><td></td><td></td><td></td><td class="n">{{ fmt(b.original) }}</td><td>{{ b.currency }}</td><td class="n">{{ fmt(b.sar) }}</td><td></td></tr> } }
              @for (l of stmtPg.rows(); track $index) {
                <tr><td class="ltr">{{ l.date }}</td><td>{{ lot(l.lot_kind) }}</td><td>{{ l.source ? kind(l.source.kind) + ' ' + l.source.number : '—' }}</td>
                  <td>@if (l.document) { <a class="link" (click)="tabs.go('/purchases/invoices/' + l.document.id)">{{ kind(l.document.kind) }} {{ l.document.number }}</a> }</td>
                  <td class="ltr">{{ l.document?.external_ref ?? '' }}</td><td>@if (l.document?.entry_number) { <a class="link" (click)="tabs.go(journal(l.document.entry_number))">{{ l.document.entry_number }}</a> }</td>
                  <td class="n">{{ fmt(l.original) }}</td><td>{{ l.currency }}</td><td class="n">{{ fmt(l.sar) }}</td><td class="n">{{ fmt(l.balance_original) }}</td></tr>
              } @empty { <tr><td colspan="10" class="muted">لا حركات في الفترة.</td></tr> }</tbody></table></div>
          <pager [paging]="stmtPg.paging" (changed)="stmtPg.show()" />
          <div class="hint">{{ f.note }}. الأصل بعملة الحركة؛ لا تجمع العملات في عمود واحد.</div>
        }
        @if (st(); as s) {
          <div class="sum"><span class="chip">الرصيد الدفتري: <b class="ltr">{{ fmt(s.carrying_base) }}</b></span>
            @for (b of agingKeys; track b) { <span class="chip">{{ b }} يوم: <span class="ltr">{{ fmt(s.aging[b]) }}</span></span> }</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>النوع</th><th>المستند</th><th>التاريخ</th><th class="n">المتبقي في التاريخ</th><th class="n">الدفترية</th><th>العمر</th></tr></thead>
            <tbody>@for (i of agingPg.rows(); track i.lot_id) { <tr><td>{{ lot(i.kind) }}</td><td>{{ kind(i.document_kind) }} {{ i.document_number }}</td><td class="ltr">{{ i.issued }}</td><td class="n">{{ fmt(i.remaining_original) }}</td><td class="n">{{ fmt(i.carrying_base) }}</td><td>{{ i.bucket }}</td></tr> }</tbody></table></div>
          <pager [paging]="agingPg.paging" (changed)="agingPg.show()" />
        }
      }
      <div class="forms">
        @if (mode() === 'vouchers') {
          <div class="box paybox"><h3>سداد فواتير المورد</h3>
            <div class="f"><label>المبلغ المدفوع</label><input class="inp ltr" inputmode="decimal" [value]="payTotal()" (focus)="$any($event.target).select()" (input)="setPayTotal(v($event))" /></div>
            <label class="auto"><input type="checkbox" [checked]="payAuto()" (change)="setPayAuto($any($event.target).checked)" />تخصيص تلقائي حسب أقدمية الفواتير</label>
            <div class="grid-wrap"><table class="grid">
              <thead><tr><th>الفاتورة</th><th>التاريخ</th><th class="n">المتبقي</th><th class="n">يُسدد الآن</th><th class="n">الباقي بعده</th></tr></thead>
              <tbody>@for (l of payables(); track l.id) {
                <tr [class.full]="payShare(l) > 0 && payShare(l) >= +l.remaining_original - 0.004" [class.part]="payShare(l) > 0 && payShare(l) < +l.remaining_original - 0.004">
                  <td>{{ l.document_number }}@if (l.currency !== 'SAR') { <span class="muted"> {{ l.currency }}</span> }</td><td class="ltr">{{ l.date ?? '' }}</td>
                  <td class="n">{{ fmt(l.remaining_original) }}</td>
                  <td><input class="inp n ltr" inputmode="decimal" style="width:110px" [value]="payAlloc()[l.id] ?? ''" (input)="setPayAlloc(l.id, v($event))" /></td>
                  <td class="n">{{ fmt((+l.remaining_original - payShare(l)).toFixed(2)) }}</td></tr>
              } @empty { <tr><td colspan="5" class="muted">لا فواتير مفتوحة لهذا المورد.</td></tr> }</tbody></table></div>
            <div class="hint">المخصص {{ fmt(payAllocated().toFixed(2)) }} من {{ fmt(payTotal() || '0') }}@if (payExtra() > 0.004) { — يبقى {{ fmt(payExtra().toFixed(2)) }} بلا فاتورة }</div>
            @if (payExtra() > 0.004) { <label class="auto"><input type="checkbox" [checked]="payExcess()" (change)="payExcess.set($any($event.target).checked)" />احفظ الزيادة دفعة مقدمة للمورد</label> }
            @if (payCurrency() !== 'SAR') { <div class="f"><label>سعر السداد</label><input class="inp ltr" [value]="pay().rate" (input)="pay.update(x => ({ ...x, rate: v($event) }))" /></div> }
            <div class="f"><label>البنك / الصندوق</label><select class="inp" (change)="pay.update(x => ({ ...x, cash: +v($event) }))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === pay().cash">{{ a.code }} — {{ a.name }}</option> }</select></div>
            <div class="f"><label>رقم التحويل/الشيك</label><input class="inp ltr" [value]="pay().ref" (input)="pay.update(x => ({ ...x, ref: v($event) }))" /></div>
            <div class="row-actions"><button class="btn sm" [disabled]="!lotOf(pay().lot)?.document_id" (click)="discountNote()"><icon name="file-pen" />إشعار خصم على الفاتورة المحددة</button></div>
            <button class="btn primary" [disabled]="busy() || lotsState() !== 'ready' || payAllocated() + (payExcess() ? payExtra() : 0) <= 0" (click)="doPay()"><icon name="wallet" />ترحيل السداد</button></div>
          <div class="box"><h3>دفعة مقدمة</h3>
            <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="adv().amount" (input)="adv.update(x => ({ ...x, amount: v($event) }))" /></div>
            <div class="f"><label>العملة</label><select class="inp ltr" (change)="adv.update(x => ({ ...x, currency: v($event) }))">@for (k of cat.currencies(); track k.code) { <option [value]="k.code" [selected]="k.code === adv().currency">{{ k.code }}</option> }</select></div>
            @if (adv().currency !== 'SAR') { <div class="f"><label>السعر</label><input class="inp ltr" [value]="adv().rate" (input)="adv.update(x => ({ ...x, rate: v($event) }))" /></div> }
            <div class="f"><label>البنك / الصندوق</label><select class="inp" (change)="adv.update(x => ({ ...x, cash: +v($event) }))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === adv().cash">{{ a.code }} — {{ a.name }}</option> }</select></div>
            <button class="btn primary" [disabled]="busy()" (click)="doAdvance()"><icon name="hand-coins" />ترحيل المقدم</button></div>
          <div class="box"><h3>استرداد رصيد دائن أو مقدم</h3>
            <div class="f"><label>الرصيد</label><select class="inp" (change)="pickRefund(+v($event) || null)"><option value="">اختر</option>
              @for (l of refundable(); track l.id) { <option [value]="l.id">{{ lot(l.kind) }} {{ l.document_number }} — {{ fmt(l.remaining_original) }} {{ l.currency }}</option> }</select></div>
            @if (lotOf(ref().lot); as rl) {
              <div class="f"><label>المبلغ (المتاح {{ fmt(rl.remaining_original) }} {{ rl.currency }})</label><input class="inp ltr" [value]="ref().amount" (input)="ref.update(x => ({ ...x, amount: v($event) })); refPreview.set(null)" /></div>
              <div class="f"><label>المرجع</label><input class="inp ltr" [value]="ref().refNo" (input)="ref.update(x => ({ ...x, refNo: v($event) })); refPreview.set(null)" /></div>
              <div class="f"><label>السبب</label><input class="inp" [value]="ref().reason" (input)="ref.update(x => ({ ...x, reason: v($event) })); refPreview.set(null)" /></div>
            }
            @if (lotOf(ref().lot)?.currency && lotOf(ref().lot)?.currency !== 'SAR') { <div class="f"><label>سعر الاسترداد الفعلي</label><input class="inp ltr" placeholder="ما دخل البنك بالريال ÷ مبلغ العملة" [value]="ref().rate" (input)="ref.update(x => ({ ...x, rate: v($event) }))" /></div> }
            <div class="f"><label>البنك / الصندوق</label><select class="inp" (change)="ref.update(x => ({ ...x, cash: +v($event) }))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === ref().cash">{{ a.code }} — {{ a.name }}</option> }</select></div>
            @if (refPreview(); as p) {
              <div class="grid-wrap"><table class="grid"><tbody>@for (r of p; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
            }
            <div class="row-actions"><button class="btn" [disabled]="busy() || !ref().lot" (click)="doRefund(true)"><icon name="eye" />معاينة</button>
              <button class="btn primary" [disabled]="busy() || !refPreview()" (click)="doRefund()"><icon name="undo" />ترحيل الاسترداد</button></div></div>
        }
        @if (mode() === 'allocation') {
          <div class="box"><h3>تخصيص مقدم لفاتورة</h3>
            <div class="f"><label>المقدم</label><select class="inp" (change)="alloc.update(x => ({ ...x, from: +v($event) || null }))"><option value="">اختر</option>
              @for (l of byKind('advance'); track l.id) { <option [value]="l.id">{{ l.document_number }} — {{ fmt(l.remaining_original) }} {{ l.currency }}</option> }</select></div>
            <div class="f"><label>الفاتورة</label><select class="inp" (change)="alloc.update(x => ({ ...x, to: +v($event) || null }))"><option value="">اختر</option>
              @for (l of byKind('payable'); track l.id) { <option [value]="l.id">{{ l.document_number }} — {{ fmt(l.remaining_original) }} {{ l.currency }}</option> }</select></div>
            <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="alloc().amount" (input)="alloc.update(x => ({ ...x, amount: v($event) }))" /></div>
            <button class="btn primary" [disabled]="busy() || lotsState() !== 'ready'" (click)="doApply()"><icon name="scale" />تخصيص المقدم</button></div>
          <div class="box"><h3>مقاصة رصيد دائن مع فاتورة</h3>
            <div class="f"><label>الرصيد الدائن</label><select class="inp" (change)="off.update(x => ({ ...x, from: +v($event) || null }))"><option value="">اختر</option>
              @for (l of byKind('credit'); track l.id) { <option [value]="l.id">{{ l.document_number }} — {{ fmt(l.remaining_original) }} {{ l.currency }}</option> }</select></div>
            <div class="f"><label>الفاتورة</label><select class="inp" (change)="off.update(x => ({ ...x, to: +v($event) || null }))"><option value="">اختر</option>
              @for (l of byKind('payable'); track l.id) { <option [value]="l.id">{{ l.document_number }} — {{ fmt(l.remaining_original) }} {{ l.currency }}</option> }</select></div>
            <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="off().amount" (input)="off.update(x => ({ ...x, amount: v($event) }))" /></div>
            <button class="btn primary" [disabled]="busy() || lotsState() !== 'ready'" (click)="doOffset()"><icon name="scale" />ترحيل المقاصة</button></div>
        }
        @if (mode() === 'claims') {
          <div class="box"><h3>مطالبة جديدة عن خسارة مثبتة</h3>
            <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="clm().amount" (input)="clm.update(x => ({ ...x, amount: v($event) }))" /></div>
            <div class="f"><label>السبب</label><input class="inp" [value]="clm().reason" (input)="clm.update(x => ({ ...x, reason: v($event) }))" /></div>
            <label class="hint"><input type="checkbox" [checked]="clm().supported" (change)="clm.update(x => ({ ...x, supported: $any($event.target).checked }))" /> لدي مستند مؤيد (محضر نقص أو تلف أو مراسلة)</label>
            <button class="btn primary" [disabled]="busy()" (click)="doClaim()"><icon name="send" />ترحيل المطالبة</button></div>
          <div class="box"><h3>تحصيل أو شطب مطالبة</h3>
            <div class="f"><label>المطالبة</label><select class="inp" (change)="cmv.update(x => ({ ...x, id: +v($event) || null }))"><option value="">اختر</option>
              @for (k of openClaims(); track k.id) { <option [value]="k.id">{{ k.number }} — المفتوح {{ fmt(k.open) }}</option> }</select></div>
            <div class="f"><label>الإجراء</label><select class="inp" (change)="cmv.update(x => ({ ...x, kind: v($event) }))"><option value="collect">تحصيل</option><option value="write_off">شطب</option></select></div>
            <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="cmv().amount" (input)="cmv.update(x => ({ ...x, amount: v($event) }))" /></div>
            @if (cmv().kind === 'collect') { <div class="f"><label>البنك / الصندوق</label><select class="inp" (change)="cmv.update(x => ({ ...x, cash: +v($event) }))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === cmv().cash">{{ a.code }} — {{ a.name }}</option> }</select></div> }
            @else { <div class="f"><label>سبب الشطب</label><input class="inp" [value]="cmv().reason" (input)="cmv.update(x => ({ ...x, reason: v($event) }))" /></div> }
            <button class="btn" [disabled]="busy()" (click)="doClaimMove()"><icon name="hand-coins" />ترحيل</button></div>
        }
        @if (mode() === 'returns') {
          <div class="box"><h3>مرتجع كمية للمورد</h3>
            <div class="f"><label>فاتورة المصدر</label><select class="inp" (change)="pickReturnSource(+v($event) || null)"><option value="">اختر فاتورة المصدر</option>
              @for (d of invoices(); track d.id) { <option [value]="d.id" [selected]="d.id === ret().source">{{ d.number }} — {{ d.external_ref ?? '' }}</option> }</select></div>
            <div class="f"><label>الصنف</label><select class="inp" (change)="ret.update(x => ({ ...x, item: +v($event) || null })); loadReturnRolls()"><option value="">من بنود الفاتورة</option>
              @for (l of retLines(); track l.item_id) { <option [value]="l.item_id" [selected]="l.item_id === ret().item">{{ l.code }} — {{ l.name }} ({{ l.metres }} م مفوترة)</option> }</select></div>
            <div class="f"><label>المستودع</label><select class="inp" (change)="ret.update(x => ({ ...x, wh: +v($event) })); loadReturnRolls()">@for (w of cat.warehousesOf(branch()); track w.id) { <option [value]="w.id" [selected]="w.id === ret().wh">{{ w.name }}</option> }</select></div>
            @if (retRolls().length) {
              <div class="f" style="grid-column:1/-1"><label>اللفات المرتجعة</label><div class="stack">
                @for (r of retRolls(); track r.id) {
                  <div class="row-actions"><span class="chip ltr">{{ r.barcode }}</span><span class="muted">المتاح {{ r.remaining_length }} م {{ r.status === 'quarantine' ? '(معزولة)' : '' }}</span>
                    <input class="inp ltr" style="width:100px" placeholder="أمتار" [value]="retPick()[r.id] ?? ''" (input)="setRetPick(r.id, v($event))" /></div>
                }
                <span class="hint">مجموع الأجزاء المختارة: <b class="ltr">{{ retPickedTotal() }}</b> م — تُصبح كمية المرتجع.</span></div></div>
            } @else {
              <div class="f"><label>الأمتار</label><input class="inp ltr" [value]="ret().metres" (input)="ret.update(x => ({ ...x, metres: v($event) }))" /></div>
            }
            @if (retBasis(); as rb) {
              <div class="grid-wrap" style="grid-column:1/-1"><table class="grid"><thead><tr><th></th><th class="n">الأمتار</th><th class="n">الصافي</th><th class="n">الضريبة</th><th class="n">القابلة للخصم</th></tr></thead><tbody>
                <tr><td>أصل سطر الفاتورة</td><td class="n">{{ rb.line.origin.metres }}</td><td class="n">{{ fmt(rb.line.origin.net) }}</td><td class="n">{{ fmt(rb.line.origin.tax) }}</td><td class="n">{{ fmt(rb.line.origin.deductible_tax) }}</td></tr>
                <tr><td>مرتجعات وإشعارات سابقة</td><td class="n">{{ rb.line.used.metres }}</td><td class="n">{{ fmt(rb.line.used.net) }}</td><td class="n">{{ fmt(rb.line.used.tax) }}</td><td class="n">{{ fmt(rb.line.used.deductible_tax) }}</td></tr>
                <tr><td><b>الباقي</b></td><td class="n"><b>{{ rb.line.left.metres }}</b></td><td class="n"><b>{{ fmt(rb.line.left.net) }}</b></td><td class="n"><b>{{ fmt(rb.line.left.tax) }}</b></td><td class="n">{{ fmt(rb.line.left.deductible_tax) }}</td></tr>
                <tr><td class="muted">باقي الفاتورة كلها</td><td></td><td class="n muted">{{ fmt(rb.document.left.net) }}</td><td class="n muted">{{ fmt(rb.document.left.tax) }}</td><td></td></tr>
              </tbody></table></div>
            }
            <div class="f"><label>مطالبة المورد (صافي)</label><div class="stack"><input class="inp ltr" placeholder="تُشتق من سطر الفاتورة" [value]="ret().claim" (input)="ret.update(x => ({ ...x, claim: v($event) }))" />
              <span class="hint">اتركها فارغة لتُحسب من الفاتورة والخصومات. مبلغ مختلف يحتاج سبب فرق مؤيدًا وصلاحية المدير. الضريبة تتبع سطر الفاتورة دائمًا.</span></div></div>
            @if (ret().claim.trim()) { <div class="f"><label>سبب فرق المطالبة</label><input class="inp" [value]="ret().variance" (input)="ret.update(x => ({ ...x, variance: v($event) }))" /></div> }
            <div class="f"><label>مرجع مستند المورد</label><input class="inp ltr" [value]="ret().ref" (input)="ret.update(x => ({ ...x, ref: v($event) }))" /></div>
            <div class="f"><label>نوع مستند المورد</label><select class="inp" (change)="ret.update(x => ({ ...x, docKind: v($event) }))">
              @for (k of RET_DOC_KINDS; track k[0]) { <option [value]="k[0]" [selected]="k[0] === ret().docKind">{{ k[1] }}</option> }</select></div>
            <div class="f"><label>تاريخ مستند المورد</label><input class="inp" type="date" [value]="ret().docDate" (change)="ret.update(x => ({ ...x, docDate: v($event) }))" /></div>
            <div class="f"><label>سبب المرتجع</label><input class="inp" [value]="ret().reason" (input)="ret.update(x => ({ ...x, reason: v($event) }))" /></div>
            <div class="hint">تخرج الأمتار بتكلفة الصرف؛ الفرق عن صافي المطالبة إلى فروق قيمة المرتجعات (51006). ما يتجاوز ذمة الفاتورة يصبح حقًا لدى المورد. لا يُرد أكثر مما فوترته الفاتورة بعد المرتجعات والإشعارات السابقة.</div>
            @if (pv(); as p) { @if (p.key === 'return') { @if (p.fp !== fpReturn()) { <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات. أعد المعاينة.</div> } @else {
              @if (p.result; as r) { <div class="banner info">المطالبة <b class="ltr">{{ fmt(r.claim) }}</b> · الضريبة <b class="ltr">{{ fmt(r.vat) }}</b> (القابلة للخصم {{ fmt(r.deductible_vat) }}) · على ذمة الفاتورة {{ fmt(r.applied) }} · حق لدى المورد {{ fmt(r.credit) }}</div> }
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead><tbody>@for (r of p.rows; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div> } } }
            <div class="row-actions"><button class="btn" [disabled]="busy()" (click)="previewOf('return')"><icon name="eye" />معاينة المرتجع</button>
              <button class="btn primary" [disabled]="busy() || pv()?.key !== 'return' || pv()?.fp !== fpReturn()" (click)="doReturn()"><icon name="undo" />ترحيل المرتجع</button>
              @if (ret().source) { <button class="btn" (click)="tabs.go('/purchases/invoices/' + ret().source)"><icon name="file-text" />فتح الفاتورة الأصلية</button> }</div>
            @if (lastReturn(); as lr) {
              <div class="banner ok">رُحّل المرتجع {{ lr.number }}@if (lr.entry_number) { — <a class="link" (click)="tabs.go(journal(lr.entry_number))">عرض القيد {{ lr.entry_number }}</a> }</div>
              <record-files kind="pur_document" [ownerId]="lr.id" />
            }</div>
        }
        @if (mode() === 'notes') {
          <div class="box"><h3>إشعار على فاتورة</h3>
            <div class="f"><label>النوع</label><select class="inp" (change)="note.update(x => ({ ...x, kind: v($event) }))"><option value="credit">تخفيض (دائن)</option><option value="debit">زيادة (مدين)</option></select></div>
            <div class="f"><label>الفاتورة</label><select class="inp" (change)="pickNoteSource(+v($event) || null)"><option value="">اختر الفاتورة</option>
              @for (d of invoices(); track d.id) { <option [value]="d.id" [selected]="d.id === note().source">{{ d.number }} — {{ d.external_ref ?? '' }} ({{ fmt(d.amount) }} {{ d.currency }})</option> }</select></div>
            @if (noteBalance(); as nb) {
              <div class="grid-wrap" style="grid-column:1/-1"><table class="grid"><thead><tr><th>رصيد التصحيح على الفاتورة</th><th class="n">الصافي SAR</th><th class="n">الضريبة SAR</th></tr></thead><tbody>
                <tr><td>الأصل</td><td class="n">{{ fmt(nb.document.origin.net) }}</td><td class="n">{{ fmt(nb.document.origin.tax) }}</td></tr>
                <tr><td>المستهلك بالمرتجعات والإشعارات ({{ nb.corrections.length }})</td><td class="n">{{ fmt(nb.document.used.net) }}</td><td class="n">{{ fmt(nb.document.used.tax) }}</td></tr>
                <tr><td><b>الباقي القابل للتصحيح</b></td><td class="n"><b>{{ fmt(nb.document.left.net) }}</b></td><td class="n"><b>{{ fmt(nb.document.left.tax) }}</b></td></tr>
              </tbody></table></div>
            }
            @if (sourceIn() && note().source === sourceIn()) { <div class="hint">إشعار خصم مرتبط بالفاتورة من سند السداد: أدخل رقم إشعار المورد وتاريخه وصافيه وضريبته من مستنده، ثم عاين واعتمد؛ بعدها سدد الرصيد من سندات الموردين.</div> }
            <div class="f"><label>صافي الإشعار</label><input class="inp ltr" [value]="note().amount" (input)="note.update(x => ({ ...x, amount: v($event) }))" /></div>
            <div class="f"><label>ضريبة الإشعار</label><input class="inp ltr" placeholder="من مستند المورد" [value]="note().vat" (input)="note.update(x => ({ ...x, vat: v($event) }))" /></div>
            <div class="f"><label>رقم إشعار المورد</label><input class="inp ltr" [value]="note().ref" (input)="note.update(x => ({ ...x, ref: v($event) }))" /></div>
            <div class="f"><label>البيان</label><input class="inp" [value]="note().description" (input)="note.update(x => ({ ...x, description: v($event) }))" /></div>
            @if (pv(); as p) { @if (p.key === 'note' && p.fp === fpNote()) { <div class="grid-wrap"><table class="grid"><tbody>@for (r of p.rows; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div> } }
            <div class="row-actions"><button class="btn" [disabled]="busy()" (click)="previewOf('note')"><icon name="eye" />معاينة الأثر</button>
              <button class="btn primary" [disabled]="busy() || pv()?.key !== 'note' || pv()?.fp !== fpNote()" (click)="doNote()"><icon name="file-pen" />ترحيل الإشعار</button></div></div>
        }
      </div>
      @if (mode() === 'claims') {
        <div class="grid-wrap"><table class="grid"><thead><tr><th>المطالبة</th><th>التاريخ</th><th>الشحنة</th><th class="n">المبلغ</th><th class="n">المحصل</th><th class="n">المشطوب</th><th class="n">المفتوح</th><th>الحالة</th></tr></thead>
          <tbody>@for (k of claimsPg.rows(); track k.id) { <tr><td>{{ k.number }} — {{ k.reason }}</td><td class="ltr">{{ k.date }}</td><td>{{ k.shipment_number ?? '—' }}</td><td class="n">{{ fmt(k.amount) }}</td>
            <td class="n">{{ fmt(k.collected) }}</td><td class="n">{{ fmt(k.written_off) }}</td><td class="n">{{ fmt(k.open) }}</td><td>{{ k.status === 'closed' ? 'مغلقة' : k.status === 'partial' ? 'جزئية' : 'مفتوحة' }}</td></tr>
          } @empty { <tr><td colspan="8" class="muted">لا مطالبات لهذا الطرف.</td></tr> }</tbody></table></div>
        <pager [paging]="claimsPg.paging" (changed)="claimsPg.show()" />
      }
      @if (docsPg.all().length) {
        <div class="sub" style="font-weight:600">آخر مستندات المورد</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>التاريخ</th><th>المرجع</th><th class="n">المبلغ</th></tr></thead>
          <tbody>@for (d of docsPg.rows(); track d.id) { <tr><td><a class="link" (click)="tabs.go('/purchases/invoices/' + d.id)">{{ kind(d.kind) }} {{ d.number }}</a></td><td class="ltr">{{ d.date }}</td><td class="ltr">{{ d.external_ref ?? '' }}</td><td class="n">{{ fmt(d.amount) }} {{ d.currency }}</td></tr> }</tbody></table></div>
        <pager [paging]="docsPg.paging" (changed)="docsPg.show()" />
      }
    }
  </div>
  <div class="actions"><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SupplierMoney implements OnInit {
  tabId = input.required<number>();
  mode = input<Mode>('vouchers');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; journal = journalUrl; agingKeys = ['0-30', '31-60', '61-90', '90+'];
  party = signal<number | null>(null); date = signal(today()); branch = signal<number | null>(null);
  lots = signal<any[]>([]); selected = signal<any>(null); recent = signal<any[]>([]); st = signal<any>(null); busy = signal(false);
  pay = signal({ lot: null as number | null, amount: '', rate: '', cash: 0, ref: '' });
  // the supplier's balances as last read: idle before a supplier, loading, ready (with rows or none), or failed
  lotsState = signal<'idle' | 'loading' | 'ready' | 'failed'>('idle'); lotsError = signal('');
  lotsShown = computed(() => this.lots().length > 0);
  adv = signal({ amount: '', currency: 'SAR', rate: '', cash: 0 });
  ref = signal({ lot: null as number | null, amount: '', cash: 0, rate: '', refNo: '', reason: '' });
  refPreview = signal<any[] | null>(null);
  // a refund starts from what is available and may be less (spec D15)
  pickRefund(id: number | null) { const l = this.lotOf(id); this.ref.update((x) => ({ ...x, lot: id, amount: l?.remaining_original ?? '' })); this.refPreview.set(null); }
  alloc = signal({ from: null as number | null, to: null as number | null, amount: '' });
  off = signal({ from: null as number | null, to: null as number | null, amount: '' });
  ret = signal({ item: null as number | null, wh: 0, metres: '', claim: '', variance: '', source: null as number | null, ref: '', docKind: 'credit_note', docDate: today(), reason: '' });
  RET_DOC_KINDS = [['credit_note', 'إشعار دائن من المورد'], ['return_note', 'مذكرة إرجاع'], ['other', 'مستند آخر']];
  retBasis = signal<any>(null); lastReturn = signal<any>(null);
  note = signal({ kind: 'credit', source: null as number | null, amount: '', vat: '', description: '', ref: '' });
  clm = signal({ amount: '', reason: '', supported: false });
  cmv = signal({ id: null as number | null, kind: 'collect', amount: '', cash: 0, reason: '' });
  claimRows = signal<any[]>([]);
  // the tables a page at a time; the full lists stay in lots()/claimRows()/full()/st() for totals and pickers
  lotsPg = new Sliced(); stmtPg = new Sliced(); agingPg = new Sliced(); claimsPg = new Sliced(); docsPg = new Sliced();
  exportFull = () => { const back = [this.lotsPg, this.stmtPg, this.agingPg, this.claimsPg, this.docsPg].map((x) => x.full()); return () => back.forEach((b) => b()); };
  openClaims = computed(() => this.claimRows().filter((k) => k.status !== 'closed'));
  title = computed(() => TITLE[this.mode()] ?? 'الموردون');
  hint = computed(() => HINT[this.mode()] ?? '');
  invoices = computed(() => this.recent().filter((d) => d.kind === 'invoice'));
  refundable = computed(() => this.lots().filter((l) => l.kind === 'credit' || l.kind === 'advance'));
  totals = computed(() => {
    const by = new Map<string, { key: string; label: string; currency: string; amount: number }>();
    for (const l of this.lots()) {
      const key = `${l.kind}:${l.currency}`;
      const t = by.get(key) ?? { key, label: LOT[l.kind] ?? l.kind, currency: l.currency, amount: 0 };
      t.amount += Number(l.remaining_original);
      by.set(key, t);
    }
    return [...by.values()];
  });
  partyIn = input<number | null>(null);
  // a note opened from a voucher for one invoice (?source=<document id>)
  sourceIn = input<number | null>(null);
  // «سداد» from an invoice row: its balance, already filled
  payIn = input<number | null>(null);
  private payInUsed = false;
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() });
    await this.cat.load();
    if (this.sourceIn()) { this.note.update((x) => ({ ...x, kind: 'credit', description: 'خصم سداد' })); this.pickNoteSource(this.sourceIn()); }
    if (this.partyIn()) void this.pickSupplier(this.partyIn());
    const b = this.cat.lk.branches()[0]?.id ?? null;
    this.branch.set(b);
    const cash = this.cat.payment()[0]?.id ?? 0;
    this.pay.update((x) => ({ ...x, cash })); this.adv.update((x) => ({ ...x, cash })); this.ref.update((x) => ({ ...x, cash })); this.cmv.update((x) => ({ ...x, cash }));
    this.ret.update((x) => ({ ...x, wh: this.cat.warehousesOf(b)[0]?.id ?? 0 }));
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  lot(k: string) { return LOT[k] ?? k; }
  kind(k: string) { return DOC_KIND[k] ?? k ?? ''; }
  byKind(k: string) { return this.lots().filter((l) => l.kind === k); }
  // picking the invoice fills what is left on it; the user lowers it for a part payment
  pickPayable(id: number | null) { const l = id ? this.lotOf(id) : null; this.pay.update((x) => ({ ...x, lot: id, amount: l ? l.remaining_original : x.amount })); }
  // one payment over several invoices (2026-11-19): the amount paid, split oldest first while automatic, or by hand per row
  payTotal = signal(''); payAuto = signal(true); payAlloc = signal<Record<number, string>>({}); payExcess = signal(false);
  payables = computed(() => [...this.byKind('payable')].sort((a: any, b: any) => String(a.date ?? '').localeCompare(String(b.date ?? '')) || a.id - b.id));
  payShare(l: any) { return Number(this.payAlloc()[l.id] || 0); }
  payAllocated = computed(() => Object.values(this.payAlloc()).reduce((s, x) => s + (Number(x) || 0), 0));
  payExtra = computed(() => Math.max(0, (Number(this.payTotal()) || 0) - this.payAllocated()));
  payCurrency = computed(() => { const id = Object.entries(this.payAlloc()).find(([, x]) => Number(x) > 0)?.[0]; return id ? this.lotOf(+id)?.currency ?? 'SAR' : 'SAR'; });
  setPayTotal(v: string) { this.payTotal.set(v); if (this.payAuto()) this.splitOldest(); }
  setPayAuto(on: boolean) { this.payAuto.set(on); if (on) this.splitOldest(); }
  setPayAlloc(id: number, v: string) { this.payAuto.set(false); this.payAlloc.update((a) => ({ ...a, [id]: v })); this.pay.update((x) => ({ ...x, lot: id })); }
  splitOldest() {
    let left = Number(this.payTotal()) || 0;
    const a: Record<number, string> = {};
    const cur = this.payables()[0]?.currency ?? 'SAR';
    for (const l of this.payables()) { if (left <= 0 || l.currency !== cur) continue; const x = Math.min(left, Number(l.remaining_original)); a[l.id] = x.toFixed(2); left = +(left - x).toFixed(2); }
    this.payAlloc.set(a);
  }
  lotOf(id: number | null) { return this.lots().find((l) => l.id === id) ?? null; }
  // another supplier: nothing chosen from the previous one stays in a form (its lots are not this supplier's)
  async pickSupplier(id: number | null) {
    const changed = id !== this.party();
    this.party.set(id); this.st.set(null); this.agingPg.set([]);
    if (changed) { this.payTotal.set(''); this.payAlloc.set({}); this.payExcess.set(false); this.payAuto.set(true); }
    if (changed) {
      this.lots.set([]); this.recent.set([]); this.claimRows.set([]); this.lotsPg.set([]); this.docsPg.set([]); this.claimsPg.set([]); this.selected.set(null); this.pv.set(null); this.refPreview.set(null);
      this.pay.update((x) => ({ ...x, lot: null, amount: '' })); this.alloc.set({ from: null, to: null, amount: '' }); this.off.set({ from: null, to: null, amount: '' });
      this.ref.update((x) => ({ ...x, lot: null, amount: '' })); this.ret.update((x) => ({ ...x, source: null }));
      if (!this.sourceIn()) { this.note.update((x) => ({ ...x, source: null })); this.noteBalance.set(null); }
    }
    this.lotsState.set(id ? 'loading' : 'idle');
    if (id) await this.load();
  }
  // each reading belongs to the supplier it was asked for; a late answer for a supplier no longer chosen is dropped
  private seq = 0;
  async load() {
    const party = this.party();
    if (!party) return;
    const mine = ++this.seq;
    this.lotsState.set('loading');
    try {
      const [lots, recent] = await Promise.all([
        this.api.get('/purchasing/lots', { party_id: party }, { quiet: true }),
        this.api.get('/purchasing/docs', { party_id: party }, { quiet: true }),
      ]);
      const claims = this.mode() === 'claims' ? await this.api.get('/purchasing/claims', { party_id: party }, { quiet: true }) : null;
      if (mine !== this.seq || party !== this.party()) return;
      this.lots.set(lots); this.recent.set(recent.slice(0, 30)); this.lotsPg.set(lots, true); this.docsPg.set(recent, true);
      const pre = !this.payInUsed && this.payIn() ? lots.find((l: any) => l.id === this.payIn()) : null;
      if (pre) { this.payInUsed = true; this.payAuto.set(false); this.payTotal.set(pre.remaining_original); this.payAlloc.set({ [pre.id]: pre.remaining_original }); this.pay.update((x) => ({ ...x, lot: pre.id })); }
      if (claims) { this.claimRows.set(claims); this.claimsPg.set(claims, true); }
      this.lotsState.set('ready');
    } catch (e) {
      if (mine !== this.seq) return;
      this.lotsError.set((e as Error).message); this.lotsState.set('failed');
    }
  }
  discountNote() {
    const l = this.lotOf(this.pay().lot);
    if (!l?.document_id) return;
    this.tabs.go(`/purchases/notes?party=${this.party()}&source=${l.document_id}`);
  }
  private base() { return { date: this.date(), branch_id: this.branch(), party_id: this.party(), request_id: requestId() }; }
  private async post(url: string, body: any, done: string) {
    this.busy.set(true);
    try { const row = await this.api.postOperation(url, { ...this.base(), ...body }); this.ui.toast(`${done} ${row.number ?? ''}`, 'ok'); await this.load(); return row; }
    catch { return null; } finally { this.busy.set(false); }
  }
  async doPay() {
    const allocations = Object.entries(this.payAlloc()).filter(([, x]) => Number(x) > 0).map(([id, amount]) => ({ payable_id: Number(id), amount }));
    const cur = this.payCurrency();
    const total = this.payExcess() ? this.payTotal() : this.payAllocated().toFixed(2);
    const r = await this.post('/purchasing/payments/batch', { allocations, total, excess: this.payExcess() ? 'advance' : undefined, currency: cur, rate: cur === 'SAR' ? undefined : this.pay().rate,
      cash_account_id: this.pay().cash, external_ref: this.pay().ref || undefined }, `رُحّل السداد على ${allocations.length} فاتورة`);
    if (r) { this.payTotal.set(''); this.payAlloc.set({}); this.payExcess.set(false); this.payAuto.set(true); this.pay.update((x) => ({ ...x, ref: '', lot: null })); }
  }
  doAdvance() {
    const a = this.adv();
    void this.post('/purchasing/advances', { amount: a.amount, currency: a.currency, rate: a.currency === 'SAR' ? undefined : a.rate, cash_account_id: a.cash }, 'رُحّل المقدم');
  }
  async doRefund(dry = false) {
    const l = this.lotOf(this.ref().lot);
    if (!l) { this.ui.toast('اختر الرصيد', 'bad'); return; }
    const r = this.ref();
    const [url, body, done] = l.kind === 'credit'
      ? ['/purchasing/credits/collect', { credit_id: l.id, amount: r.amount || l.remaining_original, currency: l.currency, cash_account_id: r.cash }, 'رُحّل الاسترداد']
      : ['/purchasing/advances/cancel', { advance_id: l.id, amount: r.amount || undefined, currency: l.currency, rate: l.currency === 'SAR' ? undefined : r.rate || undefined,
          cash_account_id: r.cash, external_ref: r.refNo || undefined, reason: r.reason || undefined }, 'استُرد المقدم'];
    if (dry) {
      try { this.refPreview.set((await this.api.post(`${url}?dry_run=1`, { ...this.base(), ...body, request_id: undefined }, { quiet: true })).preview ?? []); }
      catch (e) { this.ui.toast((e as Error).message, 'bad'); }
      return;
    }
    if (await this.post(url, body, done)) { this.refPreview.set(null); this.ref.update((x) => ({ ...x, lot: null, amount: '', refNo: '', reason: '' })); }
  }
  doApply() {
    const a = this.alloc();
    void this.post('/purchasing/advances/apply', { advance_id: a.from, payable_id: a.to, amount: a.amount }, 'خُصص المقدم');
  }
  doOffset() {
    const a = this.off();
    void this.post('/purchasing/offsets', { credit_id: a.from, payable_id: a.to, amount: a.amount }, 'رُحّلت المقاصة');
  }
  // the return: from a named invoice, its own items, and the rolls that go back (spec D08)
  retLines = signal<any[]>([]); retRolls = signal<any[]>([]); retPick = signal<Record<number, string>>({});
  pv = signal<{ key: string; fp: string; rows: any[]; result?: any } | null>(null);
  async pickReturnSource(id: number | null) {
    this.ret.update((x) => ({ ...x, source: id, item: null })); this.retRolls.set([]); this.retPick.set({});
    if (!id) { this.retLines.set([]); return; }
    try {
      const d = await this.api.get(`/purchasing/docs/${id}`, {}, { quiet: true });
      const by = new Map<number, any>();
      for (const l of d.lines ?? []) if (l.kind === 'goods' && l.item_id) by.set(l.item_id, { item_id: l.item_id, code: l.item_code ?? l.item_snapshot?.sku, name: l.item_name ?? l.item_snapshot?.name_ar, metres: l.metres });
      this.retLines.set([...by.values()]);
    } catch { this.retLines.set([]); }
  }
  async loadReturnRolls() {
    const r = this.ret();
    this.retPick.set({});
    this.retBasis.set(null);
    if (!r.item) { this.retRolls.set([]); return; }
    if (r.source) this.api.get('/purchasing/returns/basis', { source_document_id: r.source, item_id: r.item }, { quiet: true }).then((b) => this.retBasis.set(b)).catch(() => this.retBasis.set(null));
    const rows = await this.api.get('/purchasing/rolls', { item_id: r.item }, { quiet: true }).catch(() => []);
    this.retRolls.set(rows.filter((x: any) => x.warehouse_id === r.wh && ['available', 'quarantine'].includes(x.status) && Number(x.remaining_length) > 0));
  }
  setRetPick(id: number, value: string) { this.retPick.set({ ...this.retPick(), [id]: value }); }
  retPickedTotal() { return Object.values(this.retPick()).reduce((t, v) => t + (Number(v) || 0), 0).toLocaleString('en-US', { maximumFractionDigits: 4 }); }
  private returnBody() {
    const r = this.ret();
    const picks = Object.entries(this.retPick()).filter(([, v]) => v.trim()).map(([roll_id, metres]) => ({ roll_id: +roll_id, metres: metres.trim() }));
    const metres = picks.length ? String(picks.reduce((t, p) => t + Number(p.metres), 0)) : r.metres;
    return { warehouse_id: r.wh, item_id: r.item, metres, claim: r.claim.trim() || undefined, variance_reason: r.variance.trim() || undefined, source_document_id: r.source ?? undefined,
      rolls: picks.length ? picks : undefined, supplier_ref: r.ref.trim() || undefined, supplier_doc_kind: r.docKind, supplier_doc_date: r.docDate || undefined, reason: r.reason.trim() || undefined };
  }
  private noteBody() {
    const n = this.note();
    const src = this.recent().find((d) => d.id === n.source);
    return { kind: n.kind, amount: n.amount, vat: n.vat || undefined, description: n.description || undefined, external_ref: n.ref || undefined,
      source_document_id: n.source, scope: 'price', currency: src?.currency };
  }
  fpReturn() { return JSON.stringify([this.returnBody(), this.date(), this.party()]); }
  fpNote() { return JSON.stringify([this.noteBody(), this.date(), this.party()]); }
  // the preview is the posting itself run and rolled back; any change of the inputs makes it stale
  async previewOf(key: 'return' | 'note') {
    if (key === 'note' && !this.note().source) { this.ui.toast('اختر الفاتورة', 'bad'); return; }
    if (key === 'return' && !this.ret().source) { this.ui.toast('اختر فاتورة المصدر', 'bad'); return; }
    const [url, body, fp] = key === 'return' ? ['/purchasing/returns', this.returnBody(), this.fpReturn()] : ['/purchasing/notes', this.noteBody(), this.fpNote()];
    try { const r = await this.api.post(`${url}?dry_run=1`, { ...this.base(), ...body, request_id: undefined }, { quiet: true }); this.pv.set({ key, fp, rows: r.preview ?? [], result: r }); }
    catch (e) { this.pv.set(null); this.ui.toast((e as Error).message, 'bad'); }
  }
  noteBalance = signal<any>(null);
  pickNoteSource(id: number | null) {
    this.note.update((x) => ({ ...x, source: id })); this.noteBalance.set(null);
    if (id) this.api.get(`/purchasing/invoices/${id}/balance`, {}, { quiet: true }).then((b) => { if (this.note().source === id) this.noteBalance.set(b); }).catch(() => {});
  }
  async doReturn() {
    const row = await this.post('/purchasing/returns', this.returnBody(), 'رُحّل المرتجع');
    if (row) { this.pv.set(null); this.lastReturn.set(row); this.ret.update((x) => ({ ...x, claim: '', variance: '', ref: '', reason: '' })); await this.loadReturnRolls(); }
  }
  async doNote() {
    if (await this.post('/purchasing/notes', this.noteBody(), 'رُحّل الإشعار')) {
      this.pickNoteSource(this.note().source);
      this.pv.set(null);
      if (this.sourceIn() && this.note().source === this.sourceIn()) this.ui.toast('اعتُمد الإشعار على الفاتورة؛ سدد الرصيد الآن من سندات الموردين', 'ok');
    }
  }
  doClaim() {
    const k = this.clm();
    void this.post('/purchasing/claims', { amount: k.amount, reason: k.reason, supported: k.supported }, 'رُحّلت المطالبة');
  }
  doClaimMove() {
    const m = this.cmv();
    if (!m.id) { this.ui.toast('اختر المطالبة', 'bad'); return; }
    void this.post(`/purchasing/claims/${m.id}/settle`, { kind: m.kind, amount: m.amount, cash_account_id: m.kind === 'collect' ? m.cash : undefined, reason: m.reason || undefined },
      m.kind === 'collect' ? 'حُصّلت المطالبة' : 'شُطبت المطالبة');
  }
  from = signal(''); full = signal<any>(null);
  async fullStatement() {
    try { const f = await this.api.get('/purchasing/supplier-statement', { party_id: this.party(), from: this.from() || undefined, to: this.date() }); this.stmtPg.set(f?.lines); this.full.set(f); } catch { /* shown */ }
  }
  async statement() {
    try { const s = await this.api.get('/purchasing/statement', { party_id: this.party(), date: this.date() }); this.agingPg.set(s?.items); this.st.set(s); } catch { /* shown */ }
  }
}
