import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { journalUrl } from '../core/urls';
import { requestId } from '../core/request-id';
import { PAGE_STYLES, PurchasingCatalog, Sliced, fmt } from './common';

const SIDE: Record<string, string> = { supplier: 'ذمة مورد', supplier_credit: 'رصيد مدين لمورد', grni: 'استلام غير مفوتر', customer: 'ذمة عميل' };

// Foreign-currency revaluation (/accounting/fx-revaluation, spec 2026-10-21 A02): every open supplier, GRNI and customer
// balance in one currency is restated at a closing rate. Preview lists each balance before and after and the entry;
// the difference goes to exchange gain or loss. Documents keep their own rate; a later settlement starts from the new value.
@Component({
  selector: 'fx-revaluation',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المحاسبة / إعادة تقييم الأرصدة بالعملات الأجنبية</div>
    <div class="head"><h1>إعادة تقييم الأرصدة بالعملات الأجنبية</h1></div>
    <div class="muted">تعيد تقييم الذمم المفتوحة للموردين والعملاء والاستلام غير المفوتر بعملة واحدة بسعر الإقفال. الفرق إلى أرباح أو خسائر فروق العملة، ولا يتغير مستند مرحّل.</div>
    @if (done(); as d) {
      <div class="banner ok"><icon name="check" />
        @if (d.unchanged) { لا فرق على الأرصدة بهذا السعر؛ لم يُرحّل قيد. }
        @else { رُحّلت إعادة التقييم {{ d.number }} @if (d.entry_number) { — القيد <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> } }
        <button class="btn sm primary" (click)="reset()"><icon name="plus" />تقييم جديد</button></div>
    }
    <div class="fields">
      <div class="f"><label for="fx-cur">العملة</label><select id="fx-cur" class="inp" (change)="pick(v($event))"><option value="">اختر العملة</option>
        @for (c of currencies(); track c.code) { <option [value]="c.code" [selected]="c.code === f().currency">{{ c.code }} — {{ c.name_ar }}{{ c.balances ? ' (' + c.balances + ' رصيد مفتوح)' : '' }}</option> }</select></div>
      <div class="f"><label for="fx-date">تاريخ التقييم</label><input id="fx-date" class="inp" type="date" [value]="f().date" (change)="set('date', v($event)); suggest()" /></div>
      <div class="f"><label for="fx-rate">سعر الإقفال (ريال لكل وحدة)</label><input id="fx-rate" class="inp ltr" [value]="f().rate" (input)="set('rate', v($event))" />
        @if (hint()) { <span class="muted">{{ hint() }}</span> }</div>
      <div class="f"><label for="fx-branch">الفرع</label><select id="fx-branch" class="inp" (change)="set('branch_id', +v($event))">
        @for (b of cat.lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === f().branch_id">{{ b.name }}</option> }</select></div>
    </div>
    @if (rows(); as rs) {
      <div class="sub" style="font-weight:600">الأرصدة المفتوحة بعملة {{ f().currency }}</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>النوع</th><th>الطرف</th><th>المستند</th><th class="n">المبلغ بالعملة</th><th class="n">القيمة الدفترية</th><th class="n">بعد التقييم</th><th class="n">الفرق</th></tr></thead>
        <tbody>@for (r of bal.rows(); track $index) { <tr><td>{{ side(r.side) }}</td><td>{{ r.party ?? '—' }}</td><td class="ltr">{{ r.reference ?? '—' }}</td>
          <td class="n">{{ fmt(r.original) }}</td><td class="n">{{ fmt(r.before) }}</td><td class="n">{{ fmt(r.after) }}</td><td class="n">{{ fmt(r.diff) }}</td></tr>
        } @empty { <tr><td colspan="7" class="muted">لا أرصدة مفتوحة بهذه العملة.</td></tr> }</tbody></table></div>
      <pager [paging]="bal.paging" (changed)="bal.show()" />
    }
    @if (preview(); as p) {
      @if (p.length) {
        <div class="sub" style="font-weight:600">القيد</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th>الطرف</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
          <tbody>@for (r of p; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td>{{ r.party ?? '' }}</td>
            <td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
      } @else { <div class="muted">لا فرق بهذا السعر؛ لا قيد.</div> }
    }
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
    <div class="sub" style="font-weight:600">إعادات التقييم المرحّلة</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>التاريخ</th><th>العملة</th><th>القيد</th></tr></thead>
      <tbody>@for (d of list(); track d.id) { <tr><td>{{ d.number }}</td><td class="ltr">{{ d.date }}</td><td class="ltr">{{ d.currency }}</td>
        <td>@if (d.entry_number) { <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> }</td></tr>
      } @empty { <tr><td colspan="4" class="muted">لا إعادات تقييم بعد.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="load()" />
  </div>
  <div class="actions">
    @if (!done()) {
      <button class="btn" [disabled]="busy() || !f().currency" (click)="run(true)"><icon name="eye" />معاينة الأرصدة والقيد</button>
      <button class="btn primary" [disabled]="busy() || !preview()" (click)="run(false)"><icon name="check" />ترحيل إعادة التقييم</button>
    }
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class FxRevaluation implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; journal = journalUrl;
  f = signal<any>({});
  currencies = signal<any[]>([]); list = signal<any[]>([]); paging = new Paging(); bal = new Sliced();
  rows = signal<any[] | null>(null); preview = signal<any[] | null>(null);
  done = signal<any>(null); error = signal(''); busy = signal(false); hint = signal('');
  private request = requestId();

  async ngOnInit() {
    await this.cat.load();
    // defined currencies, plus any currency that holds an open balance (a document may carry one not set up in settings)
    const held: any[] = await this.api.get('/purchasing/revaluations/currencies', {}, { quiet: true }).catch(() => []);
    const defined = this.cat.currencies().filter((c) => c.code !== 'SAR').map((c) => ({ ...c, balances: held.find((h) => h.currency === c.code)?.balances ?? 0 }));
    this.currencies.set([...defined, ...held.filter((h) => !defined.some((c) => c.code === h.currency)).map((h) => ({ code: h.currency, name_ar: 'غير معرفة في الإعدادات', balances: h.balances, undefined: true }))]);
    this.reset(); await this.load();
  }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  side(s: string) { return SIDE[s] ?? s; }
  set(k: string, val: unknown) { this.f.update((x: any) => ({ ...x, [k]: val })); this.preview.set(null); this.rows.set(null); }
  reset() {
    this.request = requestId(); this.done.set(null); this.preview.set(null); this.rows.set(null); this.error.set(''); this.hint.set('');
    this.f.set({ currency: '', date: today(), rate: '', branch_id: this.cat.lk.branches()[0]?.id ?? null });
  }
  async pick(code: string) { this.set('currency', code); await this.suggest(); }
  // the rate on file for the date is only a starting point; the closing rate is the user's to confirm
  async suggest() {
    const { currency, date } = this.f();
    this.hint.set('');
    if (!currency || this.currencies().find((c) => c.code === currency)?.undefined) return;
    const r = await this.api.get(`/currencies/${currency}/suggest`, { date }, { quiet: true }).catch(() => null);
    if (r?.rate) {
      this.f.update((x: any) => ({ ...x, rate: String(Number(r.rate)) }));
      this.hint.set(r.exact ? 'سعر مسجل لهذا التاريخ' : `آخر سعر مسجل في ${r.effective_date}`);
    }
  }
  async load() {
    this.list.set(this.paging.take(await this.api.get('/purchasing/docs', { kind: 'revalue', ...this.paging.params() }, { quiet: true }).catch(() => [])));
  }
  async run(dry: boolean) {
    this.busy.set(true); this.error.set('');
    try {
      const body = { ...this.f(), request_id: dry ? undefined : this.request };
      const out = dry ? await this.api.post('/purchasing/revaluations?dry_run=1', body, { quiet: true }) : await this.api.postOperation('/purchasing/revaluations', body, { quiet: true });
      if (dry) { this.bal.set(out.rows); this.rows.set(out.rows ?? []); this.preview.set(out.preview ?? []); }
      else {
        this.done.set(out);
        if (!out.unchanged) this.ui.toast(`رُحّلت إعادة التقييم ${out.number}`, 'ok');
        await this.load();
      }
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
}
