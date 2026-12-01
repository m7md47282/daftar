import { Component, effect, inject, signal } from '@angular/core';
import { Ui } from '../app/core/ui';
import { Icon } from '../app/core/icon';
import { Auth } from '../app/core/auth';
import { MobileSession } from './session';
import { MobileChat } from './chat';
import { AiAvatar } from '../app/ai/avatar';
import { LINKS, barsFor, haptic, hideKeyboard, newerVersion, openLink, startUp, store, type Update } from './native';

// The phone app's root: sign in, choose the company (only when the person has more than one), then the chat.
@Component({
  selector: 'm-root',
  imports: [Icon, MobileChat, AiAvatar],
  styles: [`
    /* the whole app sits above the iPhone keyboard: --kb is its height while it is up (native.ts) */
    :host { display: block; height: calc(100% - var(--kb, 0px)); overflow: hidden; transition: height .25s cubic-bezier(.2,.8,.2,1); }
    /* the welcome: the agent greets you in chat bubbles on the brand black, the sign-in card rises below */
    .gate { height: 100%; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; background: #0c0c0c; color: #fff; position: relative; }
    .gate::before { content: ''; position: absolute; inset: -20% 0 auto; height: 70%; background: radial-gradient(closest-side, rgba(7,224,95,.22), transparent 70%); pointer-events: none; }
    .brandbar { position: relative; display: flex; align-items: center; justify-content: space-between; padding: calc(14px + var(--sat)) 22px 0; }
    .brandbar img { width: 30px; height: 30px; }
    .brandbar span { color: #9a9a9a; font-size: 12.5px; }
    .hello { position: relative; flex: 1; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 10px; padding: 12px 22px 26px; min-height: 300px; }
    /* the agent, big in the middle */
    .face { width: 148px; height: 148px; border-radius: 50%; background: #fff; display: grid; place-items: center; box-shadow: 0 0 0 10px rgba(7,224,95,.16), 0 0 70px rgba(7,224,95,.4); margin-bottom: 18px; }
    /* the agent's words sit on the left, like a chat */
    .say { align-self: flex-end; max-width: 82%; text-align: start; background: #1d1f1e; color: #f2f2f2; border-radius: 16px; border-start-end-radius: 4px; padding: 10px 14px; font-size: 15.5px; line-height: 1.55; opacity: 0; transform: translateY(6px); animation: pop .35s ease forwards; }
    .say b { color: var(--brand); font-weight: 600; }
    .say:nth-of-type(2) { animation-delay: .45s; } .say:nth-of-type(3) { animation-delay: .9s; }
    @keyframes pop { to { opacity: 1; transform: none; } }
    .card { position: relative; background: var(--surface); color: var(--ink); border-radius: 28px 28px 0 0; padding: 26px 22px calc(18px + var(--sab)); display: flex; flex-direction: column; gap: 14px; }
    .card h2 { margin: 0 0 2px; font: 700 21px/1.3 var(--display, inherit); }
    .card p.sub { margin: 0 0 4px; color: var(--ink-3); font-size: 13.5px; }
    .fld { position: relative; display: block; }
    .fld .icon { position: absolute; right: 16px; top: 17px; color: var(--ink-3); font-size: 19px; pointer-events: none; }
    .fld input { width: 100%; box-sizing: border-box; height: 56px; border-radius: 16px; border: 1.5px solid var(--line-soft); background: var(--surface-2); padding: 0 48px; font-size: 16px; color: var(--ink); font-family: inherit; outline: none; transition: border-color .15s, background .15s; text-align: right; }
    .fld input::placeholder { color: #a3a3a3; }
    .fld input:focus { border-color: var(--ink); background: var(--surface); }
    .fld:focus-within .icon { color: var(--ink); }
    .eye { position: absolute; left: 6px; top: 6px; width: 44px; height: 44px; border: 0; background: none; color: var(--ink-3); display: grid; place-items: center; font-size: 19px; }
    .go { height: 56px; border: 0; border-radius: 28px; background: var(--ink); color: #fff; font-size: 16.5px; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 10px; font-family: inherit; margin-top: 4px; transition: transform .12s, opacity .15s; }
    .go:active { transform: scale(.98); }
    .go:disabled { opacity: .35; }
    .go .icon { color: var(--brand); }
    .err { color: var(--danger); background: var(--danger-soft); border-radius: 12px; padding: 10px 12px; font-size: 14px; }
    .fine { color: var(--ink-3); font-size: 12.5px; line-height: 1.7; text-align: center; margin: 4px 0 0; }
    .spin { width: 20px; height: 20px; border: 2px solid rgba(255,255,255,.35); border-top-color: #fff; border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .pick { padding: 0; display: flex; flex-direction: column; gap: 10px; }
    @media (prefers-reduced-motion: reduce) { .say { animation: none; opacity: 1; transform: none; } }
    .co { display: flex; align-items: center; gap: 14px; padding: 14px; border: 1px solid var(--line-soft); border-radius: 16px; background: var(--surface-2); text-align: start; font-family: inherit; color: var(--ink); width: 100%; }
    .co:active { border-color: var(--brand); background: var(--brand-soft); }
    .co .ic { width: 44px; height: 44px; border-radius: 12px; background: var(--ink); color: var(--brand); display: grid; place-items: center; font-size: 20px; flex: none; }
    .co b { display: block; font-size: 15.5px; } .co small { color: var(--ink-3); font-size: 12.5px; }
    .co span { flex: 1; min-width: 0; }
    .link { border: 0; background: none; color: var(--ink-2); font-size: 14px; padding: 12px; font-family: inherit; }
    .splash { height: 100%; display: grid; place-items: center; background: var(--ink); }
    .splash img { width: 72px; height: 72px; animation: breathe 1.6s ease-in-out infinite; }
    @keyframes breathe { 50% { opacity: .55; transform: scale(.94); } }
    .blocked { min-height: 100%; box-sizing: border-box; background: var(--surface); padding: calc(40px + var(--sat)) 24px 32px; text-align: center; display: flex; flex-direction: column; gap: 12px; align-items: center; }
    .blocked p { color: var(--ink-2); line-height: 1.8; margin: 0; }

    .toasts { position: fixed; inset-inline: 12px; top: calc(10px + var(--sat)); z-index: 100; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
    .toast { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: 14px; background: var(--ink); color: #fff; font-size: 14px; box-shadow: 0 10px 30px rgba(0,0,0,.2); animation: drop .2s ease; }
    .toast.ok .icon { color: var(--brand); } .toast.bad { background: var(--danger); }
    @keyframes drop { from { transform: translateY(-10px); opacity: 0; } }
    .modal { position: fixed; inset: 0; z-index: 90; background: rgba(12,12,12,.45); display: flex; align-items: flex-end; }
    .panel { width: 100%; background: var(--surface); border-radius: 22px 22px 0 0; padding: 20px 18px calc(18px + var(--sab)); display: flex; flex-direction: column; gap: 12px; animation: rise .2s ease; }
    @keyframes rise { from { transform: translateY(30px); opacity: .4; } }
    .panel h3 { margin: 0; font-size: 17px; } .panel p { margin: 0; color: var(--ink-2); line-height: 1.7; white-space: pre-line; }
    .row { display: flex; gap: 10px; } .row button { flex: 1; }
    .ghost { height: 52px; border-radius: 16px; border: 1px solid var(--line); background: var(--surface); font-size: 15px; font-weight: 600; font-family: inherit; color: var(--ink); }
    .danger { background: var(--danger) !important; }
    .fine a { color: var(--ink-2); text-decoration: underline; cursor: pointer; }
    .facts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
    .facts li { display: flex; gap: 12px; align-items: flex-start; font-size: 14.5px; line-height: 1.7; color: var(--ink-2); }
    .facts li .icon { flex: none; width: 34px; height: 34px; padding: 8px; box-sizing: border-box; border-radius: 10px; background: var(--ink); color: var(--brand); }
    .facts b { color: var(--ink); }
    .link-btn { border: 0; background: none; color: var(--ink); text-decoration: underline; font: 600 14px var(--font, inherit); padding: 4px 0; align-self: flex-start; }
  `],
  template: `
  @if (!session.ready()) {
    <div class="splash"><img src="brand/icon_green.svg" alt="ترينازا" /></div>
  } @else if (!auth.user() && !auth.needsCompany()) {
    <div class="gate">
      <div class="brandbar"><img src="brand/icon_green.svg" alt="ترينازا" /><span>ترينازا · المحاسب الذكي</span></div>
      <div class="hello">
        <div class="face"><ai-avatar [size]="112" [mood]="busy() ? 'think' : user() || pass() ? 'listen' : 'idle'" /></div>
        <div class="say">أهلاً 👋 أنا <b>أحمد</b>، محاسبك الذكي.</div>
        <div class="say">سجّل فواتيرك ومصاريفك وأسألني عن أرقامك… بكلمة.</div>
        <div class="say">ادخل بنفس حسابك في ترينازا ونبدأ.</div>
      </div>
      <form class="card" (submit)="$event.preventDefault(); login()">
        <h2>تسجيل الدخول</h2>
        <label class="fld"><icon name="user" />
          <input placeholder="اسم المستخدم" aria-label="اسم المستخدم" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" [value]="user()" (input)="user.set($any($event.target).value)" /></label>
        <label class="fld"><icon name="lock" />
          <input placeholder="كلمة المرور" aria-label="كلمة المرور" [type]="show() ? 'text' : 'password'" autocomplete="current-password" enterkeyhint="go" [value]="pass()" (input)="pass.set($any($event.target).value)" />
          <button class="eye" type="button" (click)="show.set(!show())" [attr.aria-label]="show() ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'"><icon [name]="show() ? 'eye-off' : 'eye'" /></button></label>
        @if (error()) { <div class="err">{{ error() }}</div> }
        <button class="go" type="submit" [disabled]="busy() || !user().trim() || !pass()">
          @if (busy()) { <span class="spin"></span> } @else { دخول<icon name="arrow-left" /> }
        </button>
        <p class="fine">الحسابات تُصدرها ترينازا لعملائها. للمساعدة تواصل مع مدير حسابك.<br />
          <a (click)="open(LINKS.privacy)">سياسة الخصوصية</a> · <a (click)="open(LINKS.support)">الدعم</a></p>
      </form>
    </div>
  } @else if (auth.needsCompany()) {
    <div class="gate">
      <div class="brandbar"><img src="brand/icon_green.svg" alt="ترينازا" /><span>{{ auth.me()?.full_name }}</span></div>
      <div class="hello" style="min-height:180px">
        <div class="say">حسابك مرتبط بأكثر من منشأة.</div>
        <div class="say">في أي منشأة نشتغل اليوم؟</div>
      </div>
      <div class="card">
        <h2>اختر المنشأة</h2>
        <div class="pick">
          @for (c of auth.companies(); track c.id) {
            <button class="co" (click)="choose(c.id)"><span class="ic"><icon name="building-2" /></span><span><b>{{ c.name }}</b><small>{{ c.role === 'manager' ? 'مدير' : 'موظف' }}{{ c.branch_name ? ' · ' + c.branch_name : '' }}</small></span><icon name="chevron-left" /></button>
          } @empty { <div class="err">لا توجد منشأة مفعّلة لحسابك.</div> }
        </div>
        <button class="ghost" (click)="session.logout()">تسجيل الخروج</button>
      </div>
    </div>
  } @else if (auth.user()!.role === 'superadmin') {
    <div class="blocked"><img src="brand/icon_green.svg" width="56" alt="" /><p>حساب إدارة المنصة يعمل من الموقع فقط. ادخل بحساب منشأة لاستخدام المحاسب.</p><button class="ghost" style="padding:0 24px" (click)="session.logout()">تسجيل الخروج</button></div>
  } @else if (!auth.user()!.ai_available) {
    <div class="blocked"><img src="brand/icon_green.svg" width="56" alt="" /><p>المحاسب الذكي غير مفعّل لحسابك في {{ auth.user()!.tenant_name }}. اطلب من مدير المنشأة تفعيله لك.</p>
      @if (auth.companies().length > 1) { <button class="ghost" style="padding:0 24px" (click)="session.switchCompany()">تغيير المنشأة</button> }
      <button class="ghost" style="padding:0 24px" (click)="session.logout()">تسجيل الخروج</button></div>
  } @else if (consent() !== CONSENT) {
    <!-- App Store 5.1.2(i): say plainly where the person's messages go, and ask before the first chat -->
    <div class="gate">
      <div class="brandbar"><img src="brand/icon_green.svg" alt="ترينازا" /><span>{{ auth.user()!.tenant_name }}</span></div>
      <div class="hello" style="min-height:170px">
        <div class="face" style="width:96px;height:96px"><ai-avatar [size]="72" mood="idle" /></div>
        <div class="say">قبل ما نبدأ، خلّني أوضّح لك كيف أشتغل.</div>
      </div>
      <div class="card">
        <h2>بياناتك والذكاء الاصطناعي</h2>
        <ul class="facts">
          <li><icon name="send" /><span>ما تكتبه لي، والصور والملفات التي ترسلها، وتسجيلاتك الصوتية، تُرسل إلى خوادم ترينازا ثم إلى مزوّد الذكاء الاصطناعي <b>OpenAI</b> لفهمها والرد عليك.</span></li>
          <li><icon name="lock" /><span>أعمل بصلاحيات حسابك فقط وداخل منشأتك. لا نبيع بياناتك ولا نستخدمها للإعلانات.</span></li>
          <li><icon name="clipboard-check" /><span>لا أحفظ فاتورة أو قيداً أو أي عملية قبل أن تؤكدها بنفسك.</span></li>
        </ul>
        <button class="link-btn" type="button" (click)="open(LINKS.privacy)">اقرأ سياسة الخصوصية</button>
        <button class="go" (click)="agree()">أوافق، لنبدأ<icon name="arrow-left" /></button>
        <button class="ghost" (click)="session.logout()">لا أوافق — تسجيل الخروج</button>
      </div>
    </div>
  } @else {
    <m-chat />
  }

  @if (update(); as u) {
    <div class="modal" (click)="update.set(null)">
      <div class="panel" role="dialog" aria-modal="true" (click)="$event.stopPropagation()">
        <h3>تحديث جديد متاح — {{ u.versionName }}</h3>
        <p>{{ u.notes || 'نسخة أحدث من التطبيق جاهزة. حمّلها ثم ثبّتها فوق النسخة الحالية — محادثاتك وحسابك يبقون كما هم.' }}</p>
        <div class="row"><button class="go" style="margin:0" (click)="install(u)">تحميل التحديث</button><button class="ghost" (click)="update.set(null)">لاحقاً</button></div>
      </div>
    </div>
  }
  <div class="toasts">@for (t of ui.toasts(); track t.id) { <div class="toast" [class]="t.kind" role="status"><icon [name]="t.kind === 'ok' ? 'circle-check' : t.kind === 'bad' ? 'alert' : 'help'" /><span>{{ t.text }}</span></div> }</div>
  @if (ui.confirmState(); as c) {
    <div class="modal" (click)="ui.closeConfirm(false)">
      <div class="panel" role="dialog" aria-modal="true" (click)="$event.stopPropagation()">
        <h3>{{ c.title }}</h3><p>{{ c.text }}</p>
        <div class="row"><button class="go" [class.danger]="c.danger" style="margin:0" (click)="ui.closeConfirm(true)">{{ c.ok }}</button><button class="ghost" (click)="ui.closeConfirm(false)">رجوع</button></div>
      </div>
    </div>
  }
  @for (p of ui.prompts(); track p.id) {
    <div class="modal" (click)="ui.closePrompt(null)">
      <div class="panel" role="dialog" aria-modal="true" (click)="$event.stopPropagation()">
        <h3>{{ p.title }}</h3>@if (p.text) { <p>{{ p.text }}</p> }
        <input #pv [type]="p.password ? 'password' : 'text'" [value]="p.value ?? ''" [attr.aria-label]="p.label" [placeholder]="p.label" (keydown.enter)="ui.closePrompt(pv.value)" />
        @if (p.error) { <div class="err">{{ p.error }}</div> }
        <div class="row"><button class="go" style="margin:0" (click)="ui.closePrompt(pv.value)">{{ p.ok }}</button><button class="ghost" (click)="ui.closePrompt(null)">إلغاء</button></div>
      </div>
    </div>
  }
  `,
})
export class MobileApp {
  session = inject(MobileSession); auth = inject(Auth); ui = inject(Ui);
  user = signal(''); pass = signal(''); show = signal(false); busy = signal(false); error = signal('');

  update = signal<Update | null>(null);
  // the person's agreement to send chat content to the AI provider (per install; asked again if the wording changes)
  readonly CONSENT = 'ai-v1';
  readonly LINKS = LINKS;
  consent = signal<string | null>(null);

  constructor() {
    // the chat is white under the status bar; every other screen (login, company, splash) is black
    effect(() => { const u = this.auth.user(); barsFor(!(this.session.ready() && u && u.role !== 'superadmin' && u.ai_available && this.consent() === this.CONSENT)); });
    void store.get('trenaza.consent').then((v) => this.consent.set(v));
    void this.session.start().then(() => startUp()).then(() => newerVersion()).then((u) => this.update.set(u));
  }
  install(u: Update) { this.update.set(null); void openLink(u.url); }
  open(url: string) { void openLink(url); }
  async agree() { haptic.ok(); this.consent.set(this.CONSENT); await store.set('trenaza.consent', this.CONSENT); }

  async login() {
    if (this.busy()) return;
    hideKeyboard();
    this.busy.set(true); this.error.set('');
    try { await this.session.login(this.user().trim(), this.pass()); this.pass.set(''); haptic.ok(); }
    catch (e: any) { this.error.set(e?.status === 0 ? 'تعذّر الاتصال — تحقق من الإنترنت' : e?.message ?? 'تعذّر تسجيل الدخول'); haptic.bad(); }
    finally { this.busy.set(false); }
  }
  async choose(id: number) {
    haptic.tap();
    try { await this.session.choose(id); } catch (e: any) { this.ui.toast(e?.message ?? 'تعذّر فتح المنشأة', 'bad'); }
  }
}
