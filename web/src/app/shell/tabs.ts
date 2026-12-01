import { Injectable, signal, computed, inject, type Type } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { Api } from '../core/api';

// A tab is a screen at an address. The address bar always shows the active tab, so a refresh, the back button,
// a bookmark or a shared link all land on the same screen. The open tabs are kept for this browser tab only.
export type Tab = { id: number; url: string; title: string; icon?: string; component: Type<unknown>; inputs: Record<string, unknown> };
export type Resolved = { title: string; icon?: string; component: Type<unknown>; inputs: Record<string, unknown> };
export type Visit = { url: string; title: string; icon?: string };
// What a screen can do when its function keys are pressed. All optional.
// stale: called when the tab is shown again after a write elsewhere in this window, so a reading screen fetches again
// (a screen with unsaved inputs keeps them; it refreshes only what it reads).
export type Keys = Partial<Record<'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7' | 'F8' | 'F9' | 'F10' | 'F11' | 'F12', () => void>> & { beforeClose?: () => Promise<boolean>; stale?: () => void };

const clean = (url: string) => {
  const [path, query] = url.split('?');
  const p = '/' + path.replace(/^\/+|\/+$/g, '');
  return query ? `${p}?${query}` : p;
};

@Injectable({ providedIn: 'root' })
export class Tabs {
  private router = inject(Router);
  private api = inject(Api);
  tabs = signal<Tab[]>([]);
  activeId = signal<number | null>(null);
  active = computed(() => this.tabs().find((t) => t.id === this.activeId()) ?? null);
  visits = signal<Visit[]>([]);
  canBack = signal(false);
  canForward = signal(false);
  // The assistant's full page (/assistant, /assistant/<chat id>) lies over the tabs instead of opening one: '' is a new chat.
  assistant = signal<string | null>(null);
  // The chat last open in the assistant (per company, kept in this browser), so opening it again comes back to it.
  lastChat() { try { return localStorage.getItem(`daftar-ai-chat-${this.api.companyId}`) || ''; } catch { return ''; } }
  setLastChat(id: string | null) { try { if (id) localStorage.setItem(`daftar-ai-chat-${this.api.companyId}`, id); else localStorage.removeItem(`daftar-ai-chat-${this.api.companyId}`); } catch { /* storage off */ } }
  openAssistant() { const id = this.lastChat(); this.go(id ? `/assistant/${id}` : '/assistant'); }
  private keys = new Map<number, Keys>();
  // the write count each tab last showed
  private seen = new Map<number, number>();
  private n = 0;
  private resolver: ((url: string) => Resolved | null) | null = null;
  private trail: Visit[] = [];
  private cursor = -1;
  private companySeen: number | null = null;

  constructor() {
    this.router.events.subscribe((e) => { if (e instanceof NavigationEnd) this.sync(e.urlAfterRedirects); });
  }

  // Called by the shell once the person is signed in: reopen this browser tab's screens, then show the address.
  attach(resolver: (url: string) => Resolved | null) {
    this.resolver = resolver;
    for (const saved of this.load()) {
      const r = resolver(saved.url);
      if (r && !this.tabs().some((t) => t.url === saved.url)) this.add(saved.url, saved.title || r.title, r);
    }
    this.sync(this.router.url);
  }
  detach() { this.resolver = null; }

  // Opening the same address twice just focuses it (like the desktop app).
  go(url: string) { void this.router.navigateByUrl(clean(url)); }
  home() { this.go('/'); }
  activate(id: number) { const t = this.tabs().find((x) => x.id === id); this.go(t ? t.url : '/'); }
  back() { this.step(-1); }
  forward() { this.step(1); }

  async close(id: number) {
    const k = this.keys.get(id);
    if (k?.beforeClose && !(await k.beforeClose())) return;
    const list = this.tabs();
    const i = list.findIndex((t) => t.id === id);
    this.keys.delete(id); this.seen.delete(id);
    this.tabs.set(list.filter((t) => t.id !== id));
    this.save();
    if (this.activeId() === id) this.go((list[i + 1] ?? list[i - 1])?.url ?? '/');
  }
  closeAll() {
    this.tabs.set([]); this.keys.clear(); this.activeId.set(null);
    this.save();
    void this.router.navigateByUrl('/', { replaceUrl: true });
  }
  register(tabId: number, keys: Keys) { this.keys.set(tabId, keys); }
  setTitle(tabId: number, title: string) { this.tabs.update((t) => t.map((x) => (x.id === tabId ? { ...x, title } : x))); this.save(); }
  // A screen now shows something else (a new document was saved, or the navigator moved): its address follows.
  retarget(tabId: number, url: string, title: string) {
    url = clean(url);
    this.tabs.update((t) => t.map((x) => (x.id === tabId ? { ...x, url, title } : x)));
    this.save();
    if (this.activeId() === tabId && clean(this.router.url) !== url) void this.router.navigateByUrl(url, { replaceUrl: true });
  }

  handleKey(e: KeyboardEvent): boolean {
    const id = this.activeId();
    if (id == null) return false;
    if (e.key === 'Escape') { this.close(id); return true; }
    const fn = this.keys.get(id)?.[e.key as keyof Keys] as (() => void) | undefined;
    if (fn) { fn(); return true; }
    return false;
  }

  private step(dir: -1 | 1) {
    const next = this.cursor + dir;
    if (next < 0 || next >= this.trail.length) return;
    this.cursor = next;
    this.publish();
    this.persist();
    this.go(this.trail[next].url);
  }
  private sync(raw: string) {
    if (!this.resolver) return;
    const url = clean(raw);
    const chat = url.split('?')[0].match(/^\/assistant(?:\/([\w-]+))?$/);
    if (chat) { this.assistant.set(chat[1] ?? ''); return; }
    this.assistant.set(null);
    if (url === '/') { const was = this.activeId(); if (was != null) this.seen.set(was, this.api.writes()); this.activeId.set(null); this.note({ url: '/', title: 'الرئيسية', icon: 'house' }); return; }
    const existing = this.tabs().find((t) => t.url === url);
    if (existing) { this.show(existing.id); this.note(existing); return; }
    const r = this.resolver(url);
    if (!r) { void this.router.navigateByUrl('/', { replaceUrl: true }); return; }
    this.show(this.add(url, r.title, r));
    this.note({ url, title: r.title, icon: r.icon });
    this.save();
  }
  // Showing a tab: the one being left notes what it last saw; the one shown refreshes its reading when something was
  // written since (a new tab reads on its own start).
  private show(id: number) {
    const was = this.activeId();
    const now = this.api.writes();
    if (was != null && was !== id) this.seen.set(was, now);
    this.activeId.set(id);
    const last = this.seen.get(id);
    this.seen.set(id, now);
    if (last != null && last < now) queueMicrotask(() => this.keys.get(id)?.stale?.());
  }
  // Back and forward move through pages already opened. A new page drops whatever was ahead.
  private note(visit: Visit) {
    this.ensureCompany();
    if (this.trail[this.cursor]?.url === visit.url) return;
    if (this.cursor > 0 && this.trail[this.cursor - 1]?.url === visit.url) { this.cursor--; this.publish(); this.persist(); return; }
    if (this.cursor + 1 < this.trail.length && this.trail[this.cursor + 1]?.url === visit.url) { this.cursor++; this.publish(); this.persist(); return; }
    this.trail = this.trail.slice(0, this.cursor + 1);
    this.trail.push({ url: visit.url, title: visit.title, icon: visit.icon });
    if (this.trail.length > 40) this.trail.shift();
    this.cursor = this.trail.length - 1;
    this.publish();
    this.persist();
  }
  private ensureCompany() {
    const id = this.api.companyId ?? 0;
    if (this.companySeen === id) return;
    this.companySeen = id;
    const saved = this.loadHist();
    this.trail = saved.trail;
    this.cursor = saved.cursor;
    this.publish();
  }
  private publish() {
    this.visits.set(this.trail.slice());
    this.canBack.set(this.cursor > 0);
    this.canForward.set(this.cursor >= 0 && this.cursor < this.trail.length - 1);
  }
  private get histKey() { return `daftar.nav.${this.api.companyId ?? 0}`; }
  private persist() {
    try { sessionStorage.setItem(this.histKey, JSON.stringify({ trail: this.trail, cursor: this.cursor })); } catch { /* storage off: history stays for this visit */ }
  }
  private loadHist(): { trail: Visit[]; cursor: number } {
    try {
      const v = JSON.parse(sessionStorage.getItem(this.histKey) ?? '');
      const trail = Array.isArray(v?.trail) ? v.trail.filter((x: Visit) => x && typeof x.url === 'string' && typeof x.title === 'string') : [];
      const cursor = Number.isInteger(v?.cursor) ? Math.min(Math.max(v.cursor, -1), trail.length - 1) : trail.length - 1;
      return { trail, cursor };
    } catch { return { trail: [], cursor: -1 }; }
  }
  private add(url: string, title: string, r: Resolved) {
    const id = ++this.n;
    this.tabs.update((t) => [...t, { id, url, title, icon: r.icon, component: r.component, inputs: { ...r.inputs, tabId: id } }]);
    return id;
  }
  private get storeKey() { return `daftar.tabs.${this.api.companyId ?? 0}`; }
  private save() {
    try { sessionStorage.setItem(this.storeKey, JSON.stringify(this.tabs().map((t) => ({ url: t.url, title: t.title })))); } catch { /* storage off: tabs just don't come back */ }
  }
  private load(): { url: string; title: string }[] {
    try { const v = JSON.parse(sessionStorage.getItem(this.storeKey) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
}
