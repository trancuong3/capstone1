# Karaoke từ bản nháp đến lịch sử hát

[Quay về sơ đồ chung](README.md) · [Cách chọn và xác minh hồ sơ bé](tai-khoan.md) · [Báo cáo của bé](tien-bo-va-lich-su.md)

Xem chi tiết [quản trị và xuất bản](karaoke-quan-tri.md), [cách bé luyện, nhận điểm và lưu từng lượt hát](karaoke-diem-va-luyen-tap.md) và [cách tách lời phát khỏi tiếng mic](giong-doc-va-micro.md).

## 1. Quản trị viên chuẩn bị bài hát

Vào **Bài hát → Thêm nhanh MP3** và chọn một tệp có giọng hát. ViRead đọc thông tin bài, tìm lời, căn mốc và lưu nháp. Nghe thử, sửa nếu cần rồi bấm **Xác nhận và cho bé hát** sau khi kiểm tra quyền sử dụng và nội dung. [Hướng dẫn nhập một tệp](karaoke-quan-tri.md) giải thích giới hạn và cách tiếp tục nếu giọng bị nhạc lấn át.

```mermaid
flowchart TD
    A["Chọn một MP3 ở /admin/karaoke/new hoặc mở lại bài"] --> B["Tạo hoặc mở bản nháp"]
    B --> C{"Nguồn lời và mốc thời gian"}
    C -->|Có sẵn| D["Đọc thẻ MP3, LRC hoặc nhập lời"]
    C -->|Cần xử lý| E["Máy chủ nhận dạng nếu đã cấu hình"]
    E --> F["Nếu thiếu mốc, thử nhận dạng trên thiết bị khi đủ điều kiện"]
    F -->|Chưa có kết quả tin cậy| N["Giữ nháp để thử lại hoặc bổ sung lời"]
    N --> J
    F -->|Có kết quả| G{"Đầu vào còn khớp với bản nháp?"}
    G -->|Không| H["Giữ bản sửa mới và yêu cầu kiểm tra lại"]
    G -->|Có| I["Xem thử, áp dụng kết quả vào nháp"]
    I --> J["Kiểm tra lời, mốc từng câu và từng tiếng"]
    D --> J
    J --> K["Nghe lại, xử lý cảnh báo và xác nhận"]
    K --> L{"Đúng phiên bản, đủ điều kiện phát hành?"}
    L -->|Chưa| J
    L -->|Có| M["Xuất bản → thư viện theo lớp"]
```

- [KaraokeWorkspaceScreen](../../frontend/components/admin/karaoke/karaoke-workspace-screen.tsx) chọn màn hình nhập nhanh, trình hướng dẫn hoặc trình chỉnh sửa theo tình trạng bài và khả năng xử lý của máy chủ. Bài đã phát hành cần một nháp mới để sửa.
- [Nhập nhanh](../../frontend/components/admin/karaoke/karaoke-simple-upload-screen.tsx) gửi tệp tới `POST /karaoke/admin/songs/simple-import`. [Dịch vụ nhập](../../backend/app/services/karaoke_simple_import_service.py) đọc thông tin bài, ảnh bìa, lời và mốc có sẵn. Khóa tạo bài giúp [khôi phục lượt nhập](../../backend/app/services/karaoke_import_recovery.py) khi bị mất phản hồi. Tải tệp chỉ tạo nháp.
- Nếu cần xử lý nền, [worker](../../backend/app/jobs/karaoke_processing_worker.py) nhận việc, gia hạn quyền xử lý và kiểm tra bản nháp trước khi ghi. [Pipeline](../../backend/app/services/karaoke_processing_pipeline.py) dùng [tiến trình âm thanh](../../ai/karaoke_processing/runner.py) để tách giọng, so khớp nhạc tham chiếu và căn lời. [Bộ ghép mốc](../../backend/app/services/karaoke_alignment.py) giữ trống các mốc thiếu căn cứ và trả cờ cần duyệt. Tiến độ xử lý 100% vẫn có thể ở trạng thái `NEEDS_REVIEW`.
- [Hàng đợi lưu](../../frontend/lib/karaoke/draft-save-queue.ts) tuần tự hóa các lần sửa. [Màn hình theo dõi tác vụ](../../frontend/lib/karaoke/processing-session.ts) chỉ tự áp dụng kết quả đã sẵn sàng nếu vẫn là lượt do màn hình này khởi tạo, cùng dữ liệu đầu vào và không còn sửa đổi chưa lưu. Bản áp dụng vẫn là nháp.
- Bước [xác nhận nghe](../../backend/app/services/karaoke_processing_review.py) gắn với nội dung cụ thể. [Luồng nhập nhanh](../../backend/app/services/karaoke_simple_import_service.py) kiểm tra quyền sử dụng, an toàn cho trẻ, nguồn và việc đã nghe. Bài có hai bản thu phải được nghe, kiểm tra cùng mốc ở trình chỉnh sửa đầy đủ. [Nghiệp vụ xuất bản](../../backend/app/services/karaoke_service.py) kiểm tra lại tệp, nội dung và phiên bản trong lúc ghi. Khi có xung đột 409, tải lại bản mới để đối chiếu.

## 2. Bé chọn bài và hát

Nếu một từ bé đang ôn xuất hiện trọn vẹn trong câu có giọng mẫu, bé có thể chạm từ để nghe chậm cả câu, nhìn lại chữ và tự đọc theo. Thao tác này không mở mic hoặc ghi điểm. Chọn **Trở về hát cả bài** để tiếp tục từ vị trí trước đó.

```mermaid
sequenceDiagram
    participant Be as Bé
    participant UI as Thư viện và sân khấu
    participant API as API karaoke
    participant Audio as Trình phát trên thiết bị
    Be->>UI: Chọn hồ sơ và bài
    UI->>API: GET /karaoke/songs kèm child_id
    API-->>UI: Bài đã phát hành phù hợp lớp, ID phiên bản
    UI->>API: GET /karaoke/songs/{song_id}/playback
    API-->>UI: URL có hạn, lời, mốc và thông tin bản thu
    UI->>Audio: Chọn nguồn rồi chờ loadedmetadata
    alt Hát theo
        UI->>Audio: Ưu tiên giọng mẫu, không xin mic
    else Hát có chấm điểm
        UI->>Audio: Chuẩn bị mic rồi đếm 3, 2, 1
    else Gõ nhịp
        UI->>Audio: So lần chạm với lưới nhịp
    end
    Audio-->>UI: currentTime, trạng thái phát và kết quả thu
    UI->>API: POST /karaoke/practice-sessions khi có báo cáo
    API-->>UI: Trạng thái đã lưu hoặc cần thử lại
```

1. [Thư viện](../../frontend/components/karaoke/karaoke-library-screen.tsx) chỉ tự mở bài đầu tiên khi có yêu cầu, tùy chọn cho phép và danh sách chưa lọc đang ở trang đầu. [Dịch vụ phía máy chủ](../../backend/app/services/karaoke_service.py) kiểm tra phụ huynh, bé, lớp, trạng thái phát hành và phiên bản. Khi bản phát hành đổi, mã 409 khiến màn hình đề nghị tải bản mới.
2. [KaraokePlayerScreen](../../frontend/components/karaoke/karaoke-player-screen.tsx) chọn bản có giọng mẫu hoặc nhạc nền. [useKaraokePlayer](../../frontend/hooks/use-karaoke-player.ts) tạo phần tử âm thanh sau khi giao diện được dựng. Nút “Hát theo” có thể xuất hiện trước khi phần tử đó có nguồn. Khi kiểm thử, [đợi nguồn thực sự được gắn](../../frontend/test/karaoke-autopilot.test.tsx) trước khi phát sự kiện tải thông tin nhạc.
3. [KaraokeStage](../../frontend/components/karaoke/karaoke-stage.tsx) đếm ngược, điều khiển mic và luyện lặp. Nếu trình duyệt chặn tự phát, một lần chạm tiếp theo giúp bắt đầu lại. Khi nhạc tạm dừng hoặc đang chờ tải, ứng dụng tạm ngừng thu để chấm. [Tô lời](../../frontend/components/karaoke/syllable-lyrics.tsx) và [đường cao độ](../../frontend/components/karaoke/pitch-highway-canvas.tsx) cùng theo vị trí nhạc thực.
4. [useKaraokeScoring](../../frontend/hooks/use-karaoke-scoring.ts) thu tín hiệu, chọn bộ nhận dạng khả dụng và kết thúc theo toàn bài hoặc đoạn luyện. [Kết quả nhận dạng](../../frontend/lib/karaoke/recognition-capture.ts) được ghép với khoảng mic đã mở. [Bộ chấm lời](../../frontend/lib/karaoke/live-singing-score.ts) giữ riêng các tiếng chưa rõ. [Bộ phân tích âm thanh](../../frontend/lib/karaoke/musical-dsp.ts) đo đặc trưng giọng và tạo bản nghe lại cục bộ nếu thiết bị hỗ trợ.
5. [Báo cáo dùng để lưu](../../frontend/lib/karaoke/musical-scoring.ts) chọn chế độ theo dữ liệu đo được. [Bảng điểm chi tiết](../../frontend/lib/karaoke/pro-karaoke-scoring.ts) còn có trọng số riêng cho cao độ, nhịp và lời. Bé có thể nghe lại đoạn cần ôn ở tốc độ 0,85×. Chế độ [bài vè](../../frontend/components/karaoke/magic-rhythm-chant-panel.tsx) có luồng gõ nhịp, luyện từ và [ghi nhận kỹ năng riêng](../../backend/app/services/magic_rhythm_chant_service.py).

## 3. Điểm nào được lưu

| Tình huống | Kết quả |
| --- | --- |
| Lượt vừa chấm xong | [Phía trình duyệt](../../frontend/lib/api/karaoke-practice-service.ts) gửi `attempt_id`, ID bé, bài, phiên bản, chế độ, điểm và báo cáo đoạn. Bản thu nghe lại không đi vào yêu cầu này. |
| Chưa đủ tín hiệu | [Lược đồ API](../../backend/app/schemas/karaoke_practice.py) yêu cầu điểm rỗng và 0 sao với `INSUFFICIENT_EVIDENCE`. [Dịch vụ lưu](../../backend/app/services/karaoke_practice_service.py) không ghi bằng chứng kỹ năng từ lượt này. |
| Mạng yếu hoặc bấm lưu lại | Giữ cùng mã lượt và cùng nội dung. Backend tìm lại lượt theo phụ huynh, bé, bài, phiên bản và mã lượt. Cùng mã nhưng payload khác trả 409. Khi `persisted=false`, giao diện cho phép thử lại. |
| Xem thành tích | [Kho dữ liệu](../../backend/app/repositories/karaoke_practice_repository.py) đọc `karaoke_practice_sessions` theo bé và có thể lọc thêm bài. Thành tích tốt nhất chỉ tính lượt hát trọn bài có điểm hợp lệ. Gõ nhịp hoặc luyện một câu không thay kỷ lục cả bài. |
| Xem báo cáo phụ huynh | [Phần tổng hợp kỹ năng](../../backend/app/services/adaptive_learning_service.py) bỏ lượt thiếu dữ liệu và tránh cộng lại kỹ năng đã ghi. Phần gợi ý đoạn yếu đọc trường `weakest_segment` hoặc `weakestSegment` nếu bản ghi có trường này. Màn hình hát có thể gợi ý đoạn ngay tại chỗ dù lịch sử chỉ lưu danh sách `segments`. |
