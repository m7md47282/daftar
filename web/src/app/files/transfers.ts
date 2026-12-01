import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { PAGE_STYLES, fmtQty } from '../purchasing/common';
import { SearchPick, type PickOption } from '../sales/search-pick';
import { Pager, Paging } from '../core/pager';

// Products → stock transfers between warehouses (2026-11-19), the Qoyod flow: one document, many items. Draft → «إرسال»
// (the metres leave and wait on the road) → «استلام» at the destination; «إرسال واستلام» does both at once.

const STATE: Record<string, string> = { draft: 'مسودة', sent: 'في الطريق', received: 'مُستلم', cancelled: 'ملغى' };

@Component({
  selector: 'transfer-list',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES + `.chip.warn { background: var(--tone-warn-bg); color: var(--tone-warn-fg); } .chip.muted { background: var(--ro); color: var(--ink-3); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المنتجات والتكاليف / {{ title() }}</div>
    <div class="head"><h1>{{ title() }}</h1><span style="flex:1"></span>
      <button class="btn primary" (click)="tabs.go('/products/transfers/new')"><icon name="plus" />تحويل جديد</button></div>
    <div class="muted">ينقل التحويل عدة أصناف من مستودع لآخر: يُحفظ مسودة، ثم «إرسال» فتصبح الكمية في الطريق، ثم «استلام» في الوجهة.</div>
    <div class="filters" role="search">
      <select class="inp" aria-label="الحالة" (change)="state.set($any($event.target).value); paging.reset(); load()"><option value="">كل الحالات</option>
        @for (s of states; track s[0]) { <option [value]="s[0]" [selected]="s[0] === state()">{{ s[1] }}</option> }</select>
      <button class="btn sm" (click)="load()"><icon name="refresh" />تحديث</button>
    </div>
    @if (rows().length) {
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الرقم</th><th>التاريخ</th><th>من</th><th>إلى</th><th class="n">الأصناف</th><th class="n">الأمتار</th><th>الحالة</th><th>ملاحظات</th><th></th></tr></thead>
        <tbody>@for (r of rows(); track r.id) {
          <tr><td><a class="link" (click)="tabs.go('/products/transfers/' + r.id)">{{ r.number }}</a></td><td class="ltr">{{ r.date }}</td><td>{{ r.from_name }}</td><td>{{ r.to_name }}</td>
            <td class="n">{{ r.lines }}</td><td class="n">{{ fmtQty(r.metres) }}</td>
            <td><span class="chip" [class.ok]="r.status === 'received'" [class.warn]="r.status === 'sent'" [class.muted]="r.status === 'cancelled'">{{ st(r.status) }}</span></td>
            <td class="muted">{{ r.notes ?? '' }}</td><td><button class="btn sm" (click)="tabs.go('/products/transfers/' + r.id)"><icon name="eye" />{{ r.status === 'draft' ? 'فتح' : 'عرض' }}</button></td></tr>
        }</tbody></table></div>
      <pager [paging]="paging" (changed)="load()" />
    } @else { <div class="state">لا تحويلات{{ state() ? ' بهذه الحالة' : '' }}. أنشئ تحويلًا جديدًا.</div> }
  </div>
  <div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class TransferList implements OnInit {
  tabId = input.required<number>();
  title = input('التحويلات بين المستودعات');
  status = input('');
  api = inject(Api); tabs = inject(Tabs); fmtQty = fmtQty;
  states = Object.entries(STATE);
  state = signal(''); rows = signal<any[]>([]);
  st(s: string) { return STATE[s] ?? s; }
  ngOnInit() { this.state.set(this.status()); this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  paging = new Paging();
  async load() { try { this.rows.set(this.paging.take(await this.api.get('/stock-transfers', { status: this.state() || undefined, ...this.paging.params() }, { quiet: true }))); } catch { /* shown */ } }
}

type Line = { item_id: number | null; metres: string; note: string };

@Component({
  selector: 'transfer-card',
  imports: [Icon, SearchPick],
  styles: [PAGE_STYLES + `
    .steps { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .steps span { padding: 4px 12px; border-radius: 99px; background: var(--ro); color: var(--ink-3); font-size: 12.5px; }
    .steps span.on { background: var(--accent); color: #fff; } .steps span.done { background: var(--accent-soft); color: var(--accent); }
    table.grid td { padding: 6px 8px; height: auto; vertical-align: top; line-height: 34px; }
    table.grid td .hint { line-height: 1.4; }
    table.grid td.item { min-width: 260px; }
    table.grid td input.num { width: 110px; }
    .over { color: var(--danger); font-weight: 600; }
    .ib { width: 30px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel); color: var(--ink-2); cursor: pointer; padding: 0; }
    .ib:hover { background: var(--danger-soft); color: var(--danger); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المنتجات والتكاليف / التحويلات / {{ saved() ? 'تحويل ' + saved().transfer.number : 'تحويل جديد' }}</div>
    <div class="head"><h1>{{ saved() ? 'تحويل مخزني ' + saved().transfer.number : 'تحويل مخزني جديد' }}</h1>
      <div class="steps"><span [class.on]="status() === 'draft'" [class.done]="status() !== 'draft'">١ مسودة</span><span [class.on]="status() === 'sent'" [class.done]="status() === 'received'">٢ في الطريق</span><span [class.on]="status() === 'received'">٣ مُستلم</span>
        @if (status() === 'cancelled') { <span class="on">ملغى</span> }</div></div>
    <div class="fields">
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [readonly]="ro()" [value]="date()" (change)="date.set(v($event))" /></div>
      <div class="f"><label>من مستودع</label><select class="inp" [disabled]="ro()" (change)="setFrom(+v($event) || null)"><option value="">اختر</option>
        @for (w of lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="w.id === from()">{{ w.name }}</option> }</select></div>
      <div class="f"><label>إلى مستودع</label><select class="inp" [disabled]="ro()" (change)="to.set(+v($event) || null)"><option value="">اختر</option>
        @for (w of lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="w.id === to()" [disabled]="w.id === from()">{{ w.name }}</option> }</select></div>
      <div class="f" style="grid-column: 1 / -1"><label>ملاحظات</label><input class="inp" [readonly]="ro()" [value]="notes()" (input)="notes.set(v($event))" /></div>
    </div>
    <div class="sub">الأصناف</div>
    <div class="grid-wrap"><table class="grid">
      <thead><tr><th>#</th><th>الصنف</th><th class="n">المتاح في المصدر</th>@if (saved()) { <th class="n">في الوجهة</th> }<th class="n">الكمية المحولة (م)</th><th>ملاحظة</th><th></th></tr></thead>
      <tbody>@for (l of lines(); track $index; let i = $index) {
        <tr><td>{{ i + 1 }}</td>
          <td class="item">@if (ro()) { {{ itemName(l.item_id) }} } @else { <search-pick [options]="itemOpts()" [value]="l.item_id" [placeholder]="from() ? 'ابحث عن صنف في المستودع' : 'اختر المستودع المصدر أولًا'" [disabled]="!from()" (picked)="pick(i, $event)" /> }</td>
          <td class="n">{{ l.item_id ? fmtQty(avail(l.item_id)) : '—' }}</td>
          @if (saved()) { <td class="n">{{ fmtQty(saved().lines[i]?.to_on_hand ?? '0') }}</td> }
          <td><input class="inp n num" inputmode="decimal" [readonly]="ro()" [value]="l.metres" (focus)="sel($event)" (input)="upd(i, 'metres', v($event))" />
            @if (!ro() && l.item_id && +l.metres > +avail(l.item_id)) { <div class="hint over">أكبر من المتاح</div> }</td>
          <td><input class="inp" [readonly]="ro()" [value]="l.note" (input)="upd(i, 'note', v($event))" /></td>
          <td>@if (!ro()) { <button class="ib" title="حذف السطر" aria-label="حذف السطر" (click)="remove(i)"><icon name="trash" /></button> }</td></tr>
      }</tbody>
      <tfoot><tr><td colspan="3">الإجمالي</td>@if (saved()) { <td></td> }<td class="n"><b>{{ fmtQty(totalMetres()) }} م</b></td><td colspan="2"></td></tr></tfoot>
    </table></div>
    @if (!ro()) { <div class="row-actions"><button class="btn sm primary" (click)="add()"><icon name="plus" />إضافة صنف</button></div> }
    @if (saved(); as s) { @if (s.transfer.sent_date) { <div class="muted">أُرسل في {{ s.transfer.sent_date }}@if (s.transfer.received_date) { · استُلم في {{ s.transfer.received_date }} }</div> } }
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved() || status() === 'draft') {
      <button class="btn primary" [disabled]="busy()" (click)="save('send_receive')"><icon name="check" />إرسال واستلام</button>
      <button class="btn" [disabled]="busy()" (click)="save('send')"><icon name="truck" />إرسال</button>
      <button class="btn" [disabled]="busy()" (click)="save(null)"><icon name="save" />حفظ كمسودة</button>
      @if (saved()) { <button class="btn" [disabled]="busy()" (click)="cancel()"><icon name="x" />إلغاء التحويل</button> }
    } @else if (status() === 'sent') {
      <button class="btn primary" [disabled]="busy()" (click)="receive()"><icon name="package" />استلام في {{ saved().transfer.to_name }}</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.go('/products/transfers')"><icon name="list" />القائمة</button><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class TransferCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); lk = inject(Lookups); fmtQty = fmtQty;
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  saved = signal<any>(null); busy = signal(false); error = signal('');
  date = signal(today()); from = signal<number | null>(null); to = signal<number | null>(null); notes = signal('');
  lines = signal<Line[]>([{ item_id: null, metres: '', note: '' }]);
  stock = signal<any[]>([]);
  status = computed(() => this.saved()?.transfer.status ?? 'draft');
  ro = () => !!this.saved() && this.status() !== 'draft';
  itemOpts = computed<PickOption[]>(() => this.stock().map((s) => ({ id: s.item_id, label: `${s.code} — ${s.name}`, hint: `المتاح ${fmtQty(s.metres)} م` })));
  totalMetres = computed(() => this.lines().reduce((s, l) => s + (Number(l.metres) || 0), 0).toFixed(4));
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  sel(e: Event) { (e.target as HTMLInputElement).select(); }
  // while editing: what the source holds now; once sent: the figure the saved document reads
  avail(id: number | null) {
    const saved = this.saved()?.lines.find((l: any) => l.item_id === id)?.from_on_hand;
    return this.ro() && saved != null ? saved : this.stock().find((s) => s.item_id === id)?.metres ?? saved ?? '0';
  }
  itemName(id: number | null) { const l = this.saved()?.lines.find((x: any) => x.item_id === id); return l ? `${l.item_code} — ${l.item_name}` : ''; }
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload() });
    if (this.cur()) await this.reload();
  }
  async reload() {
    const s = await this.api.get(`/stock-transfers/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s);
    const t = s.transfer;
    this.date.set(t.date); this.from.set(t.from_warehouse_id); this.to.set(t.to_warehouse_id); this.notes.set(t.notes ?? '');
    this.lines.set(s.lines.map((l: any) => ({ item_id: l.item_id, metres: String(Number(l.metres)), note: l.note ?? '' })));
    if (t.status === 'draft') await this.loadStock(); else this.stock.set([]);
  }
  async setFrom(id: number | null) { this.from.set(id); if (this.to() === id) this.to.set(null); await this.loadStock(); }
  async loadStock() { this.stock.set(this.from() ? await this.api.get(`/stock-transfers/stock/${this.from()}`, {}, { quiet: true }) : []); }
  pick(i: number, id: number | null) {
    this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, item_id: id, metres: l.metres || '' } : l)));
    if (i === this.lines().length - 1) this.add();
  }
  upd(i: number, k: keyof Line, val: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); }
  add() { this.lines.update((ls) => [...ls, { item_id: null, metres: '', note: '' }]); }
  remove(i: number) { this.lines.update((ls) => { const r = ls.filter((_, j) => j !== i); return r.length ? r : [{ item_id: null, metres: '', note: '' }]; }); }
  private body(then: string | null) {
    return { date: this.date(), from_warehouse_id: this.from(), to_warehouse_id: this.to(), notes: this.notes() || undefined, then: then ?? undefined,
      lines: this.lines().filter((l) => l.item_id).map((l) => ({ item_id: l.item_id, metres: l.metres, note: l.note || undefined })) };
  }
  async save(then: 'send' | 'send_receive' | null) {
    this.busy.set(true); this.error.set('');
    try {
      const s = this.cur() ? await this.api.put(`/stock-transfers/${this.cur()}`, this.body(then)) : await this.api.post('/stock-transfers', this.body(then), { quiet: true });
      this.ui.toast(then === 'send_receive' ? `حُوّل التحويل ${s.transfer.number} واستُلم` : then === 'send' ? `أُرسل التحويل ${s.transfer.number} — في الطريق` : `حُفظ التحويل ${s.transfer.number} مسودة`, 'ok');
      if (!this.cur()) { this.rid.set(s.transfer.id); this.tabs.retarget(this.tabId(), `/products/transfers/${s.transfer.id}`, `تحويل ${s.transfer.number}`); }
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async receive() {
    this.busy.set(true); this.error.set('');
    try { const s = await this.api.post(`/stock-transfers/${this.cur()}/receive`, { date: today() }, { quiet: true }); this.ui.toast(`استُلم التحويل ${s.transfer.number}`, 'ok'); await this.reload(); }
    catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async cancel() {
    if (!(await this.ui.confirm('إلغاء التحويل', 'يلغى التحويل وهو مسودة؛ لا تتحرك أي كمية.', 'إلغاء التحويل', true))) return;
    try { await this.api.post(`/stock-transfers/${this.cur()}/cancel`, {}); await this.reload(); } catch (e) { this.error.set((e as Error).message); }
  }
}
