import { Component, OnInit, computed, effect, inject, input, model, signal, untracked } from '@angular/core';
import { FEATURES } from '../core/features';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { CONDITION, DISPATCH, EntryPreview, PAGE_STYLES, RES_STATE, SalesCatalog, fmt, fmtQty, journal, label } from './common';

// Sales → reservations, dispatch, delivery, physical returns and samples (handoff file 02). Every posting button first
// previews the same operation (dry run: the real handler, rolled back) and shows its entry; nothing posts on opening.

type Pick = { roll_id: number; metres: string };

@Component({
  selector: 'roll-picker',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  @if (itemId() && warehouseId()) {
    <div class="hint">في المستودع {{ fmtQty(av()?.place) }} م · معزول {{ fmtQty(av()?.held) }} · محجوز لغيرك {{ fmtQty(av()?.reserved_others) }} · حر {{ fmtQty(av()?.free) }}
      @if (av()?.untracked !== '0.00') { · غير مربوط بلفات {{ fmtQty(av()?.untracked) }} }</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>اللفة</th><th>الشحنة</th><th>الحالة</th><th class="n">الطول</th><th class="n">محجوز للغير</th><th class="n">حجز هذه العملية</th><th class="n">الحر</th><th class="n">المختار</th></tr></thead>
      <tbody>@for (r of av()?.rolls ?? []; track r.id) { <tr><td class="ltr">{{ r.barcode }}</td><td>{{ r.shipment ?? '—' }}</td><td>{{ r.status === 'available' ? 'متاح' : r.status === 'quarantine' ? 'عزل' : r.status }}</td>
        <td class="n">{{ fmtQty(r.length) }}</td><td class="n">{{ fmtQty(r.reserved_others) }}</td><td class="n">{{ fmtQty(r.mine) }}</td><td class="n">{{ fmtQty(r.free) }}</td>
        <td><input class="inp n" [disabled]="r.status !== 'available'" [value]="picked(r.id)" (input)="setPick(r.id, v($event))" /></td></tr>
      } @empty { <tr><td colspan="8" class="muted">لا لفات في هذا الموقع.</td></tr> }</tbody></table></div>
    <div class="row-actions"><button class="btn sm" (click)="suggest()"><icon name="zap" />اقتراح اللفات المتاحة</button><span class="hint">المختار {{ fmtQty(total()) }} م @if (want()) { من {{ want() }} } {{ note() }}</span></div>
  }`,
})
export class RollPicker {
  itemId = input<number | null>(null);
  warehouseId = input<number | null>(null);
  reservationId = input<number | null>(null);
  want = input('');
  picks = model<Pick[]>([]);
  api = inject(Api);
  fmtQty = fmtQty;
  av = signal<any>(null); note = signal('');
  // a change of item or warehouse drops the rolls picked for the previous one and their total; only the newest
  // availability answers, so a late reply for the previous item never shows over the current one (final fix file §8)
  private key: string | null = null;
  private seq = 0;
  constructor() {
    effect(() => {
      const i = this.itemId(), w = this.warehouseId(), key = `${i ?? ''}:${w ?? ''}`;
      untracked(() => {
        if (this.key != null && this.key !== key) { this.picks.set([]); this.note.set(''); }
        this.key = key; this.av.set(null);
        if (i && w) void this.load(i, w);
      });
    });
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async load(i: number, w: number) {
    const mine = ++this.seq;
    try { const a = await this.api.get('/sales/availability', { item_id: i, warehouse_id: w, reservation_id: this.reservationId() }, { quiet: true }); if (mine === this.seq) this.av.set(a); }
    catch { if (mine === this.seq) this.av.set(null); }
  }
  picked(id: number) { return this.picks().find((p) => p.roll_id === id)?.metres ?? ''; }
  setPick(id: number, metres: string) { this.picks.update((ps) => [...ps.filter((p) => p.roll_id !== id), ...(metres ? [{ roll_id: id, metres }] : [])]); }
  total() { return this.picks().reduce((s, p) => s + (Number(p.metres) || 0), 0).toFixed(4).replace(/\.?0+$/, ''); }
  async suggest() {
    if (!this.want()) return;
    try {
      const s = await this.api.get('/sales/suggest-rolls', { item_id: this.itemId(), warehouse_id: this.warehouseId(), metres: this.want(), reservation_id: this.reservationId() }, { quiet: true });
      this.picks.set(s.picks.map((p: any) => ({ roll_id: p.roll_id, metres: p.metres }))); this.note.set(s.note ?? '');
    } catch (e) { this.note.set((e as Error).message); }
  }
}

// a posting run first as a preview, then for real with the same request id
async function run(api: Api, url: string, body: any, dry: boolean) {
  return dry ? api.post(`${url}?dry_run=1`, body, { quiet: true }) : api.postOperation(url, body, { quiet: true });
}

// ================================================================ reservation

@Component({
  selector: 'reservation-card',
  imports: [Icon, RollPicker],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / حجز وتجهيز اللفات / {{ saved()?.reservation?.reference ?? 'حجز جديد' }}</div>
    @if (saved(); as s) {
      <div class="head"><h1>الحجز {{ s.reservation.reference }}</h1><span class="chip" [class.ok]="s.reservation.status === 'active'">{{ st(s.reservation.status) }}</span></div>
      <div class="banner info">{{ s.reservation.posts }}</div>
      <div class="sum"><span class="chip">العميل {{ s.reservation.party_name }}</span><span class="chip">الصنف {{ s.reservation.item_code }} — {{ s.reservation.item_name }}</span>
        <span class="chip">المستودع {{ s.reservation.warehouse_name }}</span>@if (s.reservation.order_reference) { <a class="link" (click)="tabs.go('/sales/orders/' + s.reservation.order_id)">الأمر {{ s.reservation.order_reference }}</a> }
        <span class="chip">الأصل {{ fmtQty(s.reservation.metres) }} م</span><span class="chip">المستخدم {{ fmtQty(s.reservation.used) }}</span><span class="chip">المحرر {{ fmtQty(s.reservation.released) }}</span>
        <span class="chip ok">المتبقي {{ fmtQty(s.reservation.remaining) }}</span>@if (s.reservation.expires) { <span class="chip">ينتهي {{ s.reservation.expires }}</span> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>اللفة</th><th class="n">المحجوز</th><th class="n">المستخدم</th><th class="n">المحرر</th><th class="n">المتبقي</th></tr></thead>
        <tbody>@for (r of s.rolls; track r.roll_id) { <tr><td class="ltr">{{ r.barcode }}</td><td class="n">{{ fmtQty(r.metres) }}</td><td class="n">{{ fmtQty(r.used) }}</td><td class="n">{{ fmtQty(r.released) }}</td><td class="n">{{ fmtQty(r.remaining) }}</td></tr> }</tbody></table></div>
      <div class="sub">الأحداث</div>
      @for (e of s.events; track e.id) { <div class="hint">{{ e.kind === 'release' ? 'تحرير' : e.kind === 'use' ? 'استخدام بصرف' : e.kind }} {{ fmtQty(e.metres) }} م — {{ e.reason ?? '' }} — {{ e.by }}</div> }
    } @else {
      <div class="head"><h1>حجز لفات جديد</h1></div>
      <div class="muted">الحجز ينقص الحر للغير فقط؛ لا يخفض المخزون أو قيمته ولا ينشئ قيدًا.</div>
      <div class="fields">
        @if (order(); as o) { <div class="f"><label>سطر الأمر</label><select class="inp" (change)="pickLine(+v($event))"><option value="">اختر</option>
          @for (l of o.lines; track l.id) { @if (l.kind === 'fabric') { <option [value]="l.id" [selected]="l.id === lineId()">{{ l.item_code }} — متبقي التنفيذ {{ fmtQty(l.progress.remaining_exec) }} {{ l.unit_name }}</option> } }</select></div>
        } @else {
          <div class="f"><label>العميل</label><select class="inp" (change)="partyId.set(+v($event) || null)"><option value="">اختر</option>@for (c of cat.customers(); track c.id) { <option [value]="c.id">{{ c.name }}</option> }</select></div>
          <div class="f"><label>الصنف</label><select class="inp" (change)="itemId.set(+v($event) || null)"><option value="">اختر</option>@for (i of cat.fabrics(); track i.id) { <option [value]="i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select></div>
        }
        <div class="f"><label>المستودع</label><select class="inp" (change)="warehouseId.set(+v($event) || null)"><option value="">اختر</option>
          @for (w of cat.warehousesOf(branchId()); track w.id) { <option [value]="w.id" [selected]="w.id === warehouseId()">{{ w.name }}</option> }</select></div>
        <div class="f"><label>الأمتار المطلوبة</label><input class="inp ltr" [value]="want()" (input)="want.set(v($event))" /></div>
        <div class="f"><label>ينتهي في</label><input class="inp" type="date" [value]="expires()" (change)="expires.set(v($event))" /></div>
        <div class="f"><label>ملاحظات</label><input class="inp" [value]="note()" (input)="note.set(v($event))" /></div>
      </div>
      <roll-picker [itemId]="itemId()" [warehouseId]="warehouseId()" [want]="want()" [(picks)]="picks" />
      @if (previewed()) { <div class="banner info">معاينة الحجز: حجز فقط — لا قيد ولا حركة كمية. المحجوز {{ total() }} م.</div> }
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved()) { <button class="btn" [disabled]="busy()" (click)="go(true)">معاينة الحجز</button><button class="btn primary" [disabled]="busy() || !previewed()" (click)="go(false)">اعتماد الحجز</button> }
    @if (saved(); as s) {
      <button class="btn" [disabled]="!!s.can.release" (click)="release(false)">تحرير الحجز</button><button class="btn" [disabled]="!!s.can.release" (click)="release(true)">تحرير الحجز بالكامل</button>
      <button class="btn primary" [disabled]="!!s.can.dispatch" [title]="s.can.dispatch ?? ''" (click)="tabs.go('/sales/dispatch/new?reservation=' + s.reservation.id)">إنشاء سند صرف من الحجز</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class ReservationCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  orderId = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmtQty = fmtQty;
  saved = signal<any>(null); order = signal<any>(null); lineId = signal<number | null>(null); partyId = signal<number | null>(null); itemId = signal<number | null>(null);
  warehouseId = signal<number | null>(null); branchId = signal<number | null>(null); want = signal(''); expires = signal(''); note = signal(''); picks = signal<Pick[]>([]);
  previewed = signal(false); error = signal(''); busy = signal(false);
  private request = requestId();
  st(s: string) { return RES_STATE[s] ?? s; }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  total() { return this.picks().reduce((s, p) => s + Number(p.metres || 0), 0); }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload(), stale: () => this.cur() && this.reload() });
    await this.cat.load().catch(() => null);
    this.branchId.set(this.cat.defaultBranch());
    if (this.cur()) { await this.reload(); return; }
    if (this.orderId()) {
      const o = await this.api.get(`/sales/orders/${this.orderId()}`, {}, { quiet: true });
      this.order.set(o); this.branchId.set(o.order.branch_id); this.warehouseId.set(o.order.warehouse_id); this.partyId.set(o.order.party_id);
      const first = o.lines.find((l: any) => l.kind === 'fabric' && Number(l.progress.remaining_exec) > 0);
      if (first) this.pickLine(first.id);
    }
  }
  pickLine(id: number) {
    const l = this.order()?.lines.find((x: any) => x.id === id);
    this.lineId.set(id); this.itemId.set(l?.item_id ?? null);
    const factor = this.cat.item(l?.item_id)?.units?.find((u: any) => u.id === l?.unit_id)?.factor;
    if (l && factor) this.want.set((Number(l.progress.remaining_exec) * Number(factor)).toFixed(4).replace(/\.?0+$/, ''));
  }
  async reload() { this.saved.set(await this.api.get(`/sales/reservations/${this.cur()}`, {}, { quiet: true })); }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    const body = { date: today(), order_line_id: this.lineId() ?? undefined, party_id: this.partyId(), branch_id: this.branchId(), item_id: this.itemId(), warehouse_id: this.warehouseId(),
      rolls: this.picks(), expires: this.expires() || undefined, note: this.note() || undefined, request_id: this.request };
    try {
      const r = await run(this.api, '/sales/reservations/new', body, dry);
      if (dry) { this.previewed.set(true); return; }
      this.ui.toast(`اعتُمد الحجز ${r.reservation.reference}`, 'ok');
      this.rid.set(r.reservation.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/reservations/${r.reservation.id}`, r.reservation.reference);
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); } finally { this.busy.set(false); }
  }
  async release(all: boolean) {
    const metres = all ? null : await this.ui.prompt('تحرير الحجز', 'الكمية المحررة بالأمتار؛ لا يحرر طولًا استهلكه صرف.', 'الأمتار', 'متابعة', { required: true });
    if (!all && !metres) return;
    const reason = await this.ui.prompt('سبب التحرير', 'معاينة تحرير الحجز: المحجوز ينقص والحر يزيد؛ لا قيد.', 'السبب', 'اعتماد تحرير الحجز', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/reservations/${this.cur()}/release`, { metres: metres ?? undefined, all, reason, request_id: requestId() }); await this.reload(); } catch { /* shown */ }
  }
}

// ================================================================ dispatch

type DLine = { key: string; order_line_id?: number; invoice_line_id?: number; reservation_id?: number; item_id: number; label: string; unit: string; open: string; qty: string; picks: Pick[]; roll: boolean };

@Component({
  selector: 'dispatch-card',
  imports: [Icon, RollPicker, EntryPreview],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / صرف وإرسال البضاعة / {{ saved()?.dispatch?.reference ?? 'سند جديد' }}</div>
    @if (saved(); as s) {
      <div class="head"><h1>سند الصرف {{ s.dispatch.reference }}</h1><span class="chip">{{ st(s.dispatch.status) }}</span></div>
      <div class="banner info">{{ s.dispatch.label }} @if (s.dispatch.entry_note) { — {{ s.dispatch.entry_note }} }</div>
      <div class="sum"><span class="chip">العميل {{ s.dispatch.party_name }}</span><span class="chip">من {{ s.dispatch.warehouse_name }}</span>
        @if (s.dispatch.order_reference) { <a class="link" (click)="tabs.go('/sales/orders/' + s.dispatch.order_id)">الأمر {{ s.dispatch.order_reference }}</a> }
        @if (s.dispatch.invoice_number) { <a class="link" (click)="tabs.go('/sales/invoices/' + s.dispatch.invoice_document_id)">الفاتورة {{ s.dispatch.invoice_number }}</a> }
        <span class="chip">الناقل {{ s.dispatch.carrier ?? '—' }} {{ s.dispatch.waybill ?? '' }}</span>
        <span class="chip">المرسل {{ fmtQty(s.dispatch.sent) }}</span><span class="chip">المسلم {{ fmtQty(s.dispatch.delivered) }}</span><span class="chip">المعاد {{ fmtQty(s.dispatch.returned) }}</span><span class="chip ok">المفتوح {{ fmtQty(s.dispatch.open) }}</span>
        @if (s.dispatch.entry_number) { <a class="link" (click)="tabs.go(journal(s.dispatch.entry_number))">عرض القيد {{ s.dispatch.entry_number }}</a> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">الكمية</th><th class="n">الأمتار</th><th class="n">المسلم</th><th class="n">المعاد</th><th class="n">المفتوح</th><th>لفات الطريق</th></tr></thead>
        <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.item_code }} — {{ l.item_name }}</td><td class="n">{{ fmtQty(l.contract_qty) }} {{ l.unit_name }}</td><td class="n">{{ fmtQty(l.metres) }}</td>
          <td class="n">{{ fmtQty(l.delivered) }}</td><td class="n">{{ fmtQty(l.returned) }}</td><td class="n">{{ fmtQty(l.open) }}</td>
          <td>@for (r of l.rolls; track r.roll_id) { <span class="chip ltr">{{ r.barcode }} ← {{ r.source }} {{ fmtQty(r.open) }}/{{ fmtQty(r.metres) }}</span> }</td></tr> }</tbody></table></div>
      <div class="row-actions">دفعات التسليم: @for (p of s.parts; track p.id) { <a class="link" (click)="tabs.go('/sales/deliveries/' + p.id)">{{ p.reference }} ({{ fmtQty(p.metres) }} م)</a> } @empty { — }</div>
      @for (r of s.returns; track r.id) { <div class="hint">إعادة غير مسلم {{ r.date }} — {{ r.reason }} @if (r.entry_number) { — القيد {{ r.entry_number }} }</div> }
      @if (back().open) {
        <div class="box"><h3>إعادة البضاعة غير المسلمة</h3>
          <div class="hint">ما لم ينتقل إلى العميل يبقى مملوكًا: يرجع من موقع «بالطريق» إلى المستودع بقيمته (مدين المخزون / دائن البضاعة بالطريق)؛ لا إيراد ولا ضريبة ولا تكلفة مبيعات. الجزء المسلم يعاد بمرتجع المبيعات.</div>
          <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">المفتوح</th><th class="n">يعاد الآن (م)</th></tr></thead>
            <tbody>@for (l of s.lines; track l.id) { @if (+l.open > 0) { <tr><td>{{ l.item_code }} — {{ l.item_name }}</td><td class="n">{{ fmtQty(l.open) }}</td>
              <td class="c-input"><input class="n" [value]="back().metres[l.id] ?? ''" (input)="setBackMetres(l.id, v($event))" /></td></tr> } }</tbody></table></div>
          <div class="fields">
            <div class="f"><label>المستودع</label><select class="inp" (change)="setBack('wh', +v($event) || null)">@for (w of cat.warehousesOf(s.dispatch.branch_id); track w.id) { <option [value]="w.id" [selected]="w.id === back().wh">{{ w.name }}</option> }</select></div>
            <div class="f"><label>السبب</label><input class="inp" [value]="back().reason" (input)="setBack('reason', v($event))" /></div>
            <div class="f"><label>المؤيد (مرجع الاستلام)</label><input class="inp" [value]="back().evidence" (input)="setBack('evidence', v($event))" /></div>
          </div>
          @if (backStale()) { <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات. أعد المعاينة.</div> }
          @else if (backFp()) { <entry-preview [rows]="backPreview()" [shown]="true" empty="نقل تحليلي داخل المخزون" /> }
          <div class="row-actions"><button class="btn" [disabled]="busy()" (click)="giveBack(true)">معاينة إعادة البضاعة غير المسلمة</button>
            <button class="btn primary" [disabled]="busy() || !backFp() || backStale()" (click)="giveBack(false)">اعتماد إعادة البضاعة غير المسلمة</button>
            <button class="btn" (click)="back.update(b => ({ ...b, open: false }))">إلغاء</button></div>
        </div>
      }
    } @else {
      <div class="head"><h1>سند صرف جديد</h1></div>
      <div class="muted">الصرف ينقل البضاعة المملوكة من المستودع إلى موقع «بالطريق»؛ لا مبيعات ولا تكلفة مباع ولا ذمة.</div>
      <div class="fields">
        <div class="f"><label>المستودع</label><select class="inp" (change)="warehouseId.set(+v($event) || null)"><option value="">اختر</option>
          @for (w of cat.warehousesOf(branchId()); track w.id) { <option [value]="w.id" [selected]="w.id === warehouseId()">{{ w.name }}</option> }</select></div>
        <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event))" /></div>
        <div class="f"><label>الناقل</label><input class="inp" [value]="carrier()" (input)="carrier.set(v($event))" /></div>
        <div class="f"><label>رقم الإرسالية</label><input class="inp ltr" [value]="waybill()" (input)="waybill.set(v($event))" /></div>
        <div class="f"><label>المستلم المقصود</label><input class="inp" [value]="recipient()" (input)="recipient.set(v($event))" /></div>
        <div class="f"><label>الموعد</label><input class="inp" type="date" [value]="expected()" (change)="expected.set(v($event))" /></div>
      </div>
      @if (!lines().length) { <div class="banner info">لا بنود مصدر: ابدأ من أمر معتمد أو حجز أو فاتورة قبل التسليم.</div> }
      @for (l of lines(); track l.key; let i = $index) {
        <div class="sub">{{ l.label }} — المتبقي للتنفيذ {{ fmtQty(l.open) }} {{ l.unit }}</div>
        <div class="fields"><div class="f"><label>كمية هذه الدفعة</label><input class="inp ltr" [readonly]="l.roll" [placeholder]="l.roll ? 'عدد اللفات المختارة' : ''" [value]="l.qty" (input)="setQty(i, v($event))" /></div></div>
        <roll-picker [itemId]="l.item_id" [warehouseId]="warehouseId()" [reservationId]="l.reservation_id ?? null" [want]="wantOf(l)" [picks]="l.picks" (picksChange)="setPicks(i, $event)" />
      }
      <entry-preview [rows]="preview()" [shown]="previewed()" empty="نقل تحليلي داخل المخزون" />
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved()) { <button class="btn" [disabled]="busy()" (click)="go(true)">معاينة الصرف</button><button class="btn primary" [disabled]="busy() || !previewed()" (click)="go(false)">اعتماد الصرف</button> }
    @if (saved(); as s) {
      <button class="btn primary" [disabled]="!!s.can.deliver" (click)="tabs.go('/sales/deliveries/new?dispatch=' + s.dispatch.id)">إنشاء دفعة تسليم</button>
      <button class="btn" [disabled]="!!s.can.return_undelivered" (click)="openBack()">إعادة البضاعة غير المسلمة</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة سند صرف البضاعة</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class DispatchCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  orderId = input<number | null>(null);
  reservationId = input<number | null>(null);
  invoiceId = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmtQty = fmtQty; journal = journal;
  saved = signal<any>(null); lines = signal<DLine[]>([]); warehouseId = signal<number | null>(null); branchId = signal<number | null>(null);
  date = signal(today()); carrier = signal(''); waybill = signal(''); recipient = signal(''); expected = signal('');
  // a preview belongs to the inputs it was run on; any change (warehouse, date, quantity, rolls) makes it stale (B05)
  preview = signal<any[]>([]); previewFp = signal(''); error = signal(''); busy = signal(false);
  previewed = computed(() => !!this.previewFp() && this.previewFp() === JSON.stringify({ ...this.body(), request_id: null }));
  // the undelivered part going back: per line the metres, the warehouse, the reason and evidence (B10)
  back = signal<{ open: boolean; wh: number | null; reason: string; evidence: string; metres: Record<number, string> }>({ open: false, wh: null, reason: '', evidence: '', metres: {} });
  backPreview = signal<any[]>([]); backFp = signal('');
  private request = requestId();
  st(s: string) { return label(DISPATCH, s); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  unitOf(itemId: number, unitName: string) { return this.cat.item(itemId)?.units?.find((u: any) => u.name_ar === unitName) ?? null; }
  wantOf(l: DLine) { const u = this.unitOf(l.item_id, l.unit); return u?.factor && l.qty ? (Number(l.qty) * Number(u.factor)).toFixed(4).replace(/\.?0+$/, '') : ''; }
  setQty(i: number, q: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, qty: q } : l))); }
  setPicks(i: number, p: Pick[]) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, picks: p, qty: l.roll ? String(p.length) : l.qty } : l))); }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload(), stale: () => this.cur() && this.reload() });
    await this.cat.load().catch(() => null);
    this.branchId.set(this.cat.defaultBranch());
    if (this.cur()) { await this.reload(); return; }
    try {
      if (this.reservationId()) {
        const r = await this.api.get(`/sales/reservations/${this.reservationId()}`, {}, { quiet: true });
        this.warehouseId.set(r.reservation.warehouse_id); this.branchId.set(r.reservation.branch_id);
        if (r.reservation.order_line_id) {
          const o = await this.api.get(`/sales/orders/${r.reservation.order_id}`, {}, { quiet: true });
          const l = o.lines.find((x: any) => x.id === r.reservation.order_line_id);
          this.lines.set([{ key: 'r', order_line_id: l.id, reservation_id: r.reservation.id, item_id: l.item_id, label: `${l.item_code} — ${l.item_name}`, unit: l.unit_name, open: l.progress.remaining_exec,
            qty: '', picks: r.rolls.filter((x: any) => Number(x.remaining) > 0).map((x: any) => ({ roll_id: x.roll_id, metres: x.remaining })), roll: this.unitOf(l.item_id, l.unit_name)?.conversion === 'variable' }]);
        }
      } else if (this.orderId()) {
        const o = await this.api.get(`/sales/orders/${this.orderId()}`, {}, { quiet: true });
        this.warehouseId.set(o.order.warehouse_id); this.branchId.set(o.order.branch_id);
        this.lines.set(o.lines.filter((l: any) => l.kind === 'fabric' && Number(l.progress.remaining_exec) > 0).map((l: any) => ({ key: 'o' + l.id, order_line_id: l.id, item_id: l.item_id,
          label: `${l.item_code} — ${l.item_name}`, unit: l.unit_name, open: l.progress.remaining_exec, qty: l.progress.remaining_exec, picks: [], roll: this.unitOf(l.item_id, l.unit_name)?.conversion === 'variable' })));
      } else if (this.invoiceId()) {
        const inv = await this.api.get(`/sales/invoices/${this.invoiceId()}`, {}, { quiet: true });
        this.branchId.set(inv.invoice.branch_id);
        this.lines.set(inv.lines.filter((l: any) => l.path === 'before' && Number(l.to_execute) > 0).map((l: any) => ({ key: 'i' + l.id, invoice_line_id: l.id, item_id: l.item_id,
          label: `${l.item_code} — ${l.item_name}`, unit: l.unit_name, open: l.to_execute, qty: l.to_execute, picks: [], roll: this.unitOf(l.item_id, l.unit_name)?.conversion === 'variable' })));
      }
    } catch (e) { this.error.set(`تعذر قراءة المصدر: ${(e as Error).message}`); }
  }
  async reload() { this.saved.set(await this.api.get(`/sales/dispatches/${this.cur()}`, {}, { quiet: true })); }
  private body() {
    return { date: this.date(), warehouse_id: this.warehouseId(), order_id: this.orderId() ?? undefined, invoice_id: this.invoiceId() ?? undefined, reservation_id: this.reservationId() ?? undefined,
      carrier: this.carrier() || undefined, waybill: this.waybill() || undefined, recipient: this.recipient() || undefined, expected_date: this.expected() || undefined, request_id: this.request,
      lines: this.lines().filter((l) => l.qty && Number(l.qty) > 0).map((l) => ({ order_line_id: l.order_line_id, invoice_line_id: l.invoice_line_id, reservation_id: l.reservation_id, qty: l.qty,
        rolls: l.picks.length ? l.picks : undefined })) };
  }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    const body = this.body();
    const fp = JSON.stringify({ ...body, request_id: null });
    try {
      const r = await run(this.api, '/sales/dispatches', body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewFp.set(fp); return; }
      this.ui.toast(`اعتُمد صرف البضاعة ${r.dispatch.reference} — ما زالت مملوكة`, 'ok');
      this.rid.set(r.dispatch.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/dispatch/${r.dispatch.id}`, r.dispatch.reference);
    } catch (e) { this.error.set((e as Error).message); this.previewFp.set(''); } finally { this.busy.set(false); }
  }
  openBack() {
    const s = this.saved();
    this.back.set({ open: true, wh: s?.dispatch?.warehouse_id ?? null, reason: '', evidence: '', metres: Object.fromEntries((s?.lines ?? []).filter((l: any) => +l.open > 0).map((l: any) => [l.id, l.open])) });
    this.backPreview.set([]); this.backFp.set('');
  }
  setBack(k: 'wh' | 'reason' | 'evidence', val: any) { this.back.update((b) => ({ ...b, [k]: val })); }
  setBackMetres(id: number, val: string) { this.back.update((b) => ({ ...b, metres: { ...b.metres, [id]: val } })); }
  private backBody() {
    const b = this.back();
    return { date: today(), reason: b.reason.trim(), evidence: b.evidence.trim() || undefined, warehouse_id: b.wh ?? undefined,
      lines: Object.entries(b.metres).filter(([, m]) => m && Number(m) > 0).map(([id, metres]) => ({ dispatch_line_id: +id, metres })) };
  }
  backStale() { return !!this.backFp() && this.backFp() !== JSON.stringify(this.backBody()); }
  async giveBack(dry: boolean) {
    const body = this.backBody();
    if (!body.reason) { this.error.set('أدخل سبب إعادة البضاعة غير المسلمة'); return; }
    this.busy.set(true); this.error.set('');
    try {
      if (dry) { const p = await this.api.post(`/sales/dispatches/${this.cur()}/return?dry_run=1`, body, { quiet: true }); this.backPreview.set(p.preview ?? []); this.backFp.set(JSON.stringify(body)); return; }
      await this.api.postOperation(`/sales/dispatches/${this.cur()}/return`, { ...body, request_id: requestId() }, { quiet: true });
      this.ui.toast('اعتُمدت إعادة البضاعة غير المسلمة', 'ok'); this.back.update((b) => ({ ...b, open: false })); this.backFp.set(''); await this.reload();
    } catch (e) { this.error.set((e as Error).message); if (dry) this.backFp.set(''); } finally { this.busy.set(false); }
  }
  print() { window.print(); }
}

// ================================================================ delivery part

@Component({
  selector: 'delivery-card',
  imports: [Icon, EntryPreview],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / التسليم وإثبات الاستلام / {{ saved()?.part?.reference ?? 'دفعة جديدة' }}</div>
    @if (saved(); as s) {
      <div class="head"><h1>دفعة التسليم {{ s.part.reference }}</h1><span class="chip ok">{{ s.part.label }}</span>
        <span class="chip">{{ s.part.billing === 'billed' ? 'مفوترة: ' + s.part.invoice_number : s.part.billing === 'billed_before' ? 'مفوترة قبل التسليم' : 'غير مفوترة' }}</span></div>
      <div class="sum"><span class="chip">العميل {{ s.part.party_name }}</span><a class="link" (click)="tabs.go('/sales/dispatch/' + s.part.dispatch_id)">سند الصرف {{ s.part.dispatch_reference }}</a>
        <span class="chip">الإثبات {{ s.part.evidence_ref }}</span><span class="chip">المستلم {{ s.part.recipient ?? '—' }}</span>@if (control) { <span class="chip">أساس السيطرة {{ s.part.control_basis }}</span> }
        @if (s.part.entry_number) { <a class="link" (click)="tabs.go(journal(s.part.entry_number))">عرض القيد {{ s.part.entry_number }}</a> }</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">الكمية</th><th class="n">الأمتار</th><th class="n">المقابل</th><th class="n">الضريبة</th><th class="n">غير المفوتر</th><th class="n">التكلفة</th><th class="n">المردود</th></tr></thead>
        <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.item_code }} — {{ l.item_name }}</td><td class="n">{{ fmtQty(l.contract_qty) }} {{ l.unit_name }}</td><td class="n">{{ fmtQty(l.metres) }}</td>
          <td class="n">{{ fmt(l.net) }}</td><td class="n">{{ fmt(l.vat) }}</td><td class="n">{{ fmt(+l.unbilled_net + +l.unbilled_vat) }}</td><td class="n">{{ fmt(l.cost) }}@if (+l.pending_cost) { <span class="hint"> (تقديري {{ l.pending_cost }})</span> }</td>
          <td class="n">{{ fmtQty(l.returned) }}</td></tr> }</tbody></table></div>
    } @else {
      <div class="head"><h1>دفعة تسليم جديدة</h1></div>
      <div class="muted">{{ control ? 'تأكيد التسليم ينقل السيطرة: يخرج الجزء المسلم من المخزون المملوك مرة واحدة ويثبت تكلفته والإيراد أو تحرير المؤجل.' : 'تأكيد التسليم يخرج الجزء المسلم من المخزون ويثبت تكلفته والإيراد.' }}</div>
      @if (dispatch(); as d) {
        <div class="sum"><span class="chip">السند {{ d.dispatch.reference }}</span><span class="chip">العميل {{ d.dispatch.party_name }}</span><span class="chip">المفتوح {{ fmtQty(d.dispatch.open) }} م</span></div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>البند</th><th class="n">المصروف</th><th class="n">المسلم سابقًا</th><th class="n">المعاد</th><th class="n">المفتوح</th><th class="n">هذه الدفعة (م)</th></tr></thead>
          <tbody>@for (l of d.lines; track l.id) { @if (+l.open > 0) { <tr><td>{{ l.item_code }} — {{ l.item_name }}</td><td class="n">{{ fmtQty(l.metres) }}</td><td class="n">{{ fmtQty(l.delivered) }}</td>
            <td class="n">{{ fmtQty(l.returned) }}</td><td class="n">{{ fmtQty(l.open) }}</td><td><input class="inp n" [value]="qty()[l.id] ?? ''" (input)="setQty(l.id, v($event))" /></td></tr> } }</tbody></table></div>
      }
      <div class="fields">
        <div class="f"><label>تاريخ التسليم الفعلي</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event))" /></div>
        <div class="f"><label>مرجع إثبات الاستلام</label><input class="inp" [value]="evidence()" (input)="evidence.set(v($event))" /></div>
        <div class="f"><label>المستلم</label><input class="inp" [value]="recipient()" (input)="recipient.set(v($event))" /></div>
        @if (control) { <div class="f" style="grid-column: span 2"><label>أساس انتقال السيطرة</label><input class="inp" [value]="basis()" (input)="basis.set(v($event))" /></div> }
      </div>
      <entry-preview [rows]="preview()" [shown]="previewed()" />
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved()) { <button class="btn" [disabled]="busy()" (click)="go(true)">معاينة التسليم</button><button class="btn primary" [disabled]="busy() || !previewed()" (click)="go(false)">تأكيد التسليم</button> }
    @if (saved(); as s) {
      <button class="btn primary" [disabled]="!!s.can.invoice" [title]="s.can.invoice ?? ''" (click)="tabs.go('/sales/invoices/new?part=' + s.part.id)">إنشاء فاتورة من هذه الدفعة</button>
      @if (s.part.invoice_document_id) { <button class="btn" (click)="tabs.go('/sales/invoices/' + s.part.invoice_document_id)">عرض فاتورة الجزء</button> }
      <button class="btn" [disabled]="!!s.can.return" (click)="tabs.go('/sales/returns/new?part=' + s.part.id)">إنشاء مرتجع من دفعة التسليم</button>
      <button class="btn" (click)="print()"><icon name="printer" />طباعة إثبات التسليم</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class DeliveryCard implements OnInit {
  control = FEATURES.control;
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  dispatchId = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty; journal = journal;
  saved = signal<any>(null); dispatch = signal<any>(null); qty = signal<Record<number, string>>({});
  date = signal(today()); evidence = signal(''); recipient = signal(''); basis = signal('تسليم للعميل بموجب الأمر');
  preview = signal<any[]>([]); previewed = signal(false); error = signal(''); busy = signal(false);
  private request = requestId();
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  setQty(id: number, val: string) { this.qty.update((q) => ({ ...q, [id]: val })); this.previewed.set(false); }
  async ngOnInit() {
    const read = async () => { if (this.cur()) this.saved.set(await this.api.get(`/sales/deliveries/${this.cur()}`, {}, { quiet: true })); };
    this.tabs.register(this.tabId(), { F5: () => void read(), stale: () => void read() });
    if (this.cur()) { this.saved.set(await this.api.get(`/sales/deliveries/${this.cur()}`, {}, { quiet: true })); return; }
    if (this.dispatchId()) {
      try { const d = await this.api.get(`/sales/dispatches/${this.dispatchId()}`, {}, { quiet: true }); this.dispatch.set(d);
        this.qty.set(Object.fromEntries(d.lines.filter((l: any) => +l.open > 0).map((l: any) => [l.id, l.open]))); } catch (e) { this.error.set((e as Error).message); }
    }
  }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    const body = { dispatch_id: this.dispatchId(), date: this.date(), evidence_ref: this.evidence(), recipient: this.recipient() || undefined, control_basis: this.basis(), request_id: this.request,
      lines: Object.entries(this.qty()).filter(([, m]) => m && Number(m) > 0).map(([id, metres]) => ({ dispatch_line_id: Number(id), metres })) };
    try {
      const r = await run(this.api, '/sales/deliveries', body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`تأكد التسليم ${r.part.reference}`, 'ok');
      this.rid.set(r.part.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/deliveries/${r.part.id}`, r.part.reference);
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); } finally { this.busy.set(false); }
  }
  print() { window.print(); }
}

// ================================================================ physical return

@Component({
  selector: 'return-card',
  imports: [Icon, EntryPreview],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / مرتجعات المبيعات / {{ saved()?.ret?.reference ?? 'مرتجع جديد' }}</div>
    @if (saved(); as s) {
      <div class="head"><h1>المرتجع {{ s.ret.reference }}</h1><span class="chip" [class.ok]="s.ret.financial === 'settled'">{{ s.ret.financial === 'settled' ? 'مسوى ماليًا' : 'بانتظار تسوية' }}</span></div>
      <div class="banner info">{{ s.ret.note }}</div>
      <div class="sum"><span class="chip">العميل {{ s.ret.party_name }}</span><span class="chip">المستودع {{ s.ret.warehouse_name }}</span><span class="chip">السبب {{ s.ret.reason }}</span>
        @if (s.ret.entry_number) { <a class="link" (click)="tabs.go(journal(s.ret.entry_number))">عرض القيد {{ s.ret.entry_number }}</a> }<span class="chip">مقابل غير مسوى {{ fmt(s.ret.open) }}</span></div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th>الحالة</th><th class="n">الأمتار</th><th class="n">فعلي م / تكلفة</th><th class="n">معلق م / تقدير</th><th>القطعة</th><th class="n">المقابل</th><th class="n">غير المسوى</th></tr></thead>
        <tbody>@for (l of s.lines; track l.id) { <tr><td>{{ l.item_code }} — {{ l.item_name }}</td><td>{{ cond(l.condition) }}</td><td class="n">{{ fmtQty(l.metres) }}</td>
          <td class="n">{{ fmtQty(l.actual_qty) }} / {{ fmt(l.actual_cost) }}</td><td class="n">{{ fmtQty(l.pending_qty) }} / {{ fmt(l.pending_cost) }}</td><td class="ltr">{{ l.barcode ?? '—' }}</td>
          <td class="n">{{ fmt(l.net) }} + {{ fmt(l.vat) }}</td><td class="n">{{ fmt(+l.open_net + +l.open_vat) }}</td></tr> }</tbody></table></div>
      <div class="row-actions">الإشعارات: @for (n of s.notes; track n.id) { <a class="link" (click)="tabs.go('/sales/notes/' + n.id)">{{ n.number }}</a> } @empty { — }</div>
    } @else {
      <div class="head"><h1>مرتجع مبيعات جديد</h1></div>
      <div class="muted">الاستلام المادي يعيد الطول بتكلفة خروج أصله المعدلة؛ لا يخفض ذمة العميل وحده. الإشعار المالي خطوة مستقلة.</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>أصل الخروج</th><th>الصنف</th><th class="n">الخارج</th><th class="n">المرتجع سابقًا</th><th class="n">القابل للرد</th><th class="n">هذه الكمية (م)</th><th>الحالة</th></tr></thead>
        <tbody>@for (x of exits(); track x.issue_line_id) { <tr><td>{{ x.kind === 'invoice' ? 'فاتورة' : 'تسليم' }} {{ x.number }} <span class="muted ltr">{{ x.date }}</span></td>
          <td>{{ x.item_code }} — {{ x.item_name }}</td><td class="n">{{ fmtQty(x.metres) }}</td><td class="n">{{ fmtQty(x.returned) }}</td><td class="n">{{ fmtQty(x.returnable) }}</td>
          <td><input class="inp n" [value]="pick()[x.issue_line_id]?.metres ?? ''" (input)="setPick(x.issue_line_id, 'metres', v($event))" /></td>
          <td><select class="inp" (change)="setPick(x.issue_line_id, 'condition', v($event))"><option value="">اختر</option>
            @for (c of conditions; track c[0]) { <option [value]="c[0]" [selected]="pick()[x.issue_line_id]?.condition === c[0]">{{ c[1] }}</option> }</select></td></tr>
        } @empty { <tr><td colspan="7" class="muted">لم توجد كمية مسلمة قابلة للرد.</td></tr> }</tbody></table></div>
      <div class="fields">
        <div class="f"><label>مستودع الاستلام</label><select class="inp" (change)="warehouseId.set(+v($event) || null)"><option value="">اختر</option>
          @for (w of cat.warehousesOf(null); track w.id) { <option [value]="w.id" [selected]="w.id === warehouseId()">{{ w.name }}</option> }</select></div>
        <div class="f"><label>السبب</label><input class="inp" [value]="reason()" (input)="reason.set(v($event))" /></div>
        <div class="f"><label>مرجع الاستلام</label><input class="inp" [value]="ref()" (input)="ref.set(v($event))" /></div>
      </div>
      <entry-preview [rows]="preview()" [shown]="previewed()" />
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved()) { <button class="btn" [disabled]="busy()" (click)="go(true)">معاينة المرتجع</button><button class="btn primary" [disabled]="busy() || !previewed()" (click)="go(false)">اعتماد استلام المرتجع</button> }
    @if (saved(); as s) { <button class="btn primary" [disabled]="!!s.can.credit_note" (click)="tabs.go('/sales/notes/new?return=' + s.ret.id)">إنشاء إشعار دائن</button>
      <button class="btn" (click)="tabs.go('/purchases/inspection')">فحص المرتجع</button> }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class ReturnCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  invoiceId = input<number | null>(null);
  partId = input<number | null>(null);
  party = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty; journal = journal; conditions = Object.entries(CONDITION);
  saved = signal<any>(null); exits = signal<any[]>([]); pick = signal<Record<number, { metres?: string; condition?: string }>>({});
  warehouseId = signal<number | null>(null); reason = signal(''); ref = signal('');
  preview = signal<any[]>([]); previewed = signal(false); error = signal(''); busy = signal(false);
  private request = requestId();
  cond(c: string) { return label(CONDITION, c); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  setPick(id: number, k: 'metres' | 'condition', val: string) { this.pick.update((p) => ({ ...p, [id]: { ...p[id], [k]: val } })); this.previewed.set(false); }
  async ngOnInit() {
    await this.cat.load().catch(() => null);
    if (this.cur()) { this.saved.set(await this.api.get(`/sales/returns/${this.cur()}`, {}, { quiet: true })); return; }
    try { this.exits.set(await this.api.get('/sales/returnable', { invoice_id: this.invoiceId(), delivery_part_id: this.partId(), party_id: this.party() }, { quiet: true })); }
    catch (e) { this.error.set((e as Error).message); }
  }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    const body = { date: today(), warehouse_id: this.warehouseId(), reason: this.reason(), receipt_ref: this.ref() || undefined, invoice_id: this.invoiceId() ?? undefined,
      delivery_part_id: this.partId() ?? undefined, request_id: this.request,
      lines: Object.entries(this.pick()).filter(([, p]) => p.metres && Number(p.metres) > 0).map(([id, p]) => ({ issue_line_id: Number(id), metres: p.metres, condition: p.condition })) };
    try {
      const r = await run(this.api, '/sales/returns', body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`اعتُمد استلام المرتجع ${r.ret.reference} — بانتظار التسوية المالية`, 'ok');
      this.rid.set(r.ret.id); this.saved.set(r); this.tabs.retarget(this.tabId(), `/sales/returns/${r.ret.id}`, r.ret.reference);
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); } finally { this.busy.set(false); }
  }
}

// ================================================================ samples

@Component({
  selector: 'sales-samples',
  imports: [Icon, RollPicker, EntryPreview, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / العينات والهدايا والمجانيات</div>
    <div class="head"><h1>العينات والهدايا</h1></div>
    <div class="muted">صرف فعلي من مخزون حر بلا ذمة عميل أو فاتورة صورية. التكلفة من النواة، والضريبة بمراجعة صريحة مؤيدة فقط.</div>
    <div class="fields">
      <div class="f"><label>الصنف</label><select class="inp" (change)="itemId.set(+v($event) || null)"><option value="">اختر</option>@for (i of cat.fabrics(); track i.id) { <option [value]="i.id">{{ i.sku }} — {{ i.name_ar }}</option> }</select></div>
      <div class="f"><label>المستودع</label><select class="inp" (change)="warehouseId.set(+v($event) || null)"><option value="">اختر</option>@for (w of cat.warehousesOf(null); track w.id) { <option [value]="w.id">{{ w.name }}</option> }</select></div>
      <div class="f"><label>الأمتار</label><input class="inp ltr" [value]="metres()" (input)="metres.set(v($event))" /></div>
      <div class="f"><label>الغرض والسبب</label><input class="inp" [value]="purpose()" (input)="purpose.set(v($event))" /></div>
      <div class="f"><label>المستفيد</label><input class="inp" [value]="beneficiary()" (input)="beneficiary.set(v($event))" /></div>
      <div class="f"><label>مراجعة المعالجة الضريبية</label><select class="inp" (change)="review.set(v($event))"><option value="">اختر صراحة</option>
        <option value="none">لا توريد خاضع</option><option value="deemed">توريد مفترض خاضع</option></select></div>
      @if (review() === 'deemed') {
        <div class="f"><label>الضريبة</label><select class="inp" (change)="taxId.set(+v($event) || null)"><option value="">اختر</option>@for (t of cat.taxes(); track t.id) { <option [value]="t.id">{{ t.code }} {{ t.rate }}%</option> }</select></div>
        <div class="f"><label>الوعاء</label><input class="inp ltr" placeholder="التكلفة افتراضيًا" [value]="base()" (input)="base.set(v($event))" /></div>
        <div class="f"><label>المستند المؤيد</label><input class="inp" [value]="evidence()" (input)="evidence.set(v($event))" /></div>
      }
    </div>
    <roll-picker [itemId]="itemId()" [warehouseId]="warehouseId()" [want]="metres()" [(picks)]="picks" />
    <entry-preview [rows]="preview()" [shown]="previewed()" />
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
    <div class="sub">السندات</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>#</th><th>التاريخ</th><th>الصنف</th><th class="n">الأمتار</th><th>الغرض</th><th>المستفيد</th><th>الضريبة</th><th class="n">التكلفة</th></tr></thead>
      <tbody>@for (r of rows(); track r.id) { <tr><td>{{ r.number }}</td><td class="ltr">{{ r.date }}</td><td>{{ r.item_code }}</td><td class="n">{{ fmtQty(r.metres) }}</td><td>{{ r.purpose }}</td><td>{{ r.beneficiary ?? '—' }}</td>
        <td>{{ r.tax_review === 'deemed' ? 'توريد مفترض' : 'لا توريد خاضع' }}</td><td class="n">{{ fmt(r.cost) }}</td></tr> } @empty { <tr><td colspan="8" class="muted">لا سندات عينات.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="load()" />
  </div>
  <div class="actions"><button class="btn" [disabled]="busy()" (click)="go(true)">معاينة صرف العينة</button><button class="btn primary" [disabled]="busy() || !previewed()" (click)="go(false)">اعتماد صرف العينة</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesSamples implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt; fmtQty = fmtQty;
  itemId = signal<number | null>(null); warehouseId = signal<number | null>(null); metres = signal(''); purpose = signal(''); beneficiary = signal(''); review = signal('');
  taxId = signal<number | null>(null); base = signal(''); evidence = signal(''); picks = signal<Pick[]>([]); rows = signal<any[]>([]);
  preview = signal<any[]>([]); previewed = signal(false); error = signal(''); busy = signal(false);
  private request = requestId();
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  async ngOnInit() { await this.cat.load().catch(() => null); await this.load(); }
  paging = new Paging();
  async load() { this.rows.set(this.paging.take(await this.api.get('/sales/samples', this.paging.params(), { quiet: true }).catch(() => []))); }
  async go(dry: boolean) {
    this.busy.set(true); this.error.set('');
    const body = { date: today(), item_id: this.itemId(), warehouse_id: this.warehouseId(), metres: this.picks().length ? undefined : this.metres(), rolls: this.picks().length ? this.picks() : undefined,
      purpose: this.purpose(), beneficiary: this.beneficiary() || undefined, tax_review: this.review(), tax_definition_id: this.taxId() ?? undefined, tax_base: this.base() || undefined,
      tax_evidence: this.evidence() || undefined, request_id: this.request };
    try {
      const r = await run(this.api, '/sales/samples', body, dry);
      if (dry) { this.preview.set(r.preview ?? []); this.previewed.set(true); return; }
      this.ui.toast(`اعتُمد صرف العينة ${r.sample.number}`, 'ok'); this.previewed.set(false); this.picks.set([]); this.request = requestId(); await this.load();
    } catch (e) { this.error.set((e as Error).message); this.previewed.set(false); } finally { this.busy.set(false); }
  }
}
