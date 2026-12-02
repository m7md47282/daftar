import { Capacitor, SystemBars, SystemBarsStyle, registerPlugin } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { App } from '@capacitor/app';
import { SplashScreen } from '@capacitor/splash-screen';
import { Keyboard } from '@capacitor/keyboard';
import { Browser } from '@capacitor/browser';
import { FileOpener } from '@capacitor-community/file-opener';

// The phone's own abilities, in one place. Each call works in a plain browser too (for testing the chat on a
// computer): there it falls back to the web way or quietly does nothing.
export const native = Capacitor.isNativePlatform();
export const platform = Capacitor.getPlatform(); // 'android' | 'ios' | 'web'

// the live server the app talks to; a browser build talks to the site it was opened from
// (a test build for the Android emulator sets TRENAZA_SERVER to the computer's local API; see angular.json "emulator")
declare const TRENAZA_SERVER: string | undefined;
export const SERVER = native ? (typeof TRENAZA_SERVER === 'string' ? TRENAZA_SERVER : 'https://acc.trenaza.com') : '';

// Where this build is installed from. 'store' (App Store / Google Play, the default): the store updates the app, so it
// never offers a download itself (store rules). 'web': the APK from acc.trenaza.com, which offers newer builds.
declare const TRENAZA_DIST: string | undefined;
export const DIST: 'store' | 'web' = typeof TRENAZA_DIST === 'string' && TRENAZA_DIST === 'web' ? 'web' : 'store';

// public pages the app links to (store rules: privacy policy and support reachable inside the app)
export const LINKS = {
  privacy: 'https://acc.trenaza.com/privacy.html',
  support: 'https://acc.trenaza.com/support.html',
  deletion: 'https://acc.trenaza.com/account-deletion.html',
};
export async function appVersion() {
  if (!native) return '';
  try { const i = await App.getInfo(); return `${i.version} (${i.build})`; } catch { return ''; }
}

// ---------------------------------------------------------------- stored values (app-private on the phone)
export const store = {
  async get(key: string) { return (await Preferences.get({ key })).value; },
  async set(key: string, value: string | null) { if (value === null) await Preferences.remove({ key }); else await Preferences.set({ key, value }); },
};

// ---------------------------------------------------------------- touch feedback
export const haptic = {
  tap() { if (native) void Haptics.impact({ style: ImpactStyle.Light }).catch(() => {}); },
  ok() { if (native) void Haptics.notification({ type: NotificationType.Success }).catch(() => {}); },
  bad() { if (native) void Haptics.notification({ type: NotificationType.Error }).catch(() => {}); },
};

// ---------------------------------------------------------------- the look of the system bars, the launch screen
export async function startUp() {
  if (!native) return;
  // the bars sit on the brand black (mobile.css pads the page by the safe area): light icons on dark
  await SystemBars.setStyle({ style: SystemBarsStyle.Dark }).catch(() => {});
  await SplashScreen.hide().catch(() => {});
  // the page itself never scrolls (capacitor.config ios.scrollEnabled), so the phone cannot bring a field above the
  // keyboard on its own: once the keyboard is up (and the screen has shrunk), the field being typed in is brought into view
  const reveal = () => setTimeout(() => {
    const el = document.activeElement as HTMLElement | null;
    // only fields inside a scrolling area (the login form, a card's password); the chat's message box is pinned above
    // the keyboard already
    if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.closest('.composer')) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, 60);
  void Keyboard.addListener('keyboardDidShow', reveal);
  document.addEventListener('focusin', reveal);
  // iPhone: the app lifts itself by the keyboard's height as it opens (mobile.css --kb), so the message box or the
  // login form sits right above the keyboard. Android resizes the window itself (adjustResize), so only iOS does this.
  if (platform === 'ios') {
    const root = document.documentElement;
    let fromPlugin = 0;
    const setKb = (h: number) => {
      const px = Math.max(0, Math.round(h));
      root.style.setProperty('--kb', `${px}px`);
      root.classList.toggle('kb', px > 0);
      if (px > 0) reveal();
    };
    void Keyboard.addListener('keyboardWillShow', (k) => { fromPlugin = k.keyboardHeight; setKb(fromPlugin); });
    void Keyboard.addListener('keyboardWillHide', () => { fromPlugin = 0; setKb(0); });
    // a second witness: the visible area shrinks while the keyboard is up (if the plugin's event is late or missing)
    const vv = window.visualViewport;
    vv?.addEventListener('resize', () => {
      const covered = window.innerHeight - vv.height - vv.offsetTop;
      if (covered > 80 && covered > fromPlugin) setKb(covered);
      else if (covered <= 0 && fromPlugin === 0) setKb(0);
    });
  }
}
// Status bar icons to suit the screen under them: light on the login's black, dark on the chat's white. An older
// Android WebView keeps its bars on the window's brand black (no safe area reaches the page): icons stay light there.
export function barsFor(dark: boolean) {
  if (!native) return;
  const drawnUnder = platform === 'ios' || parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-area-inset-top')) > 0;
  void SystemBars.setStyle({ style: dark || !drawnUnder ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {});
}
export function hideKeyboard() { if (native) void Keyboard.hide().catch(() => {}); }

// ---------------------------------------------------------------- the back button (Android)
// The handler says whether it used the press (closed a sheet, left a chat); when it did not, the app goes to the
// background like any other app.
export function onBack(handler: () => boolean) {
  if (!native) return () => {};
  const h = App.addListener('backButton', () => { if (!handler()) void App.minimizeApp(); });
  return () => { void h.then((x) => x.remove()); };
}
// back from the background: the chat being watched may have moved on while the phone slept
export function onResume(handler: () => void) {
  if (!native) return () => {};
  const h = App.addListener('resume', handler);
  return () => { void h.then((x) => x.remove()); };
}

// ---------------------------------------------------------------- updates (the app is installed from the website)
// The site publishes the newest version at /download/android.json; a newer build is offered, never forced.
export type Update = { versionCode: number; versionName: string; url: string; notes?: string };
export async function newerVersion(): Promise<Update | null> {
  if (platform !== 'android' || DIST !== 'web') return null;
  try {
    const [info, res] = await Promise.all([App.getInfo(), fetch(`${SERVER}/download/android.json`, { cache: 'no-store' })]);
    if (!res.ok) return null;
    const u = (await res.json()) as Update;
    return u.versionCode > Number(info.build) ? u : null;
  } catch { return null; }
}
export async function openLink(url: string) {
  if (native) await Browser.open({ url }); else window.open(url, '_blank');
}

// ---------------------------------------------------------------- photos
export type Picked = { name: string; data: string; mime: string; preview: string };
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');

// a photo from the camera, made small enough to send quickly (the agent reads receipts well at this size)
export async function takePhoto(): Promise<Picked | null> {
  const p = await Camera.getPhoto({ source: CameraSource.Camera, resultType: CameraResultType.Base64, quality: 75, width: 2000, correctOrientation: true, saveToGallery: false });
  if (!p.base64String) return null;
  const mime = `image/${p.format === 'png' ? 'png' : 'jpeg'}`;
  return { name: `صورة-${stamp()}.${p.format === 'png' ? 'png' : 'jpg'}`, data: p.base64String, mime, preview: `data:${mime};base64,${p.base64String}` };
}
export async function pickPhotos(): Promise<Picked[]> {
  const r = await Camera.pickImages({ quality: 75, width: 2000, limit: 5, correctOrientation: true });
  const out: Picked[] = [];
  for (const [i, ph] of r.photos.entries()) {
    const blob = await (await fetch(ph.webPath)).blob();
    const data = await blobToBase64(blob);
    const mime = blob.type || `image/${ph.format === 'png' ? 'png' : 'jpeg'}`;
    out.push({ name: `صورة-${stamp()}-${i + 1}.${ph.format === 'png' ? 'png' : 'jpg'}`, data, mime, preview: ph.webPath });
  }
  return out;
}
export const blobToBase64 = (b: Blob) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => bad(r.error);
  r.readAsDataURL(b);
});

// ---------------------------------------------------------------- files the agent makes (PDF, Excel)
// On the phone a file is saved to the app's cache and handed to the phone's share sheet (open with a PDF
// viewer, send on WhatsApp, save to Files). In a browser it opens or downloads as usual.
export async function openFile(blob: Blob, name: string) {
  if (!native) {
    const href = URL.createObjectURL(blob);
    if (/\.pdf$/i.test(name)) window.open(href, '_blank');
    else { const a = document.createElement('a'); a.href = href; a.download = name; a.click(); }
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    return;
  }
  const safe = name.replace(/[\\/:*?"<>|]/g, '-');
  const w = await Filesystem.writeFile({ path: safe, data: await blobToBase64(blob), directory: Directory.Cache });
  await Share.share({ title: safe, files: [w.uri] });
}

// Downloading a file the agent made (2026-12-02): it is saved on the phone and opened at once.
//   iPhone: the app's own folder, shown in the Files app under On My iPhone › Trenaza (Info.plist UIFileSharingEnabled).
//   Android: the phone's Documents › Trenaza folder; where that is not allowed, the app's own files folder.
// Returns where the file now lives, to tell the person.
export async function downloadFile(blob: Blob, name: string): Promise<string> {
  if (!native) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = href; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    return 'التنزيلات';
  }
  const safe = name.replace(/[\\/:*?"<>|]/g, '-');
  const data = await blobToBase64(blob);
  const ios = platform === 'ios';
  let uri: string, where: string;
  if (ios) {
    uri = (await Filesystem.writeFile({ path: safe, data, directory: Directory.Documents })).uri;
    where = 'الملفات › على الـ iPhone › Trenaza';
  } else {
    try {
      uri = (await Filesystem.writeFile({ path: `Trenaza/${safe}`, data, directory: Directory.Documents, recursive: true })).uri;
      where = 'المستندات › Trenaza';
    } catch {
      uri = (await Filesystem.writeFile({ path: `Trenaza/${safe}`, data, directory: Directory.External, recursive: true })).uri;
      where = 'ملفات التطبيق';
    }
  }
  const type = /\.pdf$/i.test(safe) ? 'application/pdf' : /\.csv$/i.test(safe) ? 'text/csv' : blob.type || 'application/octet-stream';
  // opening is a convenience: the file is already saved if no viewer is installed
  await FileOpener.open({ filePath: uri, contentType: type, openWithDefault: true }).catch(() => {});
  return where;
}

// ---------------------------------------------------------------- talking instead of typing
// The person records a short voice note (as in WhatsApp or ChatGPT); the server turns it into text with a model that
// understands Saudi and other accents (server/src/ai/transcribe.ts). The web view's own microphone is used, so the
// same code works on Android, iPhone and the browser.
export type Recording = { stop(): Promise<{ data: string; mime: string; seconds: number }>; cancel(): void };
export const voice = {
  supported() { return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof (window as any).MediaRecorder !== 'undefined'; },
  async start(onLevel: (level: number) => void): Promise<Recording> {
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch (e: any) {
      throw new Error(e?.name === 'NotAllowedError' ? 'اسمح للتطبيق باستخدام الميكروفون من إعدادات الجوال' : 'تعذّر تشغيل الميكروفون');
    }
    const R = (window as any).MediaRecorder;
    const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/aac'].find((m) => R.isTypeSupported?.(m)) ?? '';
    const rec: MediaRecorder = new R(stream, mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    // the sound level, for the moving bars while recording
    const ctx = new (window.AudioContext ?? (window as any).webkitAudioContext)();
    const an = ctx.createAnalyser(); an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    let raf = 0;
    const tick = () => { an.getByteTimeDomainData(buf); let sum = 0; for (const v of buf) sum += (v - 128) ** 2; onLevel(Math.min(1, Math.sqrt(sum / buf.length) / 40)); raf = requestAnimationFrame(tick); };
    tick();
    const started = Date.now();
    rec.start(250);
    const end = () => { cancelAnimationFrame(raf); stream.getTracks().forEach((t) => t.stop()); void ctx.close().catch(() => {}); };
    return {
      stop: () => new Promise((ok, bad) => {
        rec.onstop = async () => {
          end();
          const type = (rec.mimeType || mime || 'audio/webm').split(';')[0];
          try { ok({ data: await blobToBase64(new Blob(chunks, { type })), mime: type, seconds: (Date.now() - started) / 1000 }); } catch (e) { bad(e); }
        };
        rec.stop();
      }),
      cancel: () => { rec.onstop = null; try { rec.stop(); } catch { /* stopped */ } end(); },
    };
  },
};

// ---------------------------------------------------------------- «Share → Trenaza» (Android, 2026-12-02)
// Files shared to the app from WhatsApp, Gmail or Files are read by the app's own Android plugin
// (android/…/ShareInPlugin.java) and wait there until the chat takes them. iPhone has no share target yet.
export type SharedIn = { files: Picked[]; skipped: string[]; text: string };
type RawShare = { files?: { name: string; mime: string; data: string }[]; skipped?: string[]; text?: string };
const ShareIn = registerPlugin<{ take(): Promise<RawShare>; addListener(e: 'shared', cb: () => void): Promise<{ remove(): Promise<void> }> }>('ShareIn');
export async function takeShared(): Promise<SharedIn | null> {
  if (platform !== 'android') return null;
  try {
    const r = await ShareIn.take();
    const files = (r.files ?? []).map((f) => ({ name: f.name, mime: f.mime || 'application/octet-stream', data: f.data,
      preview: /^image\//.test(f.mime) ? `data:${f.mime};base64,${f.data}` : '' }));
    const out = { files, skipped: r.skipped ?? [], text: (r.text ?? '').trim() };
    return out.files.length || out.skipped.length || out.text ? out : null;
  } catch { return null; }
}
export function onShared(cb: () => void): () => void {
  if (platform !== 'android') return () => {};
  const h = ShareIn.addListener('shared', cb);
  return () => { void h.then((x) => x.remove()); };
}
