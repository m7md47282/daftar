import { Component, ElementRef, inject, input } from '@angular/core';
import { Icon } from './icon';
import { today } from './fmt';

// «تصدير Excel» for any report (2026-11-19): exports the tables the report shows right now — what the user sees is what
// the file holds (filters applied, hidden columns left out). The file is UTF-8 CSV with a BOM, which Excel opens with
// Arabic intact; formatted figures ("1,234.56") go out as plain numbers so Excel can sum them.

const NUMERIC = /^-?[\d,]+(\.\d+)?%?$/;

// a cell's text: its input's value, or each piece of text it shows joined by a space ("9" + "2026-10-24" stays apart);
// buttons (row actions) carry no data
function cellText(el: Element) {
  const input = el.querySelector('input, select') as HTMLInputElement | HTMLSelectElement | null;
  let raw: string;
  if (input) raw = input instanceof HTMLSelectElement ? input.selectedOptions[0]?.textContent ?? '' : input.value;
  else {
    const parts: string[] = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement?.closest('button, .no-export') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    for (let n = walk.nextNode(); n; n = walk.nextNode()) { const t = n.textContent?.trim(); if (t) parts.push(t); }
    raw = parts.join(' ');
  }
  raw = raw.replace(/\s+/g, ' ').trim();
  return NUMERIC.test(raw) ? raw.replace(/,/g, '') : raw;
}

const visible = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0;

export function tablesToCsv(root: Element): string[][] {
  const rows: string[][] = [];
  const tables = [...root.querySelectorAll('table')].filter(visible);
  tables.forEach((t, i) => {
    if (i > 0) rows.push([]);
    const cap = t.closest('section, .card, .block')?.querySelector('h2, h3, .sub')?.textContent?.trim();
    if (tables.length > 1 && cap) rows.push([cap]);
    for (const tr of t.querySelectorAll('tr')) {
      if (!visible(tr)) continue;
      const cells = [...tr.children].filter((c) => (c.tagName === 'TD' || c.tagName === 'TH') && visible(c) && !c.classList.contains('no-export'));
      const out: string[] = [];
      for (const c of cells) { out.push(cellText(c)); for (let k = 1; k < ((c as HTMLTableCellElement).colSpan || 1); k++) out.push(''); }
      // a trailing actions column (buttons only) carries no data
      while (out.length && out[out.length - 1] === '' && cells.length) out.pop();
      if (out.some((x) => x !== '')) rows.push(out);
    }
  });
  return rows;
}

export function downloadCsv(name: string, rows: string[][]) {
  const q = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const blob = new Blob(['﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${name}-${today()}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

@Component({
  selector: 'export-xls',
  imports: [Icon],
  template: `<button type="button" class="btn sm" [title]="'تصدير ' + name() + ' إلى Excel'" (click)="run()"><icon name="file-spreadsheet" />تصدير Excel</button>`,
  host: { style: 'display: contents' },
})
export class ExportXls {
  name = input('تقرير');
  private el = inject(ElementRef<HTMLElement>);
  run() {
    const root = this.el.nativeElement.closest('.win') ?? this.el.nativeElement.parentElement ?? document.body;
    const rows = tablesToCsv(root);
    if (!rows.length) return;
    downloadCsv(this.name().replace(/[\\/:*?"<>|]/g, '-'), rows);
  }
}
