import type { CapacitorConfig } from '@capacitor/cli';

// The Trenaza phone app (Android first, downloaded from the website). It packages the "mobile" Angular build
// (chat with the agent only) and talks to https://acc.trenaza.com. See docs/workflows/mobile-chat-app.md.
const config: CapacitorConfig = {
  appId: 'com.trenaza.app',
  appName: 'ترينازا',
  webDir: 'dist/mobile/browser',
  // the page itself never scrolls or bounces (only the chat and the login scroll inside it)
  ios: { scrollEnabled: false, contentInset: 'never' },
  android: { allowMixedContent: !!process.env.TRENAZA_LOCAL, captureInput: true },
  // TRENAZA_LOCAL=1 only for an emulator test build that talks to the computer's local API over plain http
  ...(process.env.TRENAZA_LOCAL ? { server: { androidScheme: 'http', cleartext: true } } : {}),
  plugins: {
    SplashScreen: { launchAutoHide: false, backgroundColor: '#0c0c0c', showSpinner: false, androidScaleType: 'CENTER_INSIDE' },
    SystemBars: { style: 'DARK', insetsHandling: 'css' },
    // iPhone: the web view keeps its size and the app lifts itself by the keyboard's height (native.ts, mobile.css --kb);
    // Android resizes the window itself (AndroidManifest adjustResize)
    Keyboard: { resize: 'none' },
  },
};

export default config;
