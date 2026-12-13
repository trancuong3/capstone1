# Phát triển ViRead trên Windows

[Giới thiệu ViRead](../README.md) · [Quy trình đóng góp](../CONTRIBUTING.md) · [Hướng dẫn Android](../android/README.md)

Để trải nghiệm ứng dụng, bạn có thể [mở bản web](https://viread-frontend.vercel.app/). Các bước dưới đây dành cho người chạy mã nguồn và kiểm thử trên máy cá nhân.

## 1. Chuẩn bị môi trường

Cài Git, Python 3.12 x64, Node.js 22.13 trở lên, npm 10 trở lên và Windows Package Manager (`winget`). Chuẩn bị một dự án Supabase dành riêng cho phát triển với cơ sở dữ liệu đã có cấu trúc của ViRead. Bộ cài trên máy không tạo dự án Supabase.

Mở PowerShell và chạy các lệnh sau.

```powershell
git clone https://github.com/trancuong3/capstone1.git
Set-Location capstone1
.\requirements.ps1 -SkipOllama
```

Nếu PowerShell chặn tệp lệnh, chạy `Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned` trong cửa sổ hiện tại rồi thử lại.

[Bộ cài](../requirements.ps1) tạo môi trường Python trong `backend/.venv`, cài [thư viện máy chủ](../backend/requirements.txt), chạy `npm ci`, kiểm tra Tesseract 5 và bổ sung dữ liệu tiếng Việt khi cần. Bộ cài giữ lại các tệp cấu hình hiện có.

Tham số `-SkipOllama` giúp bỏ qua phần sửa văn bản bằng AI cục bộ. Nếu cần thử chức năng này, chạy `.\requirements.ps1` không kèm tham số. Cần Internet và vài GB dung lượng trống cho Ollama và mô hình `qwen3-vl:4b-instruct-q4_K_M`.

## 2. Cấu hình dịch vụ

| Tệp trên máy | Giá trị cần thiết |
| --- | --- |
| `backend/.env` | Cấu hình PostgreSQL, Supabase và dịch vụ cần kiểm thử theo [mẫu backend](../backend/.env.example). |
| `frontend/.env.local` | Điền `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` và đặt `NEXT_PUBLIC_API_URL=http://127.0.0.1:8000` theo [mẫu frontend](../frontend/.env.example). |

Chỉ đặt khóa quản trị Supabase, mật khẩu cơ sở dữ liệu và khóa dịch vụ AI ở phía máy chủ. Giữ tệp môi trường, token, liên kết có chữ ký và dữ liệu thật của trẻ ngoài Git.

Trong Supabase Authentication, thêm địa chỉ ứng dụng và các đường dẫn chuyển hướng `/login`, `/reset-password` vào danh sách cho phép. Dùng cùng thiết bị và trình duyệt khi yêu cầu rồi mở email xác nhận hoặc đặt lại mật khẩu. Xem [cách cấu hình đăng nhập qua mạng xã hội](SOCIAL_AUTH_SETUP.md) nếu cần.

## 3. Khởi động ứng dụng

Mở hai cửa sổ PowerShell tại thư mục gốc của kho mã. Trong cửa sổ thứ nhất, chạy API.

```powershell
Set-Location backend
.\.venv\Scripts\python.exe -m uvicorn app.sever:app --host 127.0.0.1 --port 8000 --reload
```

Tên mô-đun `app.sever` khớp với [tệp khởi động FastAPI](../backend/app/sever.py).

Trong cửa sổ thứ hai, chạy ứng dụng web.

```powershell
Set-Location frontend
npm run dev
```

Mở [localhost:3000](http://localhost:3000), đăng nhập bằng tài khoản thử nghiệm, tạo hồ sơ mẫu và chọn sách. Để thử nhận dạng giọng nói, cho phép trình duyệt dùng micro.

| Hiện tượng | Cách kiểm tra |
| --- | --- |
| Mở được biểu mẫu nhưng không vào được thư viện | Kiểm tra URL Supabase, tài khoản thử nghiệm và vai trò trong `public.profiles`. Trang `/login?state=default` chỉ mô phỏng giao diện trong môi trường phát triển và không tạo phiên đăng nhập. |
| Trang đã mở nhưng không tải được hồ sơ | Kiểm tra tiến trình API, địa chỉ `NEXT_PUBLIC_API_URL` và kết nối tới cơ sở dữ liệu phát triển. |
| Quét được trang nhưng không tự sửa chữ | Tách riêng bước OCR và thao tác **AI sửa**. Xem [cấu hình dịch vụ OCR và AI](admin-ocr-local-deployment.md). |

## Dữ liệu và phân quyền

[Router FastAPI](../backend/app/api/router.py) kết nối các nhóm API. Máy chủ xác minh phiên Supabase và kiểm tra quyền truy cập của người dùng trước khi trả dữ liệu riêng tư.

| Nhóm API | Mục đích |
| --- | --- |
| `/profiles/me`, `/profiles/me/contact-phone`, `/profiles/me/avatar` | Đọc và cập nhật hồ sơ của người đang đăng nhập |
| `/profiles/children`, `/profiles/children/{child_id}` | Quản lý hồ sơ bé thuộc tài khoản phụ huynh |
| `/profiles/admin/parents` | Quản lý tài khoản phụ huynh với quyền quản trị. Thao tác cũ `POST /profiles/` trả về HTTP 410. |
| `/system/progress/{child_id}` | Lấy báo cáo tiến bộ của bé |

[Thư mục migrations](../supabase/migrations/) lưu lịch sử thay đổi lược đồ. Kiểm tra trạng thái cơ sở dữ liệu đích trước khi áp dụng từng thay đổi. Đặc biệt, [migration ban đầu](../supabase/migrations/20260928144208_phase4_auth_profiles.sql) tạo khóa ngoại `profiles_id_auth_users_fkey` với `NOT VALID`. Lần kiểm tra ngày 20/11/2026 ghi nhận khóa đã được xác thực. Không chạy lại migration chỉ dựa vào dòng khai báo cũ.

## Email nhắc đọc

Để thử lịch nhắc trên máy, kiểm tra [lược đồ kế hoạch đọc](../supabase/migrations/20261104160000_reading_plans_and_email_reminders.sql), cấu hình SMTP thử nghiệm, khóa quản trị Supabase và `READING_REMINDER_APP_URL` trong môi trường backend. Dùng hộp thư thử nghiệm đã xác minh. Chạy tiến trình sau trong một cửa sổ riêng từ thư mục gốc.

```powershell
Set-Location backend
.\.venv\Scripts\python.exe -m app.jobs.reading_reminder_worker
```

[Tiến trình nhắc đọc](../backend/app/jobs/reading_reminder_worker.py) dùng múi giờ của lịch và ghi nhận trạng thái từng lần gửi. Khi kiểm tra lỗi SMTP, đối chiếu trạng thái gửi và `Message-ID` trước khi thử lại để tránh gửi trùng.

## Kiểm tra và đóng góp

Chọn bước kiểm tra phù hợp với phần đã sửa. Các lệnh sau chạy từ thư mục gốc.

```powershell
# Giao diện web
npm --prefix frontend run verify
npm --prefix frontend run build
npm --prefix frontend run test:e2e

# Cấu hình và tính toàn vẹn của kho mã
python -B scripts/validate_agent_config.py
python -B scripts/verify_repository_hygiene.py
```

Các bài kiểm thử tích hợp cần môi trường và dữ liệu thử nghiệm riêng. Xem [quy trình kiểm tra backend và mở pull request](../CONTRIBUTING.md) trước khi gửi thay đổi vào `main`.

- **Web và Android** · [Giao diện web](../frontend/README.md) · [Kiểm tra trên thiết bị](android/DEVICE_ACCEPTANCE.md) · [Ký APK](android/RELEASE_SIGNING.md)
- **Ngôn ngữ** · [Kiến trúc](features/internationalization/ARCHITECTURE.md) · [Độ phủ bản dịch](features/internationalization/TRANSLATION_COVERAGE.md) · [Thêm ngôn ngữ](features/internationalization/HOW_TO_ADD_LANGUAGE.md)
- **Vận hành** · [Triển khai với Render và Supabase](RENDER_SUPABASE_DEPLOYMENT.md) · [Cách cập nhật Project Hub trên GitHub Pages](../project-dashboard/README.md)
