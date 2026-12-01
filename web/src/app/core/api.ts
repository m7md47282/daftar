import { Injectable, inject, signal } from '@angular/core';
import { Ui } from './ui';
import { tracked } from './busy-button';

export class ApiError extends Error {
  // code: the server's reason (field_invalid, source_missing, period_closed, insufficient_remaining, duplicate, …);
  // 'unknown_result' when a posting was sent and no answer came back
  constructor(message: string, public status: number, public details?: any, public code?: string) { super(message); }
}

// Thin fetch wrapper. Errors from the server are already plain Arabic.
@Injectable({ providedIn: 'root' })
export class Api {
  private ui = inject(Ui);
  onUnauthorized: () => void = () => {};
  // The company of every request is explicit and per window (§5.4): one tab's choice never changes another's.
  companyId: number | null = null;
  // Counts the writes the server accepted (any method but GET). A screen left open in a tab compares it on return:
  // a higher count means its reading may be out of date (review 2026-10-22 R04).
  writes = signal(0);
  // The web app talks to its own site with the session cookie. The phone app (web/src/mobile) sets the server's
  // address and signs in with a bearer token instead (docs/workflows/mobile-chat-app.md).
  base = '';
  token: string | null = null;
  url(path: string) { return this.base + '/api' + path; }
  get credentials(): RequestCredentials { return this.token ? 'omit' : 'same-origin'; }
  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.companyId ? { 'x-company-id': String(this.companyId) } : {}), ...(this.token ? { authorization: 'Bearer ' + this.token } : {}), ...extra };
  }

  async req<T = any>(method: string, url: string, body?: unknown, opts: { quiet?: boolean } = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.url(url), {
        method, credentials: this.credentials,
        headers: this.headers(body !== undefined ? { 'content-type': 'application/json' } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      const unknown = method !== 'GET';
      const msg = unknown ? 'انقطع الاتصال قبل وصول الرد — نتيجة العملية غير معروفة بعد' : 'تعذر الاتصال بالخادم — تحقق من الإنترنت';
      if (!opts.quiet) this.ui.toast(msg, 'bad');
      throw new ApiError(msg, 0, undefined, unknown ? 'unknown_result' : 'offline');
    }
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (!res.ok) {
      const msg = data?.error ?? 'حدث خطأ';
      if (res.status === 401 && url !== '/auth/me') this.onUnauthorized();
      if (!opts.quiet) this.ui.toast(msg, 'bad');
      throw new ApiError(msg, res.status, data?.details, data?.code);
    }
    if (method !== 'GET' && !/[?&]dry_run=1/.test(url)) this.writes.update((n) => n + 1);
    return data as T;
  }
  // A posting with its request id. When the reply is lost the same operation is looked up by that id (never a new
  // attempt first): found means it was saved, not found means nothing was kept and the same request may be sent again.
  async postOperation<T = any>(url: string, body: Record<string, unknown> & { request_id: string }, opts: { quiet?: boolean } = {}): Promise<T> {
    try { return await this.post<T>(url, body, opts); } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'unknown_result') throw e;
      for (const wait of [800, 2000, 4000]) {
        await new Promise((r) => setTimeout(r, wait));
        try {
          const found = await this.get<any>(`/purchasing/operations/${encodeURIComponent(body.request_id)}`, {}, { quiet: true });
          if (found?.found) { this.ui.toast(`تبيّن أن العملية حُفظت: المستند ${found.document.number}`, 'ok'); return found.document as T; }
          throw new ApiError('لم تُحفظ العملية؛ يمكنك إعادة الإرسال بنفس البيانات دون تكرار', 0, undefined, 'not_saved');
        } catch (x) { if (x instanceof ApiError && x.code === 'not_saved') throw x; }
      }
      throw e;
    }
  }
  get<T = any>(url: string, params?: Record<string, unknown>, opts?: { quiet?: boolean }) {
    const q = params ? '?' + new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])) : '';
    return this.req<T>('GET', url + q, undefined, opts);
  }
  post<T = any>(url: string, body?: unknown, opts?: { quiet?: boolean }) { return this.req<T>('POST', url, body ?? {}, opts); }
  put<T = any>(url: string, body?: unknown) { return this.req<T>('PUT', url, body ?? {}); }
  patch<T = any>(url: string, body?: unknown) { return this.req<T>('PATCH', url, body ?? {}); }
  del<T = any>(url: string) { return this.req<T>('DELETE', url); }
}

// Downloads/opens a binary endpoint with the company header (PDFs, attachments, exports).
export function openBinary(api: Api, url: string, download?: string) {
  return tracked(async () => {
    const res = await fetch(api.url(url), { credentials: api.credentials, headers: api.headers() });
    if (!res.ok) { const j = await res.json().catch(() => null); throw new ApiError(j?.error ?? 'تعذر فتح الملف', res.status); }
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    if (download) { const a = document.createElement('a'); a.href = href; a.download = download; a.click(); }
    else window.open(href, '_blank');
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  });
}

// Prints a binary endpoint (a PDF) without leaving the page: loaded into a hidden frame, then the browser's print dialog.
export function printBinary(api: Api, url: string) {
  // the button keeps its loader until the print dialog is up (or 15 s at most)
  return tracked(async () => {
    const res = await fetch(api.url(url), { credentials: api.credentials, headers: api.headers() });
    if (!res.ok) { const j = await res.json().catch(() => null); throw new ApiError(j?.error ?? 'تعذر فتح الملف', res.status); }
    const href = URL.createObjectURL(await res.blob());
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
    frame.src = href;
    await new Promise<void>((done) => {
      frame.onload = () => { setTimeout(() => { try { frame.contentWindow?.focus(); frame.contentWindow?.print(); } catch { window.open(href, '_blank'); } done(); }, 300); };
      document.body.appendChild(frame);
      setTimeout(done, 15_000);
    });
    setTimeout(() => { frame.remove(); URL.revokeObjectURL(href); }, 120_000);
  });
}
