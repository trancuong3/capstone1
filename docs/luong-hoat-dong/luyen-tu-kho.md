# Luyện từ khó, đánh vần và tra nghĩa

[Quay về sơ đồ chung](README.md) · [Cách lưu lịch sử và tiến bộ](tien-bo-va-lich-su.md)

Khi điều tra lỗi, tách [phát mẫu và thu mic](giong-doc-va-micro.md) khỏi [chấm một lần đọc và xác định từ cần ôn](luyen-tu-va-cham-doc.md).

## 1. Theo dấu một từ

Giả sử bé lớp 2 chọn **làm** trong đoạn “...may bị gió làm rách quai nên...”. Thẻ luyện sử dụng ba giá trị khác nhau.

| Dữ liệu | Giá trị trong ca này | Dùng cho |
| --- | --- | --- |
| Từ được chọn | `làm` | Tiêu đề, tiếng cần đánh vần, từ tra nghĩa và từ lưu vào sổ |
| Cụm luyện | `làm rách quai` | Nhắc bé đọc lại và ghép vào cuối bài khi câu gốc đã bị cắt |
| Câu trích | `...may bị gió làm rách quai nên...` | Giúp chọn nghĩa phù hợp nếu đã xác nhận là sách trong danh mục công khai |

Trước đây cả bảy tiếng có thể đi vào trường `word`. [API từ điển](../../backend/app/api/routes/vocabulary_notebook.py) chỉ chấp nhận tối đa sáu tiếng trong trường này, nên tình huống trên có thể nhận lỗi 422. [Thẻ bài học](../../frontend/components/reading/phonics-lesson-card.tsx) cũng cần biết hồ sơ và lớp của bé để tra đúng dữ liệu.

```mermaid
flowchart TD
    A["Chọn bé, cuốn sách và từ cần luyện"] --> B["Tách từ, cụm luyện và câu trích"]
    B --> C["Đánh vần tiếng đang chọn"]
    C --> D["Đọc lại từ và ghép vào cụm"]
    B --> E["Mở Nghĩa và ví dụ"]
    E --> F{"Đã xác nhận nguồn công khai?"}
    F -->|Có| G["Tra từ kèm ngữ cảnh trong giới hạn"]
    F -->|Không| H["Chỉ tra từ và lớp của bé"]
    G --> I["Kiểm tra quyền hồ sơ và nội dung"]
    H --> I
    I --> J["Hiện nghĩa, ví dụ và nút nghe"]
    J -->|Bé chọn lưu| K["Ghi vào sổ từ của bé"]
    B -->|Bé đọc vào mic| L["Chấm lượt luyện và cập nhật lịch sử"]
```

## 2. Đánh vần

1. [Danh sách từ khó](../../frontend/components/reports/difficult-words-screen.tsx) lấy từ theo hồ sơ và khoảng ngày. [Dịch vụ từ khó](../../frontend/lib/api/difficult-word-service.ts) nhóm theo sách để các câu trích của cùng một từ không lẫn giữa hai cuốn.
2. [Bảng luyện](../../frontend/components/reports/difficult-word-practice-panel.tsx) gọi [shortWordContext](../../frontend/lib/reading/retry-word-recognition.ts) để nhắc bé đọc lại tối đa ba tiếng trong cùng câu. Khi **nghe đánh vần**, bước cuối ưu tiên câu ngắn còn nguyên. Bé chọn **mốt** thì nghe “ô, tờ, ốt” → “mờ, ốt” → “sắc, mốt” → “mốt” → “hai mươi mốt bông hoa”. Nếu cần đọc lại theo cụm, lời nhắc là **mốt bông hoa**. Khi mở nghĩa, từ tra vẫn là **mốt**. Với từ nhiều tiếng như **lung linh**, cả bài và phần tra nghĩa đều giữ trọn từ đã chọn.
3. [buildPhonicsLesson](../../frontend/lib/reading/phonics-lesson.ts) tách âm đầu, vần và dấu thanh. Với **làm**, năm bước nghe là **a, mờ, am** → **lờ, am, lam** → **huyền, làm** → **làm** → **làm rách quai**. Nếu không thể ghép theo quy tắc, màn luyện có thể dùng phân tích bổ sung hoặc đọc mẫu cả từ. Với từ hợp lệ như **robot**, bé vẫn xem được **Nghĩa và ví dụ** trong khi chờ phân tích hoặc khi chưa có mẫu. Lúc đó thẻ giữ nút **Nghe từ** và ẩn nút **Nghe đánh vần**.
4. Khi mở phần nghĩa lúc đang nghe bé đọc, màn luyện dừng mic và âm thanh cũ. Nếu lượt trước đã chuyển sang chấm hoặc lưu, ứng dụng vẫn để lượt đó hoàn tất. Chỉ bấm xem gợi ý không phát sinh một lần chấm mới.

## 3. Tra nghĩa và lưu vào sổ

[Dịch vụ sổ từ](../../frontend/lib/api/vocabulary-notebook-service.ts) gửi `POST /vocabulary/children/{child_id}/explain`. Ví dụ với sách công khai và hồ sơ lớp 2, phần thân yêu cầu là

```json
{
  "word": "làm",
  "context_sentence": "...may bị gió làm rách quai nên...",
  "grade_override": 2
}
```

- [Nguồn của từ](../../backend/app/services/difficult_words_service.py) lấy `visibility_scope` từ sách. Giao diện chấp nhận `CATALOG` hoặc giá trị cũ `PUBLIC_CATALOG` khi không có cờ sách riêng. Với sách riêng hoặc bản ghi chưa rõ nguồn, cả tra nghĩa và phân tích đánh vần đều bỏ câu trích. Với nguồn công khai, giao diện gửi tối đa 300 ký tự để tra nghĩa và 160 ký tự để phân tích đánh vần. Nếu quá giới hạn của từng nơi, giao diện thử dùng cụm ngắn chứa từ đích hoặc bỏ ngữ cảnh.
- [Dịch vụ giải nghĩa](../../backend/app/services/kid_glossary_service.py) kiểm tra chủ hồ sơ, chuẩn hóa Unicode và kiểm tra nội dung. Khi có ngữ cảnh, bỏ qua bộ nhớ đệm dùng chung chỉ có khóa từ và nhóm lớp. Thiếu bảng tra cứu tùy chọn vẫn cho phép xem lời giải sau khi đã xác minh quyền.
- Khi không lấy được lời giải phù hợp từ dịch vụ AI, ứng dụng có phần dự phòng theo lớp. Với **làm** ở lớp 1–2, ví dụ là “Gió làm chiếc chong chóng quay.” Từ chưa có mục soạn sẵn có thể nhận lời giải khái quát hơn.
- Bấm **Lưu vào sổ** gửi `POST /vocabulary/children/{child_id}/notebook` cùng lời giải và thông tin sách, trang nếu có. Mở lại [sổ từ](../../frontend/components/reading/vocabulary-notebook-drawer.tsx) để xem kết quả. Nếu lưu lỗi, vẫn giữ lời giải và cho phép lưu lại. Nếu tra nghĩa lỗi, chờ người dùng bấm thử lại.
- [Chấm lượt đọc](../../backend/app/services/difficult_words_service.py) đi qua `POST /system/difficult-words/{child_id}/practice/evaluate`. `request_id` giữ nguyên khi gửi lại cùng một lượt. `GET /system/difficult-words/{child_id}/practice/history` cho phép lọc theo `normalized_word`. Lưu một từ vào sổ và đọc đúng từ đó là hai thao tác riêng.

## 4. Đối chiếu giao diện và kiểm thử

| Máy tính | Điện thoại |
| --- | --- |
| ![Năm bước đánh vần trên máy tính](../qa/difficult-word-hints/desktop-spelling.png) | ![Các bước đánh vần trên điện thoại](../qa/difficult-word-hints/mobile-spelling.png) |
| ![Nghĩa và câu ví dụ trên máy tính](../qa/difficult-word-hints/desktop-meaning.png) | ![Nghĩa và câu ví dụ trên điện thoại](../qa/difficult-word-hints/mobile-meaning.png) |

Các ảnh dùng hồ sơ và lời giải giả lập. [Kiểm thử thẻ](../../frontend/test/difficult-word-glossary.test.tsx) kiểm tra tiếng có dấu, từ nhiều tiếng, nguồn riêng, đoạn dài, lỗi và thử lại. [Kiểm thử Chromium](../../frontend/test/browser/difficult-words.pw.ts) kiểm tra đủ năm bước, chữ không bị cắt, nội dung yêu cầu tra và lưu, cùng việc không phát sinh lượt chấm. [Ca nghe “mốt”](../../frontend/test/browser/local-voice-and-phonics.pw.ts) đối chiếu từng bước phát, kể cả câu cuối có đủ “Hai mươi”. [Kiểm thử API](../../backend/tests/test_feat6_vocabulary_notebook.py) kiểm tra quyền, ngữ cảnh, nhóm lớp và trường hợp thiếu bảng bổ trợ.
