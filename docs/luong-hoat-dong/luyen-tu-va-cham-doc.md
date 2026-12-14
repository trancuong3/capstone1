# Từ lời bé đọc đến kết quả từng từ

[Tiến bộ và lịch sử](tien-bo-va-lich-su.md) · [Đánh vần, giải nghĩa và sổ từ](luyen-tu-kho.md) · [Điểm theo kỳ](tien-bo-chi-tiet.md) · [Trò chơi và thành tích](hoat-dong-va-thanh-tich.md) · [Giọng đọc và mic](giong-doc-va-micro.md)

Cùng một tiếng “làm” xuất hiện hai lần trên một trang có thể có **hai kết quả đọc** vì có hai mã vị trí. Trong danh sách ôn, các lần gặp được gom theo **từ đã chuẩn hóa**. Trong sổ từ, bé có thể lưu nghĩa của từ mà chưa đọc lại lần nào.

## 1. Mic, lời đọc mẫu và kết quả nhận dạng

```mermaid
flowchart TD
    A["Mở phiên, trang và bản nội dung"] --> B["Bắt đầu lượt nghe"]
    B --> C{"Lời nhận dạng thuộc lượt đang chờ?"}
    C -->|Đã đổi trang hoặc đang phát mẫu| D["Bỏ kết quả không dùng được"]
    C -->|Đúng lượt| E{"Lệnh trợ giúp hay lời trong bài?"}
    E -->|Xin hỗ trợ| F["Đọc mẫu hoặc đánh vần, ghi nhận trợ giúp"]
    F --> B
    E -->|Lời đọc| G["Căn từng tiếng vào vị trí trong sách"]
    G --> H{"Có đủ căn cứ cho từ đang đọc?"}
    H -->|Đang đánh vần| I["Chờ phần ghép tiếng tiếp theo"]
    I --> B
    H -->|Đủ hoặc đã đến lúc chốt| J["Giữ bằng chứng theo mã từ"]
    J --> K{"Trang có lời đọc?"}
    K -->|Có| L["Chốt lần đầu theo mã trang và bản trang"]
    K -->|Chưa| M["Không tự tạo báo cáo toàn lỗi"]
    L --> N["Đọc lại, xem báo cáo hoặc vào luyện từ"]
```

1. [ReadingScreen](../../frontend/components/reading/reading-screen.tsx) quản lý phiên, trang, bản trang và lời nhận dạng theo từng đoạn. [Bộ điều khiển đọc tự động](../../frontend/lib/reading/reading-automation.ts) kiểm tra `runId`, `pageId`, `revisionId` và mã từ. Nó bỏ kết quả lúc trợ lý đang phát mẫu. [isEvidenceSuspended](../../frontend/lib/utils/reading-state.ts) liệt kê các giai đoạn cần ngừng thu bằng chứng như tạm dừng, đang nối mạng lại, đổi trang và chốt phiên.
2. [Lệnh bằng giọng nói](../../frontend/lib/reading/voice-intent.ts) và [yêu cầu trợ giúp](../../frontend/lib/reading/word-help.ts) xét cả câu đang đọc để hạn chế ngắt nhầm một câu trong truyện. [Chuẩn hóa tiếng Việt](../../frontend/lib/reading/vietnamese-text.ts) giữ dấu và đưa các cách mã hóa tương đương về NFC.
3. [Căn lời đọc trực tiếp](../../frontend/lib/reading/realtime-alignment.ts) theo dõi con trỏ, từ đã khớp, lặp và lệch. Khi bé đánh vần qua nhiều đoạn, [matchPhonicsSpelling](../../frontend/lib/reading/phonics-spelling.ts) cần âm gợi ý hợp lệ và tiếng đích. Giữ phần còn dang dở để kết quả tiếp theo có thể ghép vào cùng vị trí. Đọc lặp từ đích đơn thuần chưa đủ để kết luận bé đánh vần.
4. [gradeWord](../../frontend/lib/reading/word-grading.ts) phân loại để quyết định luyện lại trên giao diện. `MATCH` sau khi được giúp thành `ASSISTED`. Đọc thay từ cho `RETRY`, bỏ qua có thể là `SKIPPED`. Khi bé đã bỏ qua, kết quả khớp về muộn không tự chuyển thành tự đọc đúng. [wordStateForPage](../../frontend/lib/reading/word-presentation.ts) còn xét kết quả tự sửa, từ đang luyện, từ chưa giải quyết và từ được hỗ trợ trước khi tô màu.
5. Với lượt ngắn, [xử lý âm thanh](../../frontend/lib/reading/short-word-audio.ts) loại tín hiệu im lặng đã đo được. Không giải mã được trên máy vẫn có thể giữ tệp gốc cho bộ xử lý khác. [Độ tin cậy của nhận dạng](../../frontend/lib/reading/recognition-evidence.ts) và [bộ chấm từ ngắn](../../frontend/lib/reading/word-practice-engine.ts) quyết định khi nào dùng bản nghe trên máy, khi nào cần nguồn khác và khi nào nên xin bé đọc lại. Lần nhận dạng có gợi từ cần đủ căn cứ vì chính lời gợi có thể ảnh hưởng kết quả.

## 2. Chốt trang và tính điểm lần đầu

- `capturePageAssessment` lấy từng `word_id` theo bản trang, ưu tiên lỗi gốc trong hàng chờ luyện rồi xét đọc sai, bỏ sót, đúng và chưa đủ bằng chứng. Có thể kèm dấu hiệu lặp, ngập ngừng và tự sửa trong lúc đọc. `freezeCompletedPageAssessment` giữ dữ liệu cho lần gửi đầu. Mở lại trang đã chốt không tạo lần đầu mới.
- `POST /reading/sessions/{session_id}/compare` đi qua [dịch vụ giao diện](../../frontend/lib/api/comparison-service.ts) và [ReadingComparisonService.compare](../../backend/app/services/reading_comparison_service.py). Phải có lời đọc, đúng cặp `page_id` và `page_revision_id`. Khi `finalize=true` cần đủ mỗi mã từ đúng một lần trong `initial_assessment`. Thiếu hoặc thừa trả 422. Chưa chốt thì không gửi trường bằng chứng lần đầu.
- [Căn chỉnh trên máy chủ](../../backend/app/services/text_alignment.py) giữ vị trí trong sách và trong lời nhận dạng. `MATCH` là khớp, `SUBSTITUTE` là đọc thay, `DELETE` là thiếu, `INSERT` là đọc thêm. Khi chốt, ngưỡng xét ngập ngừng được truyền là 2 giây, khi so sánh tạm là 1 giây. Bước chốt còn loại khoảng nghỉ ngay trước câu mới khi có văn bản nguồn.
- Máy chủ đọc lại phiên dưới khóa trước khi lưu. Cùng trang, bản trang, lời đọc và bằng chứng tương đương thì trả báo cáo đã có. Thay đổi lần đã chốt hoặc đề nghị chốt mới khi phiên đã đóng có thể trả 409. Xem [kho báo cáo](../../backend/app/repositories/reading_comparison_repository.py) và [bảng readingcomparisonreports](../../backend/app/models/reading_comparison_report.py).
- [aggregate_assessment](../../backend/app/services/reading_assessment.py) đọc bản có `assessment_version = 1`, kiểm tra cấu trúc và chỉ lấy một bộ hợp lệ cho mỗi cặp trang và bản trang. Không có bộ đạt thì `assessment` trống. Một phiên có thể đã hoàn tất nhưng chưa chấm được.

| Kết quả đã chốt | Tác động đến tỷ lệ đúng lần đầu |
| --- | --- |
| `CORRECT` | Cộng một vào tử và mẫu số. |
| `MISPRONUNCIATION` hoặc `OMISSION` | Cộng một vào mẫu và nhóm lỗi ban đầu. |
| `UNCERTAIN` | Giữ để theo dõi chất lượng nhận dạng, loại khỏi cả tử và mẫu. |
| Nghe mẫu, luyện lại hoặc xem nghĩa sau khi chốt | Xét ở phần trợ giúp và luyện lại. Không sửa tử hoặc mẫu của lần đầu. |

**Công thức.** Gọi `Đ` là số từ đúng, `S` là số từ đọc sai và `B` là số từ bỏ sót. Số từ được chấm bằng `Đ + S + B`. Điểm là `int(100 × Đ / (Đ + S + B) + 0,5)`. Mẫu bằng 0 thì không có điểm.

**Ví dụ thực hành.** Trên 10 vị trí, bé đọc đúng 6, sai 2, bỏ sót 1 và còn 1 chưa nghe rõ. Phần tổng hợp ghi 9 vị trí đã chấm và 67 điểm. Nếu bé tự sửa một lỗi, đọc đúng lỗi thứ hai sau khi nghe mẫu và sai ba lần ở từ bỏ sót thì kết quả như sau.

| Trường | Giá trị | Vì sao |
| --- | --- | --- |
| `first_pass_correct` và `first_pass_incorrect` | 6 và 3 | Lần đầu được giữ nguyên. |
| `self_corrected_words` | 1 | Chỉ một lỗi được xác nhận đúng mà không cần trợ giúp. |
| `unresolved_words` | 2 | Lấy ba lỗi gốc trừ một từ tự sửa. Có cả từ đã đọc được sau trợ giúp. |
| `retry_attempts` | 5 | Hai lượt được xác nhận và ba lượt thất bại ở ba số thứ tự khác nhau của từ còn lại. |
| `skipped_after_retry_limit` | 1 | Một vị trí đã có ba lượt thất bại khác số thứ tự. |
| `recognition_uncertain` | 1 | Trong ví dụ chỉ có một vị trí chưa rõ và không phát sinh lượt thử chưa rõ khác. |

[API đọc](../../backend/app/api/routes/reading.py) lưu `WORD_RETRY`. Trong bộ tổng hợp, khóa gồm trang, bản trang, mã từ và số lần thử. `CONFIRMED` và `FAILED` mới tăng số lượt được chấm. `UNCERTAIN` bổ sung vị trí vào tập chưa chắc chắn. Nếu metadata báo đã trợ giúp, hoặc có `READ_EXAMPLE` cùng vị trí trước hay đúng lúc thử, từ đọc đúng thuộc nhóm được giúp. Vì vậy không thể lấy số lần bấm mic làm số lần sai.

## 3. Vì sao một từ xuất hiện trong danh sách ôn

[Màn /reports/difficult-words](../../frontend/components/reports/difficult-words-screen.tsx) gọi [dịch vụ từ khó](../../frontend/lib/api/difficult-word-service.ts) tới [GET /system/difficult-words/{child_id}](../../backend/app/api/routes/system.py). Truy vấn nhận cả `period_start` và `period_end` hoặc bỏ cả hai. Mặc định lấy 90 ngày, tính ngày tại Việt Nam. Hai mốc ngược thứ tự hoặc chỉ gửi một mốc sẽ bị từ chối.

1. [list_difficult_words](../../backend/app/services/difficult_words_service.py) kiểm tra quyền rồi lấy phiên, báo cáo và sự kiện qua [DifficultWordsRepository](../../backend/app/repositories/difficult_words_repository.py). Bản đã chốt ưu tiên lỗi đọc sai và bỏ sót theo vị trí. Khi phải dùng phép căn chỉnh cũ, chỉ tính đến vị trí `MATCH` hoặc `SUBSTITUTE` cuối cùng để tránh tính phần chưa đọc thành hàng loạt lỗi.
2. Gom theo từ đã chuẩn hóa, giữ cách viết, sách, trang và thời điểm gặp. Loại sự kiện đã bỏ qua, gỡ lỗi trùng đã đếm từ báo cáo và có nhánh đọc dữ liệu tổng hợp cũ khi cần. Nghe mẫu cũng là tín hiệu nên ôn. Một lượt nghe mẫu không tự tăng số lần gặp lỗi.
3. `difficulty_score = 2 × đọc sai + 2 × bỏ sót + 1,5 × lặp + 1 × ngừng lâu + 0,5 × nghe mẫu`. Làm tròn một chữ số thập phân. Chỉ số này dùng để xếp thứ tự ôn. Điểm càng cao có nghĩa là từ cần chú ý hơn.
4. Đẩy từ đã hoàn thành xuống sau. Trong cùng nhóm, ưu tiên `difficulty_score − 0,5 × số lần đúng liên tiếp` cao hơn, sau đó xét số phiên, lần gặp mới hơn rồi tên chuẩn hóa. Ví dụ, hai lần đọc sai, một lần lặp và một lần nghe mẫu cho `4 + 1,5 + 0,5 = 6` điểm khó. Một lần đúng liên tiếp kéo giá trị xếp thứ tự xuống 5,5.
5. Danh sách có bộ lọc trạng thái và nhóm theo sách. Khi mở một nhóm còn dữ liệu, hàng đợi dùng các từ của sách đó. Phần trăm hoàn thành trên màn chính dùng toàn bộ danh sách đã tải cho bé, bằng số từ `COMPLETED` chia tổng số từ rồi làm tròn. Danh sách trống hiển thị 0%.

## 4. Một lượt luyện từ được lưu thế nào

```mermaid
sequenceDiagram
    participant B as Thẻ luyện từ
    participant M as Mic và nhận dạng
    participant A as API luyện từ
    participant D as Dữ liệu của bé
    B->>M: Phát lời gợi rồi bắt đầu lượt nghe mới
    M-->>B: Bản thu hoặc lời đã nhận dạng
    B->>A: POST practice/evaluate và request_id
    A->>D: Xác minh hồ sơ, nguồn và tìm lần xử lý trước
    alt Đã hoàn thành cùng yêu cầu
        D-->>A: Bản ghi đã có
    else Lượt mới
        A->>A: Kiểm tra chất lượng và chấm lời đọc
        A->>D: Khóa theo bé và yêu cầu, kiểm tra lại
        A->>D: Lưu lượt luyện và sự kiện phù hợp
        A->>D: Đọc lại chuỗi đúng và ghi kỹ năng nếu đủ căn cứ
    end
    A-->>B: Kết quả lần này và tiến độ của từ
    B->>B: Đối chiếu đúng bé, đúng thẻ và cập nhật lịch sử
```

1. [DifficultWordPracticePanel](../../frontend/components/reports/difficult-word-practice-panel.tsx) tách từ đích, cụm gợi và câu tra nghĩa. Mở thẻ đánh vần hoặc nghĩa không tự tạo lượt chấm. Phần [tra nghĩa và lưu từ](luyen-tu-kho.md) có đường API riêng.
2. Sau lần đã nghe thấy bé nhưng chưa đạt, `retryTurn` có thể chuyển sang cụm ngắn nếu có. Bé chủ động xin trợ giúp hoặc im lặng hai lần liên tiếp sẽ được hướng dẫn khi còn lượt. Cấu hình mặc định cho từ ngắn giới hạn hai lần thử lại tự động. Mốc ba lần sai, giới hạn lượt hướng dẫn và trường hợp chuyển sang cụm được xét riêng. Nếu đã thử trong cụm mà vẫn nghe bé đọc chưa đạt, giao diện có thể dừng vòng lặp và chuyển sang từ khác.
3. Mỗi lần thu mới có một mã. Nếu chỉ thử gửi lại cùng lượt, giữ `request_id`. `submitEvaluation` ưu tiên `POST /system/difficult-words/{child_id}/practice/evaluate`, gửi tên chuẩn hóa, từ hiển thị, âm thanh hoặc lời đã nhận dạng, chất lượng, chính sách giọng nói và mã nguồn nếu có. Dịch vụ cũ tách `start` rồi `evaluate` theo mã lượt. Khi đó dùng cùng mã yêu cầu làm `completion_request_id`.
4. `evaluate_word_direct` xác minh bé và quan hệ giữa các mã nguồn, tìm bản đã hoàn thành trước khi nhận dạng. Nếu phải gọi dịch vụ giọng nói, trả kết nối cơ sở dữ liệu trong lúc chờ. Lúc ghi, khóa ngắn theo bé và yêu cầu rồi kiểm tra lại. Hai yêu cầu trùng có thể đến ở hai thời điểm khác nhau của bước này.
5. Nếu có bảng [difficult_word_practice_attempts](../../backend/app/models/difficult_word_practice.py), lưu lượt luyện. Nếu xác định được đúng từ của phiên thì có thể lưu thêm `WORD_RETRY`. Phản hồi phân biệt `PRACTICE_TABLE_AND_EVENT`, `PRACTICE_TABLE` và `READING_EVENT`. Thiếu bảng lẫn đích sự kiện thì trả 503. Chế độ `ephemeral_transcript` cho phép trả phần nghe được ngay lúc chơi và bỏ phần văn bản đó khỏi bản ghi.
6. Khi ghép hai nguồn, `_load_merged_attempts` đối chiếu từ với mã lần hoàn thành. Riêng sự kiện có nguồn `DIFFICULT_WORDS_REPORT` còn đối chiếu cùng từ, kết quả và cùng khoảng 5 giây theo mốc thời gian Unix. Cách này giúp dữ liệu cũ thiếu mã tránh được một số bản trùng.
7. Giao diện cập nhật kết quả đúng thẻ và hồ sơ, làm mới tiến độ khi từ vừa hoàn thành. `GET /system/difficult-words/{child_id}/practice/history` nhận `normalized_word` và `limit` từ 1 đến 100, mặc định 20. Thẻ xin 10 lượt gần nhất, loại trùng theo `attempt_id`. Chuyển sang từ khác thì bỏ phản hồi cũ. Nếu đã học đánh vần mà chỉ lặp một bước, giao diện có thể mời đọc trọn tiếng trước khi chuyển từ.

## 5. Ba trạng thái cần phân biệt

| Nơi đọc | Quy tắc |
| --- | --- |
| **Kết quả của bản thu** | `CORRECT` hoặc `INCORRECT` khi có kết luận. `UNCERTAIN` khi chưa chắc, đang xin gợi ý, có dấu hiệu lẫn tiếng trợ lý hoặc hai nguồn bất đồng theo điều kiện chấm. `NO_CLEAR_AUDIO` khi chưa nghe rõ, `ENGINE_ERROR` khi bộ nhận dạng gặp lỗi. Bộ chấm cụm hỗ trợ 1–4 tiếng. Giới hạn mục từ tra nghĩa là 6 tiếng. |
| **Tiến độ của từ** | `compute_word_practice_progress` chỉ đếm lượt `COMPLETED` theo thời gian. Đọc sai rõ ràng đặt lại chuỗi đúng. Ba nhóm chưa chắc, chưa nghe rõ và lỗi bộ nhận dạng không làm đứt chuỗi. Chưa mở lượt nào là `NOT_PRACTICED`. Đã mở mà chưa đủ kết quả có thể là `IN_PROGRESS`. Sai gần nhất hoặc có tín hiệu khó mới sau lần luyện gần nhất có thể thành `NEEDS_MORE_PRACTICE`. |
| **Hoàn thành và chọn từ cho hoạt động khác** | Chuỗi có một lần đúng khi luyện riêng, phiên bản 1, có thể đạt `COMPLETED`. Nếu chuỗi chỉ có lần nói đúng trong hoạt động giải trí, phiên bản 2, cần hai lần đúng. [is_word_mastered_across_contexts](../../backend/app/services/active_weak_words.py) cũng xét chuỗi các lượt có kết luận. [ChildDifficultWordFeed](../../backend/app/services/child_difficult_word_feed.py) dùng quy tắc lựa chọn riêng bên dưới. |

**Ví dụ.** Bé luyện riêng “làm” đúng một lần, thẻ có thể đã hoàn thành. Khi lựa chọn nội dung hoạt động, `ChildDifficultWordFeed` xem hai kết quả gần nhất trong nhóm đúng, sai và chưa chắc. Cả hai phải đúng để loại theo mốc đã đạt. Nếu một lần đọc sách sau mốc đó lại sai, từ có thể xuất hiện lại. Bộ chọn còn giảm ưu tiên với từ vừa được củng cố trong 7 ngày với điểm từ 0,75. Nếu đã củng cố tốt hôm nay, mức ưu tiên còn 45%. Vì vậy đối chiếu thời gian và nguồn sẽ hữu ích hơn chỉ đếm số thẻ còn lại.

## 6. Các điểm kỹ năng sinh thêm

[reading_skill_evidence](../../backend/app/services/reading_skill_evidence.py) tạo dữ liệu cho hoạt động thích ứng. Các điểm dưới đây ở thang 0–1, độc lập với điểm 0–100 của lần đọc đầu.

- Báo cáo trang cần ít nhất hai vị trí đã đọc tới. Điểm nhận diện từ bằng số khớp chia tổng khớp, thay và bỏ sót trong đoạn đã đọc tới. Trừ tối đa 0,3 cho độ lưu loát theo `0,5 × (số lần ngập ngừng + số lần lặp) / số vị trí đã xét`, chặn dưới ở 0.
- Câu trả lời đã chấm đóng góp 1 nếu đúng hoặc 0,25 nếu sai cho kỹ năng đọc hiểu. Tùy loại câu, còn có kỹ năng gọi tên từ hoặc điền từ. Tỷ lệ trả lời đúng trong báo cáo dùng dữ liệu câu trả lời, không lấy 0,25 làm một phần tư câu đúng.
- Lượt luyện từ đóng góp 1 khi đúng, 0,45 khi chưa chắc và 0,15 khi sai cho kỹ năng làm chủ từ khó và đánh vần. Hai kỹ năng có độ tin cậy khác nhau. Không nghe rõ hoặc lỗi bộ nhận dạng thì không phát sinh hai điểm này từ hàm trên.

## 7. Kiểm tra khi sửa

| Vấn đề | Bài kiểm thử để đối chiếu |
| --- | --- |
| Chữ có dấu, lời nhắc lọt mic, âm đánh vần bị chia đoạn | [Căn tiếng Việt](../../frontend/tests/reading/realtime-alignment-vietnamese.test.ts) · [Đánh vần](../../frontend/tests/reading/phonics-spelling.test.ts) · [Bằng chứng](../../frontend/tests/reading/recognition-evidence.test.ts) |
| Thay đổi điểm khi đọc lại hoặc gửi trùng trang | [Điểm phiên](../../backend/test_reading_assessment.py) · [Chốt báo cáo](../../backend/test_reading_comparison_service.py) · [Khôi phục lượt thử](../../backend/test_reading_practice_state.py) |
| Chuyển từ, dừng mic, xin gợi ý và gửi lại | [Tự thu](../../frontend/tests/reading/difficult-word-practice-auto-mic.test.tsx) · [Hướng dẫn](../../frontend/test/difficult-word-coaching.test.tsx) · [Dịch vụ từ khó](../../backend/test_difficult_words.py) |
| Từ đã hoàn thành vẫn có trong trò chơi | [Bộ chọn từ](../../backend/test_child_difficult_word_feed.py) · [Học thích ứng](../../backend/test_adaptive_learning.py) · [Học qua karaoke](karaoke-diem-va-luyen-tap.md) |
