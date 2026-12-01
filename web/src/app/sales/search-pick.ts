import { Component, computed, input, output, signal } from '@angular/core';

// ---------------------------------------------------------------- a searchable picker (customer, item), 2026-11-19

export type PickOption = { id: number; label: string; hint?: string; search?: string; disabled?: boolean };

// Type to filter by name, code, phone or any text the option carries; arrows and Enter choose. The list floats above
// tables (fixed position), so it is never cut by a scrolling grid.
@Component({
  selector: 'search-pick',
  styles: [`
    :host { display: block; position: relative; min-width: 0; }
    input.inp { width: 100%; }
    .pl { position: fixed; z-index: 60; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); max-height: 300px; overflow: auto; padding: 4px; }
    .pl button { width: 100%; border: 0; background: none; font: inherit; color: var(--ink); text-align: start; padding: 7px 10px; border-radius: 6px; cursor: pointer; display: flex; flex-direction: column; gap: 1px; }
    .pl button small { color: var(--ink-3); font-size: 11.5px; }
    .pl button.on, .pl button:hover { background: var(--accent-soft); }
    .pl button:disabled { color: var(--ink-3); cursor: not-allowed; }
    .pl .none { padding: 8px 10px; color: var(--ink-3); font-size: 12.5px; }
    .pl .new { color: var(--accent); font-weight: 600; flex-direction: row; align-items: center; gap: 6px; border-top: 1px solid var(--line-soft); border-radius: 0; margin-top: 2px; }
  `],
  template: `
    <input #box class="inp" [placeholder]="placeholder()" [disabled]="disabled()" [value]="open() ? q() : current()" (focus)="show(box)" (input)="q.set(box.value); hi.set(0); show(box)"
      (keydown)="key($event)" (blur)="later()" role="combobox" [attr.aria-expanded]="open()" autocomplete="off" />
    @if (open()) {
      <div class="pl" role="listbox" [style.top.px]="at().top" [style.left.px]="at().left" [style.width.px]="at().width">
        @for (o of shown(); track o.id; let i = $index) {
          <button type="button" role="option" [class.on]="i === hi()" [disabled]="o.disabled" (mousedown)="$event.preventDefault(); choose(o)">{{ o.label }}@if (o.hint) { <small>{{ o.hint }}</small> }</button>
        } @empty { <div class="none">لا نتائج مطابقة</div> }
        @if (createLabel()) { <button type="button" class="new" (mousedown)="$event.preventDefault(); create.emit(q()); open.set(false)">+ {{ createLabel() }}{{ q() ? ' «' + q() + '»' : '' }}</button> }
      </div>
    }`,
})
export class SearchPick {
  options = input<PickOption[]>([]);
  value = input<number | null>(null);
  placeholder = input('ابحث بالاسم أو الرمز');
  disabled = input(false);
  createLabel = input('');
  picked = output<number | null>();
  create = output<string>();
  q = signal(''); open = signal(false); hi = signal(0); at = signal({ top: 0, left: 0, width: 280 });
  current = computed(() => this.options().find((o) => o.id === this.value())?.label ?? '');
  shown = computed(() => {
    const t = this.q().trim().toLowerCase();
    const all = this.options();
    const hit = t ? all.filter((o) => (o.label + ' ' + (o.hint ?? '') + ' ' + (o.search ?? '')).toLowerCase().includes(t)) : all;
    return hit.slice(0, 60);
  });
  show(box: HTMLInputElement) {
    const r = box.getBoundingClientRect();
    const below = window.innerHeight - r.bottom > 260;
    this.at.set({ top: below ? r.bottom + 4 : Math.max(8, r.top - 304), left: Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 280) - 8)), width: Math.max(r.width, 280) });
    if (!this.open()) { this.q.set(''); this.hi.set(0); }
    this.open.set(true);
  }
  later() { setTimeout(() => this.open.set(false), 120); }
  choose(o: PickOption) { if (o.disabled) return; this.picked.emit(o.id); this.open.set(false); }
  key(e: KeyboardEvent) {
    const n = this.shown().length;
    if (e.key === 'ArrowDown') { e.preventDefault(); this.hi.set(Math.min(this.hi() + 1, n - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.hi.set(Math.max(this.hi() - 1, 0)); }
    else if (e.key === 'Enter' && this.open() && n) { e.preventDefault(); this.choose(this.shown()[this.hi()]); }
    else if (e.key === 'Escape') { this.open.set(false); }
  }
}

// the options the sales pickers show: items with code and kind, customers with their reference
export const itemOptions = (items: any[]): PickOption[] => items.map((it) => ({ id: it.id, label: `${it.sku ?? ''} — ${it.name_ar ?? ''}`,
  hint: it.kind === 'service' ? 'خدمة' : undefined, search: [it.barcode, it.name_en].filter(Boolean).join(' ') }));
export const customerOptions = (customers: any[]): PickOption[] => customers.map((c) => ({ id: c.id, label: c.name, hint: [c.reference, c.stopped ? 'موقوف' : ''].filter(Boolean).join(' · ') || undefined,
  search: [c.phone, c.tax_number].filter(Boolean).join(' '), disabled: !!c.stopped }));
