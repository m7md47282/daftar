import { Injectable, computed, signal } from '@angular/core';

type Toast = { id: number; text: string; kind: 'info' | 'ok' | 'bad' };
type Confirm = { title: string; text: string; ok: string; danger?: boolean; resolve: (v: boolean) => void };
type Prompt = { id: number; title: string; text: string; label: string; ok: string; password?: boolean; type?: 'text' | 'date'; value?: string; danger?: boolean; required?: boolean; error?: string; resolve: (v: string | null) => void };
type Choice = { title: string; text: string; options: { id: string; label: string }[]; resolve: (v: string | null) => void };

@Injectable({ providedIn: 'root' })
export class Ui {
  toasts = signal<Toast[]>([]);
  confirmState = signal<Confirm | null>(null);
  promptState = signal<Prompt | null>(null);
  choiceState = signal<Choice | null>(null);
  // a list of at most one, keyed by id, so the next prompt gets a fresh input and never shows the previous answer
  prompts = computed(() => { const p = this.promptState(); return p ? [p] : []; });
  private n = 0;

  toast(text: string, kind: Toast['kind'] = 'info') {
    const id = ++this.n;
    this.toasts.update((t) => [...t, { id, text, kind }]);
    setTimeout(() => this.toasts.update((t) => t.filter((x) => x.id !== id)), kind === 'bad' ? 6000 : 3500);
  }

  confirm(title: string, text: string, ok = 'تأكيد', danger = false): Promise<boolean> {
    return new Promise((resolve) => this.confirmState.set({ title, text, ok, danger, resolve }));
  }
  closeConfirm(v: boolean) { this.confirmState()?.resolve(v); this.confirmState.set(null); }

  // free text (a reason) or the person's own password for re-confirmation
  prompt(title: string, text: string, label: string, ok = 'متابعة', opts: { password?: boolean; danger?: boolean; required?: boolean; type?: 'text' | 'date'; value?: string } = {}): Promise<string | null> {
    return new Promise((resolve) => this.promptState.set({ id: ++this.n, title, text, label, ok, ...opts, resolve }));
  }
  closePrompt(v: string | null) {
    const p = this.promptState();
    if (!p) return;
    if (v !== null && p.required && !v.trim()) { this.promptState.set({ ...p, error: 'هذا الحقل مطلوب' }); return; }
    p.resolve(v === null ? null : v.trim());
    this.promptState.set(null);
  }
  choose(title: string, text: string, options: { id: string; label: string }[]): Promise<string | null> {
    return new Promise((resolve) => this.choiceState.set({ title, text, options, resolve }));
  }
  closeChoice(v: string | null) { this.choiceState()?.resolve(v); this.choiceState.set(null); }
}
