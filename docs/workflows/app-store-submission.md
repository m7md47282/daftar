# Trenaza app — App Store & Google Play submission

Status 2026-12-01. The app (web/src/mobile, Capacitor, `com.trenaza.app`) is the chat with the agent only. Accounts are
made by the platform (super admin) after an offline agreement; the same login works on acc.trenaza.com and in the app.
There is no sign-up and no payment of any kind in the app.

## 1. How the app meets the review rules

| Rule | What the app does | Where |
|---|---|---|
| Apple 2.1 completeness · Play "App access" | Reviewer login with a ready sample company and a working agent (needs OpenAI credit) | §4 |
| Apple 3.1.1 / 3.1.3 · Play Payments | No purchase, price, plan, "buy credit" text or link anywhere. Credit figures removed; an exhausted allowance says «انتهت حصة المساعد لمنشأتك حالياً. تواصل مع مدير منشأتك.» with no way to buy | chat.ts `plain()`, settings sheet |
| Apple 3.2 business apps | Public SaaS for any Saudi business (not one organisation): explained in the review notes | §4 |
| Apple 4.2 minimum functionality | Native camera capture, photo library, voice notes (recorded on device, transcribed), haptics, share sheet for PDFs/Excel, sending with status ticks, native keyboard handling | native.ts |
| Apple 5.1.1(i) · Play User Data | Privacy policy in the app (login screen, settings, consent screen) and on the web | `/privacy.html` |
| Apple 5.1.1(v) · Play account deletion | No account creation in the app; still offered: Settings → «طلب حذف الحساب» (in-app request) and a public web page | `/api/auth/delete-request`, `/account-deletion.html` |
| Apple 5.1.2(i) data to third-party AI | Before the first chat, a screen says plainly that messages, photos, files and voice go to Trenaza and to OpenAI, with «أوافق» / «لا أوافق — تسجيل الخروج» | app.ts consent (`ai-v1`) |
| Apple 1.2 / Play AI-generated content | «إبلاغ» under every agent reply → reason (offensive / wrong / unsafe / other) + note → platform log `ai.reply_reported` | `/api/ai/report` |
| Apple 5.1.1 permissions | Arabic purpose strings: camera, photo library (read/add), microphone; nothing else requested | Info.plist |
| Apple privacy manifest | `PrivacyInfo.xcprivacy`: no tracking; collected data types; UserDefaults CA92.1, FileTimestamp C617.1 | ios/App/App |
| Apple export compliance | `ITSAppUsesNonExemptEncryption = NO` (HTTPS only) | Info.plist |
| Apple 2.3 / layout | iPhone only, portrait, safe areas, keyboard lift | project.pbxproj |
| Play self-update ban (Device & Network Abuse) | Store builds never check or offer updates; only the website APK (`sideload` build) does | native.ts `DIST` |
| Play target API | targetSdk 36 | variables.gradle |
| Play permissions | INTERNET, CAMERA, RECORD_AUDIO, MODIFY_AUDIO_SETTINGS only; no install-packages permission | AndroidManifest |

Not built (not required): push notifications, Face ID unlock.

## 2. Builds

```
bash web/scripts/build-store.sh            # both → web/dist/store/trenaza.aab and web/dist/store/ios/App.ipa
bash web/scripts/build-store.sh ios        # App Store only;  UPLOAD=1 sends it to App Store Connect
bash web/scripts/release-android.sh "…"    # the website APK (offers its own updates)
```
Raise `VERSION_CODE` in `web/mobile-release.properties` before every store upload.

**Google Play signing:** the website APK is signed with the key in `trenaza-android-signing/` (outside the repo). In
Play Console → App signing, choose **"Use existing app signing key"** and upload that key (Play Console gives the
PEPK command), so phones that installed the website APK can update from Google Play. If Play generates its own key
instead, the website APK and the Play app can't update each other (users would uninstall first).

## 3. Before submitting (owner)

1. **OpenAI credit.** The agent and voice notes need it. Reviewers who get "no credit" will reject (2.1).
2. **Deploy** the server and website (report + deletion endpoints, privacy/support/deletion pages).
3. **Reviewer account** (§4) — created by the super admin in a permanent sample company (not a 24-hour demo).
4. App Store Connect: create the app (bundle `com.trenaza.app`), then `UPLOAD=1 bash web/scripts/build-store.sh ios`.
5. Google Play Console: create the app, upload `trenaza.aab` to Internal testing first, then Production.
6. Screenshots (below), then submit.

## 4. Reviewer access and notes

Account: username **`appreview`** — the password is set by the super admin and typed into the store forms only (not
kept in this repository). Company «مؤسسة النسيج الذهبي للأقمشة»: sample data from the demo seeder, AI on, not
connected to ZATCA.

Review notes (App Store "Notes" and Google Play "App access → instructions"):

> Trenaza is a cloud accounting service (SaaS) for businesses in Saudi Arabia, available to any business through our
> website https://acc.trenaza.com. Business customers sign an agreement with Trenaza outside the app; Trenaza then
> creates their accounts. This app is the companion for existing customers: an AI accountant they chat with to record
> invoices and expenses and ask about their numbers. There is no account creation and no purchase of any kind in the app.
>
> Demo login: username `appreview`, password: (see the Sign-in information fields).
> 1. Log in, read the data notice and tap «أوافق، لنبدأ».
> 2. Tap a suggestion such as «وش الوضع اليوم؟» or type «كم مبيعات هذا الشهر؟». The agent answers from the company's data.
> 3. Ask «بعت لعميل عام 10 متر قماش كاش بـ 50 ريال للمتر»: the agent prepares an invoice card; nothing is saved until you
>    tap «تأكيد وحفظ» (or «إلغاء»).
> 4. The paperclip attaches a photo (camera or library) or a document; the microphone records a voice note that is
>    converted to text for you to review before sending.
> 5. «إبلاغ» under any reply reports it; Menu → your name → Privacy policy, Support, Request account deletion, Log out.
> The app is in Arabic (right-to-left). Messages, photos and voice notes are processed by OpenAI to generate replies, as
> disclosed in the app before the first chat.

## 5. Store forms

**App Store Connect — App Privacy** (no tracking): collected and **linked to the user**, purpose **App Functionality**:
Name, Email Address, User ID, Other Financial Info, Photos or Videos, Audio Data, Other User Content. Not collected:
location, contacts, browsing/search history, identifiers for ads, purchases, health, diagnostics.

**App Store age rating:** no violence/sexual/gambling content; unrestricted web access: No; the app has an AI chat that
generates text → answer the AI/chatbot question "Yes" (business assistant). Expected 4+ or 13+.

**Google Play — Data safety:** collects (no ads; shared only with service providers for processing):
Personal info → Name, Email, User IDs · Financial info → Other financial info · Photos and videos → Photos ·
Audio → Voice or sound recordings · Messages → Other in-app messages. Purpose: App functionality, Account management.
Encrypted in transit: Yes. Deletion: Yes → https://acc.trenaza.com/account-deletion.html.

**Google Play — other declarations:** Ads: No. Target audience: 18+. Content rating: business/productivity, no
user-to-user sharing. Financial features: none of lending/payments/crypto (accounting software). AI-generated content:
Yes → in-app reporting provided. Government, news, health: No.

**Category:** App Store — Business (secondary Finance). Google Play — Business.

## 6. Store listing (Arabic, with English)

- **Name:** ترينازا — المحاسب الذكي · *Trenaza – AI Accountant*
- **Subtitle (≤30):** محاسبك الذكي في جيبك · *Your AI accountant*
- **Short description (Play, ≤80):** كلّم محاسبك الذكي: فواتير ومصاريف وتقارير منشأتك بكلمة.
- **Keywords (≤100):** محاسبة,فاتورة,فوترة إلكترونية,ضريبة,زاتكا,مصاريف,تقارير,محاسب,قيود,منشأة
- **Description:**
  > ترينازا — المحاسب الذكي هو تطبيق عملاء ترينازا للتحدث مع محاسبهم بالذكاء الاصطناعي.
  > اكتب أو سجّل رسالة صوتية أو صوّر الفاتورة، والمحاسب يسجّلها في نظام منشأتك ويعرضها عليك قبل الحفظ.
  > • اسأل عن مبيعاتك وأرباحك ومن عليه فلوس لك، بإجابات واضحة من بيانات منشأتك.
  > • سجّل الفواتير والمصاريف وسندات القبض والصرف بالمحادثة، ولا يُحفظ شيء قبل تأكيدك.
  > • صوّر فواتير الموردين والإيصالات وأرسلها مباشرة.
  > • رسائل صوتية تتحول إلى نص تراجعه قبل الإرسال.
  > • افتح وشارك ملفات PDF وExcel التي يجهزها المحاسب.
  > يعمل التطبيق بحساب ترينازا الذي تحصل عليه منشأتك من ترينازا، بنفس اسم المستخدم وكلمة المرور في الموقع.
  >
  > *Trenaza – AI Accountant is the companion app for Trenaza customers: chat with your AI accountant to record invoices
  > and expenses, ask about your numbers, send photos of receipts and voice notes. Nothing is saved until you confirm.
  > Sign in with the account your business receives from Trenaza.*
- **Support URL:** https://acc.trenaza.com/support.html · **Privacy URL:** https://acc.trenaza.com/privacy.html ·
  **Marketing URL:** https://acc.trenaza.com
- **Copyright:** 2026 Trenaza

**Screenshots needed:** iPhone 6.9" (1320×2868) ×3–5 and Google Play phone ×2–8: login, chat with an answer, an invoice
card awaiting confirmation, attach sheet, voice recording. Take them from the review account once the agent answers.
