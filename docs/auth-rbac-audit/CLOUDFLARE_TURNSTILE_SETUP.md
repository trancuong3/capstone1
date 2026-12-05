# Bật Turnstile cho Supabase Auth

Mặc định `NEXT_PUBLIC_TURNSTILE_SITE_KEY` trống. Ứng dụng chỉ tải widget khi cần một thao tác mật khẩu và có site key. Các thao tác đã nối SDK gồm đăng ký, đăng nhập parent/admin, gửi thư khôi phục và xác minh mật khẩu hiện tại trong cài đặt. OAuth chuyển tiếp tới nhà cung cấp danh tính theo luồng hiện có.

### Cấu hình staging

1. Trong Cloudflare Dashboard, vào Turnstile, thêm widget cho ViRead staging, chọn Managed và khai báo chính xác hostname staging. Đặt tên phân biệt staging/production. Có thể tạo widget dù website dùng Vercel và Render. Giữ DNS và proxy theo cấu hình đang vận hành. [Cloudflare client rendering](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)
2. Lưu **site key** ở biến build của frontend staging `NEXT_PUBLIC_TURNSTILE_SITE_KEY`. Lưu **secret key** trực tiếp tại Supabase Dashboard của **project staging**, trong Authentication → Bot and Abuse Protection → CAPTCHA / Turnstile. Tên mục có thể thay đổi theo Dashboard. Giữ secret trong kho bí mật phù hợp, tránh gửi vào Git, chat, bundle frontend hoặc log. [Supabase Auth CAPTCHA](https://supabase.com/docs/guides/auth/auth-captcha)
3. Dùng Vercel Preview kết nối đúng Supabase staging và Render staging. Cập nhật/rebuild Preview sau khi đặt biến public. Kiểm Site URL, Redirect URLs, hostname widget, phiên bản build và CSP cho `https://challenges.cloudflare.com` ở script-src/frame-src. Bật enforcement tại Supabase staging khi frontend staging đã sẵn sàng.
4. Với local dùng cặp khóa thử chính thức của Cloudflare và Supabase local/staging riêng nếu kiểm từ đầu đến cuối. Dùng cặp luôn thành công và cặp luôn thất bại tương ứng theo bảng của Cloudflare. Khóa thử không dùng trên project thật. Unit test trong repo mô phỏng API widget để chạy offline. [Khóa test chính thức](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)

### Kiểm chứng trước khi bật production

| Thử nghiệm được phép trên staging | Kết quả cần ghi nhận |
| --- | --- |
| Đăng ký email mới và đã xác nhận | Sau widget, cùng màn hình kiểm tra thư khi bật email confirmation. Chỉ tài khoản mới dự kiến có tiến trình tạo profile mới. |
| Login parent, login admin, quên mật khẩu, xác minh mật khẩu cũ trong cài đặt | Widget xuất hiện đúng lúc, mỗi thao tác nhận token mới, role/luồng điều hướng giữ đúng. |
| Hủy/Escape, widget lỗi, kết nối bị gián đoạn hoặc hết hạn | Form thoát loading, hiện lỗi an toàn, có thể thử lại. Auth SDK chỉ được gọi sau khi nhận token. |
| Enforcement với khóa test từ chối | Supabase Auth từ chối yêu cầu, không tạo phiên. Lưu trạng thái UI/HTTP đã che token. |
| Trình duyệt desktop và Android | Hộp thoại có tên hiển thị, dùng được bằng bàn phím và cảm ứng. Script/iframe tải với CSP và chính sách cookie thực tế. |

Token dùng một lần, hết hạn sau 300 giây. Trình duyệt gửi `captchaToken` qua Supabase SDK. Supabase xác minh token với secret đã khai báo. Backend ViRead không tự gọi Siteverify lần thứ hai vì cùng một token chỉ dùng được một lần. Khi submit lại, widget cấp token mới. [Cloudflare server-side validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) · [Tích hợp của Supabase](https://supabase.com/docs/guides/auth/auth-captcha)

### Chuyển production và quay lui

Sau khi có biên bản staging, chủ dự án tạo cặp khóa production đúng hostname, đưa site key vào bản frontend và kiểm luồng với bản build đã phát hành trước khi bật enforcement tương ứng ở Supabase. Theo dõi tỷ lệ lỗi CAPTCHA và đăng nhập thành công, kể cả người dùng còn mở bản frontend cũ. Khi cần khôi phục, chủ dự án tắt enforcement ở Supabase trước, sau đó bỏ site key và rebuild frontend. Ghi nhận thời gian và người thao tác. Cấu hình dịch vụ, widget thực và browser Android thật vẫn chờ nghiệm thu.
