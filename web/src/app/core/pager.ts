import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { Icon } from './icon';

// Tables show their rows a page at a time (2026-11-20).
//
// Server lists: keep a Paging, send paging.params() with the request (?page=&page_size=) and hand the answer to
// paging.take(); it accepts the paged answer { rows, total, page, page_size } and, for an endpoint that still answers
// with a plain list, cuts that list in the browser so the screen never draws everything at once.
//
// Lists already in the browser (a report's lines, a card's history): paging.slice(all) gives the rows of this page.
//
// Under the table: <pager [paging]="paging" (changed)="load()" />. It stays out of sight while the whole list fits in the
// smallest page (25 rows), so short tables look as before.

export const PAGE_SIZES = [25, 50, 100, 200];
const SIZE_KEY = 'daftar.pageSize';
const savedSize = () => { try { const n = Number(localStorage.getItem(SIZE_KEY)); return PAGE_SIZES.includes(n) ? n : 25; } catch { return 25; } };

export class Paging {
  page = signal(1);
  size = signal(savedSize());
  total = signal(0);
  pages = computed(() => Math.max(1, Math.ceil(this.total() / this.size())));
  from = computed(() => (this.total() ? (this.page() - 1) * this.size() + 1 : 0));
  to = computed(() => Math.min(this.total(), this.page() * this.size()));
  constructor(size?: number) { if (size) this.size.set(size); }

  params() { return { page: this.page(), page_size: this.size() }; }
  // the rows of the answer, whichever shape it came in; the page is kept within the pages there are
  take<T = any>(r: any, pick?: (r: any) => T[]): T[] {
    if (r && !Array.isArray(r) && Array.isArray(r.rows) && typeof r.total === 'number') {
      this.total.set(r.total);
      if (typeof r.page === 'number') this.page.set(r.page);
      return r.rows;
    }
    const all = (pick ? pick(r) : Array.isArray(r) ? r : r?.rows ?? []) as T[];
    return this.slice(all);
  }
  slice<T>(all: readonly T[]): T[] {
    this.total.set(all.length);
    if (this.page() > this.pages()) this.page.set(this.pages());
    const at = (this.page() - 1) * this.size();
    return all.slice(at, at + this.size());
  }
  // a new search or filter starts again at the first page
  reset() { this.page.set(1); }
  go(p: number) { this.page.set(Math.min(Math.max(1, p), this.pages())); }
  setSize(n: number) {
    this.size.set(n); this.page.set(1);
    try { localStorage.setItem(SIZE_KEY, String(n)); } catch { /* storage off */ }
  }
}

@Component({
  selector: 'pager',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; }
    .pager { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 2px 0; font-size: 13px; color: var(--ink-2); }
    .pager .count { margin-inline-end: auto; }
    .pager .count b { color: var(--ink); font-weight: 600; }
    .pager button { min-width: 32px; height: 30px; padding: 0 8px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel, #fff); color: var(--ink-2);
      font: inherit; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; font-variant-numeric: tabular-nums; }
    .pager button:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-soft); }
    .pager button.on { background: var(--accent); color: #fff; border-color: var(--accent); cursor: default; }
    .pager button:disabled:not(.on) { opacity: .45; cursor: not-allowed; }
    .pager button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .pager .gap { padding: 0 2px; color: var(--ink-3); }
    .pager select { height: 30px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel, #fff); font: inherit; padding: 0 6px; color: var(--ink); }
    .pager label { display: inline-flex; align-items: center; gap: 6px; margin-inline-start: 8px; }
    .ltr { direction: ltr; unicode-bidi: isolate; }
  `],
  template: `
  @if (paging().total() > sizes[0]) {
    <nav class="pager" aria-label="تنقل بين الصفحات">
      <span class="count">عرض <b class="ltr">{{ paging().from() }}–{{ paging().to() }}</b> من <b class="ltr">{{ paging().total() }}</b></span>
      @if (paging().pages() > 1) {
        <button title="الصفحة الأولى" aria-label="الصفحة الأولى" [disabled]="paging().page() <= 1" (click)="go(1)"><icon name="chevron-last" /></button>
        <button title="السابقة" aria-label="الصفحة السابقة" [disabled]="paging().page() <= 1" (click)="go(paging().page() - 1)"><icon name="chevron-right" /></button>
        @for (n of numbers(); track $index) {
          @if (n === 0) { <span class="gap">…</span> }
          @else { <button class="ltr" [class.on]="n === paging().page()" [disabled]="n === paging().page()" [attr.aria-current]="n === paging().page() ? 'page' : null" (click)="go(n)">{{ n }}</button> }
        }
        <button title="التالية" aria-label="الصفحة التالية" [disabled]="paging().page() >= paging().pages()" (click)="go(paging().page() + 1)"><icon name="chevron-left" /></button>
        <button title="الصفحة الأخيرة" aria-label="الصفحة الأخيرة" [disabled]="paging().page() >= paging().pages()" (click)="go(paging().pages())"><icon name="chevron-first" /></button>
      }
      <label>لكل صفحة
        <select aria-label="عدد الصفوف في الصفحة" (change)="size(+$any($event.target).value)">
          @for (s of sizes; track s) { <option [value]="s" [selected]="s === paging().size()">{{ s }}</option> }
        </select></label>
    </nav>
  }`,
})
export class Pager {
  paging = input.required<Paging>();
  changed = output<void>();
  sizes = PAGE_SIZES;
  // the page numbers around the current one, with 0 standing for a gap: 1 … 4 5 6 … 20
  numbers = computed(() => {
    const p = this.paging().page(), last = this.paging().pages();
    const want = new Set([1, last, p - 1, p, p + 1].filter((n) => n >= 1 && n <= last));
    const out: number[] = [];
    let prev = 0;
    for (const n of [...want].sort((a, b) => a - b)) { if (n - prev > 1) out.push(0); out.push(n); prev = n; }
    return out;
  });
  go(n: number) { this.paging().go(n); this.changed.emit(); }
  size(n: number) { this.paging().setSize(n); this.changed.emit(); }
}
