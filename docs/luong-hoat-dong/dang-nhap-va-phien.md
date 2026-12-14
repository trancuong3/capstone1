# Đăng nhập, kiểm tra quyền và kết thúc phiên

[Luồng tài khoản](tai-khoan.md) · [Đăng ký và tạo bé](dang-ky-va-tao-ho-so.md) · [Lịch sử và đồng bộ](lich-su-va-dong-bo.md) · [Mục lục](README.md)

Khi gặp lỗi “đăng nhập được nhưng không thấy lịch sử”, lần theo bốn câu hỏi. Supabase đã cấp phiên cho ai? Hồ sơ ứng dụng còn hoạt động với vai trò nào? Trang được mở có đúng khu vực của vai trò đó? API có xác nhận bé và phiên đọc thuộc gia đình này?

## 1. Mở biểu mẫu và nhận lại phiên cũ

1. [Trang /login](../../frontend/app/(auth)/login/page.tsx) đọc `auth_callback`, `next` và `oauth_error`. Chỉ `signup` kích hoạt nhánh xác nhận đăng ký. Chỉ `email_required` và `oauth_failed` được nhận làm thông báo OAuth. [LoginScreen](../../frontend/components/auth/login-screen.tsx) có thể gọi `GET /health` ở nền với `credentials: "omit"` để đánh thức API. Lỗi của lần gọi này không quyết định kết quả đăng nhập.
2. [Client Supabase trong trình duyệt](../../frontend/lib/supabase/client.ts) dùng `skipAutoInitialize`. [AuthServiceProvider](../../frontend/components/auth/auth-service-provider.tsx) đăng ký `onAuthStateChange` trước `initialize()` để nhận cả phiên đầu và sự kiện khôi phục mật khẩu. Provider ghi `session`, `lastEvent`, ID người dùng và trạng thái khôi phục. Khi rời trang, nó hủy đăng ký và bỏ kết quả đến muộn.
3. `ready` cho biết bước khởi tạo đã xong. `INITIAL_SESSION` có thể đến sau, hoặc không có phiên. Mở `/login?auth_callback=signup` chỉ tự chuyển trang khi có cả trạng thái sẵn sàng lẫn phiên, không có lỗi đang hiển thị và không gửi biểu mẫu. Nếu thiếu phiên, người dùng vẫn có thể đăng nhập bằng mật khẩu.
4. [LoginForm](../../frontend/components/auth/login-form.tsx) khóa gửi trước khi giao diện sẵn sàng, khi đang khởi tạo, xử lý liên kết xác nhận, gửi mật khẩu hoặc mở nhà cung cấp. `signInPending.current` khóa ngay trong sự kiện, kể cả khi hai lần bấm đến trước lần React vẽ lại.

## 2. Mật khẩu và đích đến

```mermaid
sequenceDiagram
    actor P as Người dùng
    participant F as LoginForm
    participant S as Dịch vụ xác thực
    participant A as Supabase Auth
    participant D as profiles
    P->>F: Gửi email và mật khẩu
    F->>F: Khóa gửi lặp và kiểm tra trường
    F->>S: signIn
    S->>A: signInWithPassword kèm thử thách nếu được bật
    alt Thông tin bị từ chối hoặc thiếu phiên
        S-->>F: Nhóm lỗi an toàn
        F-->>P: Giữ biểu mẫu, cho thử lại
    else Đã nhận phiên
        F->>S: getCurrentRole
        S->>A: getUser
        S->>D: Tìm role và active theo ID đã xác minh
        alt Hồ sơ phù hợp
            S-->>F: parent hoặc admin
            F->>F: Lọc next, thay URL và làm mới trang
        else Lỗi hoặc thiếu quyền sau đăng nhập
            F->>S: Dọn phiên cục bộ
            F-->>P: Báo lỗi, không mở dữ liệu bé
        end
    end
```

- Biểu mẫu loại khoảng trắng hai đầu email, kiểm tra định dạng và yêu cầu mật khẩu từ 8 ký tự. [signIn](../../frontend/lib/supabase/auth-service.ts) dùng [passwordCaptchaOptions](../../frontend/lib/supabase/auth-challenge.ts) khi được cấu hình. `email_not_confirmed`, `invalid_credentials`, `user_banned` và `user_not_found` đều chuyển thành `invalid-credentials`. Chỉ dựa vào câu báo trên màn hình sẽ không phân biệt được bốn trường hợp này.
- `getCurrentRole` đối chiếu người dùng qua `getUser()` rồi đọc `profiles.role, active` theo chính ID đó. [readProfileRole](../../frontend/lib/auth/profile-role.ts) nhận `active` bằng `true` hoặc `1` và vai trò `parent` hoặc `admin`. Không có người dùng thì không có vai trò. Thiếu hồ sơ hợp lệ thì dịch vụ dọn phiên. Nếu một bước sau `signIn` thất bại, biểu mẫu cũng cố đăng xuất và giữ thông báo lỗi ban đầu.
- Đủ quyền thì `routeAuthenticatedUser` xóa cookie đích OAuth, gọi `replace(sanitizeNextPath(...))` và `refresh()`. Với liên kết xác nhận, callback kiểm tra màn hình còn hiệu lực sau khi chờ vai trò.
- [/admin/login](../../frontend/components/admin/admin-login-screen.tsx) dùng [dịch vụ quản trị](../../frontend/lib/supabase/admin-auth-service.ts) riêng. Sau khi nhận phiên, dịch vụ đọc cả `displayname`, kiểm tra vai trò quản trị đang hoạt động. Nếu truy vấn hồ sơ lỗi thì đăng xuất cục bộ và trả lỗi chung. Nếu hồ sơ không đủ điều kiện thì đăng xuất và trả `forbidden`.

| Đường dẫn dự định mở | Vai trò đã kiểm tra | Đích do [sanitizeNextPath](../../frontend/lib/auth/route-policy.ts) chọn |
| --- | --- | --- |
| `/sessions?page=2#list` | `parent` | Giữ nguyên đường dẫn, truy vấn và phần sau dấu thăng. |
| `/admin/books` | `parent` | `/dashboard` |
| `/reports` | `admin` | `/admin/books` |
| Không có đích, địa chỉ ngoài ứng dụng, đường dẫn xác thực hoặc đường dẫn không thuộc khu vực được bảo vệ | Bất kỳ vai trò hợp lệ nào | Trang mặc định của vai trò. |

`/admin` có quy tắc chuyển hướng riêng tại proxy. Phân biệt việc truy cập trực tiếp địa chỉ này với mặc định của `sanitizeNextPath` khi đăng nhập thành công.

## 3. Google, Facebook và Android

1. `handleSocialSignIn` kiểm tra đích tương đối trước khi ghi `viread_auth_next` tối đa 600 giây. Mở nhà cung cấp thất bại thì xóa cookie và cho bấm lại. `signInWithOAuth` xin `openid email profile` với Google, `email` với Facebook.
2. Trên web, [GET /auth/callback](../../frontend/app/auth/callback/route.ts) chọn địa chỉ ứng dụng tin cậy. Không xác định được địa chỉ thì trả 503 và không đổi mã. Khi có tham số `next`, route dùng giá trị đó trước cookie, sau đó vẫn phải lọc đích. Cookie chỉ được xét nếu truy vấn thiếu `next`.
3. Có lỗi từ nhà cung cấp hoặc thiếu mã thì về đăng nhập với `oauth_failed`. Khi có mã, `exchangeCodeForSession` đổi mã dùng một lần lấy phiên. Bước `getUser` cần người dùng và email có nội dung. Nếu không đạt, route dọn phiên và báo `email_required`. Hồ sơ lỗi hoặc bất hoạt dẫn tới `oauth_failed`.
4. Đủ quyền thì chuyển tới đích phù hợp và xóa cookie đích. Nhánh trả lỗi về đăng nhập cũng xóa cookie này, chỉ giữ lại đường dẫn trở về hợp lệ. Phản hồi callback yêu cầu không lưu đệm.
5. Trên Android, `resolveDefaultOAuthRedirectUrl` nhận biết WebView ViRead, tạo mã ngẫu nhiên riêng cho lượt đăng nhập và chọn địa chỉ cục bộ `127.0.0.1:3000/auth/callback`. [MainActivity](../../android/app/src/main/java/vn/viread/android/MainActivity.java) mở trình duyệt ngoài. [OAuthLoopbackServer](../../android/app/src/main/java/vn/viread/android/OAuthLoopbackServer.java) đối chiếu mã của lượt đang chờ, [TrustedNavigation](../../android/app/src/main/java/vn/viread/android/TrustedNavigation.java) kiểm tra địa chỉ và ứng dụng chuyển kết quả về WebView giữ thông tin PKCE. WebView mới có thể hoàn tất việc đổi mã.
6. Một nhánh khác của callback web nhận `app_shell=android` trên trình duyệt ngoài và chuyển dữ liệu hợp lệ sang `viread://auth/callback`. Không thực hiện thêm một lần đổi mã trong trình duyệt ngoài. Khi tái hiện lỗi, ghi rõ đường quay về đã dùng và có mở lại đúng ứng dụng hay không.

## 4. Từ trang đã mở đến API của bé

```mermaid
flowchart TD
    A["Yêu cầu trang được bảo vệ"] --> B["Proxy xác minh phiên và chuyển tiếp cookie"]
    B --> C{"Có danh tính?"}
    C -->|Không| D["Trang đăng nhập phù hợp kèm next"]
    C -->|Có| E["Layout xác minh dữ liệu đã ký hoặc đọc lại phiên và hồ sơ"]
    E --> F{"Vai trò đúng khu vực?"}
    F -->|Sai khu vực| G["Trang chủ của vai trò"]
    F -->|Không xác minh được| D
    F -->|Đúng| H["Mở màn hình và gọi API kèm Bearer"]
    H --> I{"API xác minh danh tính và quyền"}
    I -->|401| J{"Có token khác và vẫn cùng tài khoản?"}
    J -->|Có, chưa thử lại| H
    J -->|Không hoặc đã thử| K["Trả lỗi phiên cho màn hình"]
    I -->|403| L["Báo thiếu quyền"]
    I -->|503| M["Dịch vụ xác minh chưa sẵn sàng"]
    I -->|Đạt| N["Kiểm tra bé, phiên đọc và tài nguyên cụ thể"]
```

| Lớp kiểm tra | Dữ liệu đọc và quyết định |
| --- | --- |
| [Proxy Next.js](../../frontend/proxy.ts) và [updateSession](../../frontend/lib/supabase/proxy.ts) | Xác minh `getClaims`, chuyển cookie sau khi làm mới cho cả request và response. Ở các đường dẫn cần vai trò, đọc `profiles` theo `sub`. Nếu chưa lấy được vai trò, để bước máy chủ kiểm tra tiếp. Chuyển hướng vẫn phải giữ cookie vừa cập nhật. |
| [Thông tin chuyển tiếp nội bộ](../../frontend/lib/auth/ssr-auth-cache.ts) | Header nội bộ đã ký gắn với dấu vân tay cookie hiện tại và hạn 10 giây cho lần chuyển tiếp. Đây là hạn của thông tin giữa proxy và máy chủ, độc lập với hạn của phiên Supabase. |
| [Layout phụ huynh](../../frontend/app/(app)/layout.tsx) và [layout quản trị được bảo vệ](../../frontend/app/admin/(protected)/layout.tsx) | [requireAppRole](../../frontend/lib/auth/server-authorization.ts) dùng thông tin đã xác minh. Nếu thiếu danh tính thì thử lấy `claims.sub` từ phiên, nếu thiếu vai trò thì đọc lại hồ sơ. Không có danh tính hợp lệ sẽ về `/login` hoặc `/admin/login`. Sai khu vực sẽ về trang chủ của vai trò thực. |
| [authedRequest](../../frontend/lib/api/api-client.ts) và [browser-auth](../../frontend/lib/api/browser-auth.ts) | Đính kèm Bearer token. Khi gặp 401, xóa token tạm và dùng chung lượt làm mới nếu nhiều yêu cầu cùng lỗi. Chỉ thử lại xác thực một lần khi nhận token khác, yêu cầu còn hiệu lực và tài khoản chưa đổi. Cơ chế thử lại khi máy chủ khởi động chậm có điều kiện riêng. Đường tải tệp nhị phân xử lý 401 riêng. |
| [FastAPI](../../backend/app/api/deps.py) | `get_current_parent_id` xác minh token qua Supabase hoặc kết quả xác minh ngắn hạn. Hàm này trả ID danh tính. `require_parent_id` và `require_admin_id` kiểm tra tiếp vai trò đang hoạt động trong cơ sở dữ liệu. [Bộ nhớ đệm vai trò](../../backend/app/database/role_cache.py) có thể giữ kết quả từ chối giữa các yêu cầu. Việc cấp quyền cần tra hồ sơ hiện tại. |
| [Chọn bé](../../frontend/hooks/use-validated-selected-child.ts) và API chức năng | Mã bé trên URL giúp khôi phục lựa chọn. API vẫn phải đối chiếu `parentid` và tài nguyên. Nếu đổi bé khi đang tải, giữ kết quả của lựa chọn mới. Kiểm tra riêng trường hợp phiên đọc thuộc bé khác trong cùng gia đình. |

**Cách phân biệt lỗi.** Thiếu hoặc sai token thường dẫn tới 401. Vai trò không phù hợp dẫn tới 403 ở bước phân quyền. Dịch vụ xác minh tạm thời không dùng được có thể trả 503. Tài nguyên ngoài phạm vi còn có thể trả 404 ở bước truy vấn. Kiểm tra endpoint phát sinh lỗi trước khi đề nghị người dùng đổi mật khẩu.

## 5. Quên mật khẩu và đổi mật khẩu đang dùng

| Bước | Mở liên kết quên mật khẩu | Đổi trong cài đặt |
| --- | --- | --- |
| Bắt đầu | [Biểu mẫu quên mật khẩu](../../frontend/components/auth/forgot-password-form.tsx) gọi `requestPasswordReset` và `resetPasswordForEmail`, đích `/reset-password`. | [Cài đặt tài khoản](../../frontend/components/settings/account-settings-screen.tsx) gửi mật khẩu hiện tại và mật khẩu mới cho `changePassword`. |
| Xác nhận danh tính | [ResetPasswordScreen](../../frontend/components/auth/reset-password-screen.tsx) cần ngữ cảnh `PASSWORD_RECOVERY`. Dịch vụ ghi ID người dùng của sự kiện. Một phiên đăng nhập thông thường không đủ để đặt lại mật khẩu. | Dịch vụ lấy ID và email hiện tại, dùng client riêng không lưu phiên để xác thực lại mật khẩu cũ. ID vừa xác thực phải trùng ID ban đầu. |
| Trước khi ghi | [ResetPasswordForm](../../frontend/components/auth/reset-password-form.tsx) yêu cầu từ 8 ký tự và hai ô trùng nhau. `resetPassword` gọi `getUser` và so với ID đã ghi. | Đọc lại `getUser` trên phiên chính để chặn trường hợp đổi tài khoản trong lúc xác thực lại. |
| Ghi và kết thúc | `updateUser` thành công thì xóa ngữ cảnh khôi phục, đăng xuất cục bộ và hiện màn hình thành công. Sự kiện đăng nhập hoặc đăng xuất thông thường cũng xóa ID khôi phục. | `updateUser` đổi mật khẩu trên phiên chính. Nhánh dọn dẹp đăng xuất client xác thực lại. |
| Không tiếp tục được | Phân biệt `expired-recovery-context` với ngữ cảnh không hợp lệ. Xin liên kết mới từ màn hình lỗi. | Kiểm tra mật khẩu hiện tại và người dùng còn giữ phiên. Nếu ID không còn trùng, không ghi mật khẩu. |

## 6. Khóa chế độ trẻ em và đổi tài khoản

- [AppShell](../../frontend/components/layout/app-shell.tsx) mở [hộp thoại PIN](../../frontend/components/security/parent-pin-modal.tsx) cho thao tác thiết lập, quản lý hoặc mở khóa. [Dịch vụ gia đình](../../frontend/lib/api/family-pedagogy-service.ts) đọc `GET /profiles/me/pin-status`, đặt hoặc sửa bằng `PUT /profiles/me/pin`, kiểm tra bằng `POST /profiles/me/pin/verify` và xóa bằng `DELETE /profiles/me/pin`. [Dịch vụ máy chủ](../../backend/app/services/family_pedagogy_service.py) theo dõi số lần sai. Sai 5 lần sẽ bị khóa 300 giây.
- [Trạng thái khóa](../../frontend/lib/security/child-mode-lock.ts) gắn với ID phụ huynh trong `sessionStorage`. PIN có 4 chữ số. Các trang quản lý như `/settings`, `/children`, `/reports`, `/sessions` cần mở khóa khi chế độ trẻ đang bật. Riêng `/reports/difficult-words` và các đường dẫn con vẫn cho bé vào luyện. Việc mở khóa không thay đổi vai trò tại API.
- Nếu bấm đăng xuất lúc đang khóa, `handleSignOut` mở hộp thoại và dừng lượt xử lý đó. Khi thực sự đăng xuất, ứng dụng dọn lựa chọn và dữ liệu theo tài khoản, media riêng, giọng đọc, lịch nhắc trên Android, tác vụ và gói đọc. Tiếp theo dịch vụ gọi `signOut({ scope: "local" })` rồi giao diện về `/login`. Nếu đăng xuất lỗi, màn hình có thể đã dọn một phần dữ liệu cục bộ.
- Khi nhận `SIGNED_OUT` hoặc ID thay đổi, provider xóa bộ nhớ đệm và báo đổi tài khoản cho các tab khác. [AppStoreProvider](../../frontend/components/providers/app-store-provider.tsx) tách ID đã chọn khỏi hồ sơ được xác minh. [ReportAccountBoundary](../../frontend/components/reports/report-account-boundary.tsx) tạo lại màn báo cáo khi đổi phụ huynh. [Quá trình dọn dữ liệu ngoại tuyến](../../frontend/lib/offline/offline-hygiene.ts) có thể xóa cả lượt chưa gửi. **Đồng bộ trước khi đăng xuất hoặc chuyển tài khoản.**

### Khi quản trị viên ngừng kích hoạt tài khoản

[Dịch vụ quản trị phụ huynh](../../backend/app/services/admin_parent_service.py) kiểm tra quyền và hồ sơ đích trước khi gọi [kho dữ liệu phụ huynh](../../backend/app/repositories/admin_parent_repository.py). Thao tác này đổi `Active` từ 1 thành 0 trên hồ sơ phụ huynh, giữ lại lịch sử của gia đình. Sau khi ghi thành công, hệ thống xóa thông tin vai trò và xác thực đã lưu tạm cho tài khoản đó. Khi kiểm tra quyền ở yêu cầu kế tiếp, cần đối chiếu cả trạng thái hồ sơ trên máy chủ, kể cả khi thiết bị vẫn giữ phiên đăng nhập.

## 7. Ca kiểm tra có thể chạy lại

| Thao tác | Điều cần quan sát | Bài kiểm thử |
| --- | --- | --- |
| Mở liên kết xác minh, phiên về chậm hoặc bấm hai lần | Chỉ một lần điều hướng hợp lệ, không gửi lặp | [Provider](../../frontend/tests/auth/auth-service-provider.test.tsx) · [LoginForm](../../frontend/tests/auth/login-form.test.tsx) |
| Trở về từ Google hoặc Facebook, thiếu email, `next` sai khu vực | Đích đúng vai trò, lỗi nằm trong nhóm cho phép | [OAuth](../../frontend/tests/auth/oauth-callback.test.ts) · [Điều hướng](../../frontend/tests/auth/route-policy.test.ts) · [Android](../../android/app/src/test/java/vn/viread/android/OAuthLoopbackBridgeTest.java) |
| Phụ huynh dùng cổng quản trị, phiên đổi trong khi tải | Từ chối cổng quản trị, không ghi kết quả cũ sang phiên mới | [Admin](../../frontend/tests/supabase/admin-auth-service.test.ts) · [Proxy và layout](../../frontend/tests/auth/proxy-and-server-auth.test.ts) · [FastAPI](../../backend/test_auth_dependency.py) |
| Nhiều lệnh cùng trả 401 | Dùng chung lần làm mới, kiểm tra tài khoản trước khi dùng kết quả | [API và bộ nhớ đệm](../../frontend/tests/api/coalesced-auth-and-cache.test.ts) · [API client](../../frontend/test/api-client.test.ts) |
| Liên kết đặt lại hết hạn, đổi mật khẩu trong cài đặt | Phân biệt lỗi liên kết với lỗi xác thực lại | [Đặt lại](../../frontend/tests/auth/reset-password-screen.test.tsx) · [Cài đặt](../../frontend/tests/settings/account-settings-screen.test.tsx) · [Dịch vụ](../../frontend/tests/supabase/auth-service.test.ts) |
| Chế độ trẻ em và đăng xuất | Mở khóa trước, dọn phiên cục bộ và dữ liệu theo người dùng | [PIN](../../frontend/tests/settings/parent-pin-settings.test.tsx) · [Đăng xuất](../../frontend/tests/auth/parent-logout.test.tsx) |

Khi báo lỗi, chỉ cần tên bước, mã HTTP và mã yêu cầu nếu có. Không đính kèm token, cookie, PIN, mật khẩu, mã OAuth hay liên kết khôi phục.
