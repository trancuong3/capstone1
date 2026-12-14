<p align="center">
  <img src="android/app/src/main/res/drawable-nodpi/reading_owl.webp" width="112" alt="Cú ViRead đang đọc sách">
</p>

<h1 align="center">ViRead</h1>

<p align="center">
  <strong>Cùng con luyện đọc tiếng Việt, từ đánh vần đến đọc hiểu</strong>
</p>

<p align="center">
  <a href="https://viread-frontend.vercel.app/"><strong>Dùng thử trên web</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/trancuong3/capstone1/releases/latest"><strong>Tải bản Android</strong></a> &nbsp;·&nbsp;
  <a href="docs/DEVELOPMENT.md">Cài đặt trên máy</a>
</p>

ViRead giúp **học sinh từ lớp 1 đến lớp 5** tập đọc thành tiếng cùng ba mẹ. Khi gặp một tiếng khó, bé có thể xin nghe mẫu, tập đánh vần rồi đọc lại cả câu. Sau buổi đọc, ba mẹ xem những từ con còn vướng để cùng ôn vào lần sau.

<p align="center">
  <a href="https://github.com/trancuong3/capstone1/releases/tag/v0.3.0-android-ui">
    <img src="docs/github/viread-android-0.3.0.png" width="460" alt="Hai màn hình ViRead trên Android. Phụ huynh đăng nhập, chọn hồ sơ của bé rồi mở tủ sách gia đình.">
  </a>
</p>

## Thử một buổi đọc

1. **Chọn sách.** [Đăng nhập](https://viread-frontend.vercel.app/login) hoặc [tạo tài khoản phụ huynh](https://viread-frontend.vercel.app/register), chọn hồ sơ của bé rồi mở một cuốn sách trong thư viện.
2. **Đọc cùng bé.** Chọn đoạn đọc và cho phép dùng micro. Khi cần trợ giúp, bé có thể nói *“Cô ơi, đánh vần giúp con”*. Chẳng hạn, với tiếng **cá**, bé tập đọc *cờ – a – ca – sắc – cá* rồi quay lại câu chuyện.
3. **Cùng xem lại.** Bé trả lời câu hỏi đọc hiểu nếu bài có câu hỏi. Ba mẹ mở báo cáo để xem kết quả, nghe con đọc lại những từ cần luyện và chọn mục tiêu cho buổi sau.

Bản Android cần **Android 8.0 trở lên** và kết nối Internet. Nếu đang dùng bản 0.2.0, hãy xem [hướng dẫn nâng cấp](android/README.md) trước khi gỡ ứng dụng cũ.

## Từ trang sách đến bài luyện đọc

- **Thư viện gia đình** cho phép ba mẹ thêm sách riêng, quét trang và kiểm tra phần chữ nhận dạng được trước khi cho bé đọc.
- **Luyện đọc tiếng Việt** kết hợp giọng đọc mẫu, nhận dạng giọng nói và hướng dẫn ghép âm, vần, thanh. Bé có thể luyện riêng từng tiếng rồi đọc lại trong câu.
- **Theo dõi tiến bộ** lưu lịch sử theo từng hồ sơ. Ba mẹ có thể xem lại từng buổi, lập kế hoạch đọc theo tuần và đặt lịch nhắc.
- **Quản trị nội dung** hỗ trợ biên tập sách, soát lỗi nhận dạng văn bản (OCR) và duyệt từng phiên bản trang sách.

## Kiến trúc

| Thành phần | Công nghệ | Vai trò |
| --- | --- | --- |
| [Ứng dụng web](frontend/) | Next.js 16, React 19, TypeScript | Thư viện, phòng đọc, báo cáo và quản trị |
| [Ứng dụng Android](android/) | Java, Android WebView | Mở ứng dụng web, xử lý quyền micro, camera và chọn tệp |
| [API](backend/) | FastAPI, SQLAlchemy | Quản lý hồ sơ, phiên đọc, phân quyền và tổng hợp kết quả |
| [Dữ liệu](supabase/) | PostgreSQL, Supabase Auth và Storage | Xác thực, lưu dữ liệu học tập và tệp sách |
| [Xử lý trang sách](ocr_worker/) | PaddleOCR, VietOCR, Tesseract | Trích xuất văn bản để người biên tập kiểm tra |

Bản demo web chạy trên **Vercel**. [ViRead Project Hub](https://trancuong3.github.io/capstone1/) trên GitHub Pages là bảng theo dõi công việc của nhóm.

## Phát triển và đóng góp

- [Cài đặt, cấu hình và chạy thử](docs/DEVELOPMENT.md) · [Quy trình đóng góp](CONTRIBUTING.md)
- [Sơ đồ luồng đăng ký, đăng nhập, karaoke, luyện từ khó, tiến bộ và lịch sử đọc](docs/luong-hoat-dong/README.md)
- [Phương pháp hướng dẫn đánh vần và đọc thành tiếng](docs/reading/PEDAGOGY_AND_TUTOR_BEHAVIOR_SPEC.md) · [Hướng dẫn Hát vui](docs/karaoke-auto-import/KARAOKE_USER_GUIDE.md)
- [Cấu hình OCR](docs/admin-ocr-local-deployment.md) · [Ngôn ngữ giao diện](docs/features/internationalization/SUPPORTED_LANGUAGES.md) · [Phát hành Android](docs/android/RELEASE_SIGNING.md)

<details>
<summary>Ghi chú về dữ liệu kiểm thử</summary>

Dùng cơ sở dữ liệu phát triển riêng và dữ liệu mẫu khi kiểm thử. Theo lần kiểm tra ngày 20/11/2026, khóa ngoại `profiles.id → auth.users.id` đã được xác thực (`convalidated = true`). Trạng thái `NOT VALID` trong migration cũ chỉ phản ánh thời điểm tạo khóa.

</details>

<details>
<summary>Thành phần nhận dạng giọng nói</summary>

ViRead sử dụng [sherpa-onnx và mô hình Zipformer](frontend/public/wasm/sherpa/NOTICE.txt) để nhận dạng giọng nói tiếng Việt trên thiết bị. Hai thành phần này được phát hành theo [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).

</details>
