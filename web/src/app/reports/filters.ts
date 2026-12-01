import { ApplicationRef, Component, ElementRef, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Icon } from '../core/icon';
import { Paging } from '../core/pager';
import { downloadCsv, tablesToCsv } from '../core/export-xls';
import { tracked } from '../core/busy-button';

// Paged report tables still print and export whole (2026-11-20). run() switches the screen to every row (`on`), draws
// it at once, does the act (print, Excel), then goes back to the page. A list already in the browser shows whole
// straight away; a list the server pages passes `fill`, which reads the whole list first, and `drop` to forget it.
// Created as a component field (it injects).
export class Whole {
  on = signal(false);
  private app = inject(ApplicationRef);
  private host = inject(ElementRef<HTMLElement>);
  constructor(private fill?: () => Promise<unknown>, private drop?: () => void) {}
  async run(act: () => void) {
    if (this.on()) return;
    this.on.set(true);
    try { await tracked(async () => { await this.fill?.(); this.app.tick(); act(); }); }
    finally { this.on.set(false); this.drop?.(); }
  }
  print() { return this.run(() => window.print()); }
  // «تصدير Excel» of every row, as the shared export-xls does for what is on screen
  xls(name: string) {
    return this.run(() => {
      const el = this.host.nativeElement as HTMLElement;
      const rows = tablesToCsv(el.querySelector('.win') ?? el);
      if (rows.length) downloadCsv(name.replace(/[\\/:*?"<>|]/g, '-'), rows);
    });
  }
}

// The rows of this page of a list already in the browser (a report's lines after its on-screen filters); the pager's
// total follows the list. Call as a component field. While `whole` is on, every row.
export function clientPage<T>(paging: Paging, all: () => readonly T[], whole?: Whole) {
  effect(() => { const n = all().length; untracked(() => { paging.total.set(n); if (paging.page() > paging.pages()) paging.page.set(paging.pages()); }); });
  return computed(() => {
    const a = all();
    if (whole?.on()) return a as T[];
    const at = (paging.page() - 1) * paging.size();
    return a.slice(at, at + paging.size());
  });
}

// Shared period/branch filter bar. The branch filter only shows for the owner;
// an accountant's reports are limited to their branch by the server.
@Component({
  imports: [Icon],
  selector: 'report-filters',
  template: `
  <div class="filters">
    @if (showFrom()) { <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); changed.emit()" /> }
    <label>{{ showFrom() ? 'إلى' : 'حتى تاريخ' }}</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); changed.emit()" />
    @if (auth.isOwner()) {
      <label>الفرع</label>
      <select class="inp" (change)="branch.set($any($event.target).value ? +$any($event.target).value : null); changed.emit()">
        <option value="">جميع الفروع</option>
        @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }
      </select>
    }
    <ng-content />
    <button class="btn sm" (click)="print()"><icon name="printer" />طباعة</button>
  </div>`,
})
export class ReportFilters {
  auth = inject(Auth); lk = inject(Lookups);
  from = model(''); to = model(''); branch = model<number | null>(null);
  showFrom = input(true);
  // a paged report prints every row through its own printer (Whole.print)
  printer = input<(() => unknown) | null>(null);
  changed = output<void>();
  constructor() { void this.lk.ensure(); }
  print() { const p = this.printer(); if (p) p(); else window.print(); }
}
