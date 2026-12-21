# Bé hát, luyện từ và nhận điểm karaoke

[Tổng quan](README.md) · [Quản trị bài hát](karaoke-quan-tri.md) · [Từ khó và sổ từ](luyen-tu-kho.md) · [Điểm hoạt động khác](hoat-dong-va-thanh-tich.md) · [Âm thanh và mic](giong-doc-va-micro.md)

## 1. Từ danh sách của bé đến lần phát đầu tiên

1. [KaraokeChildBoundary](../../frontend/components/karaoke/karaoke-child-boundary.tsx) đợi phục hồi phiên, kiểm tra hồ sơ đã chọn và dọn trình phát cũ khi đổi tài khoản. [Thư viện](../../frontend/components/karaoke/karaoke-library-screen.tsx) đọc `mode` và `autoplay`. Chế độ `magic-chant` mở bài vè. Chỉ tự chuyển sang bài hát đầu khi được phép tự phát, chưa tìm kiếm, ở trang đầu và có bài.
2. `GET /karaoke/songs` kèm `child_id` đi qua [KaraokeService.catalog](../../backend/app/services/karaoke_service.py). Dịch vụ lấy lớp theo cặp phụ huynh và bé, lọc bản đang phát hành, rồi so lời với tối đa 12 từ cần ôn. Trong vùng 200 bài đầu, số từ trùng quyết định ưu tiên. Bộ lọc theo cụm so các tiếng liền nhau và bỏ trùng. Thẻ bài dùng `matched_difficult_words` để gợi ý.
3. [Trang hát](../../frontend/app/(app)/karaoke/[songId]/page.tsx) nhận mã bài và phiên bản. `GET /karaoke/songs/{song_id}/playback` kiểm tra lại lớp, trạng thái và phiên bản. Bài bị ẩn hoặc không dành cho lớp này có thể trả 404. Phiên bản đã đổi trả 409 để tải lại bài. Liên kết nghe có hạn nên không dùng làm định danh của bài hay kết quả.
4. [PlaybackModes](../../frontend/components/karaoke/karaoke-player-screen.tsx) chọn nguồn. Hát theo ưu tiên giọng mẫu nếu có bản riêng hợp lệ. Hát có chấm điểm cần thiết bị hỗ trợ. Đổi nguồn dựng lại trình phát, chờ có thông tin nhạc rồi mới tua về vị trí đã nhớ. Khi trình duyệt chặn tự phát, giao diện đợi thao tác của bé.
5. [useKaraokePlayer](../../frontend/hooks/use-karaoke-player.ts) cung cấp thời điểm thật của bản thu cho [câu hiện tại](../../frontend/components/karaoke/lyrics-display.tsx), [từng tiếng](../../frontend/components/karaoke/syllable-lyrics.tsx) và [đường cao độ](../../frontend/components/karaoke/pitch-highway-canvas.tsx). Khi đếm ngược, [tiếng báo](../../frontend/lib/karaoke/countdown-sound.ts) chỉ hỗ trợ nghe. Thời điểm phát do sân khấu điều khiển.

### Nghe câu có từ vừa đọc

[Sân khấu](../../frontend/components/karaoke/karaoke-stage.tsx) đối chiếu danh sách từ của đúng hồ sơ với từng câu hát. Phải khớp cả tiếng và dấu. Cụm từ ở hai câu khác nhau không được ghép thành một gợi ý. Với giọng mẫu, bé chạm vào từ để nghe câu ở tốc độ 0,85×, không cần đếm ngược hoặc cấp quyền micro. Khi hết câu, ViRead giữ nguyên chữ để bé đọc theo. Bé có thể nghe lại hoặc quay về vị trí và tốc độ đã chọn trước đó.

Nghe câu không tạo lượt chấm điểm, không thay đổi mức thành thạo từ. Các mốc chỉ được ước tính trên thiết bị mang nhãn `estimated` nên không được dùng làm bằng chứng đúng nhịp.

## 2. Bốn cách luyện và tín hiệu thu được

| `practice_mode` | Bé làm gì | Kết quả |
| --- | --- | --- |
| `FULL_SONG` | Hát có chấm điểm từ đầu đến cuối | Có thể cập nhật kỷ lục. Nếu hát ít câu, bộ chấm có thể giảm điểm toàn bài. |
| `SEGMENT` | Chọn đoạn hoặc quay về đoạn cần cải thiện | Lấy phạm vi thời gian của đoạn. Tốc độ gợi ý 0,85× và có thể lặp. |
| `LINE_PRACTICE` | Tập lại một câu cụ thể | Giữ mã câu và mốc đầu, cuối. Kết quả câu được tách khỏi kỷ lục cả bài. |
| `RHYTHM_TAP` | Gõ theo nhạc | Không cần mic. Dùng các lần gõ để tính nhịp và độ hoàn thành. Không ghi kỹ năng hát đúng lời. |

[musical-practice.ts](../../frontend/lib/karaoke/musical-practice.ts) quy định nhịp, đoạn, tốc độ và cách cập nhật kỷ lục. `GET /karaoke/songs/{song_id}/musical-profile` trả dữ liệu nhạc theo phiên bản. Nếu thiếu lưới nhịp, có thể lấy mốc từ lời. Hệ thống để trống đường cao độ khi chưa có dữ liệu tham chiếu.

```mermaid
flowchart TD
    A["Sân khấu chọn chế độ và phạm vi"] --> B{"Gõ nhịp?"}
    B -->|Có| C["Ghép lần chạm với nhịp đích"]
    B -->|Không| D["Mở mic và đồng bộ với phần nhạc đã phát"]
    D --> E["Đối chiếu lời theo thời gian"]
    D --> F["Đo tín hiệu giọng, cao độ và nhịp"]
    E --> G["Báo cáo của lượt luyện"]
    F --> G
    C --> G
    E --> H["Bảng điểm chi tiết và gợi ý trên máy"]
    F --> H
    G --> I["Gửi mã lượt, điểm thành phần và đoạn đã luyện"]
    I --> J{"Cùng mã đã lưu?"}
    J -->|Có| K["So nội dung, trả lượt cũ hoặc báo xung đột"]
    J -->|Chưa| L["Kiểm tra bé và bản phát hành rồi lưu"]
    L --> M["Lịch sử, kỹ năng và từ đủ điều kiện"]
    H --> N["Nghe lại, đổi tông, luyện chậm"]
```

[KaraokeStage](../../frontend/components/karaoke/karaoke-stage.tsx) quản lý đồng hồ đếm, bài đang luyện, tông và tốc độ. [KaraokeMicSession](../../frontend/hooks/use-karaoke-scoring.ts) điều khiển quyền mic, [nguồn nhận dạng](../../frontend/lib/karaoke/recognition-provider.ts), [các khoảng thu](../../frontend/lib/karaoke/recognition-capture.ts) và [phân tích tín hiệu âm thanh](../../frontend/lib/karaoke/musical-dsp.ts). Khi tạm dừng, chờ nạp hoặc đưa ứng dụng xuống nền, cần lần theo trạng thái của cả trình phát và phiên thu. Bản nghe lại cục bộ không nằm trong yêu cầu lưu điểm.

## 3. Bé hát đúng bao nhiêu tiếng

- [Bộ tách lời](../../frontend/lib/karaoke/singing-text.ts) chuẩn hóa Unicode NFC, giữ thanh điệu, chuyển số đếm độc lập 0–10 sang chữ. [LiveSingingAttempt](../../frontend/lib/karaoke/live-singing-score.ts) theo dõi từng tiếng trong phần đã phát và khoảng có thu âm. `matched` là khớp, `different` là khác, `omitted` là bỏ tiếng có căn cứ, `unknown` là chưa đủ dữ liệu.
- Mẫu số là số tiếng đã đánh giá, loại `unknown`. Ngoài chế độ tập câu, phải đánh giá ít nhất 80% số tiếng mới có `overallAccuracy` của cả bài. Nếu chỉ đủ một phần, giao diện có thể hiện tỷ lệ trên phần đã đánh giá. Không được suy ra bé đọc sai toàn bộ phần còn thiếu.
- Ví dụ bài có 20 tiếng, 16 tiếng được đánh giá và 12 tiếng khớp. Độ bao phủ là 80%, độ chính xác lời là 12 / 16 = **75%**. Nếu chỉ đánh giá 15 tiếng, kết quả lời là `partial`. Bộ chấm lưu vẫn có thể tính điểm thành phần trên những tiếng có dữ liệu.
- [Bộ so văn bản đơn giản](../../frontend/lib/karaoke/singing-score.ts) chỉ dùng thứ tự tiếng khi có bản chép lời. Muốn điều tra bỏ tiếng, thời điểm tua hoặc mất mic, xem [bộ chấm trực tiếp](../../frontend/lib/karaoke/live-singing-score.ts) và [bài kiểm thử bỏ tiếng](../../frontend/tests/karaoke/omission-capture.test.ts).

## 4. Điểm lưu vào lịch sử

[evaluateMusicalPerformance](../../frontend/lib/karaoke/musical-scoring.ts) xác định dữ liệu có thể dùng trước khi tính tổng. Các điểm được làm tròn và giới hạn trong 0–100. Bảng dưới ghi tỷ trọng **trước khi điều chỉnh độ hoàn thành**.

| Dữ liệu dùng được | Nhịp | Cao độ | Lời | Độ liền mạch |
| --- | ---: | ---: | ---: | ---: |
| Đủ cả bốn phần | 40% | 30% | 20% | 10% |
| Có nhịp và cao độ, chưa có lời | 50% | 37,5% | 0% | 12,5% |
| Có nhịp và lời, thiếu cao độ tham chiếu | 60% | 0% | 30% | 10% |
| Có nhịp, thiếu cao độ và lời | 85% | 0% | 0% | 15% |
| Thiếu nhịp, có cao độ và lời | 0% | 60% | 40% | 0% |
| Chỉ có cao độ tham chiếu | 0% | 100% | 0% | 0% |
| Chỉ chấm được lời | 0% | 0% | 100% | 0% |
| Gõ nhịp đủ dữ liệu | 85% | 0% | 0% | 15% |

### Điều kiện dễ gây hiểu nhầm

- Nếu không thu được khung phân tích âm thanh nhưng có tiếng đã đánh giá, nhánh `LYRICS_ONLY` có thể dùng điểm lời. Nếu có dữ liệu âm thanh và kiểm tra chất lượng thất bại, báo cáo lưu trả `INSUFFICIENT_EVIDENCE`. Trường hợp này để trống điểm tổng và điểm thành phần, số sao bằng 0. Có thể lưu một lần thử mà không tạo điểm kỹ năng.
- [Bộ kiểm tra tín hiệu](../../frontend/lib/karaoke/musical-dsp.ts) phân biệt im lặng, tiếng ồn, nhiễu điện, tiếng loa lọt vào mic và độ phủ quá thấp. Muốn xét cao độ, nhánh chấm chính cần ít nhất 5 khung có giọng trong lời và tỷ lệ khung có giọng từ 16%. Chỉ `REFERENCE_MELODY` được dùng làm điểm đúng cao độ. Độ ổn định của giọng có thể được phản hồi riêng.
- Với lượt hát, một câu được tính đã hát khi độ phủ giọng đạt 28%. Độ liền mạch bằng `100 × (0,6 × tỷ lệ câu đã hát + 0,4 × min(1, tỷ lệ hoạt động giọng / 0,62))`. Khi không có đoạn, bộ chấm lấy tỷ lệ hoạt động giọng thay cho tỷ lệ câu.
- Với `FULL_SONG` có điểm nhịp, ít nhất hai câu và tỷ lệ câu đã hát dưới 85%, nhân điểm tổng với `0,45 + 0,55 × tỷ lệ câu đã hát / 0,85` rồi làm tròn lại. Ví dụ tổng ban đầu 80 và đã hát một nửa số câu thì còn **62**.
- Với gõ nhịp, các lần chạm cách nhau dưới 110 ms bị bỏ qua. Cần có mốc đích và ít nhất `max(2, làm tròn lên 15% số mốc)` lần gõ. Phản hồi tức thời dùng độ lệch gần nhất, tối đa 95 ms là `PERFECT` và trên 95 tới 190 ms là `GOOD`. Điểm cuối còn xét tỷ lệ câu có độ phủ nhịp từ 30%.

## 5. Vì sao bảng chi tiết và lịch sử có thể khác nhau

| Đặc điểm | [Bảng chi tiết trên sân khấu](../../frontend/components/karaoke/karaoke-score-card.tsx) | [Báo cáo gửi lên máy chủ](../../frontend/lib/api/karaoke-practice-service.ts) |
| --- | --- | --- |
| Nguồn | [evaluateProKaraokePerformance](../../frontend/lib/karaoke/pro-karaoke-scoring.ts) khi có kết quả nhạc hoặc nhịp, ngoài chế độ luyện câu | [evaluateMusicalPerformance](../../frontend/lib/karaoke/musical-scoring.ts) theo tín hiệu và phạm vi lượt |
| Tỷ trọng khi đủ dữ liệu | Cao độ 45%, nhịp 30%, lời 25%. Khi thiếu phần nào, chia lại theo các phần còn dùng được. | Theo bảng trên, có thể thêm độ liền mạch và điều chỉnh số câu đã hát |
| Hạng | S từ 92, A+ từ 85, A từ 75, B từ 60, thấp hơn là C khi có điểm | API lịch sử không lấy hạng làm điểm tổng |
| Sao | Khi có điểm, 5 sao từ 92, 4 từ 80, 3 từ 66, 2 từ 48, thấp hơn là 1 | 3 sao từ 85, 2 từ 65, 1 từ 40, thấp hơn là 0 |

**Ví dụ đối chiếu.** Giả sử hai bộ đều nhận cao độ 90, nhịp 80, lời 70, phần lưu có độ liền mạch 100 và bé hoàn thành đủ bài. Bảng chi tiết tính `90 × 0,45 + 80 × 0,30 + 70 × 0,25 = 82`, xếp A và 4/5 sao. Báo cáo lưu tính `80 × 0,40 + 90 × 0,30 + 70 × 0,20 + 100 × 0,10 = 83`, nhận 2/3 sao. Đây là ví dụ số học. Hai bộ còn có thể đánh giá các thành phần khác nhau từ dữ liệu thực.

Khi bật tự hướng dẫn và đã chấm xong cả bài, sân khấu có thể áp dụng tông được đề xuất nếu bé chưa đổi tông. Nếu đoạn yếu nhất thuộc mức `PRACTICE`, đồng hồ đếm 5 giây rồi mở luyện lặp ở 0,85×. Có thể hủy trước khi chuyển. [Bộ phát nốt mẫu](../../frontend/lib/karaoke/reference-melody-synth.ts) bám theo vị trí nhạc và tông đã chọn.

## 6. Lưu một lượt và đối chiếu với từ khó

```mermaid
sequenceDiagram
    participant B as Sân khấu
    participant A as Dịch vụ lưu lượt hát
    participant D as Kho lịch sử
    participant T as Luyện từ và kỹ năng
    B->>A: Mã lượt, bé, bài, phiên bản và báo cáo
    A->>A: Kiểm tra quyền với bé
    A->>D: Tìm mã lượt trong đúng phạm vi
    alt Đã lưu cùng nội dung
        D-->>A: Lượt đã có
        A-->>B: Trả lại kết quả, không cộng lượt
    else Mã cũ nhưng nội dung khác
        A-->>B: Báo xung đột 409
    else Chưa lưu
        A->>A: Kiểm tra bản phát hành, lớp và từ khớp
        A->>D: Lưu lượt hợp lệ
        opt Có đủ căn cứ cho kỹ năng hoặc từ đã luyện
            A->>T: Ghi theo mã nguồn của lượt mới
        end
        A-->>B: Trả kết quả lưu
    end
    Note over B,D: Nếu mất phản hồi, thử lại với cùng mã lượt
```

1. `savePractice` tạo `attempt_id` cho kết quả mới, giữ lại mã khi thử lưu lần nữa. [Client](../../frontend/lib/api/karaoke-practice-service.ts) gửi `POST /karaoke/practice-sessions` với bé, bài, phiên bản, tốc độ, chế độ, mốc đoạn, điểm và báo cáo rút gọn. Gói chứa tối đa 60 đoạn và tối đa 8 từ gợi ý đã nhận diện. [Schema](../../backend/app/schemas/karaoke_practice.py) chặn trường chứa âm thanh thô và giới hạn phần báo cáo 32 KiB.
2. [KaraokePracticeService](../../backend/app/services/karaoke_practice_service.py) kiểm tra quyền trên bé rồi tìm lần đã lưu theo phụ huynh, bé, bài, phiên bản và mã lượt. Gửi lại cùng dữ liệu sẽ nhận lại lượt cũ. Dùng lại mã với nội dung khác trả 409. Với lượt mới, dịch vụ kiểm tra bản đang phát hành và lớp trước khi ghi.
3. Dịch vụ nhận điểm do thiết bị tính và kiểm tra hợp đồng dữ liệu. Với lượt đủ căn cứ, mỗi điểm thành phần có giá trị được chia cho 100 để ghi kỹ năng nhịp, cao độ hoặc lời. Lượt hát cả bài theo `FULL_MUSICAL` hoặc `RHYTHM_AND_LYRICS` được gắn `OBSERVED`. Các lượt đủ dữ liệu khác dùng `ESTIMATED` cho bản ghi kỹ năng này.
4. **Gợi ý từ và ghi nhận luyện từ là hai bước riêng.** Sân khấu tìm cụm được nhận dạng khớp liền nhau. Máy chủ tự lấy tối đa 12 từ cần ôn và đối chiếu với lời của bản phát hành trong phạm vi đã luyện. Có danh sách đoạn thì mã câu, thứ tự và thời gian phải phù hợp. Chọn câu có điểm lời từ 60 hoặc, khi thiếu điểm lời của câu, trạng thái `GOOD` hay `GREAT`. Không có danh sách đoạn thì dùng các câu thuộc khoảng luyện.
5. Máy chủ giữ tối đa 6 từ khớp. Khi lượt có điểm lời và không phải gõ nhịp, các từ phù hợp có thể tạo bằng chứng `difficult_word_mastery`. Sau khi ghi lượt mới, nếu điểm lời toàn lượt từ 55, [record_entertainment_vocal_word_practice](../../backend/app/services/active_weak_words.py) còn tạo lượt luyện theo ngữ cảnh. Khóa dựa trên hoạt động, mã bản ghi và từ chuẩn hóa để tránh ghi hai lần. Một huy hiệu trên thẻ bài không tự tạo kết quả luyện.
6. [Kho lịch sử](../../backend/app/repositories/karaoke_practice_repository.py) trả lượt mới nhất và kỷ lục trên toàn bộ các lượt phù hợp, dù giao diện chỉ xin 10 dòng. Kỷ lục chỉ xét `FULL_SONG` có điểm và đủ căn cứ. Nếu nhận `persisted=false`, điểm trên màn hình chưa chứng minh đã lưu. Thử lại cùng mã trước khi so với lịch sử.

## 7. Nhánh đọc vè và gõ nhịp

[MagicRhythmChantPanel](../../frontend/components/karaoke/magic-rhythm-chant-panel.tsx) dùng [API học thích ứng](../../backend/app/api/routes/adaptive_learning.py) và [MagicRhythmChantService](../../backend/app/services/magic_rhythm_chant_service.py). Máy chủ chọn từ theo hồ sơ, lớp và lịch ôn, tạo bài có hạn sử dụng. Lúc hoàn thành, máy chủ đối chiếu bài, bé, phụ huynh và danh sách từ. Khi còn bản ghi chống trùng, gửi lại kết quả cùng bài sẽ trả các kỹ năng đã ghi.

- Chế độ giọng nói có thể gửi từ yếu đến API luyện từ. Nếu chưa nghe rõ thì cho thử lại. Sai lần đầu nghe mẫu chậm, lần hai nhận trợ giúp đánh vần, tiếp theo có lựa chọn hoàn thành với trợ giúp. Từ đã được đánh giá trong lượt vè được theo dõi riêng.
- Có gõ nhịp thì điểm nhịp dựa vào số lần đúng nhịp chia tổng lần gõ. Không có lần gõ thì dùng số câu hoàn thành chia tổng câu. Tỷ lệ được giới hạn trong 0,2–1. Ở chế độ giọng nói, nếu có câu đúng hoặc dùng gợi ý đánh vần thì có thể ghi thêm kỹ năng lời theo tỷ lệ câu đúng, cũng giới hạn như trên.
- Bước hoàn thành vè không tự cộng thêm một lần thành thạo từ khó. Muốn xem kết quả phát âm từng từ, lần theo lần gọi đánh giá từ và lịch sử tương ứng.

## 8. Kiểm tra khi phụ huynh báo điểm lạ

| Biểu hiện | Điểm kiểm tra |
| --- | --- |
| Đã hát nhưng chưa có điểm | Quyền mic, trạng thái thu, `gate_reason`, số tiếng được đánh giá, độ phủ và nốt tham chiếu. [Kiểm thử tín hiệu](../../frontend/tests/karaoke/musical-dsp.test.ts) |
| Có điểm nhưng lệch sao | Đối chiếu đúng bộ chấm, `practice_mode`, `scoring_mode` và phạm vi đoạn. [Bảng chi tiết](../../frontend/tests/karaoke/pro-karaoke-scoring-and-stage.test.tsx) · [Bộ chấm lưu](../../frontend/tests/karaoke/scoring-v2.test.ts) |
| Luyện chậm điểm cao nhưng kỷ lục giữ nguyên | Kiểm tra có phải `SEGMENT` hoặc `LINE_PRACTICE`. [Kiểm thử lưu và kỷ lục](../../backend/test_karaoke_practice.py) |
| Có từ trên bài hát nhưng từ vẫn cần ôn | Kiểm tra câu thực sự đã luyện, điểm lời của câu và cả lượt, số lần đúng theo ngữ cảnh và lỗi mới hơn. [Kiểm thử tự phát và từ khó](../../frontend/test/karaoke-autopilot.test.tsx) |
| Vè đã hoàn thành nhưng thiếu điểm lời | Kiểm tra chế độ mic, số câu khớp, gợi ý đã dùng và mã bài. [Kiểm thử bài vè](../../backend/test_magic_rhythm_chant.py) |
