import { Injectable, inject, signal } from '@angular/core';
import { Api } from '../app/core/api';
import { Auth } from '../app/core/auth';
import { SERVER, store } from './native';

const TOKEN = 'trenaza.token', COMPANY = 'trenaza.company';

// Signing in on the phone: the same username and password as the website. The server answers with a token (30 days)
// kept in the app's private storage and sent with every request; the chosen company is remembered too.
@Injectable({ providedIn: 'root' })
export class MobileSession {
  private api = inject(Api);
  auth = inject(Auth);
  ready = signal(false);

  async start() {
    this.api.base = SERVER;
    this.api.token = await store.get(TOKEN);
    // Auth reads the window's chosen company from sessionStorage: hand it the one this phone remembers
    const co = await store.get(COMPANY);
    if (co) sessionStorage.setItem('daftar.company', co); else sessionStorage.removeItem('daftar.company');
    this.api.onUnauthorized = () => { void this.forget(); };
    if (this.api.token) await this.auth.load(); else this.auth.ready.set(true);
    this.ready.set(true);
  }

  async login(username: string, password: string) {
    const r = await this.api.post('/auth/login', { username, password, client: 'mobile' }, { quiet: true });
    if (!r?.token) throw new Error('تعذر تسجيل الدخول');
    this.api.token = r.token;
    await store.set(TOKEN, r.token);
    sessionStorage.removeItem('daftar.company');
    await this.auth.load();
  }

  async choose(companyId: number) {
    await this.auth.enter(companyId);
    await store.set(COMPANY, String(companyId));
  }
  async switchCompany() {
    await store.set(COMPANY, null);
    await this.auth.leaveCompany();
  }

  async logout() {
    await this.api.post('/auth/logout', {}, { quiet: true }).catch(() => {});
    await this.forget();
  }
  private async forget() {
    this.api.token = null; this.api.companyId = null;
    await store.set(TOKEN, null); await store.set(COMPANY, null);
    sessionStorage.removeItem('daftar.company');
    this.auth.user.set(null); this.auth.me.set(null); this.auth.companies.set([]); this.auth.needsCompany.set(false);
  }
}
