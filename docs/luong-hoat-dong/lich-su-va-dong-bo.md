# Lịch sử đọc, xem lại từng trang và đồng bộ khi mất mạng

[Luồng lưu phiên](tien-bo-va-lich-su.md) · [Cách tính tiến bộ](tien-bo-chi-tiet.md) · [Luyện từ và điểm lần đầu](luyen-tu-va-cham-doc.md) · [Tài khoản và quyền](dang-nhap-va-phien.md) · [Nhắc đọc và email](nhac-doc-va-thong-bao.md)

## 1. Theo dõi một phiên từ đầu tới cuối

| Mốc | Dữ liệu đã có | Dữ liệu có thể còn thiếu |
| --- | --- | --- |
| `POST /reading/sessions` thành công | Mã phiên, mã bé, sách, phạm vi, vị trí ban đầu và bản trang được chọn. | Chưa có căn cứ bé đã đọc xong trang nào. |
| `complete` hoặc `navigate` | Trạng thái trang, vị trí hiện hành và mốc thời gian tương ứng. | Một trang hoàn thành chưa chắc đã có lời nhận dạng để tính điểm. |
| `compare` với `finalize=true` | Báo cáo theo đúng trang và bản sửa, lời đọc và bằng chứng từng từ. | Có thể vẫn còn lỗi cần đọc lại. Phiên chưa nhất thiết đã đóng. |
| `POST /reading/events` | Các sự kiện như nghe mẫu và từng lượt luyện lại. | Một lượt chưa nghe rõ không làm tăng số lần sai rõ ràng. |
| `POST /reading/sessions/{session_id}/finish` | Trạng thái kết thúc và giờ kết thúc. Bước sau thử cập nhật báo cáo kỳ. | Câu hỏi đọc hiểu còn có thể đang chuẩn bị. Đọc dở vẫn có thể kết thúc phiên. |
| Đang chờ đồng bộ trên máy | Gói đã tải hoặc sự kiện trong hàng đợi của thiết bị. | Chưa có xác nhận từ máy chủ thì thiết bị khác có thể chưa thấy phiên hay kết quả. |

[ReadingContentService](../../backend/app/services/reading_content_service.py) và [ReadingContentRepository](../../backend/app/repositories/reading_content_repository.py) giữ quan hệ giữa phiên và từng trang. `complete_session_page` chỉ nhận trang hiện tại. `navigate_session_page` đi đúng một trang kế tiếp mới tự chốt trang vừa rời. Đi tới chính trang hiện tại trả nguyên tiến độ. Đi lùi hoặc nhảy nhiều trang không tự hoàn tất trang cũ. Trang ngoài phạm vi trả 404. Thay đổi vị trí của phiên đã đóng có thể trả 409.

Mở lại sau khi tải lại trang, [ReadingScreen](../../frontend/components/reading/reading-screen.tsx) đọc phiên, `page`, `progress` và `practice-state`. Với dữ liệu đã chốt, máy chủ kiểm tra quan hệ sách, trang, bản trang và mã từ trước khi dựng lại lượt luyện. Cùng một từ nhưng khác bản trang là hai vị trí. Nếu không thể xác định an toàn bản chốt cũ, API có thể trả 501. Không tự gán điểm cũ cho nội dung đang xuất bản.

**Trường hợp gửi lại sau gián đoạn.** Với `WORD_RETRY` trên đường đọc trực tuyến, cần có lỗi gốc là đọc sai hoặc bỏ sót. Số thử phải là số nguyên dương nối tiếp. Nếu gửi lại cùng số và dữ liệu tương đương, máy chủ có thể trả bản cũ. Số cũ đi kèm kết quả khác, chưa chốt lỗi gốc, đã đọc đúng hoặc đã sai ba lượt có thể trả 409. Trạng thái không hỗ trợ, từ sai bản trang hoặc số lần sai do máy khách gửi không khớp có thể trả 422. Xem [cách tính sau luyện](luyen-tu-va-cham-doc.md).

## 2. Danh sách /sessions

```mermaid
sequenceDiagram
    actor P as Phụ huynh
    participant U as Màn lịch sử
    participant C as Bộ nhớ theo tài khoản
    participant A as API lịch sử
    participant D as Cơ sở dữ liệu
    P->>U: Chọn bé và trang danh sách
    U->>C: Tìm theo phụ huynh, bé và trang
    opt Có bản tạm khớp tất cả các dòng
        C-->>U: Hiển thị trước khi làm mới
    end
    U->>A: Kiểm tra hồ sơ và yêu cầu danh sách phiên
    A->>D: Xác minh vai trò và bé thuộc gia đình
    alt Đủ quyền
        D-->>A: Các phiên theo giờ bắt đầu và mã giảm dần
        A->>D: Lấy thông tin sách được phép theo lô
        A-->>U: Tối đa 10 phiên theo yêu cầu của màn hình và con trỏ kế
        U->>C: Lưu dữ liệu đã kiểm tra, bỏ liên kết ảnh bìa
        U-->>P: Hiện danh sách và tổng của trang
    else Hết phiên, mất quyền hoặc không tìm thấy
        A-->>U: 401, 403 hoặc 404
        U->>C: Loại danh sách bé và lịch sử liên quan
        U-->>P: Yêu cầu xác minh lại hoặc báo không tìm thấy
    end
```

1. [Trang danh sách](../../frontend/app/(app)/sessions/page.tsx) đọc `childId` và `page`. [SessionHistoryScreen](../../frontend/components/reports/session-history-screen.tsx) ưu tiên bé từ URL rồi tới lựa chọn hiện có. Nếu không có lựa chọn hợp lệ, có thể lấy hồ sơ đầu tiên trong danh sách. Với mã được yêu cầu cụ thể mà danh sách chưa có, tải chính hồ sơ đó và kiểm tra lại. Chưa có hồ sơ thì hiện trạng thái chưa có bé.
2. Bản tạm được tìm theo ID tài khoản và khóa `session-history:{childId}:p{page}`. `matchesCachedChild` kiểm tra chủ hồ sơ, bé, mã phiên, thời điểm bắt đầu và sách trên từng dòng. Nếu có dữ liệu phù hợp, giao diện được phép hiện sớm rồi tải lại. Khi ghi lại, bỏ liên kết bìa và chỉ giữ thông tin bé đã lọc.
3. [sessionService.list](../../frontend/lib/api/session-service.ts) gọi `GET /reading/history?child_id=…&limit=10`. **Giao diện lấy 10 phiên một trang.** API mặc định 20 nếu không truyền `limit` và cho phép 1–100. Sang trang 2, URL màn hình dùng `page=2`, API dùng `cursor=page-2`. Trang đầu không cần con trỏ. API từ chối con trỏ sai mẫu hoặc vượt 100.000 trang.
4. [HistoryService.list và HistoryRepository.sessions](../../backend/app/api/routes/reading.py) yêu cầu vai trò phụ huynh và bé thuộc tài khoản. Truy vấn sắp `StartedAt` giảm dần, cùng thời điểm thì `Id` giảm dần. Bỏ qua `(trang − 1) × limit` dòng, lấy dư một dòng để biết còn trang sau. Không lọc chỉ những phiên đã kết thúc. `COMPLETED` trong dữ liệu cũ được trả dưới tên `FINISHED`.
5. Tải tên sách theo lô cho các dòng được trả. Sách từ kho chung hoặc sách riêng đúng chủ có thể có thông tin lịch sử. Nếu thiếu, giao diện dùng chung một yêu cầu cho các phiên cùng mã sách, qua `GET /reading/history/{session_id}/book`. Không lấy được tên hoặc ảnh do một số lỗi tạm thời hay không còn sách vẫn có thể hiện phiên. Lỗi xác thực và quyền phải được xử lý riêng.
6. Khi mất mạng nhưng đã có bản tạm phù hợp, có thể giữ dữ liệu và cảnh báo làm mới thất bại. Với 401, 403 hoặc 404 của bước tải lịch sử, loại dữ liệu tạm liên quan. Đổi phụ huynh sẽ tạo lại màn hình qua [ReportAccountBoundary](../../frontend/components/reports/report-account-boundary.tsx). Phản hồi của lần tải cũ không được ghi lên lựa chọn mới.
7. `summary` đếm số dòng, số `FINISHED` và cộng thời lượng đang có **trước khi lọc trên giao diện**. Thiếu thời lượng thì tổng chỉ phản ánh phần đã biết. `filteredItems` lọc trên chính trang đã tải, theo trạng thái và tên sách viết thường bỏ dấu, kể cả “đ” và “d”. [Màn hình di động](../../frontend/components/reports/mobile-session-history.tsx) trình bày dữ liệu của luồng này.

**Ví dụ tìm thiếu phiên.** Bé có 13 phiên. Mở trang 1 sẽ thấy tối đa 10. Nếu tên sách chỉ ở ba phiên cũ hơn, nhập tên trên trang 1 có thể không có kết quả. Sang trang 2 để kiểm tra. Một buổi mới có thể làm các phiên dịch sang trang khác do cách phân trang theo vị trí.

## 3. Chi tiết /sessions/{sessionId}

[Dòng lịch sử](../../frontend/components/reports/session-history-item.tsx) giữ `childId` và `page` cho đường quay lại. [Trang chi tiết](../../frontend/app/(app)/sessions/[sessionId]/page.tsx) lấy mã phiên từ đường dẫn. [SessionDetailScreen](../../frontend/components/reports/session-detail-screen.tsx) gọi `GET /reading/history/{session_id}` trước, rồi mới lấy hồ sơ và tên sách theo chính dữ liệu phiên.

- Ở máy chủ, `HistoryService.get` kiểm tra vai trò, truy vấn phiên nối với hồ sơ bé theo phụ huynh. Phiên ngoài phạm vi trả 404. Chỉ sau đó mới lấy trang, sự kiện, đánh giá lưu loát, câu hỏi, câu trả lời và báo cáo.
- Ở trình duyệt, kiểm tra mã phiên trả về, mã phiên từng sự kiện, thời gian cuối không sớm hơn đầu và mã câu trả lời trùng mã câu hỏi. Nếu đang chọn bé khác ở trang chính, chi tiết có thể báo không tìm thấy. `childId` trong liên kết trực tiếp dùng cho đường quay lại. Không dùng mã này để cấp quyền hoặc ghi đè danh tính của phiên.
- Chỉ giữ số trang quay lại nếu đúng bé và số trang hợp lệ. [Bố cục điện thoại](../../frontend/components/reports/mobile-session-detail.tsx) dùng cùng nguồn chi tiết. Trên màn chi tiết có phân trang riêng cho sự kiện và câu hỏi, lần lượt 8 và 6 mục một trang.

| Phần | Cách dựng và xử lý dữ liệu cũ |
| --- | --- |
| Phạm vi và số trang | `selected_range_pages` đếm dòng `readingsessionpages`. `pages_completed` chỉ đếm `Status = COMPLETED`. Nếu không có dòng trang, để trống số lượng và có thể dùng mã bản trang được chọn từ phiên cũ. |
| Thời lượng | Danh sách lấy giờ kết thúc trừ giờ bắt đầu, chặn 90 phút, thiếu giờ kết thúc thì trống. Chi tiết có thể tính lại bằng `session_minutes` từ thời điểm báo cáo, sự kiện, bắt đầu và hoàn tất trang. Tóm tắt hoàn thành còn quy đổi về số phút nguyên. |
| Sự kiện | Sắp theo `StartMs` rồi ID. Bỏ dòng không thuộc phiên hoặc khoảng thời gian sai. `safe_event_metadata` chỉ đưa ra các trường đã kiểm tra của `WORD_RETRY` như thứ tự, số lần sai, trạng thái xử lý và từ cần đọc. Không sao chép nguyên dữ liệu chẩn đoán. |
| Đọc trôi chảy | Chọn đánh giá mới nhất theo thời điểm tạo và mã. Nếu phần chỉ số sai định dạng, vẫn thử đọc điểm và độ chắc chắn của phần còn lại. |
| Đọc hiểu | Sắp câu hỏi theo giờ tạo và ID. Lấy câu trả lời mới nhất cho mỗi câu hỏi. Có thể giữ câu hỏi khi vị trí dẫn chứng, độ khó hoặc bản trả lời cũ không còn hợp lệ. Đánh giá theo kỳ lại xét câu trả lời đầu tiên trong kỳ. |
| Kết quả theo từ | Gọi [aggregate_assessment](../../backend/app/services/reading_assessment.py) trên các bản chốt và sự kiện. Tỷ lệ đúng ban đầu, lỗi còn lại, từ tự sửa và số lần thử là các trường khác nhau. |

`availability` được trả riêng cho sự kiện, lưu loát và đọc hiểu. `absent` nghĩa là chưa có dòng. `unsupported` là có dòng nhưng không đọc được dòng nào. `partial` là chỉ đọc được một phần. `available` nghĩa là phần đó đọc được đầy đủ theo kiểm tra hiện tại. Không thay cả bốn trường hợp bằng một thông báo “bé chưa học”.

## 4. Xem lại trang, xóa một lần so sánh và in giấy khen

1. [SessionReadingReports](../../frontend/components/reports/session-reading-reports.tsx) hoặc [trang báo cáo riêng](../../frontend/app/(app)/sessions/[sessionId]/report/page.tsx) lấy `GET /reading/sessions/{session_id}/reports`. [groupSessionReportsByPageRevision](../../frontend/lib/utils/session-report-grouping.ts) gom theo `page_id + page_revision_id`. Mỗi nhóm chọn bản chốt `assessment_version = 1` sớm nhất. Nếu thiếu bản chốt, dùng bản so sánh mới nhất. Các lần còn lại có thể xem riêng.
2. Khi mở nhóm, chỉ tải bản trang đang cần qua `GET /reading/history/{session_id}/pages/{page_id}?revision_id=…`. Dịch vụ kiểm tra phiên và bản trang gốc, dựng nội dung xem lại không kèm media. Giao diện đối chiếu cả hai mã và bỏ kết quả nếu phiên đã đổi.
3. [ReportPassage](../../frontend/components/reports/report-passage.tsx) đối chiếu số từ, mã, vị trí và chữ ở dạng NFC. Nếu bố cục không còn khớp nhưng có bản chốt hợp lệ, dựng đoạn từ `initial_assessment` đã lưu. Nhờ vậy chữ mới trong sách không bị tô theo lỗi của một bản cũ.
4. Với lần so sánh cho phép xóa, màn hình chờ xác nhận và `DELETE /reading/reports/{report_id}` thành công rồi cập nhật nhóm. [ReadingComparisonService.delete](../../backend/app/services/reading_comparison_service.py) trả 409 khi xóa bản chốt lần đầu. Đây là thao tác trên một báo cáo, không xóa cả phiên.
5. [sessionCertificateStats](../../frontend/lib/reports/session-certificate.ts) đếm số nhóm trang và số từ của bản chính mỗi nhóm. Bản có bằng chứng từng từ loại `UNCERTAIN`, bản cũ dùng các dòng có từ gốc. Tỷ lệ trên giấy khen là **tỷ lệ tốt nhất** trong các lần so sánh có dữ liệu. Có thể khác tỷ lệ cả buổi. `loadSessionCertificateReader` lấy tên và lớp theo chủ phiên, kiểm tra phụ huynh và chọn lời khen phù hợp nếu bé mới hoàn thành một phần. [Tiện ích giấy khen](../../frontend/lib/reports/milestone-certificate-canvas.ts) dựng ảnh PNG.

## 5. Câu hỏi sau khi đọc

```mermaid
flowchart TD
    A["Phiên trực tuyến đã chốt"] --> B["Chuẩn bị câu hỏi theo mã phiên"]
    B --> C{"Đã có bộ câu hỏi dùng được?"}
    C -->|Có| D["Dùng lại bộ đã lưu"]
    C -->|Chưa| E["Lấy nội dung đã duyệt và phần bé đọc tới"]
    E --> F["Sinh câu, kiểm tra dẫn chứng và đáp án"]
    F -->|Thiếu nguồn| G["Hiện trạng thái chưa có câu hỏi"]
    F -->|Có câu hợp lệ| H["Khóa phiên, kiểm tra lại và lưu nếu chưa có"]
    D --> I["Lấy câu chưa hoàn tất tiếp theo"]
    H --> I
    I --> J{"Bé chọn cách nào?"}
    J -->|Nói hoặc chạm| K["Khóa câu, chấm một lần hoặc trả kết quả cũ"]
    J -->|Bỏ qua| L["Đánh dấu đã bỏ qua và để trống điểm"]
    K --> M{"Còn câu chưa làm?"}
    L --> M
    M -->|Còn| I
    M -->|Hết| N["Kết quả và lịch sử phiên"]
```

- [resolvePostFinishUiState](../../frontend/lib/reading/post-finish-questions.ts) trả `complete` nếu dịch vụ không có bước chuẩn bị, `question` nếu có câu, `question-empty` khi thiếu nguồn và `question-error` khi chức năng bị tắt hoặc có lỗi. Dấu chờ ôn tập trong `sessionStorage` gắn theo mã phiên. Gặp lỗi sinh câu sau khi chốt không có nghĩa là lần đọc đã mất.
- [API câu hỏi](../../frontend/lib/api/tutor-question-service.ts) dùng gốc `/tutor/sessions/{session_id}/questions`. [TutorQuestionService.generate_for_session](../../backend/app/services/tutor_question_service.py) kiểm tra quyền, trạng thái đã kết thúc và bộ câu hiện có. Với trang hoàn thành, lấy nội dung đã xác minh. Trang dở có báo cáo chỉ dùng đoạn từ vị trí đầu tới cuối có căn cứ bé đọc, giữ độ lệch để dẫn chứng trở về đúng bản trang.
- [Bộ sinh](../../backend/app/services/tutor_questions/generator.py) giới hạn số câu theo nguồn. [Bộ kiểm tra](../../backend/app/services/tutor_questions/validators.py) đối chiếu dẫn chứng, chỉ số đáp án và sự khác nhau của 3–4 lựa chọn. Có nhánh [tạo theo quy tắc](../../backend/app/services/tutor_questions/rule_based.py) khi không dùng được kết quả AI. Trước khi ghi, [kho câu hỏi](../../backend/app/repositories/tutor_question_repository.py) khóa lại phiên và kiểm tra xem yêu cầu khác đã lưu bộ câu hay chưa.
- `next` bỏ qua câu đã chấm hoặc đã bỏ qua. Khi bé trả lời bằng giọng nói, [bộ nhận dạng lựa chọn](../../frontend/lib/reading/comprehension-voice-matcher.ts) xét lệnh nghe lại, dừng và phần bé sửa ý. Khi nhãn lựa chọn và nội dung nói không khớp, có nhánh yêu cầu xác nhận.
- `{question_id}/answer` khóa câu cần chấm. Đối chiếu câu trả lời đã chuẩn hóa với đáp án và tập phương án được chấp nhận. Đúng được 1, sai được 0. Nếu đã chấm thì trả kết quả đã lưu ngay cả khi lần gửi sau đổi lựa chọn. `{question_id}/skip` và `skip` ghi câu chưa hoàn tất với `IsCorrect` và `Score` trống. Trả lời câu đã bỏ qua trả 409.

## 6. Mất mạng có hai đường lưu

| | Màn đọc và gói theo bé | Luyện thủ công trong phần gói của sách |
| --- | --- | --- |
| Điểm vào | [Điều khiển gói đọc](../../frontend/components/offline/offline-pack-controls.tsx) và [ReadingScreen](../../frontend/components/reading/reading-screen.tsx) | [OfflinePackAndQrPanel](../../frontend/components/books/offline-pack-and-qr-panel.tsx) |
| Gói tải | `GET /offline/children/{child_id}/books/{book_id}/pack-manifest`. [Kho gói](../../frontend/lib/offline/reading-pack-store.ts) phân vùng theo phụ huynh và bé, sau đó theo sách, trang và loại dữ liệu. | `GET /reading/books/{book_id}/offline-pack`. [Kho theo sách](../../frontend/lib/offline/offline-reading-pack.ts) tìm gói theo tài khoản và sách, ghi mã bé vào lượt luyện khi xếp hàng. |
| Đơn vị gửi | Một sự kiện có `client_event_id`, nhiều sự kiện cùng `client_session_id`. | Một phiên có `client_sync_id` và danh sách trang. |
| Đích đồng bộ | `POST /offline/children/{child_id}/sync-outbox` | `POST /reading/offline-sync` |
| Dấu hiệu đã nhận | Từng mục khớp bé, mã sự kiện, mã phiên và cờ đã áp dụng hoặc nhận ra trùng. | Phản hồi hợp lệ của cả yêu cầu, có số trang đã đồng bộ và `skipped_page_ids`. |

### A. Gửi theo sự kiện

1. [offline-session-outbox](../../frontend/lib/offline/offline-session-outbox.ts) nhận `SESSION_START`, `PAGE_READ`, `WORD_ATTEMPT` và `SESSION_FINISH`. Phiên đang đọc trực tuyến có thể giữ mã phiên máy chủ khi mất mạng. Khi đã chuyển các báo cáo sang hàng đợi, tiếp tục xếp lượt luyện và kết thúc vào cùng đường lưu để giữ thứ tự.
2. Những kết quả cần giữ qua lần tải lại trang dùng `requirePersistence: true`. Nếu IndexedDB không ghi được, báo `OUTBOX_STORAGE_UNAVAILABLE`. Một số sự kiện tạm có thể dùng bộ nhớ trong tiến trình. Chỉ hiện trạng thái chờ đồng bộ cho bước chốt khi thiết bị đã nhận lưu.
3. Khi có mạng, dùng phạm vi tài khoản và bé đang hoạt động. Trộn bản trong bộ nhớ với bản IndexedDB theo khóa, sắp theo thời điểm tạo. Mặc định chia lô 50 mục, tối đa 200, gửi `Idempotency-Key` theo lô. Nếu đã có lần gửi đang chạy trên cùng phạm vi, chờ rồi kiểm tra lại để không bỏ sót sự kiện cuối vừa được thêm.
4. [sync_outbox_batch](../../backend/app/services/offline_reading_pack_service.py) xác minh chủ hồ sơ, sách, trang và phiên trước khi ghi. [offline_sync_events](../../backend/app/models/offline_sync.py) dùng phụ huynh cùng `client_event_id` để nhận diện bản gửi lại. `client_session_id` nối các lô với phiên máy chủ. Dùng cùng mã sự kiện cho phiên khác có thể trả 409.
5. Phiên trực tuyến phải khớp sách và phạm vi đã chọn. Với bản trang ngoại tuyến cũ, dịch vụ có thể ghi nhận bản gốc và bản đã đối chiếu. Riêng chấm lần đầu cần lời đọc và bằng chứng từng từ của **đúng bản đã đọc**, bản đã xác minh và mã từ hợp lệ. Một `PAGE_READ` chỉ đánh dấu di chuyển không tự sinh điểm. Có thể trả 409 khi bản trang không còn dùng được hoặc 422 khi tập bằng chứng sai.
6. Sau khi ghi lô, [route ngoại tuyến](../../backend/app/api/routes/offline_reading_pack.py) cập nhật tiến bộ nếu có `SESSION_FINISH`. Thiết bị kiểm tra `child_id`, chỉ gỡ mục có `applied` hoặc `deduplicated` và khớp cả hai mã. Nếu 3 mục chỉ có 2 được nhận, gỡ đúng 2, làm mới dữ liệu đọc và lịch sử, giữ mục còn lại và báo `OUTBOX_SYNC_UNCONFIRMED`. Không tạo phiên mới để thử lại.

### B. Gửi theo cả phiên

1. Khi bé chạm các từ, màn hình giữ thời điểm theo mã từ và bản trang. Chỉ trang có từ đã đánh dấu mới vào yêu cầu. Đã đánh dấu đủ từ mới ghi `completed=true`. Không có trang nào thì không xếp phiên. Đây là tiến độ thao tác, chưa phải bằng chứng giọng đọc.
2. Ghi bền vững trước khi đóng bảng luyện. `syncPendingOfflineSessions` gửi từng mục của tài khoản kèm bé, sách, hai mốc thời gian, trang và sự kiện nếu có. Lỗi gửi giữ mục để thử lại.
3. [OfflineReadingService.sync_offline_session](../../backend/app/services/offline_reading_service.py) tạo ID ổn định từ phụ huynh, bé và `client_sync_id`. Nếu phiên đã có thì kiểm tra lại bé và sách rồi trả `idempotent_replay=true` với số liệu đã ghi.
4. Với phiên mới, kiểm tra sách còn truy cập được, giữ trang xuất hiện đầu tiên cho mỗi mã trang và đối chiếu từng cặp trang với bản sửa. Bỏ qua cặp không hợp lệ, báo `skipped_page_ids`. Nếu không còn trang hợp lệ thì trả 409. Trang có lời nhận dạng và văn bản nguồn mới tạo so sánh. Phiên hoàn tất có thể chứa cả trang `IN_PROGRESS`.
5. Khi máy chủ trả thành công, phía thiết bị gỡ cả yêu cầu theo `client_sync_id`, kể cả trường hợp có trang bị bỏ qua. Đối chiếu `synced_pages_count`, `synced_reports_count` và `skipped_page_ids` khi điều tra thiếu trang. Đường API này cũng gọi cập nhật báo cáo sau đồng bộ.

**Trước khi đổi tài khoản.** Kiểm tra đã đồng bộ xong trên thiết bị tạo lượt đọc. [Dọn dữ liệu ngoại tuyến](../../frontend/lib/offline/offline-hygiene.ts) khi đăng xuất có thể xóa cả phần còn chờ. Đóng bảng luyện, thấy điểm tạm hoặc có mạng trở lại chưa phải xác nhận máy chủ đã nhận toàn bộ.

## 7. Tìm đúng điểm hỏng

| Dấu hiệu | Kiểm tra theo thứ tự | Bài kiểm thử |
| --- | --- | --- |
| Tìm không thấy buổi đọc | Đúng tài khoản và bé, số trang, bộ lọc trong trang, trạng thái đồng bộ | [API](../../backend/test_reading_history.py) · [Giao diện](../../frontend/test/reading-history-ui.test.tsx) · [Kiểm tra phản hồi](../../frontend/test/reading-history-services.test.ts) |
| Chi tiết có ít phút hơn danh sách | So mốc giờ, quãng nghỉ, hoạt động trang và sự kiện | [Tính thời gian](../../backend/test_child_progress.py) · [Lịch sử trình duyệt](../../frontend/test/browser/reading-history.pw.ts) |
| Tô sai trang hoặc giấy khen khác điểm toàn buổi | So cặp mã trang và bản sửa, bản chính, bản phụ và tỷ lệ tốt nhất | [Gom nhóm](../../frontend/tests/reports/session-report-grouping.test.ts) · [Giấy khen](../../frontend/test/session-certificate.test.ts) |
| Câu hỏi trống hoặc gửi lại không đổi đáp án | Kiểm tra phiên đã kết thúc, phần đã đọc, dẫn chứng, câu đã bỏ qua hoặc đã chấm | [Chuẩn bị câu](../../frontend/tests/reading/post-finish-questions.test.ts) · [Trả lời bằng giọng](../../frontend/tests/reading/comprehension-voice-matcher.test.ts) · [Máy chủ](../../backend/test_tutor_questions.py) |
| Mạng trở lại mà còn chờ | Xác định loại gói, kết quả ghi trên máy, mã từng mục được nhận và lỗi bản trang | [Hàng đợi](../../frontend/lib/offline/__tests__/offline-pack-and-outbox.test.ts) · [Tiến độ chạm](../../frontend/tests/books/offline-manual-progress.test.tsx) · [API đồng bộ](../../backend/tests/test_feat8_offline_reading_pack.py) |
