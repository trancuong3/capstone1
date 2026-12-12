# Checklist nghiệm thu staging và triển khai

Tình trạng ngày 05/12/2026. Dấu trống nghĩa là cần bằng chứng từ người có quyền trên dự án đích. Lưu mã build, thời điểm, HTTP status, vai trò tài khoản thử và request ID. Che token, cookie, query callback và URL có chữ ký khỏi ảnh/log.

### Vercel — frontend

- [x] Repo có `frontend/vercel.json` và `frontend/scripts/verify-hosting-env.mjs`. Root `vercel.json` phục vụ cấu hình khác, cần chọn đúng thư mục dự án `frontend`.
- [ ] Phân biệt Preview / Production. Xác minh `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_API_URL` đúng dự án và HTTPS. Signing key `VIREAD_SSR_AUTH_SIGNING_KEY` là server-only, ngẫu nhiên, cùng giá trị cho mọi instance của cùng môi trường và khác môi trường khác.
- [ ] Đặt `NEXT_PUBLIC_SITE_URL` là origin HTTPS chính thức hoặc khai báo `VIREAD_ALLOWED_CALLBACK_ORIGINS` là danh sách origin tin cậy. Nếu để trống cả hai biến, Vercel Production dùng `VERCEL_PROJECT_PRODUCTION_URL` do Vercel cấp. Preview dùng hostname hệ thống thuộc deployment khi `VERCEL_ENV=preview`. Đối chiếu Supabase allowlist trước khi kiểm tra OAuth/PKCE.
- [ ] Chạy build:hosting với biến của môi trường đích. Kiểm package scripts, CI frontend/backend và Supabase disposable SQL trên chính revision dự kiến merge. Tắt `PLAYWRIGHT_AUTH_FIXTURES` và biến hỗ trợ test. Không đưa Supabase secret hay signing key vào NEXT_PUBLIC_*.
- [ ] Kiểm trên HTTPS rằng /, protected redirect và callback có cache phù hợp. Refresh và đăng xuất rồi điều hướng Back ở hai tab. Ghi nhận redirect đúng parent/admin, headers, Set-Cookie và hành vi khi phiên hết hạn.

### Render — FastAPI

- [x] `render.yaml` khai báo runtime Python, lệnh uvicorn `app.sever:app`, worker và biến cấu hình. Repo có allowlist CORS và giới hạn request theo actor.
- [ ] Xác minh đúng web service, `APP_ENVIRONMENT=production`, HTTPS API origin, `DATABASE_URL` và TLS/pooler đúng môi trường, `SUPABASE_URL`, key public và secret phía server. Kiểm role DB kết nối có BYPASSRLS/table owner và quyền SQL thực tế. Giới hạn quyền DB/Storage theo nhu cầu backend.
- [ ] Chỉ cho phép origin frontend/preview được phê duyệt trong `CORS_ALLOWED_ORIGINS`, rà regex nếu có. Xác nhận nguồn header proxy và điểm vào Render trực tiếp. Kiểm /health, docs/debug, phản hồi 401/403/429 và request ID với lượng nhỏ dữ liệu thử.
- [ ] Kiểm số worker, quota theo actor, giới hạn kích thước upload và chính sách quota khi scale. Đối chiếu lỗi 503 từ lần Karaoke trước bằng request ID với log Render và trạng thái migration trước khi đóng sự cố.

### Supabase — Auth, DB và Storage

- [ ] Auth URL Configuration khớp Site URL và redirect cụ thể cho web/preview/recovery và các callback Android được dự án hỗ trợ. Kiểm email confirmation đang bật, minimum password phía Auth ít nhất 8, SMTP, hạn link và rate limits phù hợp.
- [ ] Tạo tài khoản thử mới, đăng ký lại bằng email đã xác nhận. Cả hai thấy cùng màn hình. Mở thư mới cùng browser giữ PKCE, kiểm đúng ID, một profile parent active và không tự gán quyền. Thử thư hết hạn, yêu cầu lại, đăng nhập sai và reset cho đúng tài khoản. Không lưu link thật vào báo cáo.
- [ ] So sánh migration đã áp dụng với `20260928144208`, `20261018100000`, `20261120100000`, `20261125120000`, `20261126140000` và migration bucket liên quan. Kiểm trigger còn gắn auth.users, search_path cố định, grants theo cột và các policy active/owner. Lệnh SQL fixture chỉ chạy trên DB dùng một lần.
- [ ] Dùng hai parent và một admin thử ở staging. Parent A thấy đúng bé A, parent B bị từ chối với bé A. Admin vào quản trị, parent không vào được bằng URL trực tiếp hoặc API. Khóa hoặc hạ quyền tài khoản thử và kiểm request tiếp theo trên tab cũ. Khôi phục dữ liệu thử theo quy trình của nhóm.
- [ ] Kiểm private buckets, kích thước/MIME, owner/prefix khi ký URL và thời hạn URL. Nghiệm thu lại các mục còn mở sau merge Karaoke gồm hồ sơ bé hai tab, musical profile theo role, audio thật qua Storage, admin lưu/mở lại bài và âm thanh dừng trên thiết bị. [Biên bản trước](../karaoke-auto-import/KARAOKE_TEST_REPORT.md)
- [ ] Nếu muốn bật chống bot, hoàn tất [quy trình Turnstile](CLOUDFLARE_TURNSTILE_SETUP.md) bằng project staging riêng.

### Điều kiện trước merge và phát hành

- [ ] Reviewer duyệt diff, kết quả [kiểm thử](TEST_REPORT.md), quy tắc signup trung tính và việc tăng số lần đọc DB cho quyết định cấp quyền.
- [ ] Kiểm access log đã che định danh để phát hiện client bên ngoài repo còn gọi `POST /profiles/`. Với tài khoản thử, admin nhận 410 ở route cũ và mời được phụ huynh qua `POST /profiles/admin/parents`; đối chiếu đúng một profile có ID bằng Auth ID.
- [ ] Chủ sở hữu dependency ghi nhận hướng xử lý các advisory còn mở. Đính kèm kết quả CI và staging thật trước khi ghi nhận ba module đã nghiệm thu trên hạ tầng triển khai.
