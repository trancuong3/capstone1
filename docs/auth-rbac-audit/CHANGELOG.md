# Thay đổi ngày 05/12/2026

Nhánh `fix/auth-rbac-final-audit`, nền `7f9107c4` sau merge Karaoke #255.

| Khu vực | Thay đổi và lý do |
| --- | --- |
| Registration | Thêm confirmation password, validation theo locale, khóa submit trước validation và bỏ field confirmation khi gửi SDK. Chuẩn hóa hai kiểu phản hồi duplicate về cùng trạng thái kiểm tra thư. Điều chỉnh fixture và assertion để kiểm đúng quy tắc người dùng đã chọn. |
| Authentication | Tách đọc role/active sang `lib/auth/profile-role.ts`. Áp cùng điều kiện ở SDK đăng nhập parent/admin, proxy, SSR và callback. Giới hạn origin production, cache và referrer của callback. Preflight Vercel kiểm origin production từ lúc build. Sửa nhận diện link recovery hết hạn từ trường details của SDK và kiểm callback với verifier do form quên mật khẩu tạo. |
| SSR và RBAC | Thay quyền trong cookie tái sử dụng bằng handoff HMAC v2 nội bộ gắn với cookie phiên hiện tại, sống 10 giây. Proxy xóa cookie role cũ. Server fallback đọc claims/profile khi cần. Backend đọc DB để cấp quyền và chỉ cache từ chối. Profile service từ chối khi thiếu trạng thái active. |
| HTTP client | Đánh dấu thế hệ tài khoản để ngăn retry hoặc nhận dữ liệu trả muộn sau khi đổi người dùng. Regression kiểm PATCH đang chờ khi đổi phiên. |
| Chống bot | Widget Turnstile tải theo nhu cầu, xử lý timeout/cancel và dọn hội thoại. Token chuyển qua Supabase SDK. Mở CSP cho origin challenge khi có site key và cập nhật biến mẫu. |
| Build | Cập nhật chữ ký entry point trang Karaoke và mô tả tranh theo PageProps của Next 16.4.6. Hai trang vẫn chấp nhận URL không có query và giữ nguyên cách chọn nội dung. |
| Cơ sở dữ liệu và test | Dùng migration trigger thật và policy active hiện hành trong fixture PG disposable. Cập nhật mock active cho các profile hợp lệ. Giữ các ca từ chối và bổ sung các trường hợp thiếu/sai trạng thái. |

### Comment tiếng Việt và tương thích

Comment bổ sung tập trung vào lý do khóa submit, phản hồi email trung tính, giá trị active hợp lệ, hạn và phạm vi handoff, retry sau đổi tài khoản, kiểm owner, giới hạn theo actor và vòng đời CAPTCHA. Các page, hook, provider, layout, router, schema và model đã có giải thích tiếng Việt tiếp tục dùng các kiểm tra chung. Các chú giải SQL mới nằm ở fixture kiểm thử. Final review bổ sung phản hồi 410 cho route tạo hồ sơ cũ và cập nhật năm pin backend. Thay đổi SQL nằm ở fixture dùng một lần.

Cookie role của bản trước được dọn khi request đi qua proxy. Production cần origin callback HTTPS và signing key riêng. Chi phí đọc profile tăng ở request có quyết định cấp quyền. CAPTCHA mặc định tắt. Staging cần xác minh SMTP, callback, giới hạn request và quyền trên dữ liệu thử. [Issue register](AUDIT_REPORT.md) · [Checklist](DEPLOYMENT_SECURITY_CHECKLIST.md)
