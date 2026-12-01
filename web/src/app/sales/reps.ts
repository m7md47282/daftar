import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { DOC, PAGE_STYLES, SalesCatalog, fmt, journal, label } from './common';

// Sales → representatives, commission plans, commissions and custody (COM-09, FIN12), the internal e-invoice log
// (FIN14, sent straight to the authority) and sales settings. A rep's sales, custody and commission are separate balances, never one "balance".

@Component({
  selector: 'rep-card',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / المندوبون / {{ r().name || 'مندوب جديد' }}</div>
    <div class="head"><h1>{{ r().name || 'مندوب جديد' }}</h1>@if (saved()) { <span class="chip" [class.ok]="saved().rep.status === 'active'" [class.bad]="saved().rep.status !== 'active'">{{ saved().rep.status === 'active' ? 'نشط' : 'موقوف' }}</span> }</div>
    <div class="fields">
      <div class="f"><label>الرمز</label><input class="inp ltr" [value]="r().code" (input)="upd('code', v($event))" /></div>
      <div class="f"><label>الاسم</label><input class="inp" [value]="r().name" (input)="upd('name', v($event))" /></div>
      <div class="f"><label>النوع</label><select class="inp" (change)="upd('kind', v($event))"><option value="employee" [selected]="r().kind === 'employee'">موظف</option><option value="external" [selected]="r().kind === 'external'">جهة خارجية</option></select></div>
      <div class="f"><label>الجوال</label><input class="inp ltr" [value]="r().phone" (input)="upd('phone', v($event))" /></div>
      <div class="f"><label>وعاء عهدة التحصيل</label><select class="inp" (change)="upd('custody_account_id', +v($event) || null)"><option value="">غير مهيأ</option>
        @for (a of accounts(); track a.id) { <option [value]="a.id" [selected]="a.id === r().custody_account_id">{{ a.code }} {{ a.name }}</option> }</select></div>
      <div class="f"><label>خطة العمولة</label><select class="inp" (change)="upd('plan_root_id', +v($event) || null)"><option value="">بلا خطة</option>
        @for (p of plans(); track p.id) { @if (p.status === 'approved') { <option [value]="p.root_id ?? p.id" [selected]="(p.root_id ?? p.id) === r().plan_root_id">{{ p.code }} إصدار {{ p.version }}</option> } }</select></div>
      <div class="f"><label>السريان من</label><input class="inp" type="date" [value]="r().valid_from" (change)="upd('valid_from', v($event))" /></div>
      <div class="f" style="grid-column:1/-1"><label>ملاحظات</label><input class="inp" [value]="r().notes" (input)="upd('notes', v($event))" /></div>
    </div>
    @if (saved(); as s) {
      <div class="sub">لوحة المندوب</div>
      <div class="sum"><span class="chip">عروض {{ s.dashboard.quotes }}</span><span class="chip">أوامر {{ s.dashboard.orders }}</span><span class="chip">فواتير {{ s.dashboard.invoices }} — إيراد {{ fmt(s.dashboard.revenue) }}</span></div>
      <div class="sum"><span class="chip">عهدة مقبوضة {{ fmt(s.dashboard.custody_received) }}</span><span class="chip">مودعة {{ fmt(s.dashboard.custody_deposited) }}</span><span class="chip ok">متبقي العهدة {{ fmt(s.dashboard.custody_held) }}</span></div>
      <div class="sum"><span class="chip">عمولة مستحقة {{ fmt(s.dashboard.commission_accrued) }}</span><span class="chip">مدفوعة {{ fmt(s.dashboard.commission_paid) }}</span><span class="chip ok">متبقية {{ fmt(s.dashboard.commission_open) }}</span></div>
      <div class="sub">كشف العهدة</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>التاريخ</th><th>المستند</th><th>العميل</th><th class="n">المبلغ</th><th class="n">الرصيد</th></tr></thead>
        <tbody>@for (c of custody(); track c.id) { <tr><td class="ltr">{{ c.date }}</td><td>{{ docLabel(c.doc_kind) }} {{ c.number }}</td><td>{{ c.party_name ?? '—' }}</td><td class="n">{{ fmt(c.amount) }}</td><td class="n">{{ fmt(c.balance) }}</td></tr>
        } @empty { <tr><td colspan="5" class="muted">لا حركة عهدة.</td></tr> }</tbody></table></div>
      <pager [paging]="custodyPaging" (changed)="loadCustody()" />
      @if (preview(); as p) {
        <div class="sub">احتساب العمولة — {{ p.plan.code }} إصدار {{ p.plan.version }} ({{ p.posts }})</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>المصدر</th><th>التاريخ</th><th class="n">الوعاء</th><th class="n">العمولة</th></tr></thead>
          <tbody>@for (x of sources(); track x.document_id + x.kind) { <tr><td>{{ x.kind === 'clawback' ? 'استرداد عمولة — إشعار' : 'فاتورة' }} {{ x.number }}@if (x.estimate) { <span class="chip">تقديري</span> }</td><td class="ltr">{{ x.date }}</td>
            <td class="n">{{ fmt(abs(x.basis)) }}</td><td class="n">{{ fmt(abs(x.amount)) }} @if (+x.amount < 0) { <span class="muted">(مدين العمولات المستحقة / دائن مصروف العمولة)</span> }</td></tr> } @empty { <tr><td colspan="4" class="muted">لا مصادر مؤهلة لم يُحتسب عليها.</td></tr> }</tbody></table></div>
        <pager [paging]="sourcePaging" (changed)="showSources()" />
        <div class="hint">الإجمالي {{ fmt(p.total) }}</div>
      }
    }
    @if (money(); as m) {
      <div class="box"><h3>{{ m.kind === 'deposit' ? 'إيداع العهدة' : 'سداد العمولة' }}</h3>
        <div class="hint">@if (m.kind === 'deposit') { متبقي العهدة {{ fmt(saved()?.dashboard?.custody_held) }}. الإيداع ينقل النقد من عهدة المندوب إلى البنك؛ ليس قبضًا جديدًا من عميل ولا ذمة. }
          @else { المستحق المتبقي {{ fmt(saved()?.dashboard?.commission_open) }}. السداد يخفض العمولات المستحقة؛ لا مصروف عمولة جديد ولا مقاصة مع العهدة. }</div>
        <div class="fields">
          <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="m.date" (change)="setMoney('date', v($event))" /></div>
          <div class="f"><label>المبلغ</label><input class="inp ltr" [value]="m.amount" (input)="setMoney('amount', v($event))" /></div>
          <div class="f"><label>{{ m.kind === 'deposit' ? 'البنك المودع فيه' : 'حساب السداد' }}</label><select class="inp" (change)="setMoney('account', v($event))"><option value="">اختر الحساب</option>
            @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="+m.account === a.id">{{ a.code }} {{ a.name }}</option> }</select></div>
          <div class="f"><label>المرجع (قسيمة الإيداع أو التحويل)</label><input class="inp ltr" [value]="m.ref" (input)="setMoney('ref', v($event))" /></div>
        </div>
        @if (moneyFp() && moneyFp() !== moneyKey()) { <div class="banner warn" role="status">معاينة سابقة غير صالحة للاعتماد؛ تغيّرت المدخلات. أعد المعاينة.</div> }
        @else if (moneyFp()) { <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
          <tbody>@for (r of moneyRows(); track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit ?? '' }}</td><td class="n">{{ r.credit ?? '' }}</td></tr> }</tbody></table></div> }
        <div class="row-actions"><button class="btn" (click)="moneyGo(true)">{{ m.kind === 'deposit' ? 'معاينة إيداع العهدة' : 'معاينة سداد العمولة' }}</button>
          <button class="btn primary" [disabled]="!moneyFp() || moneyFp() !== moneyKey()" (click)="moneyGo(false)">{{ m.kind === 'deposit' ? 'اعتماد إيداع العهدة' : 'اعتماد سداد العمولة' }}</button>
          <button class="btn" (click)="money.set(null)">إلغاء</button></div>
      </div>
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div>
  <div class="actions">
    <button class="btn primary" (click)="save()"><icon name="save" />حفظ بطاقة المندوب</button>
    @if (saved(); as s) {
      <button class="btn" (click)="status()">{{ s.rep.status === 'active' ? 'إيقاف المندوب' : 'إعادة تفعيل المندوب' }}</button>
      <button class="btn" (click)="openMoney('deposit')">تسجيل إيداع العهدة</button><button class="btn" (click)="deposit(true)">نقل حيازة بين مندوبين</button>
      <button class="btn" (click)="compute()">احتساب العمولة</button><button class="btn" [disabled]="!preview()?.sources?.length" (click)="accrue()">اعتماد استحقاق العمولة</button>
      <button class="btn" (click)="openMoney('pay')">إنشاء سند سداد العمولة</button>
      <button class="btn" (click)="tabs.go('/sales/receipts/new')">إنشاء سند قبض بعهدة المندوب</button>
    }
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class RepCard implements OnInit {
  tabId = input.required<number>();
  id = input<number | null>(null);
  // the document saved in this tab: the route's id, or the one just created here
  rid = signal<number | null>(null);
  cur() { return this.id() ?? this.rid(); }
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog);
  fmt = fmt;
  r = signal<any>({ code: '', name: '', kind: 'employee', phone: '', custody_account_id: null, plan_root_id: null, valid_from: today(), notes: '', version: 0 });
  saved = signal<any>(null); plans = signal<any[]>([]); accounts = signal<any[]>([]); custody = signal<any[]>([]); preview = signal<any>(null); error = signal('');
  // the custody statement comes a page at a time (its running balance is computed over every move on the server);
  // the commission preview is already whole in the browser and is cut here, its total staying the preview's own
  custodyPaging = new Paging(); sourcePaging = new Paging(); sources = signal<any[]>([]);
  async loadCustody() {
    this.custody.set(this.custodyPaging.take(await this.api.get(`/sales/reps/${this.cur()}/custody`, this.custodyPaging.params(), { quiet: true }).catch(() => [])));
  }
  showSources() { this.sources.set(this.sourcePaging.slice(this.preview()?.sources ?? [])); }
  docLabel(k: string) { return label(DOC, k); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  upd(k: string, val: any) { this.r.update((x) => ({ ...x, [k]: val })); }
  async ngOnInit() {
    await this.cat.load().catch(() => null);
    this.plans.set(await this.api.get('/sales/plans', {}, { quiet: true }).catch(() => []));
    const all = await this.api.get('/accounts', {}, { quiet: true }).catch(() => []);
    this.accounts.set((Array.isArray(all) ? all : all.rows ?? []).filter((a: any) => !a.is_group && /^11[16]/.test(a.code ?? '')));
    if (this.cur()) await this.reload();
  }
  async reload() {
    const s = await this.api.get(`/sales/reps/${this.cur()}`, {}, { quiet: true });
    this.saved.set(s); this.r.set({ ...s.rep, phone: s.rep.phone ?? '', notes: s.rep.notes ?? '' });
    await this.loadCustody();
  }
  async save() {
    try {
      const s = this.cur() ? await this.api.put(`/sales/reps/${this.cur()}`, this.r()) : await this.api.post('/sales/reps', this.r());
      await this.cat.load(true);
      if (!this.cur()) { this.rid.set(s.rep.id); this.tabs.retarget(this.tabId(), `/sales/reps/${s.rep.id}`, s.rep.name); }
      await this.reload();
    } catch (e) { this.error.set((e as Error).message); }
  }
  async status() {
    const stop = this.saved().rep.status === 'active';
    const reason = await this.ui.prompt(stop ? 'إيقاف المندوب' : 'إعادة تفعيل', stop ? 'يمنع إسناد تعاملات جديدة؛ العهدة والعمولة تبقيان.' : '', 'السبب', 'تأكيد', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/reps/${this.cur()}/status`, { action: stop ? 'stop' : 'activate', reason }); await this.reload(); } catch { /* shown */ }
  }
  async deposit(transfer: boolean) {
    const amount = await this.ui.prompt(transfer ? 'نقل حيازة' : 'إيداع العهدة', `متبقي العهدة ${this.saved().dashboard.custody_held}. الإيداع ليس قبضًا جديدًا من العميل.`, 'المبلغ', 'متابعة', { required: true });
    if (!amount) return;
    const body: any = { date: today(), branch_id: this.cat.defaultBranch(), rep_id: this.cur(), amount, request_id: requestId() };
    if (transfer) {
      const to = await this.ui.choose('المندوب المستلم', '', this.cat.reps().filter((x) => x.id !== this.cur()).map((x) => ({ id: String(x.id), label: x.name })));
      if (!to) return;
      const reason = await this.ui.prompt('سبب النقل وإقرار التسليم', '', 'السبب', 'نقل', { required: true });
      if (!reason) return;
      Object.assign(body, { to_rep_id: Number(to), reason });
    } else {
      const acc = await this.ui.choose('حساب الإيداع', '', this.cat.payment().map((a) => ({ id: String(a.id), label: `${a.code} ${a.name}` })));
      if (!acc) return;
      body.cash_account_id = Number(acc);
    }
    try { await this.api.post('/sales/custody', body); await this.reload(); } catch { /* shown */ }
  }
  async compute() {
    try { this.preview.set(await this.api.get('/sales/commissions/preview', { rep_id: this.cur() }, { quiet: true })); this.sourcePaging.reset(); this.showSources(); } catch (e) { this.error.set((e as Error).message); }
  }
  async accrue() {
    if (!(await this.ui.confirm('اعتماد استحقاق العمولة', `مدين مصروف العمولة / دائن عمولات مستحقة بمبلغ ${this.preview().total}؛ لا دفع آلي.`, 'اعتماد'))) return;
    try { await this.api.post('/sales/commissions/accrue', { date: today(), branch_id: this.cat.defaultBranch(), rep_id: this.cur(), request_id: requestId() }); this.preview.set(null); await this.reload(); }
    catch (e) { this.error.set((e as Error).message); }
  }
  // a custody deposit or a commission payment: an editable draft, a preview of its entry, then an explicit approval (B08, B09)
  abs(v: unknown): string { const n = Number(v); return isFinite(n) ? Math.abs(n).toFixed(2) : String(v ?? ''); }
  money = signal<{ kind: 'deposit' | 'pay'; date: string; amount: string; account: string; ref: string } | null>(null);
  moneyFp = signal(''); moneyRows = signal<any[]>([]);
  private moneyRequest = requestId();
  openMoney(kind: 'deposit' | 'pay') { this.money.set({ kind, date: today(), amount: '', account: '', ref: '' }); this.moneyFp.set(''); this.moneyRequest = requestId(); }
  setMoney(k: string, val: string) { this.money.update((m) => (m ? { ...m, [k]: val } : m)); }
  moneyKey() { return JSON.stringify(this.money()); }
  async moneyGo(dry: boolean) {
    const m = this.money();
    if (!m) return;
    this.error.set('');
    if (!m.account) { this.error.set('اختر الحساب'); return; }
    const url = m.kind === 'deposit' ? '/sales/custody' : '/sales/commissions/pay';
    const body = { date: m.date, branch_id: this.cat.defaultBranch(), rep_id: this.cur(), amount: m.amount, cash_account_id: Number(m.account), ref: m.ref.trim() || undefined };
    try {
      if (dry) { const r = await this.api.post(`${url}?dry_run=1`, body, { quiet: true }); this.moneyRows.set(r.preview ?? []); this.moneyFp.set(this.moneyKey()); return; }
      await this.api.postOperation(url, { ...body, request_id: this.moneyRequest }, { quiet: true });
      this.ui.toast(m.kind === 'deposit' ? 'اعتُمد إيداع العهدة' : 'اعتُمد سداد العمولة', 'ok'); this.money.set(null); this.moneyFp.set(''); await this.reload();
    } catch (e) { this.error.set((e as Error).message); if (dry) this.moneyFp.set(''); }
  }

}

@Component({
  selector: 'commission-plans',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / عمولات وتسويات المندوبين</div>
    <div class="head"><h1>خطط العمولة والمندوبون</h1><span style="flex:1"></span><button class="btn primary" (click)="tabs.go('/sales/reps/new')"><icon name="plus" />إنشاء بطاقة مندوب</button></div>
    <div class="muted">لا نسبة عمولة افتراضية. الخطة المعتمدة تطبق من سريانها؛ إثبات العمولة ودفعها حدثان منفصلان، والاسترداد بإشعار مؤهل.</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>المندوب</th><th>النوع</th><th>الحالة</th><th>الخطة</th><th class="n">العهدة</th><th class="n">العمولة المتبقية</th></tr></thead>
      <tbody>@for (r of reps(); track r.id) { <tr><td><a class="link" (click)="tabs.go('/sales/reps/' + r.id)">{{ r.code }} — {{ r.name }}</a></td><td>{{ r.kind === 'external' ? 'جهة خارجية' : 'موظف' }}</td>
        <td>{{ r.status === 'active' ? 'نشط' : 'موقوف' }}</td><td>{{ r.plan_code ?? '—' }}</td><td class="n">{{ fmt(r.custody) }}</td><td class="n">{{ fmt(r.commission) }}</td></tr> } @empty { <tr><td colspan="6" class="muted">لا مندوبين.</td></tr> }</tbody></table></div>
    <pager [paging]="repPaging" (changed)="load()" />
    <div class="sub">خطط العمولة</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>الرمز</th><th>الإصدار</th><th>الأساس</th><th class="n">النسبة</th><th>السريان</th><th>الحالة</th><th></th></tr></thead>
      <tbody>@for (p of plans(); track p.id) { <tr><td>{{ p.code }} — {{ p.name }}</td><td>{{ p.version }}</td><td>{{ basis(p.basis) }}</td><td class="n">{{ p.rate ?? '—' }}%</td>
        <td class="ltr">{{ p.valid_from ?? '—' }} → {{ p.valid_to ?? '…' }}</td><td>{{ p.status === 'approved' ? 'معتمد' : p.status === 'draft' ? 'مسودة' : 'موقوف' }}</td>
        <td>@if (p.status === 'draft') { <button class="btn sm" (click)="approve(p)">اعتماد خطة العمولة</button> } @else { <button class="btn sm" (click)="version(p)">إنشاء إصدار جديد لخطة العمولة</button> }</td></tr> }</tbody></table></div>
    <pager [paging]="planPaging" (changed)="load()" />
    <div class="fields"><div class="f"><label>الرمز</label><input class="inp ltr" [value]="np().code" (input)="np.set({ ...np(), code: v($event) })" /></div>
      <div class="f"><label>الاسم</label><input class="inp" [value]="np().name" (input)="np.set({ ...np(), name: v($event) })" /></div>
      <div class="f"><label>الأساس</label><select class="inp" (change)="np.set({ ...np(), basis: v($event) })"><option value="">اختر</option><option value="revenue">صافي إيراد محقق</option><option value="collection">تحصيل مؤهل</option><option value="margin">مجمل الربح</option></select></div>
      <div class="f"><label>النسبة %</label><input class="inp ltr" [value]="np().rate" (input)="np.set({ ...np(), rate: v($event) })" /></div>
      <div class="f"><label>من</label><input class="inp" type="date" [value]="np().valid_from" (change)="np.set({ ...np(), valid_from: v($event) })" /></div>
      <div class="f"><label>استرداد عند الإشعار</label><input type="checkbox" checked (change)="np.set({ ...np(), clawback: $any($event.target).checked })" /></div></div>
    <button class="btn" (click)="create()"><icon name="plus" />إنشاء خطة عمولة</button>
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class CommissionPlans implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  fmt = fmt; reps = signal<any[]>([]); plans = signal<any[]>([]); error = signal('');
  repPaging = new Paging(); planPaging = new Paging();
  np = signal<any>({ code: '', name: '', basis: '', rate: '', valid_from: today(), clawback: true });
  basis(b: string) { return ({ revenue: 'إيراد محقق', collection: 'تحصيل', margin: 'هامش' } as Record<string, string>)[b] ?? '—'; }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  ngOnInit() { void this.load(); }
  async load() {
    try {
      const [r, p] = await Promise.all([this.api.get('/sales/reps', this.repPaging.params(), { quiet: true }), this.api.get('/sales/plans', this.planPaging.params(), { quiet: true })]);
      this.reps.set(this.repPaging.take(r)); this.plans.set(this.planPaging.take(p));
    }
    catch (e) { this.error.set((e as Error).message); }
  }
  async create() { try { await this.api.post('/sales/plans', this.np()); await this.load(); } catch (e) { this.error.set((e as Error).message); } }
  async approve(p: any) { try { await this.api.post(`/sales/plans/${p.id}/approve`); await this.load(); } catch (e) { this.error.set((e as Error).message); } }
  async version(p: any) {
    const reason = await this.ui.prompt('إصدار جديد', 'لا يعدل احتسابًا تاريخيًا.', 'السبب', 'إنشاء', { required: true });
    if (!reason) return;
    try { await this.api.post(`/sales/plans/${p.id}/version`, { reason }); await this.load(); } catch { /* shown */ }
  }
}

@Component({
  selector: 'sales-einvoicing',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المبيعات / متابعة الفوترة الإلكترونية</div>
    <div class="head"><h1>متابعة الفوترة الإلكترونية</h1>
      @if (st(); as s) { <span class="chip" [class.ok]="s.connected" [class.bad]="!s.connected">{{ s.connected ? 'مربوطة مع الهيئة' : 'غير مربوطة' }}</span>
        <span class="chip">{{ envLabel(s.environment) }}</span> }</div>
    @if (st(); as s) {
      @if (s.connected) {
        <div class="banner info">ربط مباشر مع بوابة فاتورة لدى هيئة الزكاة والضريبة والجمارك. الفواتير العادية تُخلّص قبل وصولها للعميل، والمبسطة يُبلّغ عنها؛
          يُرسل كل مستند تلقائيًا خلال دقيقة من اعتماده، ويمكن إرساله يدويًا من هنا. عدّاد الجهاز: {{ s.chain.counter }} — الشهادة سارية حتى {{ (s.summary?.expires ?? '').slice(0, 10) }}.
          @if (s.environment !== 'production') { <b>بيئة {{ envLabel(s.environment) }}: لا يُعتد بالمستندات قانونيًا.</b> }</div>
      } @else {
        <div class="banner warn">المنشأة غير مربوطة بالهيئة بعد؛ الفواتير معتمدة داخليًا فقط ولا تُرسل. يتولى الربط مدير المنصة (عند إنشاء الشركة أو لاحقًا) —
          تواصل معه وزوّده برمز OTP من بوابة فاتورة والعنوان الوطني للمنشأة.</div>
      }
      <div class="hint">بانتظار الإرسال {{ s.counts.waiting }} · مرسلة {{ s.counts.sent }} · مرفوضة {{ s.counts.rejected }}</div>
    }
    <div class="grid-wrap"><table class="grid"><thead><tr><th>العداد</th><th>المستند</th><th>التاريخ</th><th>العميل</th><th>النوع</th><th>الحالة</th><th></th></tr></thead>
      <tbody>@for (r of rows(); track r.id) { <tr><td>{{ r.chain_icv ?? '—' }}</td><td>@if (r.kind === 'invoice') { <a class="link" (click)="tabs.go('/sales/invoices/' + r.document_id)">{{ docLabel(r.kind) }} {{ r.number }}</a> }
          @else if (r.kind === 'credit_note' || r.kind === 'debit_note') { <a class="link" (click)="tabs.go('/sales/notes/' + r.document_id)">{{ docLabel(r.kind) }} {{ r.number }}</a> } @else { {{ docLabel(r.kind) }} {{ r.number }} }
          <div class="ltr muted" style="font-size:11px">{{ r.uuid }}</div></td>
        <td class="ltr">{{ r.date }}</td><td>{{ r.party_name ?? '—' }}</td><td>{{ r.invoice_type === 'simplified' ? 'مبسطة' : 'عادية' }}</td>
        <td><span class="chip" [class.ok]="r.status === 'cleared' || r.status === 'reported'" [class.bad]="r.status === 'rejected'">{{ r.status_label }}</span>
          @for (e of r.errors ?? []; track $index) { <div class="hint bad">{{ e }}</div> } @for (w of r.warnings ?? []; track $index) { <div class="hint">تنبيه: {{ w }}</div> }</td>
        <td><div class="row-actions"><button class="btn sm" (click)="validate(r)">التحقق من البيانات</button>
          @if (st()?.connected && (r.status === 'internal' || r.status === 'unknown')) { <button class="btn sm" [disabled]="sending() === r.id" (click)="submit(r)">{{ r.invoice_type === 'simplified' ? 'إرسال للإبلاغ' : 'طلب تخليص الفاتورة' }}</button> }
          @if (r.signed) { <button class="btn sm" (click)="xml(r)"><icon name="download" />XML</button> }</div>
          @if (checks()[r.id]; as ch) { <div class="hint">@if (ch.valid) { البيانات مكتملة محليًا } @else { @for (e of ch.errors; track e.field) { <span class="chip bad">{{ e.message }}</span> } }</div> }</td></tr>
      } @empty { <tr><td colspan="7" class="muted">لا مستندات ضريبية.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="load()" />
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div><div class="actions"><button class="btn" (click)="load()"><icon name="refresh" />تحديث</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesEinvoicing implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  rows = signal<any[]>([]); checks = signal<Record<number, any>>({}); error = signal('');
  st = signal<any>(null); sending = signal<number | null>(null); paging = new Paging();
  docLabel(k: string) { return label(DOC, k); }
  envLabel(e: string) { return ({ sandbox: 'تجريبية', simulation: 'محاكاة', production: 'إنتاج' } as Record<string, string>)[e] ?? e; }
  ngOnInit() { void this.load(); }
  async load() {
    try {
      const [rows, st] = await Promise.all([this.api.get('/sales/tax-documents', this.paging.params(), { quiet: true }), this.api.get('/einvoice/status', {}, { quiet: true })]);
      this.rows.set(this.paging.take(rows)); this.st.set(st);
    } catch (e) { this.error.set((e as Error).message); }
  }
  async validate(r: any) { try { const x = await this.api.post(`/sales/tax-documents/${r.id}/validate`, {}, { quiet: true }); this.checks.update((c) => ({ ...c, [r.id]: x })); } catch (e) { this.error.set((e as Error).message); } }
  async submit(r: any) {
    this.sending.set(r.id); this.error.set('');
    try { await this.api.post(`/sales/tax-documents/${r.id}/submit`, {}, { quiet: true }); await this.load(); } catch (e) { this.error.set((e as Error).message); } finally { this.sending.set(null); }
  }
  async xml(r: any) { try { await openBinary(this.api, `/sales/tax-documents/${r.id}/xml`, `${r.uuid}.xml`); } catch (e) { this.error.set((e as Error).message); } }
}

@Component({
  selector: 'sales-settings',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الإعدادات / إعدادات المبيعات والائتمان</div>
    <div class="head"><h1>إعدادات المبيعات والائتمان</h1></div>
    @if (data(); as d) {
      <div class="fields">
        <div class="f"><label>سياسة الائتمان</label><select class="inp" [disabled]="!d.can.manage" (change)="set('credit_policy', v($event))"><option value="block" [selected]="s().credit_policy === 'block'">منع عند التجاوز</option>
          <option value="warn" [selected]="s().credit_policy === 'warn'">تنبيه</option></select></div>
        <div class="f"><label>تضمين متبقي الأوامر المعتمدة</label><input type="checkbox" [disabled]="!d.can.manage" [checked]="s().credit_include_orders" (change)="set('credit_include_orders', $any($event.target).checked)" /></div>
        <div class="f"><label>مدة صلاحية العرض (يوم)</label><input class="inp ltr" [readonly]="!d.can.manage" [value]="s().quote_days" (input)="set('quote_days', v($event))" /></div>
        <div class="f"><label>أيام السداد الافتراضية</label><input class="inp ltr" [readonly]="!d.can.manage" [value]="s().payment_days" (input)="set('payment_days', v($event))" /></div>
        <div class="f"><label>السماح بالبيع بالسالب (استثناء مسبب للمدير)</label><input type="checkbox" [disabled]="!d.can.manage" [checked]="s().allow_negative" (change)="set('allow_negative', $any($event.target).checked)" /></div>
        <div class="f"><label>تفعيل خصم الوحدة</label><input type="checkbox" [disabled]="!d.can.manage" [checked]="s().unit_discount" (change)="set('unit_discount', $any($event.target).checked)" /></div>
        <div class="f"><label>فصل منشئ الأمر عن معتمده</label><input type="checkbox" [disabled]="!d.can.manage" [checked]="s().separate_approver" (change)="set('separate_approver', $any($event.target).checked)" /></div>
      </div>
      <div class="sub">أدوار حسابات المبيعات</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الدور</th><th>الحساب المستخدم</th><th>الربط</th><th></th></tr></thead>
        <tbody>@for (r of d.roles; track r.key) { <tr><td>{{ r.name }}</td><td>@if (r.resolved) { <span class="ltr">{{ r.resolved.code }}</span> {{ r.resolved.name }} } @else { <span class="chip bad">غير مربوط</span> }</td>
          <td>{{ r.bound ? 'مربوط من ' + r.bound.from : 'من رمز الدليل' }}</td><td>@if (d.can.manage) { <button class="btn sm" (click)="bind(r)">ربط</button> }</td></tr> }</tbody></table></div>
    }
    @if (error()) { <div class="banner bad">{{ error() }}</div> }
  </div><div class="actions">@if (data()?.can?.manage) { <button class="btn primary" (click)="save()"><icon name="save" />حفظ</button> }<span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesSettings implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  data = signal<any>(null); s = signal<any>({}); error = signal('');
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: any) { this.s.update((x) => ({ ...x, [k]: val })); }
  ngOnInit() { void this.load(); }
  async load() { try { const d = await this.api.get('/sales/settings', {}, { quiet: true }); this.data.set(d); this.s.set(d.settings); } catch (e) { this.error.set((e as Error).message); } }
  async save() { try { const d = await this.api.put('/sales/settings', this.s()); this.data.set(d); this.ui.toast('حُفظت الإعدادات', 'ok'); } catch (e) { this.error.set((e as Error).message); } }
  async bind(r: any) {
    const code = await this.ui.prompt(`ربط «${r.name}»`, 'رمز حساب ترحيل من الدليل؛ يسري من اليوم ولا يعيد توجيه القيود السابقة.', 'رمز الحساب', 'ربط', { required: true });
    if (!code) return;
    try {
      const all = await this.api.get('/accounts', {}, { quiet: true });
      const acc = (Array.isArray(all) ? all : all.rows ?? []).find((a: any) => a.code === code.trim());
      if (!acc) { this.error.set('الرمز غير موجود في الدليل'); return; }
      this.data.set(await this.api.post('/sales/settings/roles', { role_key: r.key, account_id: acc.id, date: today() }));
    } catch (e) { this.error.set((e as Error).message); }
  }
}

export const journalUrlOf = journal;
