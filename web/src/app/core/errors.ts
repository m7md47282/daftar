import { ErrorHandler, Injectable, inject } from '@angular/core';
import { Ui } from './ui';
import { ApiError } from './api';

// An error no screen caught must not leave a blank page without a word: the person sees that the screen failed and a
// short reference to quote; the details stay in the browser console only (no document data in the message).
@Injectable()
export class ScreenErrors implements ErrorHandler {
  private ui = inject(Ui);
  private last = 0;
  handleError(error: unknown) {
    const e = (error as any)?.rejection ?? error;
    const ref = Date.now().toString(36).slice(-6).toUpperCase();
    console.error(`[daftar ${ref}]`, e);
    if (Date.now() - this.last < 1500) return; // one message for a burst of the same failure
    this.last = Date.now();
    // a server refusal the API client already showed is not repeated
    if (e instanceof ApiError && this.ui.toasts().some((t) => t.text === e.message)) return;
    this.ui.toast(e instanceof ApiError ? e.message : `تعذر إكمال العملية على هذه الشاشة (مرجع ${ref}). أعد المحاولة أو حدّث الصفحة؛ لم يُحفظ شيء لم تظهر رسالة نجاحه.`, 'bad');
  }
}
