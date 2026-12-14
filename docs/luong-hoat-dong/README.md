# Luồng hoạt động của ViRead

Bắt đầu từ thao tác trên màn hình rồi lần theo tên hàm, đường dẫn API và bản ghi lưu kết quả. Mỗi tài liệu có sơ đồ và liên kết trực tiếp tới mã nguồn. Các đường dẫn API trong tài liệu được tính từ gốc API do ứng dụng cấu hình.

| Thao tác cần tìm | Điểm bắt đầu trong mã | Luồng chi tiết |
| --- | --- | --- |
| Đăng ký tài khoản phụ huynh | [RegisterForm](../../frontend/components/auth/register-form.tsx) → [registerParent](../../frontend/lib/supabase/auth-service.ts) | [Tạo tài khoản, xác nhận email và tạo hồ sơ bé](tai-khoan.md) |
| Đăng nhập hoặc chuyển tài khoản | [LoginForm](../../frontend/components/auth/login-form.tsx) → [AuthServiceProvider](../../frontend/components/auth/auth-service-provider.tsx) | [Mật khẩu, Google, Facebook, Android và kiểm tra vai trò](tai-khoan.md) |
| Chuẩn bị bài hát hoặc cho bé hát | [Không gian quản trị](../../frontend/components/admin/karaoke/karaoke-workspace-screen.tsx) → [Thư viện của bé](../../frontend/components/karaoke/karaoke-library-screen.tsx) → [Sân khấu](../../frontend/components/karaoke/karaoke-stage.tsx) | [Duyệt lời, phát nhạc, chấm điểm và lưu lượt hát](karaoke.md) |
| Lưu phiên đọc | [Chuẩn bị đọc](../../frontend/components/reading/reading-preparation-screen.tsx) → [ReadingScreen](../../frontend/components/reading/reading-screen.tsx) → [API đọc](../../backend/app/api/routes/reading.py) | [Trang đã đọc, lần đọc đầu, lượt luyện lại và đồng bộ ngoại tuyến](tien-bo-va-lich-su.md) |
| Xem tiến bộ và lịch sử của bé | [Lịch sử phiên](../../frontend/components/reports/session-history-screen.tsx) · [Báo cáo theo kỳ](../../frontend/components/reports/progress-report-screen.tsx) | [Nguồn dữ liệu, cách tính và kiểm tra sai lệch](tien-bo-va-lich-su.md) |
| Luyện từ khó | [Thẻ luyện](../../frontend/components/reports/difficult-word-practice-panel.tsx) → [Thẻ đánh vần và giải nghĩa](../../frontend/components/reading/phonics-lesson-card.tsx) | [Từ “làm”, câu ví dụ và cách lưu vào sổ](luyen-tu-kho.md) |

```mermaid
flowchart TD
    A["Tài khoản phụ huynh đã xác minh"] --> B["Chọn và kiểm tra hồ sơ bé"]
    B --> C["Phiên đọc sách"]
    B --> D["Lượt hát karaoke"]
    C --> E["Trang đã đọc, đánh giá và câu trả lời"]
    E --> F["Lịch sử phiên"]
    E --> G["Báo cáo tiến bộ"]
    E --> H["Từ cần luyện"]
    H --> I["Tra nghĩa và lưu vào sổ từ"]
    H --> J["Đọc lại và lưu lượt luyện"]
    J --> G
    D --> K["Lịch sử hát và báo cáo kỹ năng"]
```

## Đọc sâu theo tình huống

| Bạn cần kiểm tra điều gì? | Tài liệu và ví dụ |
| --- | --- |
| Phụ huynh đã xác nhận email nhưng chưa thấy hồ sơ bé | [Đăng ký và tạo hồ sơ](dang-ky-va-tao-ho-so.md) lần theo tài khoản xác thực, hồ sơ phụ huynh, hồ sơ bé và ảnh đại diện. |
| Đăng nhập thành công nhưng về sai trang hoặc mất quyền | [Đăng nhập và phiên](dang-nhap-va-phien.md) đi qua mật khẩu, Google, Facebook, Android, quyền quản trị, PIN và đăng xuất. |
| Bài đã tải lên nhưng bé chưa thấy trong thư viện | [Karaoke quản trị](karaoke-quan-tri.md) chỉ cách kiểm tra bản nháp, tác vụ xử lý, lời, âm thanh, bước duyệt và bản phát hành. |
| Bé hát xong, số sao trên sân khấu khác lịch sử | [Điểm karaoke và luyện tập](karaoke-diem-va-luyen-tap.md) phân biệt các chế độ, cách chấm lời, nhịp, điểm chi tiết, đọc vè và từ cần ôn. |
| Nghe mẫu sai giọng, mic thu cả lời phát hoặc chữ sáng lệch | [Giọng đọc và micro](giong-doc-va-micro.md) lần theo nguồn âm thanh, thời điểm thu và kết quả nhận dạng. |
| Đã đọc lại đúng mà điểm lần đầu chưa đổi | [Luyện từ và chấm đọc](luyen-tu-va-cham-doc.md) giải thích từ bị bỏ qua, kết quả chưa chắc chắn, cách chốt trang và từng lần luyện. |
| Cần tính lại điểm phụ huynh thấy trong báo cáo | [Tiến bộ chi tiết](tien-bo-chi-tiet.md) có ví dụ tính điểm, chọn kỳ, xử lý chỉ số còn thiếu, mục tiêu và kế hoạch đọc. |
| Không thấy buổi đọc hoặc lo lưu trùng sau khi có mạng | [Lịch sử và đồng bộ](lich-su-va-dong-bo.md) đi từ lúc mở phiên tới phân trang, xem lại, trả lời câu hỏi và gửi lại dữ liệu. |
| Muốn so số sao với kỹ năng hoặc dấu mốc của bé | [Hoạt động và thành tích](hoat-dong-va-thanh-tich.md) tính điểm từng trò, giải thích hộ chiếu đọc và ghi rõ các màn hình đã ngừng dùng. |
| Bé đã đọc nhưng gia đình vẫn nhận lời nhắc | [Nhắc đọc và thông báo](nhac-doc-va-thong-bao.md) phân biệt lịch trên thiết bị, cảnh báo khi đang đọc và email cho phụ huynh. |

## Cách lần theo lỗi

1. **Xác định đúng hồ sơ.** Xem [lựa chọn bé](../../frontend/hooks/use-validated-selected-child.ts) và [trạng thái tài khoản](../../frontend/components/reports/report-account-boundary.tsx). Đường dẫn có mã bé chỉ giúp chọn dữ liệu. API vẫn phải kiểm tra quyền.
2. **Xác định lần thao tác.** Với đọc sách, đối chiếu mã phiên, trang và bản trang. Với luyện từ, đối chiếu `request_id`. Với karaoke, đối chiếu `attempt_id` và phiên bản bài hát. Với đồng bộ, kiểm tra mã sự kiện và mã phiên trên thiết bị.
3. **Tách trạng thái giao diện khỏi kết quả lưu.** Nếu thiết bị còn chờ đồng bộ, kiểm tra [hàng đợi](../../frontend/lib/offline/offline-session-outbox.ts) trước. Nếu phiên đã có trên máy chủ, kiểm tra [chi tiết lịch sử](../../frontend/lib/api/session-service.ts) rồi mới so với [báo cáo của kỳ](../../frontend/lib/api/report-service.ts).
4. **Dùng dữ liệu mẫu để tái hiện.** Không đưa mật khẩu, mã đăng nhập, liên kết âm thanh riêng, giọng đọc hoặc thông tin thật của bé vào ảnh và nhật ký lỗi. Xem [hướng dẫn thiết lập môi trường](../DEVELOPMENT.md).

## Kiểm thử theo luồng

| Phần | Phía giao diện | Phía máy chủ |
| --- | --- | --- |
| Tài khoản | [Đăng ký](../../frontend/tests/auth/register-form.test.tsx) · [Đăng nhập](../../frontend/tests/auth/login-form.test.tsx) · [Dịch vụ xác thực](../../frontend/tests/supabase/auth-service.test.ts) | [Xác minh người dùng](../../backend/test_auth_dependency.py) |
| Karaoke | [Tự phát và chuyển nguồn âm thanh](../../frontend/test/karaoke-autopilot.test.tsx) | [Duyệt bài](../../backend/test_karaoke_processing_review.py) · [Lưu lượt hát](../../backend/test_karaoke_practice.py) |
| Phiên đọc | [Đọc và luyện lại](../../frontend/tests/reading/reading-screen.test.tsx) · [Câu hỏi sau khi đọc](../../frontend/tests/reading/post-finish-questions.test.ts) | [Báo cáo từng trang](../../backend/test_reading_comparison_service.py) · [Câu trả lời](../../backend/test_tutor_questions.py) |
| Lịch sử và tiến bộ | [Lịch sử](../../frontend/test/reading-history-ui.test.tsx) · [Đánh giá theo kỳ](../../frontend/tests/reports/child-progress-assessment.test.tsx) | [Lịch sử](../../backend/test_reading_history.py) · [Kỳ tự động](../../backend/test_automatic_reading_progress.py) · [Chỉ số](../../backend/test_child_progress.py) |
| Luyện từ khó | [Đánh vần và tra từ](../../frontend/test/difficult-word-glossary.test.tsx) · [Trình duyệt](../../frontend/test/browser/difficult-words.pw.ts) | [Từ khó](../../backend/test_difficult_words.py) · [Giải nghĩa và sổ từ](../../backend/tests/test_feat6_vocabulary_notebook.py) |
