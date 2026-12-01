import { Component, OnInit, inject } from '@angular/core';
import { Auth } from './core/auth';
import { Ui } from './core/ui';
import { Login } from './shell/login';
import { Shell } from './shell/shell';
import { AdminConsole } from './admin/admin';
import { CompanyPicker } from './shell/company-picker';
import { InvitePage } from './shell/invite';
import { Icon } from './core/icon';
import { installBusyButtons } from './core/busy-button';

@Component({
  selector: 'app-root',
  imports: [Icon, Login, Shell, AdminConsole, CompanyPicker, InvitePage],
  template: `
  @if (inviteToken) { <invite-page [token]="inviteToken" /> }
  @else if (auth.ready()) {
    @if (auth.needsCompany()) { <company-picker /> }
    @else if (!auth.user()) { <app-login /> }
    @else if (auth.user()!.role === 'superadmin') { @defer { <admin-console /> } @loading { <div class="muted" style="padding:24px">جارٍ التحميل…</div> } }
    @else { <app-shell /> }
  }
  <div class="toasts">@for (t of ui.toasts(); track t.id) { <div class="toast" [class]="t.kind" role="status"><icon [name]="t.kind === 'ok' ? 'clipboard-check' : t.kind === 'bad' ? 'x' : 'help'" /><span>{{ t.text }}</span></div> }</div>
  @if (ui.confirmState(); as c) {
    <div class="overlay" (click)="ui.closeConfirm(false)" (keydown.escape)="ui.closeConfirm(false)">
      <div class="dialog" style="width:min(460px,100%)" (click)="$event.stopPropagation()">
        <header><span>{{ c.title }}</span></header>
        <div class="body" style="white-space:pre-line">{{ c.text }}</div>
        <footer>
          <button class="btn" [class.primary]="!c.danger" [class.danger]="c.danger" (click)="ui.closeConfirm(true)" autofocus>{{ c.ok }}</button>
          <button class="btn" (click)="ui.closeConfirm(false)">رجوع</button>
        </footer>
      </div>
    </div>
  }
  @for (p of ui.prompts(); track p.id) {
    <div class="overlay" (keydown.escape)="ui.closePrompt(null)">
      <div class="dialog" style="width:min(460px,100%)" (click)="$event.stopPropagation()">
        <header><span>{{ p.title }}</span><button class="x" (click)="ui.closePrompt(null)" aria-label="إغلاق"><icon name="x" /></button></header>
        <div class="body">
          <div>{{ p.text }}</div>
          <div class="f" style="grid-template-columns:1fr;gap:4px"><label>{{ p.label }}</label>
            <input #pv class="inp" [type]="p.password ? 'password' : p.type ?? 'text'" [value]="p.value ?? ''" autofocus (keydown.enter)="ui.closePrompt(pv.value)" />
            @if (p.error) { <div class="banner bad">{{ p.error }}</div> }</div>
        </div>
        <footer>
          <button class="btn" [class.primary]="!p.danger" [class.danger]="p.danger" (click)="ui.closePrompt(pv.value)">{{ p.ok }}</button>
          <button class="btn" (click)="ui.closePrompt(null)">إلغاء</button>
        </footer>
      </div>
    </div>
  }
  @if (ui.choiceState(); as c) {
    <div class="overlay" (keydown.escape)="ui.closeChoice(null)">
      <div class="dialog" style="width:min(460px,100%)" (click)="$event.stopPropagation()">
        <header><span>{{ c.title }}</span><button class="x" (click)="ui.closeChoice(null)" aria-label="إغلاق"><icon name="x" /></button></header>
        <div class="body"><div>{{ c.text }}</div></div>
        <footer>
          @for (o of c.options; track o.id) { <button class="btn primary" (click)="ui.closeChoice(o.id)">{{ o.label }}</button> }
          <button class="btn" (click)="ui.closeChoice(null)">إلغاء</button>
        </footer>
      </div>
    </div>
  }`,
})
export class App implements OnInit {
  auth = inject(Auth); ui = inject(Ui);
  inviteToken = location.pathname.startsWith('/invite/') ? location.pathname.slice(8) : '';
  constructor() { installBusyButtons(); }
  ngOnInit() { if (!this.inviteToken) this.auth.load(); else this.auth.load(); }
}
