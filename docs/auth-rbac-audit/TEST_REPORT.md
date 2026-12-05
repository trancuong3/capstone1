# Bằng chứng kiểm thử Auth/RBAC

Ngày 05/12/2026, Windows, nhánh `fix/auth-rbac-final-audit` trên `7f9107c4` và working tree. Chạy lần lượt trên bản chép local của source đang sửa, npm ci theo lockfile, Python 3.12.10 và DB dùng một lần. Không nạp .env của dự án. Dùng dữ liệu giả, một worker cho frontend. PASS là có kết quả chạy thành công, FAIL là assertion hoặc lệnh còn lỗi, SKIP là chủ đích loại khỏi phạm vi, NOT RUN là chưa chạy, BLOCKED là thiếu điều kiện thực thi. Kết quả có phạm vi theo từng dòng.

| Gate | Trạng thái | Bằng chứng |
| --- | --- | --- |
| Vitest auth, Supabase, đăng ký duplicate, cache/coalescing | PASS | 28 file, 261 test đạt. Bao phủ form, role, admin, callback, session, logout, xử lý provider lỗi và widget. |
| Backend unit/integration | PASS | 76 test trong 39,707 giây, unittest. Bao gồm auth dependency, profiles, role matrix, API/service/ownership, CORS và một ca Karaoke foreign child. |
| Vitest cache API, cài đặt tài khoản, SDK parent/admin, callback | PASS | 7 file, 105 test. Có giao với suite 261 test nên không cộng hai số thành số test độc lập. Xác minh PATCH không retry sau đổi actor, đổi actor lúc khởi tạo và lần đầu đọc token hợp lệ. |
| FastAPI quản trị và Karaoke/Auth | PASS | 30 unittest admin API/service, import thành công app từ `app.sever`, thêm 1 pytest musical profile (401 nếu khách, 403 nếu inactive). pytest chỉ cảnh báo không ghi được cache phụ. Tổng cộng các lượt backend là 107 test đạt. |
| ESLint và i18n | PASS | ESLint toàn frontend 0 lỗi, 10 cảnh báo. i18n-check hoàn tất, 6.655 khóa mỗi locale. |
| Chromium browser | PASS | 9/9 ca theo kết quả gần nhất của từng ca. Lượt 8/9 đã đạt hai luồng đăng ký, đăng nhập admin, quên/reset mật khẩu, chặn truy cập sai quyền và mobile. Sau khi bổ sung fixture còn thiếu, lượt chạy riêng parent login đạt 1/1 và giữ assertion không có lỗi console. |
| Vitest cuối cho SDK và vòng đời request | PASS | 2 file, 62 test. Bao gồm lỗi `details.code` của SDK, nhận phiên đầu, hủy sau đổi tài khoản và retry. Có test trùng với các lượt phía trên. |
| Production build theo Vercel | PASS | `npm run build:hosting`, Next.js 16.4.6, Turbopack. Preflight đạt với origin fixture, compile 2,3 phút, TypeScript 95 giây, tạo 36/36 trang tĩnh với một worker. Route động, proxy và callback có trong kết quả build. |
| Revue finale | PASS | Prettier và ESLint đạt trên toàn bộ file TS/TSX/MJS thay đổi. `git diff --check` đạt. Đối chiếu bản sao dùng để chạy test với source. Hai cổng fixture đã đóng và các cluster PostgreSQL test đã dừng. |
| TypeScript | PASS | `npm run typecheck` chạy với generated types sau khi sửa hai page entry. |
| Node contracts và hosting preflight | PASS | 7 test header/cache/callback và hợp đồng liên quan. Thêm 9 test preflight về HTTPS, public key, signing key, fixture và callback origin production. |
| SQL PostgreSQL 17 | PASS | Chạy nội dung `supabase/tests/security_hardening_disposable.sql` trên cluster loopback riêng, SCRAM, DB `viread_security_ci`. Runner local dùng asyncpg xử lý include của psql. Kiểm trigger, role sync, SECURITY DEFINER, grants, RLS, cross-owner, inactive-owner và thu hồi quyền đọc/ghi trực tiếp bảng childprofiles cho cả anon và authenticated. Bản cuối kiểm thêm role/active từ metadata đăng ký bị bỏ qua và Auth/profile cùng rollback khi email trống. Đã dừng cluster. |
| Email qua SMTP, Supabase Auth/Storage và enforcement Turnstile thật | NOT RUN | Chưa có môi trường staging được cấp cho lần này. Mock SDK, SQL local và widget giả chỉ chứng minh ứng dụng xử lý đúng các kết quả đã mô phỏng. |
| Full Karaoke, OCR và tải lớn | SKIP | Chỉ kiểm các điểm tích hợp Auth/RBAC theo phạm vi đã thống nhất. |

### Các lệnh tương ứng trong checkout có dependency

- Frontend, từ `frontend` — `npx vitest run --maxWorkers=1 tests/auth tests/supabase test/register-duplicate-email.test.tsx tests/wave2-3-auth-cache-api.test.ts tests/api/coalesced-auth-and-cache.test.ts`.
- Backend, từ `backend` — `python -m unittest test_auth_dependency test_parent_profile_api test_security_api_authorization test_security_authorization_repository test_qa_security_rbac_matrix test_m1_auth_cors_voice_hardening test_phase3_security_hardening test_karaoke_practice.KaraokePracticeUnittestBridge.test_05_idor_blocks_foreign_child test_mobile_overhaul_backend_ocr_voice_perf.TestDashboardSummarySignedUrlCacheAndLightStartup.test_dashboard_summary_skips_auth_admin_and_batches_cached_signed_urls`.
- Kiểm thử bổ sung — `python -m unittest test_admin_parent_api test_admin_parents` và `python -m pytest -q test_karaoke_practice.py::test_musical_profile_requires_an_active_authenticated_account`.
- Chromium — từ `frontend`, dùng Playwright opaque-box, file `tests/e2e/opaque-box/cluster1-identity-auth-android.opaque.ts`, project desktop-chromium, 1 worker, 0 retry, bộ lọc `T1-F01-0[1-5]|T2-F01-0[245]|T1-F23-04`. Config local kế thừa `playwright.opaque-box.config.ts`, dùng Next dev webpack, Chromium headless shell revision 1243 cài sẵn, cổng loopback 3387 và 18187. Ca kích thước màn hình đặt trực tiếp 390×844 và 360×800. Auth provider và API được mô phỏng. Các ca login/navigation dùng fixture quyền cho SSR, còn điều kiện cấp quyền thật được kiểm độc lập qua unit, API và SQL.
- Build — `npm run build:hosting` với URL HTTPS giả của bộ kiểm thử được ánh xạ về loopback, publishable key giả và signing key sinh riêng cho lượt chạy. Kết quả không xác nhận các biến trong Dashboard của Vercel.
- SQL — trong CI, workflow `.github/workflows/supabase-security-hardening.yml` chạy SQL fixture trong DB disposable. Script có tạo role/schema test và thực thi cả rollback thử. Phải dùng DB riêng có thể xóa.

### Baseline và chẩn đoán

Baseline SSR có 4/10 ca đỏ khi profile thiếu hoặc sai kiểu active. Ca test registration, callback và service được cập nhật theo quy tắc nghiệp vụ mới có assertion về cả trạng thái UI và session. Khi máy test ép `NEXT_PUBLIC_SITE_URL` toàn cục, một số fixture callback/redirect không còn dùng được origin riêng của ca test. Chạy lại với biến scoped. jsdom cần mô phỏng showModal/close để kiểm vòng đời hộp thoại.

Bản snapshot backend đầu tiên thiếu thư mục `ai` cạnh `backend`, gây năm lỗi import. Bổ sung các source phụ thuộc và chạy lại suite. Với Windows sandbox, event loop Python có lúc dừng trong socketpair. Chạy loopback cục bộ được cấp quyền để lấy kết quả backend và PostgreSQL. Lỗi 500 giả lập được log trong negative test không làm gate thất bại.

Webpack trong sandbox lúc đầu bị Windows chặn tạo thư mục. Sau khi cấp quyền local, generated types chỉ ra lỗi TS2344 ở hai page entry. Typecheck trước đó thiếu hai bài mẫu JSON trong bản sao. Đã dùng đúng fixture từ repo và sửa chữ ký hai page. Không bỏ kiểm tra TypeScript.

Ca đổi actor trong khi SDK đang khởi tạo ban đầu nhận lỗi mạng sau khi cố gửi request. Sau bản sửa, test yêu cầu 401 trước khi gọi fetch. Lần chạy Chromium đầu đủ 9 ca ghi nhận hai lỗi ở màn dashboard sau login và trạng thái link recovery. Truy vết cho thấy lần công bố tài khoản đầu tiên cần được phân biệt với đổi tài khoản, còn lỗi link hết hạn của SDK ở trường `details.code`. Luồng E2E recovery nay tạo PKCE verifier bằng form quên mật khẩu. Lượt thứ hai đạt 8/9. Parent đã tải dashboard và nhận summary 200, assertion console còn phát hiện 404 từ GET /voice/voices do fixture thiếu endpoint. Đã nối fixture danh sách giọng có sẵn, giữ nguyên assertion về console và giao diện. Lần chạy cuối riêng T1-F01-02 đạt.

### Final review giới hạn ngày 05/12

- 11 regression đạt trên Python 3.12.10 với năm wheel mới. Ba ca `POST /profiles/` xác minh 401, 403 và 410, hai ca admin invite kiểm trigger và bù trừ. Sáu ca còn lại kiểm JPEG/PNG/WebP, ảnh mô tả tranh và luồng multipart của Karaoke. Import `app.sever:app`, nạp bộ CA và chuẩn hóa IDN đều đạt.
- 43 ca Vitest đạt trên bốn file về email trùng, callback, quyền SSR và Turnstile. Chín ca preflight hosting đạt, bao gồm thiếu origin production hoặc signing key.
- So với `7f9107c4`, 26 phép so sánh component và props của hai page đạt. Bao gồm thiếu query, autoplay, các mode hợp lệ, mode lạ, query dạng mảng và ID bé/sách/trang. Bằng chứng build và PostgreSQL ở trên là kết quả của lượt trước.

[Điều kiện còn mở trên staging](DEPLOYMENT_SECURITY_CHECKLIST.md)
