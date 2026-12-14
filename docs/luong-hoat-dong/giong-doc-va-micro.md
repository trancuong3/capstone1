# Nghe mẫu, đánh vần, mở mic và theo dõi từng tiếng

[Mục lục](README.md) · [Thẻ luyện từ khó](luyen-tu-kho.md) · [Đối chiếu và chấm từ](luyen-tu-va-cham-doc.md) · [Thu và chấm karaoke](karaoke-diem-va-luyen-tap.md)

Từ khi bé bấm nghe đến khi thấy kết quả có ba việc độc lập. **Phát mẫu** biến chữ thành tiếng. **Nhận dạng** biến bản thu thành chữ. **Chấm** đối chiếu chữ và bằng chứng nhận dạng với mục tiêu. Gặp lỗi ở đâu thì kiểm tra đầu ra của bước đó trước. Thanh mic đang nhảy chỉ cho biết có tín hiệu âm thanh.

## 1. Từ đang luyện và cụm được nghe

```mermaid
sequenceDiagram
    participant B as Bé
    participant T as Thẻ luyện
    participant P as Bộ phát
    participant N as Thiết bị hoặc máy chủ
    B->>T: Chọn từ và bấm Đánh vần
    T->>T: Xác định tiếng, cụm ngắn và mã lượt
    T->>P: Các bước đọc và phạm vi của sách
    P->>N: Tìm hoặc tạo âm thanh kèm mốc
    N-->>P: Âm thanh và thời gian từng bước
    loop Khi lượt phát còn hiệu lực
        P-->>T: Báo bước hoặc âm đang phát
        T-->>B: Tô phần chữ tương ứng
    end
    alt Vừa đổi từ, đổi trang hoặc mở trợ giúp khác
        T->>P: Dừng lượt cũ và bỏ phản hồi muộn
    else Còn trong lượt tự luyện và mic đã sẵn sàng
        T-->>B: Mời bé đọc lại
        T->>T: Bắt đầu lượt nghe mới
    else Chỉ bấm để nghe
        T->>T: Quay về trạng thái chờ
    end
```

### Chọn bài đánh vần

1. [Thẻ luyện](../../frontend/components/reports/difficult-word-practice-panel.tsx) xét từ được chọn và câu trích ở nguồn. Với “làm” trong “...may bị gió làm rách quai nên...”, mục tiêu tra nghĩa là **làm**, còn cụm phát cuối bài là **làm rách quai**. Phạm vi của sách quyết định có được gửi thêm câu trích để tra nghĩa hay không. Xem [ví dụ yêu cầu và cách lưu vào sổ](luyen-tu-kho.md).
2. Máy chủ lấy tối đa ba tiếng mỗi bên của từ đang luyện và cắt ở 120 ký tự. Để ghép câu cuối, thẻ ưu tiên một câu từ hai đến bảy tiếng, ngắn hơn 120 ký tự và chứa đúng tiếng đích. Gặp dấu lửng, ranh giới câu, xuống dòng hoặc dấu hiệu OCR nối hai câu như “quai Bé”, thẻ thử cụm luyện tối đa ba tiếng. Với mỗi lựa chọn, thẻ tìm chỉ số tiếng đích rồi gọi [buildPhonicsLesson](../../frontend/lib/reading/phonics-lesson.ts). Nếu không tạo được bài phù hợp thì dùng từ gốc. Từ nhiều tiếng giữ nguyên mục tiêu. Bước cuối có thể đọc cả “Hai mươi mốt bông hoa”, còn lời nhắc khi luyện lại chỉ là “mốt bông hoa”.
3. Khi quy tắc tại chỗ chưa hỗ trợ nhưng còn có thể nghe cả từ, thiết bị không bắt buộc phát tại chỗ và có dịch vụ phân tích, giao diện mới hỏi `POST /voice/phonics/analyze`. [Yêu cầu phân tích](../../backend/app/schemas/voice.py) giới hạn từ ở 80 ký tự và `context_phrase` ở 160 ký tự. Thẻ chỉ gửi thêm ngữ cảnh của sách công khai. Câu dài hơn giới hạn được thay bằng cụm ngắn còn đúng từ hoặc bỏ khỏi yêu cầu. [Dịch vụ giọng nói](../../frontend/lib/api/speech-service.ts) dùng khóa gồm từ và ngữ cảnh đã chuẩn hóa, giới hạn thời gian chờ và kiểm tra cấu trúc trước khi nhận. Khi chưa có mẫu, bé vẫn có thể nghe trọn từ và tra nghĩa nếu từ đã chọn phù hợp với từ điển.
4. [PhonicsLessonCard](../../frontend/components/reading/phonics-lesson-card.tsx) chỉ nhận chỉ số bước nằm trong bài. Phần tô màu dựa trên loại bước và vị trí chữ. Việc bấm xem nghĩa, nghe ví dụ hoặc lưu từ vào sổ không tự sinh một lần đọc đúng.

### Phát âm thanh theo mốc

- [useSpeechPlayer](../../frontend/hooks/use-speech-player.ts) nối giao diện với [bộ phát](../../frontend/lib/reading/tts-playback.ts). `playPhonicsLesson` quản lý một lượt có thể hủy. Khi thiết bị hỗ trợ, có thể tạo âm theo từng bước bằng [bộ đọc trong trình duyệt](../../frontend/lib/reading/browser-wasm-tts.ts) hoặc dùng [cầu nối Android](../../frontend/lib/reading/native-speech-bridge.ts). Khi dùng máy chủ, [POST /voice/text-to-speech/phonics](../../backend/app/api/routes/voice.py) nhận các bước theo thứ tự với mã, chữ cần đọc và khoảng nghỉ sau bước.
- [Dịch vụ điều phối](../../backend/app/services/voice_orchestrator.py) có thể dùng lại bản ghép đúng số bước hoặc thử ghép các âm đã lưu trước khi tạo âm mới. Phía trình duyệt cũng tách phần đánh vần chính khỏi `context_phrase` ở cuối. Khi ôn cùng một tiếng trong hai cụm, phải đối chiếu riêng cụm cuối để phát đúng ví dụ.
- Trình duyệt kiểm tra âm thanh không rỗng và `step_timings.length` bằng số bước. `findActivePhonicsStepIndex` tra thời điểm phát hiện tại rồi báo `onStepChange` khi đổi bước. `onUnitChange` theo dõi âm nhỏ hơn trong bước khi nguồn hỗ trợ. Đổi tốc độ nghe còn phải xét tốc độ của bản đã lưu. Nếu bộ phát đơn giản không có `playPhonicsLesson`, thẻ có đường phát từng bước nối tiếp.
- Tín hiệu bắt đầu nghe và sự kiện đã phát xong khác nhau. Nếu chờ âm thanh đầu tiên quá lâu, màn luyện có thể ngừng phát và báo thử lại. Khi đổi từ, chỉ số lượt và tín hiệu hủy ngăn yêu cầu trước điều khiển thẻ mới. Kết thúc phát phải báo lại cho bộ lọc tiếng vọng, kể cả khi bị ngắt.

## 2. Cùng một bé nghe giọng nào

[Bảng thiết lập giọng](../../frontend/components/reading/reading-voice-settings.tsx) ngừng bản nghe thử trước khi áp dụng lựa chọn. [Tùy chọn phát](../../frontend/lib/reading/speech-preferences.ts) tách tốc độ và giọng khỏi âm lượng. [Khóa giọng theo phiên](../../frontend/lib/reading/session-voice-lock.ts) giữ lựa chọn cho từng phiên, đối chiếu thời điểm chốt với lần người dùng đổi giọng chung. Một câu đã bắt đầu phát có thể dùng giọng đã chọn ở đầu lượt. Thay đổi sẽ áp dụng cho lượt sau.

| Tình huống | Việc cần kiểm tra |
| --- | --- |
| Đổi bé nhưng vẫn nghe giọng cũ | `hydrateTeacherVoiceFromChildProfile` đối chiếu mã bé. Nếu giọng đang thuộc bé khác và bé mới chưa đặt giọng, có nhánh trả về mặc định. Hàng đợi lưu thiết lập phân theo mã bé. Đổi tài khoản có bước gỡ khóa giọng và dọn yêu cầu còn chờ của tài khoản cũ. |
| Cùng giọng nhưng lời dẫn xưng hô sai | [Hook xác định người đọc](../../frontend/hooks/use-teacher-persona.ts) theo dõi cả tùy chọn và khóa phiên. [Quy tắc xưng hô](../../frontend/lib/reading/voice-persona.ts) và [lời dẫn](../../frontend/components/reading/reading-companion-bubble.tsx) giữ nguyên phần trích nguyên văn của sách khi điều chỉnh cách gọi giáo viên. |
| Nhận 409 khi đổi giọng | Máy chủ đối chiếu tài khoản, phiên, nguồn và mã giọng. `SESSION_VOICE_LOCKED` cho biết lựa chọn không khớp mà chưa được chuyển. Trình duyệt chỉ đồng bộ lại khi đủ điều kiện của `shouldResyncServerVoiceLockOn409`. Không lặp vô hạn cùng yêu cầu. |
| Nghe được nhưng tô chữ lệch | Kiểm tra thứ tự từ và `words.length` ở [dịch vụ đọc theo mốc](../../frontend/lib/api/voice-studio-service.ts). [POST /voice/text-to-speech/timed](../../backend/app/api/routes/voice_studio.py) trả thời gian từng từ, giọng thực tế và tốc độ bản lưu. Bài đánh vần dùng `step_timings` riêng. |
| Đổi thiết bị rồi không thấy bản lưu | [Bộ đệm âm thanh của trình duyệt](../../frontend/lib/reading/tts-audio-cache.ts) dùng IndexedDB trên từng thiết bị, tối đa 50 MiB. Chỉ cho lưu `CATALOG` và `COACHING` khi không phải sách riêng. Đây là quy tắc của ứng dụng, tách khỏi bộ đệm HTTP. |

[Máy chủ](../../backend/app/services/tts_audio_cache_service.py) tra lại sách, trang hoặc bản trang để giải quyết phạm vi lưu. Với sách riêng, kiểm tra đúng chủ và trạng thái hoạt động. [Âm thanh danh mục công khai](../../backend/app/services/catalog_tts_cache.py) còn yêu cầu nội dung đã xác minh. Chỉ vì phát được mẫu trên máy này không có nghĩa là trang sách riêng đã được đưa vào kho chung.

## 3. Từ mic tới chữ được chấm

```mermaid
flowchart TD
    A["Bắt đầu lượt mới"] --> B{"Có quyền và thiết bị ghi được?"}
    B -->|Chưa| C["Thông báo và cho thử lại hoặc dùng cách hỗ trợ"]
    B -->|Có| D["Thu âm và đo chất lượng"]
    D --> E{"Có bằng chứng im lặng hoặc bản thu hỏng?"}
    E -->|Có| F["Xử lý lỗi thu, chưa kết luận phát âm sai"]
    E -->|Chưa| G["Nhận dạng theo nguồn sẵn sàng"]
    G --> H{"Kết quả còn thuộc đúng lượt và trang?"}
    H -->|Không| I["Bỏ phản hồi cũ"]
    H -->|Có| J{"Lời chốt hợp lệ, qua bộ lọc tiếng vọng?"}
    J -->|Chưa| K["Giữ bản nháp hoặc chờ bé nói lại"]
    J -->|Có| L["Đối chiếu từng tiếng với mục tiêu"]
    L --> M["Chấm trang, lượt từ hoặc hoạt động tương ứng"]
```

### Xin quyền, thu và dừng

- [Dịch vụ quyền](../../frontend/lib/api/device-permission-service.ts) phân biệt đọc trạng thái với thử mở thiết bị. Trình duyệt phải có ngữ cảnh đáp ứng yêu cầu quyền, luồng mic đang hoạt động và khả năng ghi khi đi qua `MediaRecorder`. [Bộ ghi](../../frontend/hooks/use-speech-recorder.ts) dùng chung lần xin quyền đang chờ. Khi quyền về muộn sau khi hủy, ứng dụng dừng luồng đó. Không dùng kết quả này cho từ mới.
- [Bộ đo chất lượng](../../frontend/lib/reading/audio-quality.ts) có ngưỡng khác nhau cho đọc đoạn và từ ngắn. Âm bị cắt đỉnh, quá ngắn, im lặng, nhỏ, nhiễu và có lời là những tình trạng khác nhau. [Bộ kiểm tra trước nhận dạng](../../frontend/lib/reading/voice-capture-guard.ts) yêu cầu bằng chứng cụ thể để kết luận im lặng. Thiếu số đo chưa đủ để quy lỗi cho bé.
- Dừng bình thường cho phép ghép phần cuối của bản ghi. Các lần dừng cùng lúc chờ chung kết quả. Hủy thì bỏ lượt đang thu. Khi Android xuống nền hoặc thẻ trình duyệt bị ẩn, bộ ghi không tiếp tục giữ mic chỉ để chờ lượt sau. [Cầu nối Android](../../android/app/src/main/java/vn/viread/android/ViReadNativeSpeechBridge.java) còn tách yêu cầu đang chờ quyền, yêu cầu đã bị thay thế và khoảng chờ sau khi giọng mẫu dừng.

### Nhận dạng, dự phòng và chống lặp

1. [Bộ chuẩn bị giọng](../../frontend/lib/reading/voice-preloader.ts) xét tình trạng dịch vụ, lựa chọn người dùng và khả năng của thiết bị. Đường đi có thể là Android, mô hình trong trình duyệt, dịch vụ cục bộ hoặc nguồn dự phòng được phép. Không có một thứ tự cố định cho mọi thiết bị. [Bộ nhận dạng tại chỗ](../../frontend/lib/reading/browser-wasm-stt.ts) đổi âm về 16 kHz và xét lại yêu cầu hủy sau khi giải mã.
2. Với đọc theo đoạn, [bộ nhận dạng theo đoạn](../../frontend/lib/reading/local-segment-speech-recognition.ts) có thể gửi âm qua `/voice/stt-stream`. Khi chốt đoạn, hủy phần xem trước đang xử lý. Nếu kênh trực tiếp đứt hoặc quá hạn, chỉ xử lý lại phần còn chờ. Hai đoạn liền nhau có thể dùng chung một phần âm thanh. Bộ ghép so đuôi đoạn trước và đầu đoạn sau, dùng cả thời điểm từ nếu có để loại phần trùng do cắt âm.
3. Với bản thu gửi qua `POST /voice/speech-to-text`, [phía trình duyệt](../../frontend/lib/api/speech-service.ts) gửi tệp cùng các mã phiên, trang và lượt nếu có. [Tuyến máy chủ](../../backend/app/api/routes/voice.py) kiểm tra định dạng, kích thước và danh sách từ gợi ý. [Bộ điều phối](../../backend/app/services/voice_orchestrator.py) dùng tài khoản, phiên, trang và lượt làm khóa khi có mã phiên và lượt. Yêu cầu đồng thời cùng khóa có thể đợi cùng một kết quả. Bộ nhớ tạm trong tiến trình có hạn 120 giây và tối đa 512 kết quả. Lượt đã bị thay thế không được đưa vào đó. Đây là nơi tránh nhận dạng trùng, tách khỏi lịch sử chấm của bé.
4. [Bộ gom lời nói](../../frontend/lib/reading/browser-transcript-collector.ts) chỉ nhận bản cuối chưa xử lý theo chỉ số trong từng chu kỳ. [Bộ lọc tiếng vọng](../../frontend/lib/reading/echo-guard.ts) xét lúc mẫu đang phát, lúc bé bắt đầu nói, thời gian nhận kết quả và mức trùng chữ. Bản ghi có thể đến **sau** khi mẫu dừng dù bắt đầu **trong** lúc mẫu đang phát. Chỉ nhìn giờ trả kết quả sẽ bỏ sót trường hợp này.
5. [Nhập lời cho hoạt động](../../frontend/lib/reading/activity-dictation.ts) có thể giữ bản nháp để chỉnh khi lời hiển thị chưa khớp phần chốt. [Bộ phân loại lỗi giọng nói](../../frontend/lib/api/speech-error.ts) tách hủy chủ động khỏi lỗi đủ điều kiện đổi nguồn. Khi đã có chữ phù hợp, chuyển tới [đánh giá từ và lần đọc đầu](luyen-tu-va-cham-doc.md). Để xem cách karaoke xét nhịp, cao độ và lời, dùng [tài liệu chấm hát](karaoke-diem-va-luyen-tap.md).

## 4. Dấu câu, tô chữ và giọng kể của gia đình

- [Khung xem trang](../../frontend/components/reading/book-page-viewer.tsx) có thể hiển thị lớp chữ trên ảnh hoặc [văn bản](../../frontend/components/reading/book-page-content.tsx). [Lớp tô từ](../../frontend/components/reading/word-highlight-overlay.tsx) ưu tiên từ đã đúng hoặc tự sửa rồi mới xét các dấu lỗi khác. [Bộ cuộn theo từ](../../frontend/lib/reading/use-reading-auto-scroll.ts) tạm ngừng bám theo khi người dùng cuộn ra xa, có thể nối lại khi quay về vùng đang đọc. Màu đang thấy có thể là kết quả xem trước.
- [Thanh gợi ý lấy hơi](../../frontend/components/reading/prosody-breathing-cues-bar.tsx) có thể dùng dấu câu tại chỗ khi thiếu chú giải. [Nhận biết lục bát](../../frontend/lib/reading/luc-bat-cadence.ts) xét cặp sáu và tám tiếng, các vị trí thanh bằng và vần. Các gợi ý thị giác không tự ghi thêm một lần chấm.
- [Phân tích ngắt nghỉ](../../ai/fluency/prosody_punctuation_analyzer.py) tính riêng khoảng nghỉ ở dấu phẩy, dấu kết câu và đường ngữ điệu. Có âm thanh đã phân tích và điểm ngữ điệu thì ba trọng số là 30%, 35%, 35%. Nếu thiếu thì lần lượt là 42%, 43%, 15%. Khi thiếu thời điểm từng từ, bộ phân tích có thể dựng mốc tham chiếu từ chữ và dấu câu. Nếu không có điểm ngữ điệu, mốc dự phòng là 68. Cần xem dữ liệu đầu vào trước khi diễn giải đây là số đo thực từ mic. Phép tính này tách khỏi [điểm tiến bộ theo kỳ](tien-bo-chi-tiet.md).
- [Giọng kể phụ huynh](../../backend/app/services/parent_narration_service.py) gắn với trang sách riêng. Khi nhận âm thanh, dịch vụ có thể dùng bộ căn chỉnh được cung cấp, nếu không thì xét vùng có tiếng và trọng số âm tiết để tạo mốc từ. Khi thay bản thu, chỉ xóa tệp cũ sau khi lưu bản mới thành công. Nếu lưu lỗi, dịch vụ có đường dọn tệp mới. Đây là bản thu mà phụ huynh chủ động lưu cho trang sách.

## 5. Tái hiện theo triệu chứng

| Triệu chứng | Bắt đầu kiểm tra | Kiểm thử |
| --- | --- | --- |
| Đọc “làm” nhưng tô nhầm bước | Từ đích, chỉ số tiếng trong cụm, thứ tự `steps` và `step_timings`, tốc độ phát | [Tạo bài](../../frontend/tests/reading/phonics-lesson.test.ts) · [Toàn vẹn âm thanh](../../frontend/tests/reading/phonics-audio-integrity.test.ts) · [Tốc độ máy chủ](../../backend/test_voice_phonics_speed.py) |
| Đổi từ mà vẫn nghe tiếng cũ | Mã lượt, thời điểm dừng, tín hiệu hủy, kết quả về muộn | [Vòng đời bộ phát](../../frontend/tests/reading/tts-playback-lifecycle.test.tsx) · [Khôi phục thiết bị](../../frontend/tests/reading/phonics-device-recovery.test.ts) |
| Chưa nói nhưng ứng dụng nhận chữ | Thời điểm lời mẫu, tín hiệu đầu vào và phần lọc vọng | [Chất lượng âm](../../frontend/tests/reading/audio-quality.test.ts) · [Lọc vọng](../../frontend/tests/reading/echo-guard-onset-and-mobile-ui.test.tsx) · [Bộ ghi](../../frontend/tests/reading/speech-recorder.test.tsx) |
| Đứt mạng hoặc mất tiếng cuối | Trạng thái chốt đoạn, đường dự phòng, bộ đếm lượt và phần âm trùng | [Nhận dạng theo đoạn](../../frontend/tests/reading/local-segment-speech-recognition.test.ts) · [Mất dịch vụ](../../frontend/tests/reading/local-segment-speech-outage.test.ts) · [Kênh trực tiếp](../../backend/test_voice_stream.py) |
| Sai giọng hoặc điểm ngắt nghỉ khác dự kiến | Hồ sơ bé, lựa chọn vùng, khóa phiên, nguồn thực tế, mốc âm thanh | [Đổi giọng](../../frontend/tests/reading/reading-voice-settings.test.tsx) · [Cầu nối Android](../../frontend/tests/reading/native-speech-bridge.test.ts) · [Ngữ điệu](../../backend/tests/test_feat5_prosody_coach.py) |

Dùng mã giả, văn bản mẫu và mốc thời gian tương đối để tái hiện. Không đưa bản ghi của bé, liên kết riêng, token hoặc dữ liệu nhận dạng người dùng vào nhật ký lỗi.
