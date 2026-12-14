# Đăng ký, xác nhận email và tạo hồ sơ đầu tiên

[Tra các luồng tài khoản](tai-khoan.md) · [Đăng nhập và vòng đời phiên](dang-nhap-va-phien.md) · [Sơ đồ toàn hệ thống](README.md)

## 1. Có ba bản ghi khác nhau

| Nơi lưu | Khi nào xuất hiện | Dùng để làm gì |
| --- | --- | --- |
| `auth.users` trong Supabase Auth | Nhà cung cấp tạo người dùng mới | Danh tính và trạng thái xác minh email. Biểu mẫu không tự ghi vào bảng này. |
| `public.profiles` | Trigger chạy sau khi thêm người dùng | ID trùng tài khoản, vai trò, trạng thái hoạt động, tên hiển thị và thông tin hồ sơ ứng dụng. |
| `childprofiles` | Phụ huynh gửi biểu mẫu tạo bé thành công | Mã bé riêng, `parentid`, biệt danh, lớp, thiết lập và ảnh. Phiên đọc, luyện từ và hát dùng mã bé. |

Có tài khoản nhưng chưa có bé là trạng thái hợp lệ. Có dòng trong `profiles` cũng chưa chứng minh đã xác nhận email, đã nhận phiên hay có quyền mở một hồ sơ bé cụ thể.

## 2. Thứ tự từ lần bấm Đăng ký

```mermaid
sequenceDiagram
    actor P as Phụ huynh
    participant F as RegisterForm
    participant S as AuthService
    participant A as Supabase Auth
    participant D as PostgreSQL
    P->>F: Nhập tên, email, mật khẩu và xác nhận
    F->>F: Khóa gửi lặp và kiểm tra trường
    F->>S: registerParent với ba trường cần thiết
    S->>A: signUp và địa chỉ quay về
    opt Tạo người dùng mới
        A->>D: Thêm auth.users
        D->>D: Trigger thêm profiles cùng ID và vai trò parent
    end
    alt Chưa cấp phiên hoặc phản hồi email trùng được xử lý chung
        S-->>F: email-confirmation-required
        F-->>P: Hướng dẫn kiểm tra hộp thư
    else Có phiên hợp lệ
        S-->>F: authenticated
        F->>S: getCurrentRole
        S->>A: Xác minh người dùng
        S->>D: Đọc role và active
        alt Đúng phụ huynh đang hoạt động
            F-->>P: Mở biểu mẫu tạo bé
        else Thiếu quyền hoặc lỗi sau xác thực
            F->>S: Dọn phiên và hiện thông báo
        end
    end
```

### Biểu mẫu và yêu cầu

1. [Trang /register](../../frontend/app/(auth)/register/page.tsx) dựng [AuthServiceProvider](../../frontend/components/auth/auth-service-provider.tsx) và [RegisterScreen](../../frontend/components/auth/register-screen.tsx). [resolveAuthRuntime](../../frontend/lib/utils/auth-scenario.ts) xử lý tham số kịch bản giao diện. Trên môi trường thật, tham số này không đổi dịch vụ xác thực thành bản mô phỏng.
2. [RegisterForm.onSubmit](../../frontend/components/auth/register-form.tsx) chặn gửi lặp bằng `registrationPending` trước khi gọi bộ kiểm tra. Biểu mẫu loại khoảng trắng thừa ở hai đầu tên và email, yêu cầu tên khác rỗng, email đúng dạng, mật khẩu ít nhất 8 ký tự và hai lần nhập trùng khớp. Khi đổi ngôn ngữ, biểu mẫu kiểm tra lại các ô đang có lỗi để cập nhật câu báo.
3. `submitRegistration` chỉ chuyển `displayName`, `email` và `password` cho [AuthService](../../frontend/lib/api/auth-service.ts). Ô xác nhận mật khẩu chỉ dùng trên máy. [registerParent](../../frontend/lib/supabase/auth-service.ts) đổi tên hiển thị sang `options.data.display_name`. Quyền phụ huynh do cơ sở dữ liệu cấp.
4. [getAuthCaptchaToken](../../frontend/lib/supabase/auth-challenge.ts) đọc cấu hình Turnstile công khai. Nếu đã bật, mỗi lần gửi phải lấy một kết quả mới. Đang có lượt xác minh thì không mở thêm. Hủy, rời trang hoặc quá hạn sẽ dọn hộp thoại và bộ lắng nghe. Trong cấu hình không dùng thử thách, hàm trả về mà không tạo hộp thoại.
5. `supabase.auth.signUp` nhận địa chỉ quay về `/login?auth_callback=signup`. Lúc yêu cầu kết thúc, biểu mẫu mở khóa trong `finally` để có thể sửa và gửi lại khi cần.

### Bước tạo hồ sơ phía cơ sở dữ liệu

- [Migration tạo trigger](../../supabase/migrations/20260928144208_phase4_auth_profiles.sql) đăng ký `on_auth_user_created_readalong` sau khi thêm dòng vào `auth.users`. [Migration bổ sung trạng thái hoạt động](../../supabase/migrations/20261013190000_admin_parent_active_status.sql) và [hàm yêu cầu email](../../supabase/migrations/20261018100000_require_email_for_auth_users.sql) cho biết dữ liệu được ghi. Cần đọc phiên bản hàm mới nhất khi đối chiếu môi trường.
- `handle_new_readalong_user` yêu cầu email khác rỗng, lần lượt xét tên từ `display_name`, `full_name` và `name`. Hồ sơ dùng `new.id` và vai trò `parent`. [Migration kiểm tra quyền](../../supabase/migrations/20261120100000_supabase_security_hardening.sql) ràng buộc cách gọi hàm. Không gọi hàm trigger từ trình duyệt.
- [API hồ sơ cũ](../../backend/app/api/routes/profile.py) đã ngừng tạo trực tiếp tài khoản. Đường xử lý này có thể trả 403 khi không đúng quyền hoặc 410 sau khi qua kiểm tra. Nếu điều tra trường hợp đăng ký xong nhưng thiếu hồ sơ, đối chiếu mã tài khoản và trigger trước khi kết luận lỗi tạo bé.

## 3. Mỗi phản hồi dẫn tới đâu

| Kết quả | Cách xử lý của dịch vụ và màn hình |
| --- | --- |
| Dữ liệu bị từ chối, ví dụ `weak_password` | `mapRegistrationError` đưa về nhóm `registration-validation`. Biểu mẫu báo cần sửa thông tin và không mở màn hình tạo bé. |
| `email_exists` hoặc `user_already_exists` | Dịch vụ trả `email-confirmation-required`. Giao diện dùng chung hướng dẫn kiểm tra email, tránh xác nhận công khai tài khoản nào đã tồn tại. Thông báo này không cam kết một email mới chắc chắn được gửi. |
| Có người dùng, chưa có `session` | Giữ tên và email trong trạng thái của `RegisterScreen`. Bấm sửa địa chỉ sẽ mở lại biểu mẫu với hai ô mật khẩu trống. |
| Thiếu người dùng, hoặc phiên trả về mang ID khác, hoặc có phiên nhưng danh sách danh tính rỗng | Dịch vụ trả lỗi an toàn. Chưa điều hướng vào khu vực học. |
| Có `session` và hồ sơ hợp lệ | Gọi `getCurrentRole`. Nếu là `parent` thì `router.replace("/children/new?from=register")`. Lỗi sau khi được cấp phiên kích hoạt dọn phiên. |
| Mở liên kết xác minh | [Trang đăng nhập](../../frontend/app/(auth)/login/page.tsx) nhận `auth_callback=signup`. [LoginForm](../../frontend/components/auth/login-form.tsx) phải có dịch vụ sẵn sàng và phiên thật rồi mới lấy vai trò. Đích đi theo quy tắc đăng nhập, thường là `/dashboard` với phụ huynh khi không có `next` hợp lệ. |

**Khác biệt cần nhớ.** Được cấp phiên ngay trên biểu mẫu đăng ký sẽ mở bước tạo bé. Mở liên kết xác nhận trong hộp thư đi qua trang đăng nhập. Nếu phụ huynh đã xác nhận nhưng chưa thấy biểu mẫu tạo bé, hãy xem danh sách hồ sơ của tài khoản trước khi thử đăng ký lại.

## 4. Tạo bé, tải ảnh và chọn bé

```mermaid
flowchart TD
    A["Mở /children/new"] --> B["Nhập biệt danh và chọn lớp 1–5"]
    B --> C["POST /profiles/children"]
    C --> D{"Máy chủ đã trả ID bé?"}
    D -->|Chưa| E["Xem lỗi phiên hoặc dữ liệu"]
    D -->|Có| F{"Có ảnh đã chọn?"}
    F -->|Có| G["Tải ảnh theo ID vừa nhận"]
    F -->|Không| H{"Vào từ đăng ký?"}
    G -->|Thành công| H
    G -->|Lỗi| I["Mở hồ sơ đã tạo và báo lỗi ảnh"]
    H -->|Có| J["Kho sách kèm childId"]
    H -->|Không| K["Chi tiết hồ sơ kèm thông báo đã tạo"]
    J --> L["Kiểm tra hồ sơ theo tài khoản đang mở"]
```

1. [Trang tạo bé](../../frontend/app/(app)/children/new/page.tsx) đọc `from=register`. [ChildProfileForm](../../frontend/components/children/child-profile-form.tsx) yêu cầu biệt danh khác rỗng và lớp là số nguyên 1–5. Lớp mặc định của biểu mẫu tạo mới là 2. Kiểm tra lớp đã chọn khi thấy danh sách bài hát hoặc mức giải nghĩa chưa phù hợp.
2. [ChildProfileScreen.handleSubmit](../../frontend/components/children/child-profile-screen.tsx) gọi [childService.create](../../frontend/lib/api/child-service.ts). `POST /profiles/children` gửi `alias`, `grade` và thiết lập nếu có. Dịch vụ dọn dữ liệu danh sách đã lưu tạm trước và sau thao tác thay đổi.
3. [require_parent_id](../../backend/app/api/deps.py) xác nhận danh tính và quyền. [Route create_child](../../backend/app/api/routes/profile.py) chuyển ID phụ huynh vào `ChildProfileService.create_child`. Phần xử lý hồ sơ bé và lớp truy cập dữ liệu nằm cùng tệp route. Xem [ChildProfile](../../backend/app/models/profile.py) để đối chiếu `parentid` và `grade`. Thành công trả 201 kèm hồ sơ.
4. Nếu có ảnh, client gọi `POST /profiles/children/{child_id}/avatar` sau khi đã nhận mã bé. Lỗi ảnh dẫn đến `/children/{id}?created=1&avatarError=1`. Hồ sơ đã được tạo. Chỉ cần xử lý lại ảnh trong [màn chi tiết](../../frontend/app/(app)/children/[childId]/page.tsx).
5. Tạo từ đăng ký thì đi đến `/books?childId={id}`. Tạo trong khu quản lý thì đi đến `/children/{id}?created=1`. [Danh sách bé](../../frontend/components/children/children-list-screen.tsx) tải lại các hồ sơ thuộc phụ huynh. [Thẻ hồ sơ](../../frontend/components/children/child-profile-card.tsx) có thể dùng để chọn trong ngữ cảnh học hoặc mở chi tiết trong ngữ cảnh quản lý.
6. [useValidatedSelectedChild](../../frontend/hooks/use-validated-selected-child.ts) chỉ lấy gợi ý từ `childId` trên URL nếu chưa có lựa chọn và chưa xử lý gợi ý này. Dùng dữ liệu còn mới theo đúng tài khoản hoặc tải `GET /profiles/children/{id}`. Yêu cầu trả về muộn bị bỏ qua nếu bé đã thay đổi. Với lỗi mất quyền hoặc hồ sơ không còn, ứng dụng xóa lựa chọn và chuyển về bước chọn lại. Lỗi mạng tạm thời cho phép thử lại.

## 5. Sửa thông tin sau khi tạo

- [Biểu mẫu phụ huynh](../../frontend/components/profile/parent-profile-form.tsx) lưu riêng tên, điện thoại, yêu cầu đổi email và ảnh. [ProfileService phía trình duyệt](../../frontend/lib/api/profile-service.ts) gửi tên và điện thoại qua API ứng dụng. Đổi email đi qua Supabase Auth, có thể phải xác nhận qua thư trước khi địa chỉ mới có hiệu lực.
- [ProfileService phía máy chủ](../../backend/app/services/profile_service.py) ghép hồ sơ trong cơ sở dữ liệu với trạng thái email từ [dịch vụ liên hệ](../../backend/app/providers/supabase_auth_contact_provider.py). Khi chưa đọc được liên hệ, không suy ra người dùng chưa xác nhận email. Nếu một bước lưu sau bị lỗi, [ParentProfileScreen](../../frontend/components/profile/parent-profile-screen.tsx) vẫn nhận các trường đã lưu qua `handlePartialSaved`.
- Sửa hồ sơ bé gửi `PUT /profiles/children/{id}`. Xóa và chỉnh ảnh là các thao tác riêng. Lấy hồ sơ dựa trên mã bé cùng mã phụ huynh. Một liên kết cũ không bảo đảm còn quyền truy cập khi đổi tài khoản.

## 6. Ca cần thử sau khi thay đổi

| Tình huống | Kết quả cần kiểm tra | Bài kiểm thử |
| --- | --- | --- |
| Bấm hai lần, hai mật khẩu lệch, đổi ngôn ngữ lúc có lỗi | Chỉ gửi một yêu cầu hợp lệ, báo lỗi ở đúng ô | [RegisterForm](../../frontend/tests/auth/register-form.test.tsx) |
| Email trùng và trả về không có phiên | Không tự vào tạo bé, không tiết lộ trạng thái địa chỉ | [Email trùng](../../frontend/test/register-duplicate-email.test.tsx) · [Dịch vụ Supabase](../../frontend/tests/supabase/auth-service.test.ts) |
| Mở liên kết xác nhận, phiên đến chậm | Chờ đủ phiên và vai trò, không điều hướng lặp | [Biểu mẫu đăng nhập](../../frontend/tests/auth/login-form.test.tsx) |
| Bé tạo xong nhưng ảnh lỗi, hồ sơ đã đổi | Giữ mã bé vừa tạo, tải lại đúng tài khoản | [Tạo và sửa bé](../../frontend/tests/children/child-profile-screen.test.tsx) · [API hồ sơ](../../backend/test_parent_profile_api.py) |
| Một trường phụ huynh đã lưu, trường sau lỗi | Phần đã lưu vẫn hiện đúng, biết trường nào cần thử lại | [Hồ sơ phụ huynh](../../frontend/tests/profile/parent-profile-screen.test.tsx) |

Chỉ dùng tài khoản thử và mã giả trong ví dụ. Khi ghi nhận sự cố, lưu bước, trạng thái HTTP và mã yêu cầu nếu có. Không chụp mật khẩu, mã phiên, liên kết email hay dữ liệu thật của bé.
