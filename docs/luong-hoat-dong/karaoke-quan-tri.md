# Karaoke quản trị từ lúc nhận tệp đến khi bé thấy bài

[Luồng chung](README.md) · [Tổng quan karaoke](karaoke.md) · [Bé hát, luyện từ và nhận điểm](karaoke-diem-va-luyen-tap.md)

## 1. Thêm bài bằng một tệp MP3

1. Mở **Bài hát → Thêm nhanh MP3** rồi chọn hoặc thả một bản MP3 có giọng hát, tối đa 20 MiB và 5 phút. Có thể dùng nút **Tùy chọn trước khi tải lên** để đổi phạm vi lớp 1–5 hoặc bổ sung thông tin nguồn. Không bắt buộc chuẩn bị lời riêng.
2. Giữ trang mở khi ViRead lấy lời và căn thời gian. Khi hiện **Nghe thử cùng lời**, nghe và đối chiếu lời với bản thu, nhất là những câu được đánh dấu. Để sửa đúng câu đang nghe, chạm câu có biểu tượng bút rồi chọn **Áp dụng và nghe lại**. Các mốc từng tiếng được giữ nguyên nếu số tiếng không đổi. Những chỉnh sửa khác về lời, mốc hoặc thông tin bài nằm trong **Chỉnh sửa nếu cần**. Sau khi sửa, nghe lại bản mới.
3. Khi đã kiểm tra quyền sử dụng, độ phù hợp và phần lời, bấm **Xác nhận và cho bé hát**. Bài mới xuất hiện trong thư viện của các bé thuộc phạm vi lớp đã chọn. Thao tác tải lên chỉ tạo bản nháp. Bản có hai nguồn nhạc cần đối chiếu riêng.

Bài có giọng hát có thể dùng ngay làm bản hát theo sau khi duyệt. Việc tạo riêng một bản nhạc đệm phụ thuộc khả năng tách giọng của máy chủ. Nếu âm thanh là nhạc không lời, hợp xướng hoặc giọng quá nhỏ để chép lời, bản nháp được giữ lại. Có thể thử lại nhận dạng, chọn bản có giọng rõ hơn hoặc bổ sung lời TXT/LRC.

### Đường vào từng màn hình

| Màn hình | Điểm xử lý | Sau khi mở |
| --- | --- | --- |
| `/admin/karaoke` | [Trang danh sách](../../frontend/app/admin/(protected)/karaoke/page.tsx) → [KaraokeLibraryScreen](../../frontend/components/admin/karaoke/karaoke-library-screen.tsx) | Tìm theo từ khóa, lớp và trạng thái. Khi ẩn hoặc hiện lại bài, hộp thoại giữ đúng thao tác đã chọn và khóa nút trong lúc gửi. |
| `/admin/karaoke/new` | [Trang tạo](../../frontend/app/admin/(protected)/karaoke/new/page.tsx) → [KaraokeWorkspaceScreen](../../frontend/components/admin/karaoke/karaoke-workspace-screen.tsx) | Mặc định mở nhập nhanh ngay cả khi máy chủ chưa báo khả năng xử lý. `?upload=…` khôi phục lượt nhập. `?mode=advanced` mở trình sửa đầy đủ. |
| `/admin/karaoke/{songId}/edit` | [Trang sửa](../../frontend/app/admin/(protected)/karaoke/[songId]/edit/page.tsx) → `SimpleWorkspace` | Kiểm tra mã bài trước khi tải. Nếu mới có bản phát hành, tạo nháp riêng rồi mới sửa. `?mode=advanced` mở thẳng trình chỉnh sửa. |
| Chọn trình hướng dẫn | [KaraokeWizardScreen](../../frontend/components/admin/karaoke/karaoke-wizard-screen.tsx) → [Bộ điều khiển](../../frontend/lib/karaoke/wizard-controller.ts) | Khi năng lực xử lý cho phép, có thể chạy từng bước, theo dõi và nghe kết quả. Chuyển sang sửa nâng cao phải chờ lưu thành công. |

[Layout quản trị](../../frontend/app/admin/(protected)/karaoke/layout.tsx) cung cấp [dịch vụ riêng cho quản trị viên](../../frontend/components/karaoke/karaoke-services-provider.tsx). API kiểm tra lại quyền trên từng yêu cầu. `GET /karaoke/admin/processing-capabilities` mô tả khả năng chạy nền. Khi máy chủ không hỗ trợ và nháp không có kết quả chờ xử lý hoặc duyệt, giao diện có thể dùng trình sửa thủ công. Lỗi phiên đăng nhập được xử lý riêng.

## 2. Bốn mã cần phân biệt

| Mã | Ý nghĩa khi rà một bài |
| --- | --- |
| `song_id` | Bài hát trong thư viện. Giữ nguyên khi phát hành lại. |
| `draft_version_id` | Bản đang sửa. Bản mà bé đang nghe có thể mang một ID khác. |
| `expected_revision` | Lần ghi cuối mà màn hình đã biết. Hai tab sửa cùng một bài có thể dùng chung mã nháp nhưng khác revision. |
| `creation_request_id` hoặc `idempotency_key` | Phân biệt gửi lại một thao tác đã nhận với yêu cầu tạo bài hoặc tác vụ mới. Mỗi loại yêu cầu có phạm vi khóa riêng. |

Xem [bảng bài và phiên bản](../../backend/app/models/karaoke.py), [giao dịch, khóa hàng và tăng revision](../../backend/app/repositories/karaoke_repository.py), [hợp đồng tạo, lưu và xuất bản](../../backend/app/schemas/karaoke.py) và [API quản trị phía trình duyệt](../../frontend/lib/api/admin-karaoke-service.ts).

## 3. Nhập nhanh, sửa lời và phục hồi

```mermaid
flowchart TD
    A["Chọn một MP3 có giọng hát"] --> B["Gắn mã lượt nhập và gửi tệp"]
    B --> C{"Phản hồi đến trình duyệt?"}
    C -->|Mất kết nối| D["Mở lại biên nhận theo mã lượt"]
    C -->|Có| E["Nhận nháp và nguồn lời"]
    D --> E
    E --> F{"Đã có lời và mốc hợp lệ?"}
    F -->|Chưa| G["Nhận dạng trên máy chủ nếu có cấu hình"]
    G --> X{"Đủ lời và mốc?"}
    X -->|Có| H["Nghe lại và sửa nếu cần"]
    X -->|Chưa, đủ điều kiện| Y["Thử nhận dạng trên thiết bị của quản trị viên"]
    Y -->|Lưu đúng bản nháp| H
    Y -->|Chưa nghe rõ| Z["Giữ nháp, thử lại hoặc bổ sung lời"]
    X -->|Cần bổ sung| Z
    Z --> H
    F -->|Có| H
    H --> I{"Có cả nhạc nền và giọng mẫu?"}
    I -->|Có| J["Đối chiếu hai bản trong trình sửa nâng cao"]
    I -->|Không| K["Xác nhận quyền sử dụng, nội dung an toàn và đã nghe"]
    J --> L["Kiểm tra nháp hiện tại rồi xuất bản"]
    K --> L
```

1. [Màn nhập nhanh](../../frontend/components/admin/karaoke/karaoke-simple-upload-screen.tsx) tạo mã trước khi gửi. [Bộ phân loại âm thanh](../../frontend/lib/karaoke/audio-type-classifier.ts) hỗ trợ chọn loại bản thu. Kiểm tra lại lựa chọn khi kết quả phân loại chưa rõ. Chỉ bỏ qua nhận dạng do loại nhạc khi quản trị viên chọn rõ nhạc không lời. Một phỏng đoán từ bộ phân loại chưa đủ để bỏ qua giọng hát.
2. [Client nhập nhanh](../../frontend/lib/api/karaoke-simple-import-service.ts) gọi `POST /karaoke/admin/songs/simple-import`. [Route](../../backend/app/api/routes/karaoke_simple_import.py) chuyển tệp và thông tin xác nhận cho [KaraokeSimpleImportService.simple_import](../../backend/app/services/karaoke_simple_import_service.py). [Bộ đọc MP3](../../backend/app/services/karaoke_media_service.py) lấy thời lượng, thông tin nhúng, bìa và lời. Thời lượng và kích thước bản nhạc còn phải thỏa các giới hạn lưu trữ của phiên bản.
3. Dịch vụ ưu tiên lời đồng bộ trong MP3, sau đó là lời quản trị viên cung cấp, lời nhúng chưa có mốc và lời hợp lệ từ bản thu trùng khớp. Bộ đọc nhận SYLT, USLT và một số trường TXXX chứa lời hoặc LRC. Không coi bình luận hay liên kết là lời. Nếu đã có văn bản chưa căn thời gian, tự căn chỉ khi tiếng nhận được khớp với lời gốc theo đúng thứ tự, kể cả dấu tiếng Việt và phần lặp lại.
   - Khi máy chủ được cấu hình nhận dạng, nó có thể chạy Whisper hoặc tiếp tục xử lý nền. Với lượt có biên nhận, trang theo dõi nháp đến khi có kết quả. Khả năng tách giọng và căn lời trong [bộ xử lý nghiên cứu](../../ai/karaoke_processing/README.md) có cấu hình riêng.
   - Nếu vẫn thiếu mốc và máy chủ cho phép, [màn hình nhập](../../frontend/components/admin/karaoke/use-on-device-lyrics.ts) chạy [bộ nhận dạng tiếng Việt trong trình duyệt](../../frontend/lib/karaoke/local-lyrics.ts) cho nháp chưa bị chỉnh sửa. Lần đầu có thể cần tải khoảng 34 MB. Dừng nhận dạng không xóa nháp. Lời nhận dạng thưa hoặc thiếu chắc chắn không được dùng làm cả bài. Mốc ước tính được gắn `timing_basis: "estimated"` và không dùng để chấm nhịp.
   - Với các câu máy nghe chưa rõ, [gợi ý nghe lại](../../frontend/lib/karaoke/local-review.ts) giữ mã câu của bản nháp gần nhất trong thẻ trình duyệt. Khi nghe hết một đoạn, cùng nút đó dẫn tới câu được đánh dấu tiếp theo. Mở lại đúng bài, bản nháp và revision mới dùng lại được gợi ý. Xem [kết quả đo với 30 đoạn hát và các giới hạn](../karaoke-auto-import/BROWSER-LYRICS-20261221.md).
   - Kết quả trên thiết bị chỉ ghi vào đúng nháp và revision. Nếu mất phản hồi lưu, giao diện đọc lại rồi đối chiếu nội dung, tệp, mốc, thông tin bài và revision trước khi báo thành công. Không ghi đè bản đã thay đổi ở tab khác, không tự cấp quyền sử dụng hoặc xác nhận đã nghe.
4. Mất phản hồi sau khi máy chủ đã nhận tệp thì dùng `POST /karaoke/admin/songs/simple-import/{key}/resume`. [Tiến trình phục hồi](../../backend/app/services/karaoke_import_recovery.py) tìm biên nhận còn dang dở. Nếu đã có kết quả, giao diện dùng lại đúng bài. Kiểm tra xung đột thay vì tự tạo mã mới sau mỗi lỗi mạng.
5. `POST` và `GET` trên `/karaoke/admin/songs/{song_id}/simple-processing` lần lượt khởi động và xem tiến độ. `POST .../simple-processing/apply` chép kết quả vào nháp. Máy chủ cũng có thể tự áp dụng theo lựa chọn đã lưu ở bước nhập. [Yêu cầu xuất bản nhanh](../../backend/app/schemas/karaoke_simple_import.py) vẫn cần đủ các xác nhận cuối.

### Ví dụ căn lại một điệp khúc

Với ba lần chạm ở 1.000, 3.500 và 6.000 ms trên bản nhạc dài 9.000 ms, [applyTapStartsToLyrics](../../frontend/lib/karaoke/lyrics-timeline.ts) tạo các khoảng `[1000, 3500)`, `[3500, 6000)` và `[6000, 9000)`. Đúng 3.500 ms thì tô câu thứ hai. Mốc tiếng vượt khỏi câu mới sẽ bị xóa để quản trị viên sửa lại.

- [Nhập lời](../../frontend/lib/karaoke/lyrics-import.ts) nhận văn bản và mốc. [prepareWizardLyrics](../../frontend/lib/karaoke/wizard-lyrics.ts) ghép câu theo thứ tự để giữ ID và mốc của các câu không đổi, kể cả điệp khúc lặp.
- [Trình sửa câu](../../frontend/components/admin/karaoke/lyric-timing-editor.tsx) và [trình sửa tiếng](../../frontend/components/admin/karaoke/syllable-timing-editor.tsx) cho phép chỉnh ở hai mức. [copySyllableTiming](../../frontend/lib/karaoke/syllable-timing.ts) chỉ sao chép giữa hai câu có cùng nội dung chuẩn hóa và biết thời điểm bắt đầu. Các tiếng mới có mã riêng và mốc được dịch theo độ lệch hai câu.
- [timing_issues](../../backend/app/services/karaoke_lyrics.py) kiểm tra đủ mốc, đầu trước cuối, không chồng lấn, tiếng nằm trong câu và lời ghép khớp văn bản. Thay bản nhạc chính có thể xóa mốc cũ dù chữ vẫn còn. Phải căn lại trước khi kiểm tra.

## 4. Lưu đồng thời, tải tệp và chạy tác vụ

Trong trình hướng dẫn, [useKaraokeDraftAutosave](../../frontend/hooks/use-karaoke-draft-autosave.ts) giữ [một hàng đợi lưu](../../frontend/lib/karaoke/draft-save-queue.ts) cho nháp. Thao tác gõ thay nội dung chờ ghi, mặc định đợi 800 ms. Khi đã có yêu cầu đang gửi, lần gõ tiếp theo giữ mã thế hệ mới. Phản hồi của lần trước cập nhật revision nhưng không xóa thay đổi mới. `flush` đẩy phần còn chờ, `enqueueMutation` xếp thao tác thay đổi khác sau bước lưu.

**Ví dụ hai tab.** Hai người mở revision 12. Tab A lưu thành 13. Tab B gửi 12 và nhận 409. Hàng đợi dừng ở trạng thái xung đột. Sao chép phần chưa lưu, đối chiếu với phiên bản trên máy chủ và chỉ bỏ sửa đổi khi đã chọn rõ ràng. Nếu chỉ mất phản hồi, `reconcile` so nội dung đã chuẩn hóa. Số revision tăng chưa đủ để biết lần ghi của tab B đã thành công.

[Trình sửa nâng cao](../../frontend/components/admin/karaoke/karaoke-editor-screen.tsx) theo dõi thay đổi so với bản đã lưu. [Thông tin bài](../../frontend/components/admin/karaoke/song-metadata-form.tsx), [tệp và ảnh bìa](../../frontend/components/admin/karaoke/song-media-upload.tsx) đi qua [các route nháp](../../backend/app/api/routes/karaoke.py). Các đường dẫn sau tính từ `/karaoke/admin/songs/{song_id}`.

| Thao tác | API và điều cần đối chiếu |
| --- | --- |
| Tạo nháp từ bản phát hành, rồi lưu nội dung | `POST /draft` và `PUT /draft`. Đọc lại đúng mã nháp và revision mới trả về. |
| Thay nguồn âm thanh hoặc bìa | `POST /draft/audio` và `POST /draft/cover`. Xác định giọng mẫu hoặc nhạc nền. Hai nguồn có nội dung trùng nhau bị từ chối. |
| Thêm, gỡ hoặc nghe nguồn tham chiếu | `POST` hoặc `DELETE /draft/reference-audio` và `GET /draft/reference-preview`. [Kho tệp](../../backend/app/services/karaoke_storage_service.py) phát liên kết có hạn. Nạp lại liên kết không tự phát nhạc. |
| Tách giọng, căn lời, nhận kết quả | `POST /processing-jobs`, sau đó `GET /processing-jobs/{job_id}` và `GET .../preview`. [API xử lý](../../backend/app/api/routes/karaoke_processing.py) gắn kết quả với bài và nháp đã gửi. |
| Phân tích lại giai điệu | `POST /extract-melody` đi qua [extract_melody](../../backend/app/services/karaoke_service.py) và [bộ trích giai điệu](../../backend/app/services/karaoke_melody_extractor.py). Sửa nhạc, nguồn tham chiếu hoặc lời có thể làm dữ liệu phân tích cũ mất giá trị. |

### Vòng đời tác vụ

```mermaid
flowchart TD
    A["Kiểm tra quyền, nháp, dữ liệu đầu vào và hạn mức"] --> B["QUEUED"]
    B --> C["RUNNING · worker nhận và gia hạn quyền xử lý"]
    C --> D{"Kết quả có cần nghe lại?"}
    D -->|Có cờ| E["NEEDS_REVIEW"]
    D -->|Đủ điều kiện| F["READY"]
    E --> G{"Nháp và nguồn còn khớp?"}
    F --> G
    G -->|Không| H["STALE · đối chiếu và làm mới đầu vào"]
    G -->|Có| I["APPLIED · chép vào nháp"]
    I --> J["Kiểm tra lại và xác nhận đã nghe"]
    C -->|Lỗi| K["FAILED · đọc chính sách thử lại"]
    B -->|Hủy| L["CANCELLED"]
    C -->|Hủy| L
```

- [useKaraokeProcessing](../../frontend/hooks/use-karaoke-processing.ts) kết nối [KaraokeProcessingSession](../../frontend/lib/karaoke/processing-session.ts) với hàng đợi lưu. Đóng màn hình tạm ngừng theo dõi. Nút hủy gửi lệnh riêng. Trạng thái trên [thẻ tiến độ](../../frontend/components/admin/karaoke/karaoke-processing-status.tsx) dùng phần trăm đo được hoặc ước tính theo giai đoạn.
- [Dịch vụ xử lý](../../backend/app/services/karaoke_processing_service.py) kiểm tra năng lực, quyền, dấu nội dung, tác vụ chưa chốt và hạn mức. `VOCAL_TRACK` xử lý bản có giọng. `INSTRUMENTAL_WITH_REFERENCE` cần bản tham chiếu. `ORIGINAL_RECORDING` chỉ dùng được khi lần áp dụng trước còn khớp nguồn hiện tại.
- [Worker](../../backend/app/jobs/karaoke_processing_worker.py) nhận quyền có thời hạn từ [kho tác vụ](../../backend/app/repositories/karaoke_processing_repository.py). [Pipeline](../../backend/app/services/karaoke_processing_pipeline.py) điều phối [tiến trình âm thanh](../../ai/karaoke_processing/runner.py), [căn lời](../../backend/app/services/karaoke_alignment.py) và [đối chiếu văn bản](../../backend/app/services/karaoke_transcript_agreement.py). Mốc thiếu căn cứ được đưa về bước duyệt. Worker hết quyền hoặc gặp đầu vào đã đổi không được chốt sản phẩm cũ.
- Trình hướng dẫn chỉ tự áp dụng `READY` khi còn sở hữu lượt chạy, đúng tác vụ, dấu đầu vào, nháp, revision và thế hệ sửa, đồng thời không còn phần nhập chờ lưu. Nhánh nhập nhanh có cơ chế `simple_auto_apply` riêng trong `finish_worker_result`. Cả hai đều kết thúc ở **bản nháp**.
- `POST .../cancel` không hoàn tác sản phẩm đã `APPLIED`. `POST .../retry` đối chiếu lại đầu vào. `SAFE_RETRY` cho phép thử lại khi còn khớp. `NEEDS_INPUT_CHANGE` đòi sửa dữ liệu. `EXPLICIT_COST_ACK` đòi xác nhận khả năng lần trước đã phát sinh phí. Khóa của yêu cầu thử lại tách khỏi khóa cũ.

## 5. Nghe duyệt, xuất bản, ẩn và hiện lại

1. `GET /draft/validation` trả lỗi theo câu hoặc tiếng. `GET /draft/preview` cho nghe đúng revision đã lưu. Với cặp `PAIR`, quản trị viên chuyển qua lại hai nguồn tại cùng vị trí, nghe từng bản và xác nhận dùng chung mốc. Màn nhập nhanh sẽ hướng sang trình nâng cao cho trường hợp này.
2. Nháp cần duyệt sau xử lý phải qua [bảng nghe duyệt](../../frontend/components/admin/karaoke/karaoke-review-panel.tsx). `POST /draft/review` nhận `confirmed_listened`, mã cảnh báo đã kiểm tra và dấu nội dung. [content_fingerprint](../../backend/app/services/karaoke_processing_review.py) tính theo nháp, tệp, lời và thời gian, thông tin bài, bìa, tác vụ gốc và nguồn tham chiếu. Sửa các trường đó sẽ buộc đối chiếu lại. Thiếu hoặc thừa mã cảnh báo đều không hợp lệ.
3. `POST /simple-publish` kiểm tra riêng quyền sử dụng, an toàn cho trẻ, đã nghe, nguồn, ghi chú sử dụng và phạm vi lớp. Nếu phần lời thay đổi, lưu trước để lấy revision mới. `POST /publish` của trình nâng cao kiểm tra việc đã nghe, kết quả duyệt khi bắt buộc và xác nhận đã đối chiếu hai nguồn nếu có. Hai đường đi cùng dùng [KaraokeService.publish](../../backend/app/services/karaoke_service.py) ở bước cuối.
4. Dịch vụ kiểm tra tệp và nội dung, sau đó khóa hàng để kiểm tra lại quyền và phiên bản. Bản cũ sang `SUPERSEDED`, nháp chuyển `PUBLISHED`, bài trỏ tới phiên bản mới và tăng revision. Cặp đã kiểm tra chuyển `PAIR_REVIEWED`. Lượt hát cũ vẫn gắn phiên bản trước.
5. `PATCH /visibility` chuyển giữa `HIDDEN` và `PUBLISHED` khi bài đã có bản phát hành. Hiện lại kiểm tra nội dung và tệp một lần nữa. Nếu bé chưa thấy bài, kiểm tra trạng thái phát hành, khoảng lớp, hồ sơ đang chọn và bộ lọc thư viện. Nếu bé mở thẻ cũ và thấy 409, lấy lại phiên bản mới.

## 6. Điểm kiểm thử khi thay đổi

| Tình huống | Kiểm thử có thể mở ngay |
| --- | --- |
| Hai tab sửa, mất phản hồi, đang lưu thì chuyển bước | [Autosave](../../frontend/test/karaoke-autosave.test.tsx) · [Trình hướng dẫn](../../frontend/test/karaoke-wizard.test.tsx) |
| Nhập nhanh, chuyển nguồn và sửa mốc | [Màn nhập](../../frontend/test/karaoke-simple-admin.test.tsx) · [Nhận dạng trên thiết bị](../../frontend/test/karaoke-local-lyrics.test.ts) · [Nhập MP3](../../backend/test_karaoke_simple_import.py) · [Hai bản thu](../../backend/test_karaoke_reference_review.py) |
| Hủy, thử lại, đổi nháp giữa lúc chạy | [Phiên xử lý](../../frontend/test/karaoke-processing.test.tsx) · [Worker](../../backend/test_karaoke_processing_worker.py) · [Giao dịch PostgreSQL](../../backend/test_karaoke_processing_service_postgres.py) |
| Duyệt và kiểm tra bản phát hành | [Dấu nội dung](../../backend/test_karaoke_processing_review.py) · [Trình duyệt quản trị](../../frontend/test/browser/karaoke-admin.pw.ts) · [Trình duyệt hướng dẫn](../../frontend/test/browser/karaoke-wizard.pw.ts) |
