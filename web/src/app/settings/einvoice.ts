import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';

const ENV: Record<string, string> = { sandbox: 'تجريبية', simulation: 'محاكاة', production: 'الإنتاج' };
type Form = { otp: string; unit_name: string; types: string; id_number: string;
  street: string; building: string; district: string; city: string; postal_code: string; additional_street: string };

// The company's manager links the company's own Fatoora account: a one-time code from fatoora.zatca.gov.sa,
// then the system gets the device certificate in the company's name. The platform admin can do the same for support.
@Component({
  selector: 'einvoice-settings', imports: [Icon, DatePipe],
  styles: [`
    .wrap { max-width: 860px; display: grid; gap: 16px; }
    .steps { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
    .steps li { display: flex; gap: 10px; align-items: flex-start; }
    .steps b.n { flex: none; width: 24px; height: 24px; border-radius: 50%; background: var(--ink); color: #fff; display: grid; place-items: center; font-size: 12px; }
    .fields { grid-template-columns: 1fr 1fr; } @media (max-width: 900px) { .fields { grid-template-columns: 1fr; } }
    .otp { font-family: var(--mono, monospace); font-size: 22px; letter-spacing: 8px; text-align: center; max-width: 220px; }
    .state { display: flex; gap: 12px; align-items: center; padding: 14px 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface, #fff); }
    .state .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--bad, #c0392b); flex: none; }
    .state.ok .dot { background: var(--ok); }
    .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px 16px; font-size: 13px; }
    .facts span { color: var(--muted); display: block; font-size: 12px; }
    .before { border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; background: var(--surface, #fff); }
    .before ul, .help ul { margin: 8px 0 0; padding-inline-start: 20px; display: grid; gap: 6px; line-height: 1.7; }
    .steps li > div { line-height: 1.8; }
    .help { border: 1px solid var(--line); border-radius: 10px; padding: 10px 16px; }
    .help summary { cursor: pointer; font-weight: 600; }
  `],
  template: `
  <div class="win"><div class="win-body"><div class="wrap">
    @if (st(); as z) {
      <div class="state" [class.ok]="z.connected">
        <span class="dot"></span>
        @if (z.connected) {
          <div><b>المنشأة مربوطة بهيئة الزكاة والضريبة والجمارك</b> — بيئة {{ env(z.environment) }}<br>
            <span class="muted">فواتيرك تُوقَّع بشهادة منشأتك وتُرسل للهيئة تلقائيًا، ورمز QR فيها مرتبط بحسابك في بوابة فاتورة.</span></div>
        } @else {
          <div><b>المنشأة غير مربوطة بالهيئة</b><br><span class="muted">لن تُرسل فواتيرك للهيئة حتى تربط حساب منشأتك في بوابة فاتورة.</span></div>
        }
      </div>
      @if (z.connected) {
        <div class="facts">
          <div><span>مربوطة منذ</span>{{ z.connected_at | date: 'yyyy-MM-dd' }}</div>
          <div><span>الشهادة سارية حتى</span>{{ (z.summary?.expires ?? '').slice(0, 10) }}</div>
          <div><span>مرسلة للهيئة</span>{{ z.counts.sent }}</div>
          <div><span>بانتظار الإرسال</span>{{ z.counts.waiting }}</div>
          <div><span>مرفوضة</span>{{ z.counts.rejected }}</div>
        </div>
        @if (expiresSoon()) { <div class="banner warn">تنتهي شهادة الربط قريبًا. خذ رمزًا جديدًا من بوابة فاتورة وجدّد الربط بالأسفل؛ يستمر ترقيم فواتيرك كما هو.</div> }
      }

      @if (!z.company.vat_number) {
        <div class="banner warn">أدخل الرقم الضريبي للمنشأة أولًا من <a href="/settings/company" (click)="$event.preventDefault(); tabs.go('/settings/company')">الإعدادات العامة وبيانات المنشأة</a>.</div>
      }

      <h3 style="margin:0">{{ z.connected ? 'تجديد الربط' : 'كيف تربط منشأتك بالهيئة' }}</h3>
      <p class="muted" style="margin:0">الربط يعني أن ترينازا يصبح «جهاز الفوترة» المسجّل لمنشأتك في حسابك لدى الهيئة. لا ننشئ لك حسابًا ولا نحتاج كلمة مرورك؛
        كل ما نحتاجه رمز تحقق واحد تأخذه من حسابك. يستغرق الأمر دقيقتين.</p>

      <div class="before">
        <b>قبل أن تبدأ، جهّز:</b>
        <ul>
          <li>بيانات دخولك لبوابة فاتورة (حساب المنشأة نفسه لدى هيئة الزكاة والضريبة والجمارك).</li>
          <li>الرقم الضريبي للمنشأة: <b class="num">{{ z.company.vat_number || 'غير مسجّل بعد' }}</b> — يجب أن يطابق حسابك في البوابة.</li>
          <li>العنوان الوطني للمنشأة (من سُبل أو أبشر): الشارع، رقم المبنى، الحي، المدينة، الرمز البريدي.</li>
        </ul>
      </div>

      <ol class="steps">
        <li><b class="n">1</b><div><b>افتح بوابة فاتورة وسجّل الدخول</b><br>
          <span class="muted">ادخل بحساب المنشأة الذي يحمل نفس الرقم الضريبي أعلاه.</span><br>
          <a class="btn sm" style="margin-top:6px" href="https://fatoora.zatca.gov.sa/" target="_blank" rel="noopener"><icon name="link" />فتح بوابة فاتورة (fatoora.zatca.gov.sa)</a></div></li>
        <li><b class="n">2</b><div><b>اطلب رمز تحقق لجهاز جديد</b><br>
          <span class="muted">من القائمة اختر «تسجيل وحدة حل / جهاز جديد» (Onboard New Solution Unit/Device)، ثم «إنشاء رمز OTP» (Generate OTP Code).
            اختر عدد الرموز <b>1</b> ثم أكّد.</span></div></li>
        <li><b class="n">3</b><div><b>انسخ الرمز المكوّن من 6 أرقام</b><br>
          <span class="muted">الرمز صالح <b>ساعة واحدة فقط</b> ويُستخدم مرة واحدة. أكمل الخطوة التالية مباشرة.</span></div></li>
        <li><b class="n">4</b><div><b>ألصق الرمز في الخانة أدناه وراجع العنوان</b><br>
          <span class="muted">املأ العنوان الوطني كما هو مسجّل لدى الجهات الرسمية، ثم اضغط «{{ z.connected ? 'تجديد الربط' : 'اربط الآن' }}».</span></div></li>
        <li><b class="n">5</b><div><b>انتظر ثوانٍ حتى تظهر «المنشأة مربوطة»</b><br>
          <span class="muted">يرسل النظام نماذج اختبار للهيئة ثم يستلم شهادة منشأتك. بعدها تُرسل كل فاتورة تصدرها للهيئة تلقائيًا ويظهر عليها رمز QR مرتبط بحسابك.
            ستجد ترينازا ضمن الأجهزة المسجّلة في حسابك ببوابة فاتورة.</span></div></li>
      </ol>

      <details class="help">
        <summary>واجهتك مشكلة؟</summary>
        <ul>
          <li><b>«رفضت الهيئة طلب الشهادة»</b>: الرمز انتهى أو استُخدم من قبل أو كُتب خطأ. خذ رمزًا جديدًا من البوابة وأعد المحاولة.</li>
          <li><b>الرقم الضريبي غير صحيح</b>: يجب أن يكون 15 رقمًا يبدأ وينتهي بـ 3، ومطابقًا لحسابك في البوابة. عدّله من الإعدادات العامة وبيانات المنشأة.</li>
          <li><b>لا أجد خيار «تسجيل جهاز جديد»</b>: تأكد أنك دخلت بحساب المنشأة نفسها وأن لديك صلاحية مدير الحساب في البوابة.</li>
          <li><b>تجديد الشهادة</b>: قبل انتهائها خذ رمزًا جديدًا بنفس الخطوات واضغط «تجديد الربط»؛ يستمر ترقيم فواتيرك كما هو.</li>
          <li>ما زالت المشكلة قائمة؟ تواصل مع دعم ترينازا ونربطها لك من جهتنا.</li>
        </ul>
      </details>

      <div class="fields">
        <div class="f wide"><label>رمز التحقق من بوابة فاتورة</label>
          <input class="inp otp num" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="••••••" [value]="f.otp" (input)="f.otp = $any($event.target).value.replace(/\\D/g, '')" /></div>
        <div class="f"><label>رقم السجل التجاري</label><input class="inp num" [value]="f.id_number" (input)="f.id_number = $any($event.target).value" /></div>
        <div class="f"><label>اسم الفرع / وحدة الإصدار</label><input class="inp" [value]="f.unit_name" (input)="f.unit_name = $any($event.target).value" /></div>
        <div class="f"><label>الشارع</label><input class="inp" [value]="f.street" (input)="f.street = $any($event.target).value" /></div>
        <div class="f"><label>رقم المبنى (4 أرقام)</label><input class="inp num" maxlength="4" [value]="f.building" (input)="f.building = $any($event.target).value" /></div>
        <div class="f"><label>الحي</label><input class="inp" [value]="f.district" (input)="f.district = $any($event.target).value" /></div>
        <div class="f"><label>المدينة</label><input class="inp" [value]="f.city" (input)="f.city = $any($event.target).value" /></div>
        <div class="f"><label>الرمز البريدي (5 أرقام)</label><input class="inp num" maxlength="5" [value]="f.postal_code" (input)="f.postal_code = $any($event.target).value" /></div>
        <div class="f"><label>أنواع الفواتير</label>
          <select class="inp" (change)="f.types = $any($event.target).value">
            <option value="both" [selected]="f.types === 'both'">الضريبية والمبسطة</option>
            <option value="standard" [selected]="f.types === 'standard'">الضريبية فقط (للمنشآت)</option>
            <option value="simplified" [selected]="f.types === 'simplified'">المبسطة فقط (للأفراد)</option>
          </select></div>
      </div>
      @if (err()) { <div class="banner bad">{{ err() }}</div> }
    } @else { <div class="muted">جارٍ التحميل…</div> }
  </div></div>
  <div class="actions">
    <button class="btn primary" [disabled]="busy() || !st()?.company?.vat_number" (click)="connect()"><icon name="link" />{{ busy() ? 'جارٍ الربط مع الهيئة…' : (st()?.connected ? 'تجديد الربط' : 'اربط الآن') }}</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button></div></div>`,
})
export class EinvoiceSettings implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs);
  st = signal<any>(null); busy = signal(false); err = signal('');
  f: Form = { otp: '', unit_name: '', types: 'both', id_number: '', street: '', building: '', district: '', city: '', postal_code: '', additional_street: '' };
  expiresSoon = computed(() => {
    const e = this.st()?.summary?.expires;
    return !!e && new Date(e).getTime() - Date.now() < 30 * 864e5;
  });
  env(e: string) { return ENV[e] ?? e; }

  async ngOnInit() { await this.load(); }
  async load() {
    const z = await this.api.get('/einvoice/status');
    this.st.set(z);
    const s = z.seller, a = s?.address ?? {};
    Object.assign(this.f, {
      unit_name: s?.unit_name ?? z.company.name ?? '', types: s?.types ?? 'both', id_number: s?.id_number ?? z.company.cr_number ?? '',
      street: a.street ?? '', building: a.building ?? '', district: a.district ?? '', city: a.city ?? '', postal_code: a.postal_code ?? '',
      additional_street: a.additional_street ?? '',
    });
  }
  async connect() {
    this.err.set('');
    if (!/^\d{6}$/.test(this.f.otp)) { this.err.set('أدخل رمز التحقق المكوّن من 6 أرقام من بوابة فاتورة'); return; }
    const f = this.f;
    this.busy.set(true);
    try {
      const z = await this.api.post('/einvoice/connect', {
        otp: f.otp, unit_name: f.unit_name, types: f.types, id_number: f.id_number,
        address: { street: f.street, building: f.building, district: f.district, city: f.city, postal_code: f.postal_code, additional_street: f.additional_street || null },
      }, { quiet: true });
      this.st.set(z); this.f.otp = '';
      this.ui.toast('تم ربط المنشأة بالهيئة', 'ok');
    } catch (e) { this.err.set((e as Error).message); } finally { this.busy.set(false); }
  }
}
