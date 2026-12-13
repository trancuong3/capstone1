# ViRead Android

## Bản Android 0.3.0

[Tải APK đã ký và SHA256SUMS.txt trên GitHub Releases](https://github.com/trancuong3/capstone1/releases/tag/v0.3.0-android-ui). Ứng dụng hỗ trợ Android 8.0 trở lên. Hãy cập nhật Android System WebView và kết nối Internet để mở ViRead.

Bản 0.2.0 sử dụng khóa debug. Hãy đồng bộ các buổi đọc đang chờ, kiểm tra thông tin đăng nhập và lưu dữ liệu chỉ có trên thiết bị trước khi gỡ bản cũ. Android yêu cầu gỡ bản ký debug trước khi cài APK ký bằng khóa phát hành mới. Các lần cập nhật tiếp theo cần giữ cùng chứng chỉ ký.

### Giao diện và cách kiểm tra

- Màn hình khởi động, xử lý kết nối và quyền ứng dụng nằm trong `app/src/main/res`. Biểu tượng và minh họa dùng chung `drawable-nodpi/reading_owl.webp`.
- `AndroidReadingTheme` cài giao diện từ `res/raw/reading_styles.css` cho tài liệu chính của đúng máy chủ ViRead. Tệp `reading_theme.js` ưu tiên tạo stylesheet trước khi trang hiển thị và có phương án dự phòng cho WebView cũ. Giao diện áp dụng cho cả điều hướng nội bộ và các hộp thoại, không đọc nội dung biểu mẫu hay cookie.
- ViRead tải trang từ `https://viread-frontend.vercel.app`. Đăng nhập, phân quyền, dữ liệu và quá trình đọc vẫn do ứng dụng web và máy chủ hiện hành xử lý. Khi thay đổi cấu trúc các màn hình web, kiểm tra lại giao diện Android trên màn hình nhỏ, ngang và máy tính bảng.
- Chạy `node --test android/scripts/test_reading_theme.cjs` và `python -m unittest discover -s android/scripts -p "test_*.py"` từ gốc kho. Trong thư mục `android`, chạy `gradle :app:testDebugUnitTest :app:lintDebug`. Để tạo lại các biểu tượng PNG cho Android, cài các gói npm trong `frontend` rồi chạy `node android/scripts/generate_brand_assets.cjs` từ gốc kho.
- [Hướng dẫn ký APK](../docs/android/RELEASE_SIGNING.md) và [kiểm tra trên thiết bị](../docs/android/DEVICE_ACCEPTANCE.md). Giữ khóa và thông tin đăng nhập ngoài kho mã.

## Architecture and original debug workflow

## Decision / why no static Capacitor export

The existing frontend uses Next.js 16 App Router on a real server: middleware/proxy refreshes Supabase SSR cookies and blocks unauthenticated routes; parent/admin layouts perform server-side role verification; /auth/callback exchanges OAuth codes; browser actions call a deployed FastAPI service. A full static export would silently bypass/break this flow. Capacitor's default local asset server also changes the origin, breaking the current Supabase PKCE/cookie contract. Do not put the Next.js build into android assets.

The first Android implementation is an **isolated native WebView shell** serving the original, deployed HTTPS Next.js origin. It keeps routing and server-side checks on the server and avoids distributing database/service-role secrets. It is NOT an offline app. A static/demo APK is explicitly prohibited.

## Historical repository facts (2026-11-20)

- Next.js frontend: frontend/proxy.ts; frontend/lib/supabase/{client,server,proxy}.ts; frontend/app/(app)/layout.tsx; frontend/app/auth/callback/route.ts.
- Parent/admin role checks run on server via frontend/lib/auth/server-authorization.ts.
- Camera: frontend/components/reading/camera-preview.tsx and device-permission-service.ts.
- Recording: frontend/hooks/use-speech-recorder.ts (MediaRecorder), karaoke microphone capture; audio uses HTMLAudioElement.
- FastAPI deploy found in Render workspace: https://capstone1-ssd8.onrender.com. This is **NOT** a Next.js frontend origin.
- A fresh check on 21/11/2026 of the connected Render workspace found one Python/FastAPI service (`capstone1-ssd8.onrender.com`) and **no verified Next.js frontend service**. No other production frontend origin was established from the repository. This does not rule out an unconnected external host. The app is **not ready for an end-to-end APK** until a real frontend URL is supplied and independently verified.

## Deployment and debug build requirements

1. Deploy the actual Next.js server (not static export) to a publicly reachable HTTPS origin; set NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY and NEXT_PUBLIC_API_URL **during frontend deployment** to proper public HTTPS services. The backend URL above is not a substitute for NEXT_PUBLIC_FRONTEND_URL. Check API CORS and live backend reachability separately.
2. Verify the frontend origin: `GET /` normally returns HTTP **307** redirecting to **same-origin `/login`** (see `frontend/app/page.tsx`). `GET /login` must return **HTTP 200** `text/html` for the actual ViRead Next.js page containing `/_next/`. A 307 at `/` is *not* evidence of an outage. The Android preflight now validates both routes, rejects cross-origin redirects, HTTP, SSL errors, placeholder HTML and backend-only hosts. Then independently test email/password sign-in, SSR cookies, `/dashboard` authorization, API requests and book reading. Static HTML checks alone do **not** prove session/auth/media readiness. Make sure the Supabase site URL / redirect allowlist permits the HTTPS origin.
3. Set repository **Actions variable** VIREAD_FRONTEND_URL to that origin (repository Settings > Secrets and variables > Actions > Variables). This is a public URL, **never** a secret. Or run workflow_dispatch supplying frontend_url when dispatch is available. The CI uses the configured URL only for debug APK.
4. Push/PR triggers a JVM unit test + Android compilation/lint job. If no valid HTTPS Next.js deployment is configured, the **APK job is skipped**, and no misleading artifact is produced. If configured, CI requests the real HTTPS Next.js page, builds :app:assembleDebug, and uploads **viread-android-debug-apk** as an Actions artifact (14-day retention).
5. Download the artifact ZIP, unzip app-debug.apk and install locally. Android may require allowing installation from the app used to open the APK. Never upload release-signing credentials to public CI artifacts.

Local build on Windows with JDK 17, Android SDK platform 35, Gradle 8.11.1:

~~~powershell
# Option A: Public HTTPS Next.js origin
$env:VIREAD_FRONTEND_URL = "https://YOUR-REAL-NEXTJS-FRONTEND.example"
.\android\scripts\build-android.ps1

# Option B: Local Wi-Fi LAN HTTPS Debug build (scoped Test CA, never enabled in Release)
powershell -ExecutionPolicy Bypass -File .\scripts\windows\New-ViReadLanCert.ps1 -LanHost 192.168.1.4
.\android\scripts\build-android.ps1 -FrontendUrl "https://192.168.1.4:8443" -LanMode -CaCert "F:\c1\viread-host-runtime\certs\viread-lan-ca.pem"
# APK: android\app\build\outputs\apk\debug\app-debug.apk (automatically verified via apksigner + verify_apk_quality.py)
~~~

The validation job uses https://viread.example.org only for Java compilation/lint/unit tests, **not** APK packaging. `verify_apk_quality.py` scans every entry in the packaged APK to enforce Adaptive/PNG launcher icons across `mdpi..xxxhdpi`, `minSdk >= 26`, `targetSdk == 35`, `usesCleartextTraffic == false`, `allowBackup == false`, valid signature, and zero secret/placeholder strings.

## Branding, Error Recovery, File Picker & Security

- **Branding & Splash:** Adaptive Launcher Icons (`ic_launcher`, `ic_launcher_round`, foreground/background/monochrome vectors within the 66/108dp safe zone + `mdpi..xxxhdpi` PNGs), `Theme.ViRead.Splash` (Android 8–15), and Edge-to-Edge `WindowInsets` (`systemBars | displayCutout | ime`).
- **Zero Raw Chromium Error Page:** `WebView` stays `INVISIBLE` until a clean main-frame page finishes and immediately hides on any main-frame error (`onReceivedError`, 5xx `onReceivedHttpError`, `onReceivedSslError`, cold-start timeout), displaying a branded Vietnamese diagnostic card (**Thử lại**, **Về trang đăng nhập**, **Kiểm tra lại kết nối**). In `BuildConfig.DEBUG && BuildConfig.LAN_ACCEPTANCE_MODE` builds ONLY, testers can update the validated RFC1918 HTTPS LAN IP directly from the diagnostic card when DHCP Wi-Fi IP changes (completely absent in Release builds).
- **Exact-Origin Navigation & WebRTC:** Only navigation and WebRTC permissions from the configured exact HTTPS origin are trusted. Foreign HTTPS links open the system browser; `http:`, `file:`, `intent:`, and `javascript:` top-level navigation is blocked. SSL errors always call `handler.cancel()`.
- **Multi-Format Picker & Direct Camera Capture:** `TrustedNavigation.normalizeAcceptMimeTypes()` maps `.jpg`, `.jpeg`, `.png`, `.webp`, `.bmp`, `.tif`, `.tiff`, `.pdf`, and `.docx`. `onShowFileChooser` combines `ACTION_OPEN_DOCUMENT` (`EXTRA_MIME_TYPES` + `ClipData` multi-select) with direct native `MediaStore.ACTION_IMAGE_CAPTURE` via an unexported `androidx.core.content.FileProvider` (`cacheDir/camera_captures`, auto-cleaned).
- **Lifecycle & Android 13–15 Back Navigation:** Registers `OnBackInvokedCallback` (API 33–35) with `<33` fallback and root double-back exit confirmation. Transient permission/chooser overlays preserve pending grants; real backgrounding dispatches `viread:android-background` to release active camera/microphone streams.

## OAuth (Google / Facebook) & Session Persistence on Android

- **Chrome Custom Tabs + Ephemeral RFC 8252 Loopback PKCE Handoff (`OAuthLoopbackServer.java`):** Google and Facebook block embedded WebViews (`403 disallowed_useragent`). When running inside `ViReadAndroid/1.0`, `resolveDefaultOAuthRedirectUrl()` generates a per-click cryptographic `viread_nonce` and sets `redirectTo=http://127.0.0.1:3000/auth/callback?viread_nonce=<nonce>` (already allowlisted by Supabase Auth). `MainActivity` intercepts the external Supabase/Google/Facebook OAuth URL, starts an ephemeral loopback listener on `127.0.0.1:3000` (auto-expiring after 3 minutes), and opens a branded Chrome Custom Tab (`androidx.browser:browser:1.8.0`). When Supabase redirects back to `127.0.0.1:3000/auth/callback`, `OAuthLoopbackServer` verifies `viread_nonce`, responds with `302 Location: viread://oauth-callback` (`launchMode="singleTask"` to close the Custom Tab cleanly on Android 8–16), and hands `https://<trusted-origin>/auth/callback?code=...` back to the `WebView` where the PKCE `code_verifier` cookie lives.
- **Session Persistence & Android 16 Audio Routing:** `proxy.ts` redirects authenticated `GET /` requests directly to `/dashboard` while flushing `CookieManager` on every SPA history update (`doUpdateVisitedHistory`), preserving login sessions across force-stop/relaunch. `AndroidManifest.xml` declares `MODIFY_AUDIO_SETTINGS` alongside `RECORD_AUDIO` so Chromium `AudioManagerAndroid` starts hardware microphone capture cleanly on Android 16+.

## Automated Real-Device USB (ADB) E2E Verification Suite

With an Android phone connected via USB (`USB Debugging` authorized) and the Windows backend (`127.0.0.1:8000`), Next.js server (`127.0.0.1:3001`), and LAN HTTPS proxy (`scripts/windows/lan-https-proxy.mjs` on `8443`) running, execute the full 13-step real-device E2E verification suite at any time with:

~~~powershell
node .\scripts\windows\Run-ViReadUsbE2E.mjs --serial <ADB_SERIAL> --out-dir .\artifacts\usb-android-e2e
~~~

The runner captures redacted `screencap` PNGs, `uiautomator` XML hierarchies, WebView DOM overflow/broken-image telemetry, `logcat` crash checks, and 5xx/hydration checks across all 13 scenarios (Startup/Back, Wrong Password + Google/Facebook OAuth Custom Tabs, Login/Relaunch Persistence/Logout, Parent & Child CRUD + Cleanup, Book Library, Private Books + Real Vietnamese NFC OCR, Normal Reading Controls + Page Picker + Sample TTS + Silent Hardware Mic, Mid-Session Rotation & Background/Foreground, `retryMode` Balanced Grid + DB Completion, `/sessions`, `/reports/difficult-words` Grouping & Covers, Offline Branded Recovery Card, and Full Test-Data Cleanup).

## Cost and rollout

Android SDK, Gradle and GitHub Actions may be used within their free quotas; hosting a persistent Next.js server and FastAPI is an independent operational prerequisite and might carry costs or sleep/cold-start limits. GitHub Releases distributes the signed APK. Keep the release keystore and its credentials outside Git. Debug builds use the SDK's standard debug signing only.

## Historical deployment notes — Issue #152 (21/11/2026)

- **Proved in source:** `frontend/app/page.tsx` explicitly redirects `/` to `/login` using Next.js `redirect()`. The previous Android `verifyLiveFrontend` incorrectly required HTTP 200 at `/`; this fails on an otherwise valid 307 redirect. The Python/Gradle checks now accept a *strict same-origin* root-to-login redirect and require real ViRead HTML at `/login`.
- **Proved in connected Render:** `capstone1-ssd8.onrender.com` is a Python FastAPI web service, **not** a Next.js frontend. Project Hub at `trancuong3.github.io/capstone1/` is a static status dashboard, **not** a Next.js SSR host.
- **Unverified:** any other public Next.js frontend deployment, working auth/session, real device, or Android APK packaging. The `VIREAD_FRONTEND_URL` repository Actions variable must contain an independently verified origin; do not guess, use localhost, set the backend URL, or treat compilation with `example.org` as a live test.
- **Production readiness:** obtain a real, approved Next.js server deployment and confirm required browser-safe environment values, Supabase redirect settings and backend CORS separately before configuring the Android CI variable and running debug APK packaging. No production configuration is changed by this PR.
