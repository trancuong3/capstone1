# Tiến bộ của bé, cách chọn kỳ và tính điểm

[Tổng quan](tien-bo-va-lich-su.md) · [Lịch sử và đồng bộ](lich-su-va-dong-bo.md) · [Chấm từng từ](luyen-tu-va-cham-doc.md) · [Hoạt động và thành tích](hoat-dong-va-thanh-tich.md) · [Lịch nhắc và thông báo](nhac-doc-va-thong-bao.md)

## 1. Tìm đúng phần của màn hình

| Phụ huynh đang hỏi | Nguồn trả lời | Khóa và mốc thời gian |
| --- | --- | --- |
| Đã đọc mấy buổi và bao lâu trong kỳ đã lưu? | [Tóm tắt tự động](../../frontend/components/reports/automatic-progress-summary.tsx) từ `progressreports`, bổ sung đánh giá từng từ khi đọc báo cáo | Mã bé, cặp ngày và nguồn. Kỳ tự động dài 30 ngày, kết thúc ở ngày bắt đầu mới nhất trong số phiên đã hoàn tất hợp lệ. |
| Khả năng đọc gần đây ra sao? | [Thẻ đánh giá](../../frontend/components/reports/child-progress-assessment.tsx) tính lại từ phiên, trang, câu hỏi và lượt luyện | Mã bé và số ngày. Giao diện chọn 7, 30 hoặc 90 ngày kết thúc **hôm nay**, so với kỳ liền trước dài bằng vậy. |
| Mục tiêu hôm nay, lịch đọc tuần này đã đạt chưa? | [Quản lý đọc](../../backend/app/services/reading_management_service.py) | Chu kỳ, múi giờ, lịch ngày và sách được giao nếu có. |
| Buổi cụ thể có đúng số trang và lỗi đã ghi không? | [Chi tiết lịch sử](../../frontend/components/reports/session-detail-screen.tsx) | Mã phiên, mã trang và bản trang. Xem [từng bước xem lại](lich-su-va-dong-bo.md). |

**Ví dụ ngày.** Nếu phiên hợp lệ có ngày bắt đầu mới nhất là 30/11, kỳ tự động là 01/11–30/11. Phụ huynh mở thẻ đánh giá 30 ngày vào 02/12 thì kỳ hiện tại là 03/11–02/12 và kỳ so sánh là 04/10–02/11. Chọn lại một bản lưu cũ không đổi quy tắc “kết thúc hôm nay” của dịch vụ đánh giá.

## 2. Ghi báo cáo sau khi kết thúc phiên

```mermaid
sequenceDiagram
    participant R as API đọc hoặc đồng bộ
    participant S as Dịch vụ tiến bộ
    participant D as PostgreSQL
    participant U as Màn báo cáo
    R->>D: Lưu và chốt phiên
    R->>S: update_saved_progress theo phụ huynh và bé
    S->>D: Khóa hồ sơ thuộc gia đình và tìm phiên hợp lệ
    alt Chưa có phiên đủ điều kiện
        S-->>R: Chưa có bản tự động
    else Có phiên
        S->>D: Lấy các phiên bắt đầu trong 30 ngày
        S->>S: Đếm phiên, giới hạn phút từng phiên và lấy giờ kết thúc gần nhất
        alt Chưa có bản hoặc số liệu thay đổi
            S->>D: Tạo hoặc cập nhật bản tự động
        else Số liệu không thay đổi
            S-->>R: Trả bản đã có, giữ nguyên mốc tạo
        end
    end
    U->>D: Qua API, đọc danh sách kỳ và bản cần xem
    opt Xem kỳ mới nhất và có dấu hiệu thiếu đồng bộ
        U->>S: POST sync
        S->>D: Tính lại từ phiên đã lưu
        S-->>U: Bản mới kèm mức bao phủ đánh giá
    end
```

1. [Route đọc](../../backend/app/api/routes/reading.py) chốt phiên trước khi gọi [update_saved_progress](../../backend/app/services/reading_progress_snapshot.py). Phiên ngoại tuyến cũng có điểm cập nhật sau khi đồng bộ thành công. Nếu bước cập nhật báo cáo phát sinh ngoại lệ, hàm ghi loại lỗi và giải phóng giao dịch. Không cần tạo lại một phiên bé đã hoàn tất.
2. `ReadingProgressSnapshotService.sync` dùng [ReadingProgressSnapshotRepository](../../backend/app/repositories/reading_progress_snapshot.py) khóa dòng hồ sơ theo cả bé lẫn phụ huynh. Không thuộc gia đình trả 404. Lấy một mốc `cutoff` theo UTC để mọi truy vấn trong lần tính cùng nhìn tới một thời điểm.
3. Chọn phiên `COMPLETED` hoặc `FINISHED` có giờ kết thúc, `EndedAt ≥ StartedAt` và `EndedAt ≤ cutoff`. Sắp theo `StartedAt` giảm dần. Lấy ngày bắt đầu gần nhất tại Việt Nam làm ngày cuối kỳ. Không có phiên hợp lệ thì trả rỗng.
4. Ngày đầu bằng ngày cuối trừ 29. Lấy các phiên có `StartedAt` từ 00 giờ ngày đầu đến trước 00 giờ ngày sau ngày cuối, theo UTC+7. Phiên qua nửa đêm được xếp theo ngày bắt đầu. Từng phiên được cộng toàn bộ thời gian hợp lệ, giới hạn 90 phút.
5. [ProgressReport](../../backend/app/models/system.py) lưu `ChildId`, `PeriodStart`, `PeriodEnd`, `GeneratedAt` và `Summary`. Trong `Summary`, `source` bằng `auto_completed_sessions_v1`, `completed_sessions` đếm phiên, `reading_duration_ms` cộng thời lượng đã chặn ngưỡng, `last_session_end` lấy giờ kết thúc lớn nhất.
6. Dùng lại dòng tự động của cùng bé và cặp ngày. Nếu `Summary` không đổi thì giữ nguyên mã và `GeneratedAt`. Phát sinh ngày bắt đầu mới nhất khác ngày trước sẽ tạo kỳ khác nếu chưa có. Bản khác nguồn cùng cặp ngày vẫn có thể tồn tại.

## 3. Mở /reports và khôi phục bản bị chậm

[Trang báo cáo](../../frontend/app/(app)/reports/page.tsx) nhận `childId`, `period_start` và `period_end`. [parseProgressPeriod](../../frontend/lib/utils/progress-report-state.ts) kiểm tra cả hai ngày có thật, đúng dạng `YYYY-MM-DD` và không đảo thứ tự. Bỏ cả hai thì xem kỳ mới nhất. [ProgressReportScreen](../../frontend/components/reports/progress-report-screen.tsx) phối hợp [reportService](../../frontend/lib/api/report-service.ts) với [ProgressRepository và ProgressService](../../backend/app/api/routes/system.py).

| Thao tác | Quy tắc và phản hồi |
| --- | --- |
| `GET /system/progress/{child_id}/periods` | Kiểm tra quyền, gom theo cặp ngày và giữ bản mới nhất theo thời điểm tạo rồi theo ID. Sắp giảm dần theo cuối kỳ, đầu kỳ, lúc tạo và ID. Mặc định 20 mục một trang, cho phép 1–100. Trang sau dùng `next_cursor` dạng `page-N`. |
| Xét `needs_sync` | Chỉ chạy khi không gửi con trỏ. Chưa có bản nhưng đã có phiên hợp lệ, xuất hiện phiên chốt sau lúc tạo báo cáo hoặc phiên bắt đầu sau kỳ hiện có đều có thể yêu cầu đồng bộ. Với bản tự động, còn đối chiếu số phiên trong kỳ và kiểm tra thiếu thời lượng. Nhờ vậy phát hiện cả phiên ngoại tuyến gửi muộn có giờ kết thúc cũ. |
| `GET /system/progress/{child_id}` | Lấy bản mới nhất hoặc chọn chính xác bằng hai mốc ngày. Không tìm được bản đã lưu trả 404. Bộ đọc phía trình duyệt kiểm tra lại đúng bé, thứ tự ngày và cặp ngày đã yêu cầu. |
| `POST /system/progress/{child_id}/sync` | Chỉ gọi tự động khi đang xem kỳ mới nhất, đã kiểm tra hồ sơ và có `needs_sync`. Có thể trả `null` nếu chưa có phiên phù hợp. Đọc lại một kỳ lưu cũ không ghi đè bằng kết quả hôm nay. |
| Tải đồng thời nhưng kết quả lệch | Nếu danh sách đã có bản mới hơn trong khi lệnh lấy báo cáo còn trả bản cũ hoặc 404, giao diện xóa bản tạm liên quan và đọc lại theo đúng hai mốc ngày mới. Khi tải thêm, gỡ trùng cặp ngày do vị trí phân trang có thể dịch chuyển sau đồng bộ. |
| Mất quyền hoặc dữ liệu thiếu | Kiểm tra lại gia đình trước khi dùng thông tin của bé. Khi kỳ chỉ định chưa có bản, giao diện có thể hiện trống. Lỗi 501 hoặc 503 cho biết phần báo cáo chưa dùng được. Nếu đồng bộ gặp lỗi, có thể còn bản cũ để xem kèm trạng thái cập nhật lỗi. |

**Một bản đã lưu được ghép thêm gì khi đọc?**

- `saved_report` kiểm tra từng trường, nhóm dữ liệu, từ khó và kỳ trước. Phân biệt có đủ, chỉ có một phần, không có trường hoặc định dạng cũ chưa hỗ trợ. Giá trị thiếu không tự đổi thành 0. Khi không có dữ liệu so sánh phù hợp, `metricDeltaFor` không hiện số chênh lệch.
- `with_assessment` gọi `period_assessment` tìm các phiên bắt đầu trong kỳ, đã hoàn tất hợp lệ và kết thúc không muộn hơn `GeneratedAt`. Từ những phiên này, lấy báo cáo trang và sự kiện, rồi [aggregate_period_assessment](../../backend/app/services/reading_assessment.py) cộng từng trường đánh giá. Mốc tạo giới hạn tập phiên. Dữ liệu chi tiết được truy vấn khi đọc.
- `assessment_coverage.assessed_sessions` là số phiên có bộ đánh giá hợp lệ, `total_sessions` là số phiên đủ điều kiện của kỳ. Nếu ba phiên chỉ có hai phiên đánh giá được, màn hình có thể ghi ba buổi và độ bao phủ 2/3. Tỷ lệ đúng lấy **tổng số từ đúng chia tổng số từ đã chấm**, không lấy trung bình cộng phần trăm từng buổi.
- Ví dụ, buổi đầu đúng 9/10 và buổi sau đúng 1/2. Gộp hai buổi được 10/12, hiển thị 83%. Buổi thứ ba chỉ có thời lượng vẫn đóng góp số buổi và phút khi đủ điều kiện.

## 4. Tính lại khả năng đọc của bé

```mermaid
flowchart TD
    A["Chọn bé và số ngày"] --> B["GET progress-assessment"]
    B --> C["Xác minh chủ hồ sơ và xác định hai kỳ"]
    C --> D["Lấy phiên, báo cáo, câu trả lời và lượt luyện"]
    D --> E["Trả kết nối dữ liệu rồi tính chỉ số từng kỳ"]
    E --> F["Chấm bốn thành phần có đủ bằng chứng"]
    F --> G{"Có điểm đọc đúng hoặc hiểu bài?"}
    G -->|Chưa| H["INSUFFICIENT và hướng dẫn theo quy tắc"]
    G -->|Có| I["Tổng theo trọng số, mức và chênh lệch nếu có"]
    I --> J{"Có nhận xét AI phù hợp đã lưu tạm?"}
    J -->|Có| K["Hiện số liệu và nhận xét"]
    J -->|Không| L["Hiện số liệu và lời nhận xét theo quy tắc"]
    L --> M["POST cùng đường dẫn để tạo nhận xét"]
    M -->|Đạt kiểm tra| K
    M -->|Dịch vụ lỗi hoặc nội dung không dùng được| N["Giữ điểm và lời nhận xét theo quy tắc"]
```

[childProgressService](../../frontend/lib/api/child-progress-service.ts) gọi [/tutor/children/{child_id}/progress-assessment](../../backend/app/api/routes/child_progress.py). API nhận `days` từ 7 đến 90, mặc định 30. [ChildProgressService.assess](../../backend/app/services/child_progress_service.py) xác minh chủ hồ sơ, xác định ngày hôm nay theo giờ Việt Nam rồi lấy kỳ trước kết thúc ngay ngày liền trước kỳ hiện tại.

[ChildProgressRepository](../../backend/app/repositories/child_progress_repository.py) đọc từ đầu kỳ trước để tính cả hai kỳ. Giới hạn mỗi truy vấn trong mã hiện tại là 2.000 phiên, 1.500 báo cáo, 5.000 sự kiện, 5.000 câu trả lời và 2.000 lượt luyện. Lượt luyện riêng là nguồn bổ trợ cho phân tích âm. Dịch vụ trả kết nối cơ sở dữ liệu trước khi tính và gọi nhà cung cấp.

### Căn cứ của từng chỉ số

| Chỉ số trong [compute_window](../../backend/app/services/child_progress/metrics.py) | Cách lấy |
| --- | --- |
| `sessions`, `active_days`, `books` | Xét ngày bắt đầu tại Việt Nam. Chỉ trạng thái `COMPLETED` hoặc `FINISHED` tăng số buổi, số ngày khác nhau và số sách khác nhau. Đọc cùng cuốn hai lần một ngày có thể cho 2 buổi, 1 ngày, 1 sách. |
| `pages_compared` và `words_read` | Xét báo cáo của phiên bắt đầu trong kỳ, kể cả khi đã có báo cáo trang mà buổi đọc chưa đóng. Với đủ mã phiên, trang và bản trang thì chọn bản lần đầu đã chốt sớm nhất. Nếu chỉ có bản cũ, chọn bản mới nhất của cặp đó. Bản lịch sử thiếu mã trang được xử lý riêng. |
| Đúng, sai, bỏ sót, đọc thêm | Với `assessment_version = 1`, dùng bản chốt từng từ hợp lệ. `UNCERTAIN` không tính vào số từ đã chấm hay mẫu số độ phủ. Lời đọc thêm không có mã từ đích nên lấy ở căn chỉnh. Với bản cũ, đếm lỗi đến vị trí khớp hoặc đọc thay cuối cùng. |
| `accuracy_pct`, `coverage_pct` | Lần lượt chia số từ đúng cho số từ đã xét, và số từ đã xét cho số từ gốc đủ điều kiện. Mẫu không dương trả trống. Độ phủ từ khác với độ bao phủ phiên `assessment_coverage` ở bản lưu. |
| `hesitations_per_100_words` | Cộng số lần ngập ngừng và lặp, nhân 100 rồi chia số từ đã xét. Làm tròn một chữ số thập phân. |
| `words_per_minute` | Chia số từ đã xét cho tổng phút của các phiên có báo cáo đối chiếu. Cần ít nhất một phút và có từ. Chặn tối đa 250, làm tròn một chữ số. Chỉ số này không trực tiếp cộng vào điểm lưu loát. |
| `retry_confirmed` và `retry_failed` | Đếm sự kiện `WORD_RETRY` đã xác nhận hoặc thất bại của phiên thuộc kỳ, có ngày sự kiện trong kỳ. Số từ tự sửa còn cần đối chiếu lỗi gốc và lượt hỗ trợ. |
| `comprehension_first_try_pct` | Từ các câu trả lời đã lấy, sắp theo thời điểm tăng dần, chọn câu trả lời đầu tiên **trong kỳ** cho mỗi mã câu hỏi. Bỏ dòng đầu không có kết luận đúng sai. Một câu bỏ qua không bị tính là sai và cũng không được thay bằng lượt sau trong phép tính này. |
| Biểu đồ tuần | Bắt đầu ở ngày đầu kỳ rồi chia từng nhóm 7 ngày. Nhóm cuối có thể ngắn hơn. Số buổi và phút xét buổi hoàn tất. Tỷ lệ đúng dùng tổng từ theo nhóm của ngày bắt đầu phiên. |

### Vì sao cùng một buổi có thể hiện 60 phút và 12 phút?

`session_minutes` trả 0 nếu thiếu giờ kết thúc hoặc thời lượng không dương. Phiên tối đa 15 phút lấy thời gian thực. Với phiên dài hơn, hàm lấy mốc báo cáo và sự kiện đọc trong phiên, bỏ mốc quá sát nhau. Không có mốc thì lấy thời gian mở phiên, tối đa 90 phút.

Khi có mốc, hàm cộng các khoảng cách không quá 15 phút. Nếu có khoảng nghỉ dài và có trang hoặc từ đã đối chiếu, cộng **một lần** thời lượng ước tính theo 45 từ/phút, giới hạn 1–3 phút. Khi chỉ có số trang, giá trị ước tính là 1,5 phút. Với khoảng nghỉ dài, kết quả có sàn một phút và trần chung 90 phút.

**Ví dụ đã đối chiếu bằng hàm tính.** Buổi đọc kéo dài 60 phút, có hoạt động ở phút 5 và phút 55, đọc 90 từ. Phần đánh giá cộng 5 phút đầu, 5 phút cuối và `90 / 45 = 2` phút ước tính, tổng 12 phút. Bản tự động tính thời gian mở phiên có giới hạn nên giữ 60 phút.

## 5. Tự tính lại điểm tổng

Dùng [component_scores và overall_score](../../backend/app/services/child_progress/scoring.py). Điểm thành phần được làm tròn bằng `round` của Python và giới hạn 0–100. Tỷ lệ cơ sở có thể đã được làm tròn một chữ số thập phân ở bước chỉ số.

| Thành phần | Mức tối thiểu | Cách tính | Trọng số |
| --- | --- | --- | --- |
| Đọc đúng | 20 từ đã xét | Tỷ lệ từ đúng | 40% |
| Hiểu bài | 3 câu có kết luận | Tỷ lệ trả lời đúng ngay lần đầu | 25% |
| Đọc trôi chảy | 20 từ đã xét | `100 − 5 × số lần ngập ngừng và lặp trên 100 từ` | 20% |
| Chăm chỉ | Có buổi hoàn tất | `100 × số ngày hoạt động / max(1, round(số ngày của kỳ × 3 / 7))` | 15% |

Cần ít nhất điểm **đọc đúng hoặc hiểu bài** để có điểm tổng. Cộng các tích điểm với trọng số hiện có rồi chia cho tổng trọng số hiện có. Thiếu cả hai phần chính thì `data_status = INSUFFICIENT`, điểm tổng và xếp loại trống. Nếu đủ, từ 85 là Xuất sắc, từ 70 là Tốt, từ 55 là Khá, dưới 55 là Cần luyện thêm. Chỉ tính chênh lệch khi cả hai kỳ có điểm tổng.

**Ví dụ một kỳ 7 ngày đã kiểm tra bằng mã nguồn.** Bé hoàn tất 3 buổi trong 2 ngày, đúng 36/40 từ, ngập ngừng một lần và lặp một lần, đúng 3/4 câu ở lượt đầu.

1. Đọc đúng được 90. Hiểu bài được 75.
2. Số lần ngập ngừng và lặp trên 100 từ bằng `2 × 100 / 40 = 5`. Đọc trôi chảy được `100 − 5 × 5 = 75`.
3. Mục tiêu là 3 ngày. Chăm chỉ được `round(2 × 100 / 3) = 67`.
4. Tổng `90 × 0,40 + 75 × 0,25 + 75 × 0,20 + 67 × 0,15 = 79,8`, làm tròn thành **80 điểm, mức Tốt**.
5. Nếu chỉ có 2 câu được chấm, bỏ thành phần hiểu bài và chia lại cho 0,75. Kết quả `(36 + 15 + 10,05) / 0,75 = 81,4`, làm tròn thành **81**. Nếu đồng thời mới đọc tới 19 từ, chỉ còn chăm chỉ và chưa có điểm tổng.

## 6. Phân tích âm và nhận xét

- [Phân tích nhầm âm](../../backend/app/services/child_progress/phonology_profiler.py) xét các vị trí đọc thay, lượt thử thất bại và lượt luyện riêng sai có lời nhận dạng. Các lượt không gắn phiên được gom theo ngày. Mặc định cần cùng dạng nhầm ở ít nhất ba nhóm phiên hoặc ngày luyện khác nhau. Xếp theo số nhóm trước, số lần sau. Trả tối đa bốn dạng, mỗi dạng có thể có tối đa bốn ví dụ và ba cặp từ luyện.
- [Bộ nhận xét theo quy tắc](../../backend/app/services/child_progress/assessor.py) chỉ nêu dạng câu hỏi yếu hơn khi có ít nhất hai dạng, mỗi dạng đủ hai câu trả lời và chênh lệch cao nhất với thấp nhất từ 20 điểm phần trăm. `delta` là điểm hiện tại trừ điểm kỳ trước nếu đều tính được.
- `GET` tính số liệu, dùng nhận xét đã có hoặc theo quy tắc. Nếu `data_status = OK` và nguồn nhận xét chưa là `AI`, màn hình gọi `POST` cùng đường dẫn. `refresh=true` yêu cầu làm mới có kiểm soát. Khóa lưu tạm phụ thuộc bé, số ngày, dữ liệu đã tổng hợp và cách xưng hô. Mặc định giữ 24 giờ trong tiến trình và chờ tối thiểu 60 giây trước khi làm mới dữ liệu không đổi. Cấu hình triển khai có thể thay các giá trị này.
- [Bộ kiểm tra nhận xét](../../backend/app/services/child_progress/ai.py) yêu cầu tiêu đề, tóm tắt, động viên và ít nhất một hành động phù hợp. Từ gợi ý phải thuộc tập được phép. Khi AI chưa cấu hình, hết thời gian hoặc không trả được nội dung hợp lệ, giao diện giữ số liệu và lời theo quy tắc. [Phản hồi](../../backend/app/schemas/child_progress.py) có `ai_cached` và `ai_fallback_reason` để phân biệt các trường hợp. Đổi bé hoặc đổi kỳ sẽ hủy yêu cầu cũ và đối chiếu số thứ tự trước khi ghi nội dung.

## 7. Mục tiêu và kế hoạch đọc

[Kho quản lý đọc](../../backend/app/repositories/reading_management_repository.py) chọn các phiên ứng viên của mục tiêu theo mốc kết thúc trong phạm vi cần lấy. [Quy tắc chu kỳ](../../backend/app/services/reading_management_rules.py) chia ngày hoặc tuần theo múi giờ của mục tiêu, tuần bắt đầu thứ Hai. `completed_metric` cắt thời gian về từng chu kỳ và giới hạn 90 phút mỗi phiên. Tính số buổi thì đếm phiên có phần thời gian hợp lệ. Tính phút thì hợp nhất khoảng trùng rồi lấy số phút trọn vẹn. Chu kỳ đang chạy mà chưa đủ chỉ tiêu không làm đứt ngay chuỗi đã đạt. Mục tiêu đã chốt dùng giá trị đã lưu.

Kế hoạch lại xét ngày bắt đầu, sách chỉ định nếu có và ngày nằm trong lịch. Giới hạn thời lượng ở ngày bắt đầu theo múi giờ kế hoạch. Một ngày đạt khi đủ số phút yêu cầu. Tỷ lệ tuần bằng số ngày đã đạt chia số ngày được lên lịch. Đọc dư vào thứ Hai không thay thế buổi thứ Tư.

**Ví dụ.** Hai phiên cùng ngày từ 18 giờ đến 18 giờ 20 và từ 18 giờ 10 đến 18 giờ 25 cho hai buổi. Tổng riêng từng phiên là 35 phút. Khi xét mục tiêu phút, khoảng hoạt động hợp nhất dài 25 phút.

## 8. Đối chiếu khi nhận báo lỗi

| Dấu hiệu | Cần xem trước | Bài kiểm thử |
| --- | --- | --- |
| Có lịch sử nhưng kỳ mới nhất chưa đổi | Ngày bắt đầu, trạng thái, giờ kết thúc, `needs_sync` và lần POST gần nhất | [Tự động](../../backend/test_automatic_reading_progress.py) · [PostgreSQL](../../backend/test_reading_progress_snapshot_postgres.py) |
| Đổi bộ lọc thấy số liệu kỳ khác | Kiểm tra `child_id`, cặp ngày, `generated_at` và trạng thái hai lệnh đọc | [Dịch vụ](../../frontend/test/reading-progress-services.test.ts) · [Giao diện](../../frontend/test/reading-progress-ui.test.tsx) · [Bản lưu](../../backend/test_reading_progress.py) |
| Có số buổi nhưng điểm trống | Kiểm tra ngưỡng 20 từ, 3 câu và phiên có bản chốt từng trang | [Tính chỉ số](../../backend/test_child_progress.py) · [Thẻ đánh giá](../../frontend/tests/reports/child-progress-assessment.test.tsx) |
| Điểm có nhưng nhận xét chưa đổi | Kiểm tra `assessment.source`, yêu cầu đang chạy, `ai_cached` và thời gian chờ | [Đọc và sinh nhận xét](../../frontend/tests/reports/child-progress-service.test.ts) |
| Mục tiêu, kế hoạch và báo cáo khác phút | Múi giờ, sách, ngày theo lịch, khoảng trùng, khoảng nghỉ và giới hạn thời lượng | [Mục tiêu và lịch](../../backend/test_reading_management.py) · [Chu kỳ](../../backend/test_reading_management_rules.py) |
