# Trenaza mobile app — chat with the agent only (Capacitor)

Status 2026-11-29: **Android built** (installed from the website, not Google Play). Not deployed yet. iPhone later.

## 0. What exists now (Android, from the website)

| Part | Where |
|---|---|
| Phone app (chat only) | `web/src/mobile/` — `app.ts` (login, company pick, update offer), `chat.ts` (the chat), `native.ts` (camera, voice, haptics, share, back button, updates), `session.ts` (token) |
| Angular target | `web/angular.json` project `mobile` → `web/dist/mobile/browser`; config `emulator` points at the local API (`http://10.0.2.2:8094`) |
| Android project | `web/android/` (Capacitor 8, `com.trenaza.app`), `web/capacitor.config.ts`, icons/splash from `web/assets/` |
| Version | `web/mobile-release.properties` (raise `VERSION_CODE` every release) |
| Signing key | **outside the repo**: `../trenaza-android-signing/` (`trenaza-release.jks` + `keystore.properties`). Back it up: without it, installed apps can never be updated |
| Release | `bash web/scripts/release-android.sh "notes"` → `web/public/download/trenaza.apk` + `android.json`, then deploy the website |
| Website | `acc.trenaza.com/download/trenaza.apk` (nginx sends the Android type), landing page section «محاسبك في جيبك» (`#app`) |
| Updates | the app reads `/download/android.json` on start and offers a newer build (never forced) |
| Server | `POST /api/auth/login` with `client: 'mobile'` → `{ token }` (30 days, no cookie); `Authorization: Bearer` accepted everywhere the cookie is; CORS only for `https://localhost`, `capacitor://localhost`, `http://localhost`; the live chat stream keeps those headers. Tests: `server/test/mobile-auth.test.ts` |

Tested on an Android 15 emulator against the local API: login, company, chat send and live stream, error shown,
history drawer, attach sheet, camera → upload → image in the chat, microphone permission and listening, keyboard
resize, black system bars. Not yet tested: real agent replies (needs the live server), confirm cards and
PDF sharing on a phone, real speech.

Not built yet: push notifications (needs a Firebase project), Face ID/fingerprint unlock.

iPhone (2026-11-29): the iOS project is ready in `web/ios/` (same app; Arabic permission texts for camera, photos,
microphone, speech; full-bleed icon; `pnpm --filter web build:ios` builds, syncs and opens Xcode). Building and
installing need **Xcode** (not on this Mac yet) and an Apple ID in Xcode → Settings → Accounts. A free Apple ID
installs on your own phone for 7 days at a time; the paid Apple Developer account ($99/year) gives a year,
TestFlight and the App Store. The phone: connect it, trust the Mac, turn on Settings → Privacy & Security →
Developer Mode.

Toolchain on this Mac: JDK 21 (`/opt/homebrew/opt/openjdk@21`), Android SDK (`/opt/homebrew/share/android-commandlinetools`), emulator AVD `trenaza`.

## 1. What we are building

A phone app (iPhone + Android) that does **one thing**: the user chats with the AI agent (أحمد) about their
company. No menus, no screens of the full system.

- Login with the **same account** they use on acc.trenaza.com. No sign-up in the app.
- Accounts are created by us after offline payment. The app never shows prices, plans, a buy button, or a
  link to where to pay.
- Built from the **same codebase**: the same Angular code for the chat, the same server, the same agent.
  Capacitor wraps it into store apps.

What the user can do in the app:

| Feature | Notes |
|---|---|
| Log in / log out | same username + password; choose company if they have more than one |
| Chat with the agent | the same agent, same memory, same permissions as on the web |
| Confirm / cancel cards | when the agent wants to save something (invoice, voucher…) |
| Voice message | speak instead of typing (Arabic) |
| Photo of a receipt / invoice | camera or gallery → sent to the agent as a file |
| Chat history | open old chats, start a new one |
| Push notifications | "your report is ready", "the agent needs your confirmation" |
| Open files the agent makes | PDF / Excel open in the phone's viewer / share sheet |

## 2. How it fits the current system

```
 ┌──────────────── one Angular workspace (web/) ────────────────┐
 │ app "web"    → full system (as today)  → acc.trenaza.com      │
 │ app "mobile" → chat-only shell         → Capacitor (iOS/And.) │
 │        shared: core/api, core/auth, ai/* (assistant, stream…) │
 └───────────────────────────────────────────────────────────────┘
                     │ https://acc.trenaza.com/api/...
                     ▼
        same Fastify server, same database, same agent
```

- **New Angular application `mobile`** in `web/angular.json`, its own small entry (`web/src/mobile/`)
  with only: login, company picker, chat, history, settings (logout, about). It imports the existing
  `ai/*` and `core/*` code — no copy of the chat.
- **New folder `mobile/`** at the repo root: the Capacitor project (`ios/`, `android/`,
  `capacitor.config.ts`) that packages `web/dist/mobile`.
- The server stays one server. Only small additions (section 4).

## 3. Changes in the web code (shared)

1. **API address.** Today every call goes to `/api/...` on the same site. In the app the page is served
   from the phone (`capacitor://localhost` / `https://localhost`), so calls must go to
   `https://acc.trenaza.com/api/...`.
   - Add one `API_BASE` setting: `''` on the web, `https://acc.trenaza.com` in the app.
   - Use it in the 3 places that call `fetch` directly: `core/api.ts` (request, `openBinary`,
     `printBinary`) and `ai/stream.ts` (the live chat stream).
2. **Login token instead of cookie (app only).** The browser cookie (`SameSite=lax`) is not sent from the
   app's origin. The app sends `Authorization: Bearer <token>` instead (section 4). `Api.headers()` adds it
   when a token is stored. The web keeps using the cookie — no change for web users.
3. **Detach the chat from the desktop shell.** `ai/assistant.ts` uses `Tabs` (the desktop tab bar) for:
   the chat's address, "last chat", close, and opening documents. Put those behind a small `ChatHost`
   interface; the web gives the `Tabs` version, the app gives a phone version (history list, no tabs).
   Links the agent shows to system screens (e.g. "open invoice INV-6") open as a **PDF/preview** in the
   app, never the full system screen.
4. **Mobile layout of the chat**: full-screen, safe-area padding (notch), keyboard-aware input box, big
   touch targets, RTL. Same Trenaza colors.
5. **Files the agent produces** (PDF, Excel): in the app, save to a temp file and open the native share
   sheet / viewer (`@capacitor/filesystem` + `@capacitor/share`) instead of `window.open`.

## 4. Server changes (small)

1. **Mobile login gives a token.**
   - `POST /api/auth/login` with `{ client: 'mobile', device_name }` returns `{ token }` in the body
     (web login unchanged: cookie).
   - Mobile sessions last longer: **30 days, renewed on use** (web stays 12 hours). Stored in the same
     `sessions` table with a `client` column; the user can see and end them.
   - Auth hook: accept the session from `Authorization: Bearer` as well as from the cookie. Same
     `P.sessionUser()` check, same company membership checks — the agent still acts only as that user.
   - Same login rate limits (5 per user / 20 per IP per 15 min).
2. **CORS** only for the app's origins: `capacitor://localhost`, `https://localhost`. Not open to other
   sites.
3. **Push notifications.**
   - Table `push_devices(user_id, platform, token, company_id, created_at, last_seen)`.
   - `POST /api/push/register`, `DELETE /api/push/register`.
   - Send through **Firebase Cloud Messaging** (one service for Android + iPhone; Apple key uploaded
     to Firebase).
   - Sent when: a chat that kept running in the background (`ai/live.ts`) finishes, or the agent waits on a
     confirm card. Tapping the notification opens that chat.
4. **Voice.** The web mic uses the browser's speech recognition, which **does not work inside the iPhone
   app's web view**. In the app use the native plugin
   (`@capacitor-community/speech-recognition`, Arabic `ar-SA`); the text goes into the box like today.
5. **Photos.** Reuse the existing chat file upload (`POST /api/ai/files`). Shrink photos on the phone before
   upload (max ~2000 px, JPEG).

## 5. Apple / Google review — what we prepare

| Rule | How we meet it |
|---|---|
| 4.2 Minimum functionality (no "website in a box") | native features: push, camera, native voice, share sheet, Face ID unlock; chat-only purpose-built UI |
| 3.1 Payments | no buying, no prices, no "subscribe on our site" text or link. Review note: *"Accounts are provided by Trenaza to business clients under separate contracts; there is no purchase or sign-up in the app."* |
| 5.1.1(v) Account deletion | not required: the app has no account creation. Still: a "request account deletion" contact line in settings is safe to add |
| 5.1.2 Sharing data with AI | first-launch screen explaining that messages and photos are processed by an AI service to do the bookkeeping, with "Agree" before chatting; same in the privacy policy |
| 2.1 Reviewer access | a demo login with a ready sample company (data, invoices) — reviewers must be able to chat |
| Privacy | privacy policy URL, App Privacy "nutrition label" filled honestly (account info, financial info, photos, audio → used for app functionality, not tracking) |
| Google Play | same review note, Data Safety form, demo login |

Needed from you:
- **Apple Developer account as an organization** (needs a D-U-N-S number for the company) — $99/year.
- **Google Play developer account** — $25 once.
- A **Firebase** project (free) for notifications.
- Privacy policy page on trenaza.com, a support email, app name and icon approval.

## 6. Phases

| # | Phase | Output | Rough time |
|---|---|---|---|
| 1 | Shared groundwork | `API_BASE`, Bearer-token login, CORS, `ChatHost` split, tests that web is unchanged | 2–3 days |
| 2 | Chat-only app (web build) | `mobile` Angular app: login, company pick, chat, history, mobile layout; testable on a phone browser and as "Add to Home Screen" | 3–4 days |
| 3 | Capacitor wrap | `mobile/` project, iOS + Android builds, icon + splash (Trenaza brand), secure token storage (Keychain/Keystore), Face ID unlock | 2–3 days |
| 4 | Native features | push notifications end to end, camera/gallery, native voice, share sheet for files | 3–4 days |
| 5 | Store submission | demo company + login, privacy texts, screenshots, TestFlight + Play internal testing, then submit | 2–3 days + review wait |

Total: about **2–3 weeks** of work, plus Apple/Google review time (usually 1–3 days each, more if
they ask questions).

## 7. Risks and decisions to watch

- **Apple 4.2 rejection** is the main risk. Phase 4 features are what make it pass; we don't submit
  without them.
- **Long agent runs**: phones suspend apps in the background. Already solved on the server (chats keep
  running after close, `ai/live.ts`); the app re-attaches with `/live` on open, and push tells the user
  when it's done.
- **Token theft**: tokens stored only in Keychain/Keystore, never in plain storage; logout and "end all
  sessions" end them on the server; 30-day expiry.
- **Updates**: chat UI fixes ship through the stores. Server/agent changes (most of the work) need no app
  update.
- **AI credits**: if a company runs out, the app shows a neutral "contact your account manager" message —
  no price, no link (payment rules).

## 8. Acceptance (done when)

- A user created on the web logs into the app with the same username/password and sees only their
  companies.
- The agent in the app does exactly what it does on the web for that user (same permissions, same memory,
  confirm cards work).
- Voice, photo, push and file-sharing work on a real iPhone and a real Android phone.
- Web users see no change; all existing tests pass.
- TestFlight build approved for external testing; Play internal track live.
