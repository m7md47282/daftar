import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Lookups } from '../core/lookups';
import { Auth } from '../core/auth';
import { money } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { partyStatementUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { BUYER_ID_SCHEMES, buyerIdHint, isBuyerScheme } from '../core/id-schemes';

// العملاء / الموردين
@Component({
  imports: [Icon, Pager],
  selector: 'parties-form',
  styles: [`.layout { display: grid; grid-template-columns: 1fr 380px; gap: 16px; } .fields { grid-template-columns: 1fr; max-width: 560px; }
    @media (max-width: 1000px) { .layout { grid-template-columns: 1fr; } }`],
  template: `
  <div class="win">
    <div class="win-body">
      <div class="layout">
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="fields">
            <div class="f"><label>رقم الطرف</label><input class="inp req num" readonly [value]="cur()?.id ?? 'تلقائي'" style="max-width:180px" /></div>
            <div class="f"><label>الاسم</label><input class="inp req" [value]="f().name" (input)="f().name = $any($event.target).value" /></div>
            <div class="f"><label>التصنيف</label>
              <select class="inp" [value]="f().scope" (change)="f().scope = $any($event.target).value" style="max-width:220px">
                <option value="local">محلي</option><option value="foreign">خارجي</option>
              </select>
            </div>
            <div class="f"><label></label><div class="muted">يحدد حساب الذمم للمستندات الجديدة ({{ kind() === 'customer' ? 'العملاء المحليون أو الخارجيون' : 'الموردون المحليون أو الخارجيون' }})، ولا علاقة له بالعملة. لا يتغير لطرف له رصيد قائم، ولا يعيد كتابة مستند سابق.</div></div>
            <div class="f"><label>الجوال</label><input class="inp num" [value]="f().phone" (input)="f().phone = $any($event.target).value" /></div>
            <div class="f"><label>البريد الإلكتروني</label><input class="inp num" [value]="f().email" (input)="f().email = $any($event.target).value" /></div>
            <div class="f"><label>الرقم الضريبي</label><input class="inp num" [value]="f().vat_number" (input)="f().vat_number = $any($event.target).value" placeholder="15 رقماً يبدأ وينتهي بـ 3" /></div>
            <div class="f"><label>العنوان</label><input class="inp" [value]="f().address" (input)="f().address = $any($event.target).value" /></div>
            @if (auth.isOwner() && !cur()) {
              <div class="f"><label>الفرع</label>
                <select class="inp" (change)="f().branch_id = +$any($event.target).value || null">
                  <option value="">مشترك بين جميع الفروع</option>
                  @for (b of lk.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
                </select>
              </div>
            }
            @if (kind() === 'customer') {
              <div class="f"><label>الاسم القانوني للفوترة</label><input class="inp" [value]="f().billing.legalName" (input)="f().billing.legalName = $any($event.target).value" /></div>
              <div class="f"><label>نوع الكيان</label>
                <select class="inp" [value]="f().billing.entityType" (change)="f().billing.entityType = $any($event.target).value">
                  <option value="">—</option><option value="individual">فرد</option><option value="establishment">مؤسسة</option><option value="company">شركة</option><option value="government">جهة حكومية</option>
                </select>
              </div>
              <div class="f"><label>صفة التعامل</label>
                <select class="inp" [value]="f().billing.dealing" (change)="f().billing.dealing = $any($event.target).value">
                  <option value="">—</option><option value="business">أعمال</option><option value="consumer">مستهلك</option>
                </select>
              </div>
              <div class="f"><label>دولة العنوان</label><input class="inp" [value]="f().billing.country" (input)="f().billing.country = $any($event.target).value" placeholder="SA" /></div>
              <div class="f"><label>حالة التسجيل</label>
                <select class="inp" [value]="f().billing.vatStatus" (change)="f().billing.vatStatus = $any($event.target).value">
                  <option value="">—</option><option value="registered">مسجل</option><option value="unregistered">غير مسجل</option><option value="unknown">غير معروف</option>
                </select>
              </div>
              <div class="f"><label>المدينة</label><input class="inp" [value]="f().billing.city" (input)="f().billing.city = $any($event.target).value" /></div>
              <div class="f"><label>الحي</label><input class="inp" [value]="f().billing.district" (input)="f().billing.district = $any($event.target).value" /></div>
              <div class="f"><label>الشارع</label><input class="inp" [value]="f().billing.street" (input)="f().billing.street = $any($event.target).value" /></div>
              <div class="f"><label>رقم المبنى</label><input class="inp num" [value]="f().billing.buildingNumber" (input)="f().billing.buildingNumber = $any($event.target).value" /></div>
              <div class="f"><label>الرمز البريدي</label><input class="inp num" [value]="f().billing.postalCode" (input)="f().billing.postalCode = $any($event.target).value" /></div>
              <div class="f"><label>نوع المعرّف البديل</label><select class="inp" (change)="f().billing.identifierType = $any($event.target).value"><option value="">اختر نوع المعرّف</option>
                @if (f().billing.identifierType && !isScheme(f().billing.identifierType)) { <option value="" selected>غير صالح: {{ f().billing.identifierType }} — اختر نوعًا</option> }
                @for (o of idSchemes; track o[0]) { <option [value]="o[0]" [selected]="f().billing.identifierType === o[0]">{{ o[1] }}</option> }</select></div>
              <div class="f"><label>رقم المعرّف البديل</label><div class="stack"><input class="inp num" [value]="f().billing.identifierNumber" (input)="f().billing.identifierNumber = $any($event.target).value" />
                @if (idHint(f().billing.identifierType, f().billing.identifierNumber); as h) { <span class="err">{{ h }}</span> }</div></div>
              <div class="f"><label></label><label><input type="checkbox" [checked]="f().stopped" (change)="f().stopped = $any($event.target).checked" /> موقوف عن التعامل الجديد</label></div>
            }
            @if (cur()) {
              <div class="f"><label>الرصيد</label><input class="inp req num" readonly [value]="m(+cur().balance)" style="max-width:180px" /></div>
              <div class="f"><label></label><div><button class="btn sm" (click)="statement()"><icon name="scroll" />كشف حساب</button></div></div>
            }
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px">
          <input class="inp" placeholder="بحث بالاسم أو الجوال" (input)="search($any($event.target).value)" />
          <div class="grid-wrap" style="max-height:62vh">
            <table class="grid">
              <thead><tr><th>#</th><th>الاسم</th><th class="n">الرصيد</th></tr></thead>
              <tbody>
                @for (p of list(); track p.id) {
                  <tr class="click" [class.sel]="p.id === cur()?.id" (click)="open(p)"><td class="num">{{ p.id }}</td><td>{{ p.name }} @if (p.scope === 'foreign') { <span class="chip">خارجي</span> }</td><td class="n">{{ m(+p.balance) }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <pager [paging]="paging" (changed)="load()" />
        </div>
      </div>
    </div>
    <div class="actions">
      <button class="btn" (click)="reset()"><icon name="plus" />إضافة <span class="k">F2</span></button>
      <button class="btn primary" (click)="save()"><icon name="save" />حفظ <span class="k">F3</span></button>
      <span class="spacer"></span>
      <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button>
    </div>
  </div>`,
})
export class PartiesForm implements OnInit {
  idSchemes = BUYER_ID_SCHEMES; isScheme = isBuyerScheme; idHint = buyerIdHint;
  kind = input.required<'customer' | 'supplier'>();
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); lk = inject(Lookups); auth = inject(Auth); tabs = inject(Tabs);
  m = money;
  list = signal<any[]>([]); cur = signal<any>(null);
  f = signal<any>({ billing: this.blankBilling() });
  private t: any; private q = '';
  async ngOnInit() {
    this.tabs.register(this.tabId(), { F2: () => this.reset(), F3: () => this.save() });
    await this.lk.ensure();
    this.reset(); await this.load();
  }
  paging = new Paging();
  async load() { this.list.set(this.paging.take(await this.api.get('/parties', { kind: this.kind(), q: this.q, ...this.paging.params() }))); }
  search(q: string) { this.q = q; clearTimeout(this.t); this.t = setTimeout(() => { this.paging.reset(); void this.load(); }, 200); }
  private blankBilling() { return { legalName: '', entityType: '', dealing: '', country: '', vatStatus: '', city: '', district: '', street: '', buildingNumber: '', postalCode: '', identifierType: '', identifierNumber: '', taxNumber: '' }; }
  reset() { this.cur.set(null); this.f.set({ scope: 'local', name: '', phone: '', email: '', vat_number: '', address: '', branch_id: null, stopped: false, billing: this.blankBilling() }); }
  open(p: any) {
    this.cur.set(p);
    this.f.set({ scope: p.scope ?? 'local', name: p.name, phone: p.phone ?? '', email: p.email ?? '', vat_number: p.vat_number ?? '', address: p.address ?? '', branch_id: p.branch_id ?? null, stopped: !!p.stopped,
      billing: { ...this.blankBilling(), ...(p.billing ?? {}) } });
  }
  async save() {
    if (!this.f().name?.trim()) { this.ui.toast('أدخل الاسم', 'bad'); return; }
    const billing = { ...this.f().billing, taxNumber: this.f().vat_number || this.f().billing.taxNumber || '' };
    const body = { kind: this.kind(), scope: this.f().scope, name: this.f().name, phone: this.f().phone || undefined, email: this.f().email || undefined, vat_number: this.f().vat_number || undefined,
      address: this.f().address || undefined, branch_id: this.f().branch_id ?? undefined, stopped: !!this.f().stopped, billing };
    const p = this.cur() ? await this.api.patch(`/parties/${this.cur().id}`, body) : await this.api.post('/parties', body);
    this.ui.toast('تم الحفظ', 'ok');
    await this.load();
    this.open(this.list().find((x) => x.id === p.id) ?? p);
  }
  statement() {
    const p = this.cur();
    this.tabs.go(partyStatementUrl(this.kind(), p.id, p.name));
  }
}
