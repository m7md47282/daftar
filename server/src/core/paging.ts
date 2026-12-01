import { AsyncLocalStorage } from 'node:async_hooks';
import type { Tx } from '../db/pools.ts';

// Lists are read a page at a time (2026-11-20). A request that names ?page= gets one page and the size of the whole:
//   { rows, total, page, page_size, ...extra }
// A request without ?page= keeps the older whole-list answer (the AI accountant, pickers, tests and exports use it).

export const PAGE_SIZES = [25, 50, 100, 200] as const;
export const DEFAULT_PAGE_SIZE = 25;

export type PageQuery = { page?: unknown; page_size?: unknown };
export type Page = { page: number; size: number; offset: number };
export type Paged<T> = { rows: T[]; total: number; page: number; page_size: number };

// the page asked for, or null when the whole list is wanted
export function pageOf(q: PageQuery | null | undefined): Page | null {
  if (!q || q.page === undefined || q.page === null || q.page === '') return null;
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const asked = Math.floor(Number(q.page_size) || DEFAULT_PAGE_SIZE);
  const size = Math.min(200, Math.max(1, asked));
  return { page, size, offset: (page - 1) * size };
}

// a list already in memory, cut to the page asked for (a page past the end gives the last page)
export function pageRows<T>(rows: T[], q: PageQuery | null | undefined): Paged<T> {
  const p = pageOf(q) ?? { page: 1, size: Math.max(rows.length, 1), offset: 0 };
  const last = Math.max(1, Math.ceil(rows.length / p.size));
  const page = Math.min(p.page, last);
  const offset = (page - 1) * p.size;
  return { rows: rows.slice(offset, offset + p.size), total: rows.length, page, page_size: p.size };
}

// the database reads only the page: `sql` is a full select with its own order by and no limit
export async function pageQuery<T = any>(tx: Tx, sql: string, args: unknown[], q: PageQuery | null | undefined): Promise<Paged<T>> {
  const p = pageOf(q);
  if (!p) { const { rows } = await tx.query(sql, args); return { rows, total: rows.length, page: 1, page_size: Math.max(rows.length, 1) }; }
  const { rows: [{ n }] } = await tx.query(`select count(*)::int as n from (${sql}) paged_count`, args);
  const last = Math.max(1, Math.ceil(n / p.size));
  const page = Math.min(p.page, last);
  const { rows } = await tx.query(`${sql} limit ${p.size} offset ${(page - 1) * p.size}`, args);
  return { rows, total: n, page, page_size: p.size };
}

// Whether the request being served asked for a page; set once per request (http/app.ts onRequest), read by cap().
const pagedRequest = new AsyncLocalStorage<boolean>();
export const runPaged = (paged: boolean, next: () => void) => pagedRequest.run(paged, next);
// The cap a whole-list query keeps (`limit ${cap(300)}`). A paged request reads every matching row (`limit all`) so its
// total is true and the page is cut afterwards; a whole-list request (picker, AI, export) keeps the cap.
export const cap = (n: number) => (pagedRequest.getStore() ? 'all' : String(n));

// Applied to every GET answer once (http/app.ts): an answer that is a plain list, or an object whose `rows` list has no
// total yet, is cut to the page. Answers already paged by their handler pass through untouched.
export function pageAnswer(out: unknown, q: PageQuery | null | undefined): unknown {
  if (!pageOf(q)) return out;
  if (Array.isArray(out)) return pageRows(out, q);
  if (out && typeof out === 'object' && Array.isArray((out as any).rows) && (out as any).total === undefined)
    return { ...(out as any), ...pageRows((out as any).rows, q) };
  return out;
}
