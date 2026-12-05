# Ma trận quyền ViRead

`profiles.id` liên kết đến người dùng Supabase. Role ứng dụng gồm `parent` và `admin`. Một bé có `childprofiles.parentid`, không có phiên đăng nhập riêng. `anon`, `authenticated` và `service_role` là các role hạ tầng Supabase. Một admin đăng nhập từ browser vẫn dùng token người dùng.

| Thao tác | Khách / phiên hết hạn | Parent active | Admin active | Thiếu profile / inactive | Nơi thực thi |
| --- | --- | --- | --- | --- | --- |
| Đăng ký, login, yêu cầu thư reset | Được gửi qua Auth | Theo trạng thái phiên và trang | Theo trạng thái phiên và trang | Việc provider nhận yêu cầu không cấp quyền ứng dụng | Supabase Auth, form, callback |
| URL riêng của parent, dashboard | Chuyển đến login | Được | Điều hướng theo role | Từ chối | `frontend/app/(app)/layout.tsx`, `server-authorization.ts:91` |
| URL quản trị, parent directory | Chuyển tới admin login | Từ chối/điều hướng | Được | Từ chối | Layout admin, proxy, `profile.py:873` |
| Lấy/sửa profile gia đình, tạo/sửa/xóa bé qua API parent | 401 | Theo ID phụ huynh trong bearer và quyền sở hữu bé | Cổng parent yêu cầu role parent | 403 nếu JWT còn hợp lệ | `deps.py:461`, `profile.py:104`, `:326` |
| Đọc/sửa bé của gia đình khác qua API parent | 401 | 404 khi tra cứu theo cặp bé/chủ | Dùng luồng quản lý admin được cấp riêng | Từ chối | Repository lọc `id` và `parentid`, áp dụng cả avatar và học tập |
| Mời, sửa hoặc vô hiệu hóa phụ huynh | 401 | 403 | Được qua admin API | 403 | `deps.py:470`, `profile.py:1007`, `:1042`, `:1243` |
| Chuyển role, active qua cập nhật trực tiếp profile bằng JWT người dùng | Từ chối | Từ chối | Cùng giới hạn cột của authenticated | Từ chối | PostgreSQL GRANT theo cột và policy owner. Thao tác quản trị phải đi qua server kiểm quyền |
| SELECT profile bản thân trong PostgREST | Từ chối | Theo policy own | Theo policy own | Inactive vẫn có thể đọc dòng bản thân nếu có JWT và policy own cho phép | Dùng để biết trạng thái. Đọc dòng này không mở quyền vào API riêng |
| Sửa trường profile được phép qua PostgREST | Từ chối | Chỉ bản thân đang active | Chỉ bản thân đang active | Không cập nhật được | `20261120100000_supabase_security_hardening.sql`, `20261126140000_audit_grants_active_rls_and_storage_limits.sql:102` |
| Đọc musical profile được phép cho tài khoản hoạt động | 401 | Được theo service | Được theo service | 403 | `backend/app/api/routes/karaoke_practice.py:67` |
| Luyện Karaoke cho bé, ghi kết quả | 401 | Phải sở hữu bé và thỏa điều kiện tài nguyên | Quyền admin không thay thế quyền chủ bé ở luồng parent | Từ chối | Dependency parent, truy vấn theo chủ, regression foreign child |
| Truy cập trực tiếp bảng childprofiles qua PostgREST | Thu hồi quyền bảng | Thu hồi quyền bảng | Thu hồi quyền bảng đối với JWT ứng dụng | Thu hồi quyền bảng | Migration `20261126140000` liệt kê childprofiles trong nhóm chỉ qua backend. FastAPI lọc cả chủ sở hữu lẫn trạng thái active. |
| Quản trị/publish nội dung Karaoke | 401 | Từ chối | Theo API quản trị | Từ chối | `backend/app/services/karaoke_service.py`, kiểm tra role/active |
| Ghi object avatar / nhận URL đọc riêng tư | Từ chối ở API riêng | Qua API xác minh chủ sở hữu | Theo đúng endpoint được cấp | Từ chối | Bucket private, policy service-role; backend xác nhận đường dẫn rồi ký URL có hạn |

### Điểm quyết định quyền

1. Proxy loại header danh tính từ request bên ngoài. Supabase xác minh claims. Role/active của profile hiện hành đi qua header HMAC ngắn hạn gắn dấu vân tay cookie phiên, hoặc layout tự tra cứu. UI và navigation dùng kết quả để hiển thị.
2. Backend phân biệt lỗi thông tin xác thực (401), thiếu quyền (403), tài nguyên ngoại phạm vi (thường 404) và lỗi provider tạm thời (503). Actor lấy từ token đã xác minh. Cache danh tính token và cache quyền có vòng đời khác nhau. Xem `backend/app/api/deps.py:137`, `:408`, `:446`.
3. RLS và quyền cột giới hạn client Supabase. SQLAlchemy và credential đặc quyền có thể bỏ qua RLS tùy role/owner của kết nối. Các service phải kiểm tra actor, role, active và quan hệ sở hữu trước cả truy vấn dữ liệu lẫn ký URL. URL đã ký có thể còn đọc được đến khi hết hạn.
4. Hai lần kiểm tra tách biệt có thể thấy hai trạng thái khác nhau nếu admin đổi quyền giữa request đang chạy. Tác vụ đã hoàn thành và URL đã ký có vòng đời riêng. Staging cần kiểm tra request kế tiếp sau disable/đổi role ở cả Vercel lẫn Render.

[Regression ở backend và PostgreSQL](TEST_REPORT.md) · [Điều kiện triển khai](DEPLOYMENT_SECURITY_CHECKLIST.md)
