import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Lookups } from '../core/lookups';
import { today, money as fmtMoney } from '../core/fmt';
const money = (x: unknown) => fmtMoney(Number(x ?? 0));
import { PAGE_STYLES, fmtQty } from '../purchasing/common';
import { SearchPick, type PickOption } from '../sales/search-pick';
import { Pager, Paging } from '../core/pager';

// Products → stock count (جرد) and disposal (إتلاف) documents (2026-11-19). One warehouse, many items.
// Count: type what is on the shelf; the system shows the difference live and, on «ترحيل», books a shortage to the loss
// account and an overage to the count-gain account at average cost. Disposal: type the metres to remove.
// Posted documents are final — a wrong count is corrected by a new count.

export type CountKind = 'count' | 'disposal';
const STATE: Record<string, string> = { draft: 'مسودة', posted: 'مرحّل', cancelled: 'ملغى' };
const NAMES: Record<CountKind, { list: string; one: string; path: string }> = {
  count: { list: 'الجرد وتسوية الفروقات', one: 'جرد مخزون', path: '/products/counts' },
  disposal: { list: 'التلف والإعدام', one: 'إتلاف مخزون', path: '/products/disposals' },
};

@Component({
  selector: 'count-list',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES + `.chip.muted { background: var(--ro); color: var(--ink-3); } .neg { color: var(--danger); } .pos { color: var(--accent); }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المنتجات والتكاليف / {{ n().list }}</div>
    <div class="head"><h1>{{ n().list }}</h1><span style="flex:1"></span>
      <button class="btn primary" (click)="tabs.go(n().path + '/new')"><icon name="plus" />{{ kind() === 'count' ? 'جرد جديد' : 'إتلاف جديد' }}</button></div>
    <div class="muted">@if (kind() === 'count') { أدخل الكمية الفعلية على الرف؛ يحسب النظام الفرق ويرحّل العجز خسارةً والزيادة مكسبًا بمتوسط التكلفة. }
      @else { سجّل الكميات التالفة أو المعدومة؛ تخرج من المستودع بمتوسط التكلفة إلى حساب العجز والتلف. }</div>
    <div class="filters" role="search">
      <select class="inp" aria-label="الحالة" (change)="state.set($any($event.target).value); paging.reset(); load()"><option value="">كل الحالات</option>
        @for (s of states; track s[0]) { <option [value]="s[0]" [selected]="s[0] === state()">{{ s[1] }}</option> }</select>
      <input class="inp" placeholder="رقم أو سبب" [value]="q()" (input)="q.set($any($event.target).value)" (keydown.enter)="paging.reset(); load()" />
      <button class="btn sm" (click)="load()"><icon name="refresh" />تحديث</button>
    </div>
    @if (rows().length) {
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الرقم</th><th>التاريخ</th><th>المستودع</th><th class="n">الأصناف</th>
          @if (kind() === 'count') { <th class="n">العجز</th><th class="n">الزيادة</th> } @else { <th class="n">قيمة التالف</th> }
          <th>الحالة</th><th>السبب</th><th></th></tr></thead>
        <tbody>@for (r of rows(); track r.id) {
          <tr><td><a class="link" (click)="open(r.id)">{{ r.number }}</a></td><td class="ltr">{{ r.date }}</td><td>{{ r.warehouse_name }}</td><td class="n">{{ r.lines }}</td>
            <td class="n neg">{{ r.loss != null ? money(r.loss) : '—' }}</td>
            @if (kind() === 'count') { <td class="n pos">{{ r.gain != null ? money(r.gain) : '—' }}</td> }
            <td><span class="chip" [class.ok]="r.status === 'posted'" [class.muted]="r.status === 'cancelled'">{{ st(r.status) }}</span></td>
            <td class="muted">{{ r.reason ?? '' }}</td><td><button class="btn sm" (click)="open(r.id)"><icon name="eye" />{{ r.status === 'draft' ? 'فتح' : 'عرض' }}</button></td></tr>
        }</tbody></table></div>
      <pager [paging]="paging" (changed)="load()" />
    } @else { <div class="state">لا مستندات{{ state() ? ' بهذه الحالة' : '' }}.</div> }
  </div>
  <div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class CountList implements OnInit {
  tabId = input.required<number>();
  kind = input<CountKind>('count');
  api = inject(Api); tabs = inject(Tabs); money = money;
  n = computed(() => NAMES[this.kind()]);
  states = Object.entries(STATE);
  state = signal(''); q = signal(''); rows = signal<any[]>([]);
  st(s: string) { return STATE[s] ?? s; }
  open(id: number) { this.tabs.go(`${this.n().path}/${id}`); }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => this.load(), stale: () => this.load() }); void this.load(); }
  paging = new Paging();
  async load() { try { this.rows.set(this.paging.take(await this.api.get('/stock-counts', { kind: this.kind(), status: this.state() || undefined, q: this.q() || undefined, ...this.paging.params() }, { quiet: true }))); } catch { /* shown */ } }
}

type Line = { item_id: number | null; metres: string; unit_cost: string; note: string };
const blank = (): Line => ({ item_id: null, metres: '', unit_cost: '', note: '' });

@Component({
  selector: 'count-card',
  imports: [Icon, SearchPick],
  styles: [PAGE_STYLES + `
    .steps { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .steps span { padding: 4px 12px; border-radius: 99px; background: var(--ro); color: var(--ink-3); font-size: 12.5px; }
    .steps span.on { background: var(--accent); color: #fff; } .steps span.done { background: var(--accent-soft); color: var(--accent); }
    .sum { display: flex; gap: 10px; flex-wrap: wrap; margin: 4px 0 2px; }
    .sum div { background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius, 6px); padding: 8px 14px; min-width: 150px; }
    .sum b { display: block; font-size: 17px; margin-top: 2px; } .sum small { color: var(--ink-3); }
    table.grid td { padding: 6px 8px; height: auto; vertical-align: top; line-height: 34px; }
    table.grid td .hint { line-height: 1.4; }
    table.grid td.item { min-width: 260px; }
    table.grid td input.num { width: 110px; }
    .neg { color: var(--danger); font-weight: 600; } .pos { color: var(--accent); font-weight: 600; } .eq { color: var(--ink-3); }
    .ib { width: 30px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel); color: var(--ink-2); cursor: pointer; padding: 0; }
    .ib:hover { background: var(--danger-soft); color: var(--danger); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المنتجات والتكاليف / {{ n().list }} / {{ saved() ? n().one + ' ' + saved().count.number : 'جديد' }}</div>
    <div class="head"><h1>{{ saved() ? n().one + ' ' + saved().count.number : n().one + ' جديد' }}</h1>
      <div class="steps"><span [class.on]="status() === 'draft'" [class.done]="status() === 'posted'">١ مسودة</span><span [class.on]="status() === 'posted'">٢ مرحّل</span>
        @if (status() === 'cancelled') { <span class="on">ملغى</span> }</div></div>
    <div class="fields">
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [readonly]="ro()" [value]="date()" (change)="date.set(v($event))" /></div>
      <div class="f"><label>المستودع</label><select class="inp" [disabled]="ro()" (change)="setWh(+v($event) || null)"><option value="">اختر</option>
        @for (w of lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="w.id === wh()">{{ w.name }}</option> }</select></div>
      <div class="f"><label>السبب</label><input class="inp" [readonly]="ro()" [placeholder]="kind() === 'count' ? 'جرد نهاية الشهر' : 'تلف رطوبة، عيوب صباغة…'" [value]="reason()" (input)="reason.set(v($event))" /></div>
      <div class="f"><label>ملاحظات</label><input class="inp" [readonly]="ro()" [value]="notes()" (input)="notes.set(v($event))" /></div>
    </div>
    <div class="sum" aria-live="polite">
      @if (kind() === 'count') {
        <div><small>أصناف بعجز</small><b class="neg">{{ totals().shortLines }} · {{ money(totals().shortage) }}</b></div>
        <div><small>أصناف بزيادة</small><b class="pos">{{ totals().overLines }} · {{ money(totals().overage) }}</b></div>
        <div><small>صافي أثر الجرد</small><b [class.neg]="totals().net < 0" [class.pos]="totals().net > 0">{{ money(totals().net) }}</b></div>
      } @else {
        <div><small>قيمة التالف بمتوسط التكلفة</small><b class="neg">{{ money(totals().shortage) }}</b></div>
      }
    </div>
    <div class="sub" style="display:flex;align-items:center;gap:8px">الأصناف<span style="flex:1"></span>
      @if (!ro() && kind() === 'count') { <button class="btn sm" [disabled]="!wh()" (click)="loadAll()"><icon name="download" />تحميل كل أصناف المستودع</button> }</div>
    <div class="grid-wrap"><table class="grid">
      <thead><tr><th>#</th><th>الصنف</th><th class="n">رصيد النظام (م)</th>
        <th class="n">{{ kind() === 'count' ? 'الكمية الفعلية (م)' : 'الكمية المتلفة (م)' }}</th>
        @if (kind() === 'count') { <th class="n">الفرق</th> }<th class="n">متوسط التكلفة</th><th class="n">القيمة</th>
        @if (kind() === 'count' && !ro()) { <th class="n">تكلفة المتر للزيادة</th> }<th>ملاحظة</th><th></th></tr></thead>
      <tbody>@for (l of lines(); track $index; let i = $index) {
        @let r = row(l);
        <tr><td>{{ i + 1 }}</td>
          <td class="item">@if (ro()) { {{ r.name }} } @else { <search-pick [options]="itemOpts()" [value]="l.item_id" placeholder="ابحث عن صنف" [disabled]="!wh()" (picked)="pick(i, $event)" /> }</td>
          <td class="n">{{ l.item_id ? fmtQty(r.system) : '—' }}</td>
          <td><input class="inp n num" inputmode="decimal" [readonly]="ro()" [value]="l.metres" (focus)="sel($event)" (input)="upd(i, 'metres', v($event))" />
            @if (kind() === 'disposal' && !ro() && l.item_id && +l.metres > +r.system) { <div class="hint neg">أكبر من رصيد النظام</div> }</td>
          @if (kind() === 'count') { <td class="n" [class.neg]="r.diff < 0" [class.pos]="r.diff > 0" [class.eq]="r.diff === 0">{{ l.item_id && l.metres !== '' ? (r.diff > 0 ? '+' : '') + fmtQty(r.diff.toFixed(4)) : '—' }}</td> }
          <td class="n">{{ l.item_id ? money(r.average) : '—' }}</td>
          <td class="n" [class.neg]="r.value < 0" [class.pos]="r.value > 0">{{ l.item_id && l.metres !== '' ? money(r.value) : '—' }}</td>
          @if (kind() === 'count' && !ro()) { <td>@if (r.diff > 0) { <input class="inp n num" inputmode="decimal" [placeholder]="+r.average > 0 ? 'المتوسط' : 'مطلوبة'" [value]="l.unit_cost" (input)="upd(i, 'unit_cost', v($event))" /> }</td> }
          <td><input class="inp" [readonly]="ro()" [value]="l.note" (input)="upd(i, 'note', v($event))" /></td>
          <td>@if (!ro()) { <button class="ib" title="حذف السطر" aria-label="حذف السطر" (click)="remove(i)"><icon name="trash" /></button> }</td></tr>
      }</tbody>
    </table></div>
    @if (!ro()) { <div class="row-actions"><button class="btn sm primary" [disabled]="!wh()" (click)="add()"><icon name="plus" />إضافة صنف</button></div> }
    @if (saved()?.count.posted_at) { <div class="muted">رُحّل في {{ saved().count.posted_at.slice(0, 10) }}؛ المستند نهائي — صحّح أي خطأ بجرد جديد.</div> }
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
  </div>
  <div class="actions">
    @if (!saved() || status() === 'draft') {
      <button class="btn primary" [disabled]="busy()" (click)="save(true)"><icon name="check" />ترحيل {{ kind() === 'count' ? 'الجرد' : 'الإتلاف' }}</button>
      <button class="btn" [disabled]="busy()" (click)="save(false)"><icon name="save" />حفظ كمسودة</button>
      @if (saved()) { <button class="btn" [disabled]="busy()" (click)="cancel()"><icon name="x" />إلغاء المستند</button> }
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.go(n().path)"><icon name="list" />القائمة</button><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class CountCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  kindIn = input<CountKind>('count');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); lk = inject(Lookups); fmtQty = fmtQty; money = money;
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  saved = signal<any>(null); busy = signal(false); error = signal('');
  kind = computed<CountKind>(() => this.saved()?.count.kind ?? this.kindIn());
  n = computed(() => NAMES[this.kind()]);
  date = signal(today()); wh = signal<number | null>(null); reason = signal(''); notes = signal('');
  lines = signal<Line[]>([blank()]);
  items = signal<any[]>([]); stock = signal<Map<number, string>>(new Map()); avg = signal<Map<number, string>>(new Map());
  status = computed(() => this.saved()?.count.status ?? 'draft');
  ro = () => !!this.saved() && this.status() !== 'draft';
  itemOpts = computed<PickOption[]>(() => this.items().filter((it) => it.kind !== 'service').map((it) => ({ id: it.id, label: `${it.sku ?? ''} — ${it.name_ar ?? ''}`,
    hint: this.stock().has(it.id) ? `في المستودع ${fmtQty(this.stock().get(it.id)!)} م` : 'لا رصيد في المستودع', search: `${it.sku} ${it.name_ar}` })));
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  sel(e: Event) { (e.target as HTMLInputElement).select(); }

  // one line's figures: a posted document shows what it posted; a draft computes live from the warehouse's metres
  row(l: Line) {
    const posted = this.ro() ? this.saved()?.lines.find((x: any) => x.item_id === l.item_id) : null;
    if (posted) return { name: `${posted.item_code} — ${posted.item_name}`, system: posted.system, diff: Number(posted.diff), average: posted.average ?? '0', value: Number(posted.value) };
    const system = this.stock().get(l.item_id ?? 0) ?? this.saved()?.lines.find((x: any) => x.item_id === l.item_id)?.system ?? '0';
    const average = this.avg().get(l.item_id ?? 0) ?? '0';
    const m = Number(l.metres) || 0;
    const diff = this.kind() === 'count' ? (l.metres === '' ? 0 : m - Number(system)) : -m;
    const unit = diff > 0 && l.unit_cost ? Number(l.unit_cost) : Number(average);
    return { name: '', system, diff: Math.round(diff * 1e4) / 1e4, average, value: Math.round(diff * unit * 100) / 100 };
  }
  totals = computed(() => {
    let shortage = 0, overage = 0, shortLines = 0, overLines = 0;
    for (const l of this.lines()) {
      if (!l.item_id || l.metres === '') continue;
      const r = this.row(l);
      if (r.value < 0 || r.diff < 0) { shortage += -r.value; shortLines++; } else if (r.diff > 0) { overage += r.value; overLines++; }
    }
    return { shortage: shortage.toFixed(2), overage: overage.toFixed(2), net: Math.round((overage - shortage) * 100) / 100, shortLines, overLines };
  });

  async ngOnInit() {
    this.tabs.register(this.tabId(), { F5: () => this.cur() && this.reload() });
    void this.api.get('/products', { status: 'active' }, { quiet: true }).then((r: any) => this.items.set(r.rows ?? r)).catch(() => null);
    if (this.cur()) await this.reload();
  }
  async reload() {
    const s = await this.api.get(`/stock-counts/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s);
    const c = s.count;
    this.date.set(c.date); this.wh.set(c.warehouse_id); this.reason.set(c.reason ?? ''); this.notes.set(c.notes ?? '');
    this.lines.set(s.lines.map((l: any) => ({ item_id: l.item_id, metres: String(Number(l.metres)), unit_cost: l.unit_cost ?? '', note: l.note ?? '' })));
    if (c.status === 'draft') await this.loadStock(); else this.stock.set(new Map());
  }
  async setWh(id: number | null) { this.wh.set(id); await this.loadStock(); }
  async loadStock() {
    if (!this.wh()) { this.stock.set(new Map()); return; }
    const rows: any[] = await this.api.get(`/stock-counts/sheet/${this.wh()}`, {}, { quiet: true });
    this.stock.set(new Map(rows.filter((r) => Number(r.system) !== 0).map((r) => [r.item_id, r.system])));
    this.avg.set(new Map(rows.map((r) => [r.item_id, r.average])));
  }
  async loadAll() {
    const rows: any[] = await this.api.get(`/stock-counts/sheet/${this.wh()}`, {}, { quiet: true });
    const have = new Set(this.lines().filter((l) => l.item_id).map((l) => l.item_id));
    const extra = rows.filter((r) => Number(r.system) !== 0 && !have.has(r.item_id)).map((r) => ({ ...blank(), item_id: r.item_id }));
    this.lines.update((ls) => [...ls.filter((l) => l.item_id), ...extra, blank()]);
    this.ui.toast(`أُضيف ${extra.length} صنفًا — أدخل الكمية الفعلية لكل صنف`, 'ok');
  }
  pick(i: number, id: number | null) {
    this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, item_id: id } : l)));
    if (i === this.lines().length - 1) this.add();
  }
  upd(i: number, k: keyof Line, val: string) { this.lines.update((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val } : l))); }
  add() { this.lines.update((ls) => [...ls, blank()]); }
  remove(i: number) { this.lines.update((ls) => { const r = ls.filter((_, j) => j !== i); return r.length ? r : [blank()]; }); }
  private body(post: boolean) {
    return { kind: this.kind(), date: this.date(), warehouse_id: this.wh(), reason: this.reason() || undefined, notes: this.notes() || undefined, then: post ? 'post' : undefined,
      lines: this.lines().filter((l) => l.item_id && l.metres !== '').map((l) => ({ item_id: l.item_id, metres: l.metres, unit_cost: l.unit_cost || undefined, note: l.note || undefined })) };
  }
  async save(post: boolean) {
    if (post) {
      const t = this.totals();
      const msg = this.kind() === 'count' ? `سيُرحّل عجز ${money(t.shortage)} وزيادة ${money(t.overage)} بمتوسط التكلفة. المستند نهائي بعد الترحيل.` : `سيخرج تالف بقيمة ${money(t.shortage)} من المستودع. المستند نهائي بعد الترحيل.`;
      if (!(await this.ui.confirm(this.kind() === 'count' ? 'ترحيل الجرد' : 'ترحيل الإتلاف', msg, 'ترحيل'))) return;
    }
    this.busy.set(true); this.error.set('');
    try {
      const s = this.cur() ? await this.api.put(`/stock-counts/${this.cur()}`, this.body(post)) : await this.api.post('/stock-counts', this.body(post), { quiet: true });
      this.ui.toast(post ? `رُحّل ${this.n().one} ${s.count.number}` : `حُفظ ${this.n().one} ${s.count.number} مسودة`, 'ok');
      if (!this.cur()) { this.rid.set(s.count.id); this.tabs.retarget(this.tabId(), `${this.n().path}/${s.count.id}`, `${this.n().one} ${s.count.number}`); }
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  async cancel() {
    if (!(await this.ui.confirm('إلغاء المستند', 'يلغى المستند وهو مسودة؛ لا يُرحّل شيء.', 'إلغاء المستند', true))) return;
    try { await this.api.post(`/stock-counts/${this.cur()}/cancel`, {}); await this.reload(); } catch (e) { this.error.set((e as Error).message); }
  }
}
