# Tiến bộ và lịch sử đọc của bé

[Quay về sơ đồ chung](README.md) · [Tài khoản và hồ sơ bé](tai-khoan.md) · [Luyện từ khó](luyen-tu-kho.md) · [Lịch sử karaoke](karaoke.md)

Xem [cách tính điểm từng kỳ](tien-bo-chi-tiet.md), [phân trang và đồng bộ](lich-su-va-dong-bo.md), [chấm từng từ](luyen-tu-va-cham-doc.md), [điểm trò chơi và thành tích](hoat-dong-va-thanh-tich.md) hoặc [nhắc đọc và thông báo](nhac-doc-va-thong-bao.md).

Muốn kiểm tra một buổi đọc, bắt đầu từ **mã phiên**. Muốn kiểm tra số liệu theo kỳ, bắt đầu từ **mã bé và khoảng ngày**. Một phiên đã kết thúc có thể vẫn còn trang chưa đọc xong hoặc chưa đủ lời đọc để tính điểm.

## 1. Từ lúc chọn sách đến khi chốt phiên

```mermaid
sequenceDiagram
    participant UI as Màn đọc
    participant API as API đọc
    participant DB as Cơ sở dữ liệu
    participant P as Dịch vụ tiến bộ
    UI->>API: POST /reading/sessions
    API->>DB: Kiểm tra quyền, lưu phiên và các bản trang
    API-->>UI: Mã phiên và trang đầu
    UI->>API: Lấy trang hiện tại, tiến độ và trạng thái luyện
    loop Mỗi trang bé đọc
        UI->>UI: Gom lời đọc đã xác nhận theo trang và phiên bản
        opt Bé xác nhận xong trang hoặc chuyển trang
            UI->>API: POST complete hoặc navigate
            API->>DB: Lưu trang hiện tại và trạng thái từng trang
        end
    end
    UI->>API: POST compare cho từng trang có lời đọc
    API->>DB: Chốt kết quả lần đầu theo từ
    opt Bé luyện lại từ
        UI->>API: POST /reading/events với WORD_RETRY
        API->>DB: Ghi lượt thử theo từ và bản trang
    end
    UI->>API: POST finish
    API->>DB: Chốt phiên và thời điểm kết thúc
    API->>P: Cập nhật kỳ tự động của bé
    P->>DB: Tạo hoặc cập nhật bản tổng hợp nếu số liệu thay đổi
    API-->>UI: Phiên đã kết thúc
    UI->>API: Tải tóm tắt và chuẩn bị câu hỏi đọc hiểu
```

Các đường dẫn dưới đây tính từ gốc API. [Bộ định tuyến](../../backend/app/api/router.py) đăng ký tiền tố cho từng nhóm.

| Thao tác | Điểm vào và tác động |
| --- | --- |
| Chọn sách và phạm vi | [Chi tiết sách](../../frontend/components/books/book-detail-screen.tsx) chuyển tới [chuẩn bị đọc](../../frontend/components/reading/reading-preparation-screen.tsx). Màn hình xác minh lại bé và gửi `POST /reading/sessions`. [Dịch vụ nội dung](../../backend/app/services/reading_content_service.py) cố định các trang đã duyệt. [Kho dữ liệu](../../backend/app/repositories/reading_content_repository.py) ghi phiên và các trang trong cùng giao dịch. |
| Đọc tiếp | [Màn đọc](../../frontend/components/reading/reading-screen.tsx) kiểm tra phiên trước, sau đó gọi [dịch vụ đọc](../../frontend/lib/api/reading-service.ts) để lấy `page`, `progress` và `practice-state` dưới `/reading/sessions/{session_id}`. Vị trí trên máy chủ được ưu tiên hơn `pageId` cũ trong đường dẫn. |
| Lưu trang | `POST /reading/sessions/{session_id}/pages/{page_id}/complete` xác nhận trang đang mở. `POST /reading/sessions/{session_id}/navigate` tự hoàn thành trang cũ khi đi tới đúng trang kế tiếp. Quay lại hay nhảy qua trang không tự đánh dấu trang vừa rời là đã xong. |
| Lưu lần đọc đầu | `recordSpokenText` và `freezeCompletedPageAssessment` giữ lời bé theo cặp trang và phiên bản. Khi bé kết thúc lượt đầu, `prepareInitialReading` gọi `persistPageComparisonReports`. [compareTranscript](../../frontend/lib/api/comparison-service.ts) gửi `POST /reading/sessions/{session_id}/compare` với `finalize=true` và `initial_assessment`. Thiếu lời đọc thì không tạo một trang toàn lỗi. |
| Đọc lại từ | `persistRetryOutcomeOnce` gửi `POST /reading/events`. Cùng một từ trên hai bản trang có thể là hai vị trí khác nhau. Máy chủ đối chiếu mã phiên, trang, phiên bản, từ và số thứ tự. Lần đã xác nhận đúng hoặc đã sai ba lần sẽ chặn lượt thử mới của từ đó trong luồng này. |
| Kết thúc | `completeReadingSession` chặn kết thúc nếu còn kết quả luyện chưa lưu. [API đọc](../../backend/app/api/routes/reading.py) chốt phiên qua `POST /reading/sessions/{session_id}/finish` rồi mới hủy cảnh báo và cập nhật báo cáo. Giao diện làm mới bộ nhớ đệm lịch sử và đọc `GET /reading/sessions/{session_id}/completion-summary`. |
| Đọc hiểu | [Sau khi chốt phiên](../../frontend/lib/reading/post-finish-questions.ts), [dịch vụ câu hỏi](../../frontend/lib/api/tutor-question-service.ts) gọi `/tutor/sessions/{session_id}/questions` với các đường dẫn con `generate`, `next`, `{question_id}/answer`, `{question_id}/skip` và `skip`. [Backend](../../backend/app/services/tutor_question_service.py) dùng lại bộ câu hỏi đã lưu. Câu bỏ qua có điểm trống. Nếu gửi lại sau khi đã chấm, máy chủ trả kết quả đã lưu. |

**Ví dụ**. Bé chọn trang 2 đến 5, đọc trang 2 rồi bấm tiếp sang trang 3. Bé dừng ở trang 3 trước khi xác nhận đã đọc xong. Lịch sử ghi một phiên đã kết thúc, có 1 trong 4 trang hoàn tất. Điểm lần đọc đầu còn phụ thuộc vào bằng chứng chấm của từng trang.

## 2. Dữ liệu dùng để xem lại

| Bản ghi | Dùng để trả lời |
| --- | --- |
| [`readingsessions` và `readingsessionpages`](../../backend/app/models/reading.py) | Bé nào đọc sách nào, lúc nào, đã tới đâu, bản trang nào đã được chọn và những trang nào hoàn thành? |
| [`readingcomparisonreports`](../../backend/app/models/reading_comparison_report.py) | Lời nhận dạng khớp với đoạn gốc đến đâu? `Summary.assessment_version = 1` xác định kết quả lần đầu đã chốt. [Dịch vụ so sánh](../../backend/app/services/reading_comparison_service.py) trả bản cũ nếu gửi lại cùng dữ liệu và báo 409 nếu định thay đổi lần chốt. |
| [`readingevents` và `fluencyassessments`](../../backend/app/models/reading.py) | Từ nào được nghe mẫu, đọc lại, tự sửa? Có đánh giá độ lưu loát hoặc [ngữ điệu](../../backend/app/services/fluency_prosody_service.py) nào đã lưu? |
| [`comprehensionquestions` và `comprehensionanswers`](../../backend/app/models/comprehension.py) | Câu hỏi thuộc bản trang nào và bé trả lời ra sao? Chi tiết phiên đọc câu trả lời mới nhất. [Đánh giá theo kỳ](../../backend/app/services/child_progress/metrics.py) tính câu trả lời đầu tiên trong kỳ và bỏ qua kết quả chưa chấm. |
| [`difficult_word_practice_attempts`](../../backend/app/models/difficult_word_practice.py) | Một từ đã được luyện bao nhiêu lần và kết quả gần nhất thế nào? [Dịch vụ từ khó](../../backend/app/services/difficult_words_service.py) ghép cả sự kiện đọc lại tương ứng và loại bản trùng. |
| [`progressreports`](../../backend/app/models/system.py) | Số buổi hoàn tất, tổng thời lượng và mốc kết thúc gần nhất của kỳ đã lưu là bao nhiêu? [API tiến bộ](../../backend/app/api/routes/system.py) ghép thêm các chỉ số từ bằng chứng của kỳ khi đọc. |

[Quy tắc tổng hợp](../../backend/app/services/reading_assessment.py) giữ điểm lần đầu và số từ tự sửa riêng. Một lần đọc đúng sau khi nghe mẫu được ghi nhận là có trợ giúp. Từ chưa nghe rõ không tính vào mẫu số của tỷ lệ đúng. Nếu không có từ nào chấm được, điểm để trống.

- [Danh sách phiên](../../frontend/components/reports/session-history-screen.tsx) gọi `GET /reading/history?child_id=…&limit=10`. Màn hình lấy 10 phiên mỗi trang. API mặc định 20 nếu bỏ `limit`. Khi sang trang 2, màn hình dùng `page=2`, API nhận `cursor=page-2`. Tổng chỉ tính trên trang hiện tại, trước khi lọc theo trạng thái hoặc tên sách.
- [Chi tiết phiên](../../frontend/components/reports/session-detail-screen.tsx) gọi `GET /reading/history/{session_id}`. [Dịch vụ lịch sử](../../frontend/lib/api/session-service.ts) kiểm tra cả mã phiên trong sự kiện và mã câu hỏi trong câu trả lời. Từng phần có trạng thái riêng nếu dữ liệu cũ bị thiếu.
- [Báo cáo từng trang](../../frontend/components/reports/session-reading-reports.tsx) gọi `GET /reading/sessions/{session_id}/reports`. Khi mở một trang, ứng dụng lấy `GET /reading/history/{session_id}/pages/{page_id}?revision_id=…`. Nếu bản trang không khớp, [đoạn văn xem lại](../../frontend/components/reports/report-passage.tsx) có thể dùng các từ gốc đã lưu trong lần chấm.
- [Ranh giới tài khoản](../../frontend/components/reports/report-account-boundary.tsx) tạo lại màn hình khi đổi phụ huynh. Lịch sử kiểm tra hồ sơ và từng bản ghi trước khi dùng bản tạm. Nếu mất quyền, ứng dụng loại dữ liệu tạm liên quan.

## 3. Vì sao số liệu ở các màn hình có thể khác nhau

| Màn hình | Cách tính |
| --- | --- |
| [Tiến bộ theo kỳ](../../frontend/components/reports/progress-report-screen.tsx) | [Báo cáo tự động](../../backend/app/services/reading_progress_snapshot.py) lấy 30 ngày theo giờ Việt Nam, kết thúc vào ngày bắt đầu của phiên hoàn tất gần nhất. Chỉ tính phiên có mốc kết thúc hợp lệ. Mỗi phiên được cộng tối đa 90 phút. |
| [Đánh giá của bé](../../frontend/components/reports/child-progress-assessment.tsx) | [Dịch vụ đánh giá](../../backend/app/services/child_progress_service.py) tính 7 đến 90 ngày kết thúc hôm nay và so với kỳ liền trước có cùng độ dài. Thời gian hoạt động có thể được điều chỉnh theo các mốc đọc để giảm ảnh hưởng của quãng nghỉ dài. [Điểm](../../backend/app/services/child_progress/scoring.py) được tính trước nhận xét. |
| [Mục tiêu và kế hoạch](../../backend/app/services/reading_management_service.py) | Mục tiêu xét các phiên kết thúc trong kỳ. Kế hoạch xét ngày bắt đầu, lịch và sách được chỉ định. Thời lượng trùng nhau được gộp trước khi cộng số phút. |
| [Hộ chiếu](../../backend/app/services/family_pedagogy_service.py) | Hộ chiếu theo dõi chuỗi ngày đọc và các mốc từng đạt. Một từ đã đọc đúng trước đó vẫn có thể quay lại danh sách cần ôn. [Vườn chữ cũ](hoat-dong-va-thanh-tich.md) đã ngừng phục vụ trên ứng dụng. |
| [Lịch sử hát](karaoke.md) | Lượt hát có mã riêng, ghi vào `karaoke_practice_sessions` và có thể góp vào báo cáo kỹ năng. Không tạo một phiên đọc sách chỉ vì bé hát xong. |

**Ví dụ về kỳ báo cáo**. Phiên hoàn tất gần nhất bắt đầu ngày 30/11. Ngày 02/12, phụ huynh mở ứng dụng và chọn đánh giá 30 ngày. Báo cáo tự động vẫn có kỳ 01/11–30/11. Phần đánh giá tính 03/11–02/12.

Nếu cập nhật báo cáo bị gián đoạn, phiên đã chốt vẫn còn. `GET /system/progress/{child_id}/periods` trả `needs_sync` ở trang đầu. Khi xem kỳ mới nhất và cần tính lại, giao diện gọi `POST /system/progress/{child_id}/sync`. Mở một kỳ cũ dùng `GET /system/progress/{child_id}` kèm `period_start` và `period_end`. [Truy vấn kiểm tra](../../backend/app/repositories/reading_progress_snapshot.py) còn đối chiếu số phiên trong kỳ để phát hiện phiên đồng bộ trễ.

Phần đánh giá gọi `GET /tutor/children/{child_id}/progress-assessment` để nhận số liệu và nhận xét hiện có. Khi đủ dữ liệu và chưa có nhận xét AI, giao diện gửi `POST` tới cùng đường dẫn. Nếu không sinh được nhận xét, màn hình vẫn giữ điểm và nhận xét theo quy tắc.

## 4. Mất mạng và gửi lại

```mermaid
flowchart TD
    A["Thiết bị lưu kết quả theo phụ huynh và bé"] --> B{"Loại gói đang đọc"}
    B -->|Theo sự kiện| C["IndexedDB lưu mã sự kiện và mã phiên"]
    C --> D["Khi có mạng, gửi từng lô tới sync-outbox"]
    D --> E["Kiểm tra quyền, phiên, bản trang và mã sự kiện"]
    E --> F{"Máy chủ xác nhận đúng bé, sự kiện và phiên?"}
    F -->|Có| G["Gỡ mục đã nhận và làm mới lịch sử"]
    F -->|Chưa| H["Giữ phần chưa xác nhận để thử lại"]
    B -->|Theo cả phiên| I["Lưu client_sync_id và các trang đã luyện"]
    I --> J["Gửi lại cùng mã tới reading/offline-sync"]
    J --> K["Tìm phiên cũ hoặc tạo một lần và trả kết quả"]
    G --> L["Xem lại lịch sử sau khi đồng bộ"]
    K --> L
```

- **Theo sự kiện**. [Gói đọc](../../frontend/lib/offline/reading-pack-store.ts) tách dữ liệu theo phụ huynh và bé. [Hàng đợi](../../frontend/lib/offline/offline-session-outbox.ts) gửi `SESSION_START`, `PAGE_READ`, `WORD_ATTEMPT`, `SESSION_FINISH` tới `POST /offline/children/{child_id}/sync-outbox`. Mặc định mỗi lô 50 sự kiện, tối đa 200. Thao tác chốt kết quả yêu cầu ghi thành công vào IndexedDB.
- [Máy chủ nhận sự kiện](../../backend/app/services/offline_reading_pack_service.py) dùng cặp phụ huynh và `client_event_id` trong [`offline_sync_events`](../../backend/app/models/offline_sync.py) để nhận ra lần gửi lại. `client_session_id` nối nhiều lô của cùng phiên. Phiên bắt đầu trực tuyến có thể dùng lại mã cũ khi mạng bị ngắt. Một sự kiện chuyển trang thiếu lời đọc hoặc kết quả từng từ chưa đủ để chấm lần đầu.
- **Theo cả phiên**. [Bảng gói đọc trong chi tiết sách](../../frontend/components/books/offline-pack-and-qr-panel.tsx) lưu trang đã luyện qua [kho phiên cục bộ](../../frontend/lib/offline/offline-reading-pack.ts). [Dịch vụ đồng bộ cả phiên](../../backend/app/services/offline_reading_service.py) nhận `POST /reading/offline-sync`, tạo mã phiên ổn định theo phụ huynh, bé và `client_sync_id`, đồng thời báo những trang bị bỏ qua.
- Khi đồng bộ xong một phiên đã kết thúc, cả hai đường đều có bước cập nhật tiến bộ. **Đợi đồng bộ thành công trước khi đăng xuất hoặc xóa dữ liệu ứng dụng**. Việc [dọn dữ liệu tài khoản](../../frontend/lib/offline/offline-hygiene.ts) có thể xóa lượt còn nằm trên thiết bị.

## 5. Kiểm tra khi nhận báo lỗi

| Dấu hiệu | Kiểm tra trước | Kiểm thử liên quan |
| --- | --- | --- |
| Đọc lại mà điểm lần đầu không đổi | Tách kết quả lần đầu khỏi `WORD_RETRY` và lần nghe mẫu. | [Tổng hợp điểm](../../backend/test_reading_assessment.py) · [Khôi phục lượt luyện](../../backend/test_reading_practice_state.py) |
| Kết thúc rồi nhưng thiếu trang hoặc thiếu điểm | Kiểm tra trạng thái trang, lời đọc đã xác nhận và `initial_assessment` của đúng bản trang. | [Màn đọc](../../frontend/tests/reading/reading-screen.test.tsx) · [So sánh](../../backend/test_reading_comparison_service.py) |
| Có phiên nhưng kỳ tiến bộ chưa đổi | Kiểm tra bé, khoảng ngày, `needs_sync` và phản hồi của POST đồng bộ. | [Báo cáo tự động](../../backend/test_automatic_reading_progress.py) · [Giao diện tiến bộ](../../frontend/test/reading-progress-ui.test.tsx) |
| Đổi bé mà lịch sử chưa khớp | Đối chiếu mã phụ huynh, mã bé, mã phiên và con trỏ. Không dùng dữ liệu thật của bé trong báo lỗi. | [API lịch sử](../../backend/test_reading_history.py) · [Giao diện lịch sử](../../frontend/test/reading-history-ui.test.tsx) |
| Kết quả còn chờ dù đã nối mạng | Kiểm tra loại gói, khả năng ghi IndexedDB và mã được xác nhận trong từng lô trước khi thử gửi lại. | [Hàng đợi thiết bị](../../frontend/lib/offline/__tests__/offline-pack-and-outbox.test.ts) · [Đồng bộ máy chủ](../../backend/tests/test_feat8_offline_reading_pack.py) |
