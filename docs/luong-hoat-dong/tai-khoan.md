# Đăng ký và đăng nhập

[Quay về sơ đồ chung](README.md) · [Hồ sơ bé và lịch sử đọc](tien-bo-va-lich-su.md)

Để đối chiếu từng bước, xem [đăng ký, email xác nhận và tạo hồ sơ](dang-ky-va-tao-ho-so.md) hoặc [đăng nhập, phân quyền, khôi phục mật khẩu và kết thúc phiên](dang-nhap-va-phien.md).

## 1. Đăng ký tài khoản phụ huynh

```mermaid
flowchart TD
    A["/register · RegisterForm"] --> B{"Tên, email và hai ô mật khẩu hợp lệ?"}
    B -->|Chưa| C["Giữ biểu mẫu và báo lỗi ở trường cần sửa"]
    B -->|Có| D["registerParent → Supabase Auth signUp"]
    D -->|Tạo người dùng mới| E["Trigger tạo profiles cùng ID, vai trò parent"]
    D -->|Phản hồi cần xác nhận| F["Hiện hướng dẫn kiểm tra email"]
    E --> G{"Supabase đã cấp phiên?"}
    G -->|Chưa| F
    F -->|Mở liên kết| H["/login?auth_callback=signup"]
    H --> I["Chờ phục hồi phiên rồi kiểm tra vai trò"]
    G -->|Có| J{"Hồ sơ đang hoạt động và là parent?"}
    J -->|Có| K["/children/new?from=register"]
    J -->|Không| L["Dọn phiên vừa tạo và báo lỗi"]
```

1. [RegisterForm](../../frontend/components/auth/register-form.tsx) kiểm tra tên hiển thị, email, mật khẩu tối thiểu 8 ký tự và hai lần nhập trùng nhau. Biểu mẫu khóa thao tác gửi trước khi kiểm tra. Chỉ tên, email và mật khẩu đầu tiên đi vào `registerParent`.
2. [Dịch vụ Supabase](../../frontend/lib/supabase/auth-service.ts) gọi `signUp`, kèm tên hiển thị và địa chỉ xác nhận. Khi cấu hình [Turnstile](../../frontend/lib/supabase/auth-challenge.ts), mỗi lần gửi lấy một mã xác minh mới. Với một số phản hồi email trùng, ứng dụng cũng chuyển sang hướng dẫn kiểm tra hộp thư để tránh tiết lộ tài khoản đã có.
3. Khi có bản ghi mới trong `auth.users`, [trigger](../../supabase/migrations/20260928144208_phase4_auth_profiles.sql) gọi [handle_new_readalong_user](../../supabase/migrations/20261018100000_require_email_for_auth_users.sql). Cơ sở dữ liệu yêu cầu email, dùng cùng ID và gán vai trò phụ huynh. [API tạo hồ sơ trực tiếp cũ](../../backend/app/api/routes/profile.py) đã ngừng phục vụ. Hồ sơ bé được tạo ở bước riêng.
4. Có phiên ngay thì biểu mẫu xác minh vai trò trước khi mở trang tạo bé. Nếu phải xác nhận email, [RegisterScreen](../../frontend/components/auth/register-screen.tsx) chỉ giữ tên và email. Khi quay lại, [LoginForm](../../frontend/components/auth/login-form.tsx) chờ trạng thái `ready` và phiên thật rồi chọn đích theo vai trò.

## 2. Đăng nhập và mở trang được bảo vệ

```mermaid
flowchart TD
    A["/login"] --> B["Email và mật khẩu"]
    A --> C["Google hoặc Facebook"]
    B --> D["signInWithPassword"]
    C --> E["Trình duyệt xác nhận → /auth/callback"]
    E --> F["Đổi mã PKCE, xác minh người dùng và email"]
    D --> G["Đọc profiles.role và active theo ID"]
    F --> G
    G -->|Không đủ điều kiện| H["Dọn phiên và báo lỗi an toàn"]
    G -->|Hợp lệ| I["sanitizeNextPath chọn trang đúng vai trò"]
    I --> J["Proxy kiểm tra phiên và chuyển tiếp cookie"]
    J --> K["Layout gọi requireAppRole"]
    K --> L["Tải hồ sơ, danh sách bé và phiên gần nhất"]
```

| Điểm cần lần theo | Cách xử lý |
| --- | --- |
| [Đăng nhập bằng mật khẩu](../../frontend/components/auth/login-form.tsx) | Biểu mẫu chặn bấm gửi liên tiếp. Sau khi có phiên, `getCurrentRole` xác minh người dùng và đọc hồ sơ đang hoạt động. Nếu bước sau đăng nhập lỗi, biểu mẫu dọn phiên vừa tạo. |
| [Callback cho đăng nhập mạng xã hội](../../frontend/app/auth/callback/route.ts) | Chọn địa chỉ ứng dụng được phép, nhận mã rồi đổi lấy phiên. Nếu thiếu email hoặc hồ sơ hợp lệ, trả về đăng nhập với mã lỗi giới hạn. Đích `next` từ truy vấn hoặc cookie phải qua [quy tắc điều hướng](../../frontend/lib/auth/route-policy.ts). Đích mặc định là `/dashboard` cho phụ huynh và `/admin/books` cho quản trị viên. |
| [Android](../../android/app/src/main/java/vn/viread/android/MainActivity.java) | Ứng dụng mở trình duyệt ngoài để đăng nhập. [Cổng cục bộ](../../android/app/src/main/java/vn/viread/android/OAuthLoopbackServer.java) đối chiếu mã ngẫu nhiên của lượt đăng nhập. [TrustedNavigation](../../android/app/src/main/java/vn/viread/android/TrustedNavigation.java) kiểm tra liên kết quay về. WebView giữ thông tin PKCE nên việc đổi mã diễn ra trong ngữ cảnh đó. |
| [Đăng nhập quản trị](../../frontend/lib/supabase/admin-auth-service.ts) | Trang `/admin/login` yêu cầu hồ sơ `admin` đang hoạt động. Khi nhận tài khoản phụ huynh, dịch vụ hủy phiên cục bộ và trả lỗi thiếu quyền. |
| [Proxy](../../frontend/proxy.ts) và [xác minh phía máy chủ](../../frontend/lib/auth/server-authorization.ts) | Proxy làm mới cookie, chuyển thông tin đã ký gắn với cookie hiện tại. Layout xác minh lại và đọc hồ sơ nếu thiếu vai trò. Thiếu phiên thì chuyển sang đăng nhập, sai khu vực thì trở về trang phù hợp. |
| [API dùng chung](../../frontend/lib/api/api-client.ts) và [FastAPI](../../backend/app/api/deps.py) | API nhận Bearer token. Backend xác minh ID rồi kiểm tra vai trò và quyền truy cập dữ liệu ở từng chức năng. Khi nhận 401, client thử lấy token mới một lần. [Bộ quản lý phiên trình duyệt](../../frontend/lib/api/browser-auth.ts) dùng chung lần làm mới và bỏ kết quả nếu tài khoản đã đổi. |

## 3. Khi đổi tài khoản, đổi bé hoặc quên mật khẩu

- [AuthServiceProvider](../../frontend/components/auth/auth-service-provider.tsx) lắng nghe sự kiện trước khi khôi phục phiên. Khi đổi tài khoản, ứng dụng dọn dữ liệu đọc ngoại tuyến, lựa chọn bé, media riêng và bộ nhớ đệm của phụ huynh trước. Các tab khác cũng nhận thông báo.
- [AppStoreProvider](../../frontend/components/providers/app-store-provider.tsx) giữ ID được chọn riêng với hồ sơ đã xác minh. Nếu phụ huynh đổi từ bé A sang bé B trong lúc tải, phản hồi của A không được ghi vào lựa chọn của B.
- [AppShell](../../frontend/components/layout/app-shell.tsx) yêu cầu mở khóa nếu đang ở chế độ trẻ em. Khi đăng xuất, ứng dụng dọn dữ liệu cục bộ và về `/login`. Lượt đọc ngoại tuyến chưa gửi có thể bị xóa khi đăng xuất. Nên đồng bộ trước khi đổi tài khoản.
- [Quên mật khẩu](../../frontend/components/auth/forgot-password-form.tsx) gửi liên kết đến `/reset-password`. [Màn hình đặt lại](../../frontend/components/auth/reset-password-screen.tsx) chờ sự kiện khôi phục. Dịch vụ đối chiếu ID người nhận trước khi cập nhật. Khi người dùng đã đăng nhập và muốn đổi mật khẩu, [cài đặt tài khoản](../../frontend/components/settings/account-settings-screen.tsx) dùng bước xác thực lại mật khẩu cũ riêng.
