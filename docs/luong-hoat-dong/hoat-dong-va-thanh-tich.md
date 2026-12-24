# Từ một lượt chơi đến kỹ năng và hộ chiếu đọc sách

[Mục lục](README.md) · [Chấm đọc và luyện từ](luyen-tu-va-cham-doc.md) · [Karaoke và vè](karaoke-diem-va-luyen-tap.md) · [Điểm đọc theo kỳ](tien-bo-chi-tiet.md)

Phụ huynh thấy **45 điểm**, **1 sao**, **70%** và **66%** cho cùng một lần xếp câu. Bốn con số có thể cùng đúng. Điểm và sao dùng để phản hồi ngay cho bé. Hồ sơ kỹ năng dùng dữ liệu từng vòng và từng phiên. Báo cáo đọc theo kỳ lại dựa trên các buổi đọc sách. Mục 3 dưới đây tính lại từng con số bằng cùng một ví dụ.

> **Phạm vi đang hoạt động.** Sau khi gỡ ba tính năng ở PR #245, [bộ định tuyến chính](../../backend/app/api/router.py) không còn đăng ký `/phoneme-garden` và `/micro-stories`. [Phần phương ngữ](../../backend/app/api/routes/regional_phonetics.py) vẫn hoạt động nhưng đã gỡ hai thao tác của `ear-trainer-30s`. Các đoạn ghi **mã cũ** dưới đây chỉ để tra cứu khi đọc dữ liệu trước đây hoặc chạy kiểm thử độc lập. Hộ chiếu đọc sách và tạo sách gia đình vẫn có đường vào riêng.

## 1. Tìm chính xác lần chơi

Bắt đầu với `child_id` của bé đang chọn. Nếu đi từ bài đọc, giữ cả `reading_session_id` khi có. Trò chơi mở phiên riêng, nên khi xem lỗi phải đối chiếu thêm mã phiên chơi và mã lượt. [Màn giải trí](../../frontend/components/entertainment/entertainment-screen.tsx) mở các hoạt động. [API học thích ứng](../../backend/app/api/routes/adaptive_learning.py) dùng tiền tố `/learning`.

```mermaid
flowchart TD
    A["Chọn bé và hoạt động"] --> B["Tạo hoặc mở lại phiên chơi"]
    B --> C["Câu trả lời, lựa chọn hoặc lời nói"]
    C --> D["Lưu lượt và kết quả của phiên"]
    D --> E["Hiện sao, điểm và lời gợi ý"]
    D --> F["Ghi bằng chứng theo kỹ năng và nguồn"]
    C --> G{"Có lời nói đủ điều kiện luyện từ?"}
    G -->|Có| H["Đối chiếu từ, dấu và mã lượt"]
    H --> I["Lịch sử luyện từ"]
    G -->|Không| J["Không tạo lượt phát âm từ thao tác chạm"]
    F --> K["Tổng hợp kỹ năng và chọn độ khó"]
    I --> K
    I --> L["Hộ chiếu đọc sách và các dấu mốc"]
    M["Phiên đọc sách và câu hỏi đọc hiểu"] --> L
```

| Khi đang xem | Mã cần giữ | Nơi đối chiếu |
| --- | --- | --- |
| Nhớ tranh | Phiên, số lượt, `RECALL` hay `CREATIVE` | [Màn hình](../../frontend/components/entertainment/memory-game/memory-game-screen.tsx) → [API trình duyệt](../../frontend/lib/api/memory-game-service.ts) → [Tuyến máy chủ](../../backend/app/api/routes/memory_game.py) → [Nơi lưu](../../backend/app/repositories/memory_game_repository.py) |
| Mô tả tranh | Phiên, `attempt_id` và chế độ nhập | [Màn hình](../../frontend/components/entertainment/picture-description/picture-description-screen.tsx) → [API trình duyệt](../../frontend/lib/api/picture-description-service.ts) → [Tuyến máy chủ](../../backend/app/api/routes/picture_description.py) → [Nơi lưu](../../backend/app/repositories/picture_description_repository.py) |
| Xếp câu | Phiên, `round_id`, mã thẻ và `client_shot_id` | [Màn hình](../../frontend/components/entertainment/sentence-shooter/sentence-shooter-screen.tsx) → [Hàng đợi](../../frontend/components/entertainment/sentence-shooter/shot-queue.ts) → [Tuyến máy chủ](../../backend/app/api/routes/sentence_shooter.py) → [Nơi lưu](../../backend/app/repositories/sentence_shooter_repository.py) |
| Điền từ nhiệm vụ | `quest_id`, bé, lớp, bộ từ và hạn bài | [Màn nhiệm vụ](../../frontend/components/entertainment/sentence-shooter/magic-word-quest-panel.tsx) → [Bản tạm](../../frontend/hooks/use-magic-activity-session.ts) → [Tạo và chốt bài](../../backend/app/services/magic_word_quest_service.py) |
| Chuyến tàu 5 phút | `train_id`, `client_completion_id` và mã toa | [Ba toa](../../frontend/components/adaptive/five-minute-reading-train.tsx) → [Dịch vụ trình duyệt](../../frontend/lib/api/adaptive-learning-service.ts) → [Học thích ứng](../../backend/app/services/adaptive_learning_service.py) |
| Tai Thính Miệng Xinh **(mã cũ)** | Bé, số vòng đã thử, số vòng đúng, có dùng giọng ở pha B | [Hộp luyện nghe](../../frontend/components/entertainment/tai-thinh-ear-trainer-modal.tsx) → [Dịch vụ](../../frontend/lib/api/regional-phonetics-service.ts) → [Ghi kỹ năng nghe](../../backend/app/services/regional_phonetics_service.py) |

## 2. Hai hoạt động cùng dùng tranh

### Ôn từ nhanh từ bài đọc

Từ trang chủ hoặc màn hình hoàn tất bài đọc, bé chọn **Ôn từ nhanh**. Đường dẫn `/entertainment?practice=1` chỉ chứa yêu cầu mở hoạt động. [Dịch vụ gợi ý](../../backend/app/services/adaptive_learning_service.py) chọn tối đa năm từ đến hạn của đúng hồ sơ và trả về gợi ý tranh khi có thể. Đổi bé sẽ bỏ kết quả đang tải của hồ sơ trước. Khi chưa có từ đến hạn, màn hình cho bé quay về đọc hoặc chọn trò khác.

Trong [lượt ôn](../../frontend/components/entertainment/word-practice.tsx), bé nghe từ, xem gợi ý rồi chọn thẻ. Có thể chơi không cần micro. Chọn nhầm hoặc xem đáp án thì từ đó được đưa vào lượt ôn lại. Chọn đúng thẻ không ghi nhận bé đã phát âm đúng.

[Bộ ghép tranh](../../backend/app/services/games/memory_illustrations.py) đọc [tên gọi tiếng Việt](../../backend/app/services/games/illustration_words.tsv) và phối các thành phần có sẵn trên máy. Ví dụ, “hai con voi” dùng hai hình voi, còn “thỏ ăn cà rốt” dùng hai vật khác nhau trong một hành động. [Trình hiển thị](../../frontend/components/entertainment/memory-game/word-artwork.tsx) sử dụng [bộ ảnh cục bộ](../../frontend/public/images/play-learn/NOTICE.txt). ViRead không gửi từ của trẻ cho dịch vụ tạo ảnh. Từ còn mơ hồ hoặc chưa có cách minh họa phù hợp vẫn dùng được trong phần luyện bằng chữ và âm thanh.

### Nhìn tranh, nhớ chi tiết rồi kể chuyện

1. [Bộ tạo cảnh](../../backend/app/services/games/memory_scene_generator.py) dùng chủ đề, lớp, độ khó, giá trị khởi tạo và từ trọng tâm. [Khung tranh](../../frontend/components/entertainment/memory-game/memory-scene-canvas.tsx) báo sẵn sàng rồi [màn hình](../../frontend/components/entertainment/memory-game/memory-game-screen.tsx) mới bắt đầu đếm giờ. Chế độ không giới hạn bỏ qua đồng hồ. Xin gợi ý và xem lại là hai thao tác riêng, chưa phải một lần nộp câu trả lời.
2. Khi bé nhắc lại chi tiết, màn hình gửi `POST /games/memory/sessions/{sessionId}/attempts` với `stage=RECALL`, cách nhập và câu trả lời. [Bộ chấm](../../backend/app/services/games/memory_game_evaluator.py) tách các vật đã nhận ra, màu sắc, số lượng và vị trí. Mỗi vật có trọng số như nhau. Nhận ra vật được 72 điểm, đúng màu được thêm 14, số lượng và vị trí mỗi phần thêm 7. Nếu tranh có nhiều màu và không gán màu để chấm, số lượng và vị trí mỗi phần được tối đa 14 điểm. Điểm của lượt là trung bình các vật, làm tròn và giới hạn trong 0–100. Nếu nhận ra đủ vật và có ít nhất một chi tiết đúng, điểm tối thiểu là 82.
3. Với `CREATIVE`, máy chủ đánh giá mức bám tranh, diễn biến, tưởng tượng, độ phong phú và từ đặc biệt. Điểm tối đa là 100. AI có thể bổ sung lời khen hoặc câu gợi mở sau khi bộ chấm đã có điểm và sao. Khi không dùng được AI, kết quả theo quy tắc vẫn còn.
4. [Kho dữ liệu](../../backend/app/repositories/memory_game_repository.py) khóa dòng phiên khi cấp số lần thử kế tiếp. Mỗi lần có bản ghi riêng. Kỷ lục nhớ tranh, kỷ lục sáng tạo và sao lấy giá trị lớn hơn giữa lần cũ và lần mới. Lượt kể sáng tạo đưa phiên sang `COMPLETED`. [Dịch vụ](../../backend/app/services/games/memory_game_service.py) dùng mã lần đã lưu để ghi kỹ năng và, nếu đủ điều kiện, lượt luyện từ bằng giọng.

| Giai đoạn | 3 sao | 2 sao | 1 sao khi chưa đạt các mức trên |
| --- | --- | --- | --- |
| Nhớ tranh | Từ 80 điểm | Từ 50 điểm | Từ 20 điểm hoặc câu trả lời có ít nhất 3 từ |
| Kể sáng tạo | Từ 75 điểm | Từ 45 điểm | Từ 15 điểm hoặc câu trả lời có ít nhất 4 từ |

Nếu không đạt điều kiện một sao thì kết quả là 0 sao. Ví dụ câu kể 4 từ, chỉ được 12 điểm sáng tạo, vẫn được một sao vì thỏa điều kiện về số từ.

### Tự mô tả một bức tranh

[Trang mô tả](../../frontend/app/(app)/entertainment/picture-description/page.tsx) có thể nhận bé, sách và trang từ đường dẫn. Bé có thể dùng tranh mẫu, trang sách hoặc ảnh tải lên. Nếu đã có phiên cho tranh mẫu, màn hình có thể mở lại phần thực hành hay kết quả tùy số lần đã thử. Khi chấm, giao diện gộp từ của phiên, hướng dẫn và danh sách ôn. Khóa chống gửi lặp trong 1,5 giây dựa vào mã phiên, chế độ dạy và câu đã chuẩn hóa sau lần gửi thành công.

[Dịch vụ mô tả](../../backend/app/services/picture_description_service.py) kiểm tra quyền với phiên rồi so câu mới với hướng dẫn và thông tin của những lượt trước. Lỗi nội dung `UNSAFE_PICTURE` trả 422. Lỗi xác thực dịch vụ AI được trả riêng. Lỗi có thể thử lại hoặc chưa cấu hình AI có đường chấm dựa trên hướng dẫn sẵn có. Cả hai cách chấm đều qua [quy tắc giới hạn điểm](../../backend/app/services/picture_description_ai.py).

- Điểm trong khoảng 0–10. Nếu đúng chủ đề, câu tối đa hai từ bị giới hạn ở 4, câu ba đến bốn từ ở 7. Từ lớp 3, câu dưới bảy từ cũng bị giới hạn ở 7. Nếu sao chép câu mẫu, tối đa 7.
- Câu lạc đề không có từ nhận được 0 điểm. Với câu lạc đề có điểm thô trên 4, bộ chấm hạ về 3. Điểm từ 8 được 3 sao, từ 5 được 2 sao, từ 1 được 1 sao. Câu lạc đề từ 1 điểm trở xuống nhận 0 sao.
- Dùng câu **“Chú mèo nằm trên ghế.”** đúng chủ đề, không sao chép, điểm thô 9. Lớp 2 được 9 điểm và 3 sao. Lớp 3 được 7 điểm và 2 sao. Đổi thành **“Chú mèo trắng nằm trên chiếc ghế.”** thì ở lớp 3 đủ bảy từ và giữ được 9 điểm, 3 sao.
- Câu liên quan và kỷ lục ít nhất hai sao là đủ để hoàn thành. [Lần ghi tiếp theo](../../backend/app/repositories/picture_description_repository.py) không làm mất trạng thái hoàn thành hoặc hạ kỷ lục. Phải so `latest_attempt` với `session.best_score` để phân biệt điểm lần này và điểm cao nhất.

## 3. Xếp câu và điền từ theo nhiệm vụ

### Xếp câu

[Bộ tách câu](../../backend/app/services/games/sentence_extraction.py) dò đúng dãy từ của nội dung đã duyệt. [Bộ xáo](../../backend/app/services/games/sentence_shuffling.py) đổi thứ tự thẻ. [Bản ghi vòng](../../backend/app/models/game_session.py) giữ câu gốc và các thẻ khi tạo bài. Khi một chữ xuất hiện hai lần, [dịch vụ chấm](../../backend/app/services/games/sentence_shooter_service.py) có thể đổi vị trí hai thẻ có cùng chữ nếu cả hai chưa dùng. Thẻ đã dùng không được tính lần nữa.

```mermaid
sequenceDiagram
    participant B as Bé
    participant H as Hàng đợi
    participant A as Dịch vụ xếp câu
    participant D as Dữ liệu phiên và vòng
    B->>H: Chọn một thẻ từ
    H->>A: Mã phiên, vòng, thẻ và mã thao tác
    A->>D: Đọc vòng và kiểm tra mã thao tác
    alt Đã có kết quả
        D-->>A: Phản hồi đã lưu
    else Lần đầu
        A->>A: Đối chiếu vị trí và cập nhật bộ đếm
        A->>D: Ghi lựa chọn, điểm và phản hồi
        opt Đã điền xong câu
            A->>D: Ghi kỹ năng theo mã vòng
        end
    end
    A-->>H: Trả điểm và trạng thái vòng
    H-->>B: Hiện kết quả nếu còn ở đúng vòng
```

[Hàng đợi](../../frontend/components/entertainment/sentence-shooter/shot-queue.ts) dùng lại mã khi thử lại đúng thẻ trong đúng vòng. Đổi vòng làm phản hồi cũ hết hiệu lực. [Phần đọc yêu cầu](../../backend/app/schemas/sentence_shooter.py) nhận mã của thiết bị và ánh xạ ổn định sang UUID. Máy chủ có thể trả kết quả cũ kể cả khi vòng đã chốt.

Giả sử một vòng đã xong với **4 lần đúng, 1 lần sai và 1 gợi ý**. Đây là vòng duy nhất của phiên.

| Chỉ số | Phép tính | Kết quả |
| --- | --- | --- |
| [Sao vòng](../../backend/app/services/games/scoring.py) | Bắt đầu từ 3, mỗi lỗi hoặc gợi ý mất một sao, ít nhất 1 khi xong vòng | 1 sao |
| Điểm trên màn hình | `4 × 10 + 1 × 5`. Công thức dùng số lần đúng và tổng sao của cả phiên | 45 điểm |
| Bằng chứng kỹ năng vòng | `4 / (4 + 1) − 0,1 = 0,70`. Mỗi gợi ý trừ 0,1, trừ tối đa 0,3. Giới hạn kết quả trong 0–1 | 70% |
| [Tỷ lệ phiên cho phần phân tích](../../backend/app/services/adaptive_learning_service.py) | `0,7 × (4 / 5) + 0,3 × (1 / 3) = 0,66`. Tỷ lệ sao dùng số vòng đã hoàn thành | 66% |

Khi đã có lượt chọn mà chưa hoàn thành vòng, phần phân tích dùng tỷ lệ đúng. Phiên đang mở chưa có lượt, sao hay vòng hoàn thành thì chưa có tỷ lệ. Bằng chứng vòng được ghi sau kết quả chính. Nếu có từ trọng tâm đã luyện, dịch vụ có thể ghi thêm kỹ năng `difficult_word_mastery`. Dòng kỹ năng này không tự chứng minh bé vừa đọc thành tiếng.

### Điền từ theo nhiệm vụ

[Máy chủ](../../backend/app/services/magic_word_quest_service.py) tạo bài từ các từ cần ôn. Khi không dùng được câu sinh tự động, hệ thống có mẫu dự phòng. [Bộ nhớ của thẻ trình duyệt](../../frontend/hooks/use-magic-activity-session.ts) chỉ dùng lại bài còn hạn, đúng bé, lớp và bộ từ. [Màn nhiệm vụ](../../frontend/components/entertainment/sentence-shooter/magic-word-quest-panel.tsx) cho chọn từ rồi đọc, có thể chuyển sang chế độ không mic. Tiếng vọng, im lặng và nhận dạng chưa chắc chắn cho phép thử lại. Sau hai lần sai thật, giao diện chuẩn bị bài đánh vần.

- **Sao** do giao diện tính. Ba sao cần dùng giọng, nói đúng mọi vòng, không có vòng được trợ giúp để qua và chọn sai tối đa hai lần. Nếu chưa được ba sao, nói đúng ít nhất một vòng hoặc chơi không mic với tối đa hai lần chọn sai sẽ được hai sao. Còn lại một sao.
- **Kỹ năng điền từ** dùng `chọn đúng / max(1, chọn đúng + chọn sai)`. Chỉ ghi thêm `phonics_decoding` khi dùng giọng và có lượt nói đúng hoặc dùng gợi ý đánh vần. Điểm này là tỷ lệ nói đúng trên tổng số vòng, giới hạn từ 0,2 đến 1.
- **Xác nhận lưu** diễn ra riêng sau khi hiện màn ăn mừng và dọn bài tạm. Máy chủ xác minh chữ ký, hạn bài và hồ sơ. Giao diện kiểm tra lại `quest_id`, `child_id` và `ephemeral_cleared`. Một từ đến hạn có thể được [chấm riêng trong lúc nói](../../frontend/lib/reading/magic-speech-assessment.ts). Không suy ra bé đã thành thạo từ chỉ từ số sao ở màn cuối.

## 4. Chuyến tàu 5 phút và cách đọc dữ liệu luyện nghe cũ

**Mã cũ của bài luyện nghe.** [Tai Thính Miệng Xinh](../../frontend/components/entertainment/tai-thinh-ear-trainer-modal.tsx) tách pha nghe và chọn khỏi pha nhắc lại. [Máy chủ](../../backend/app/services/regional_phonetics_service.py) giới hạn số đúng theo số đã thử và tính tỷ lệ đúng đến bốn chữ số thập phân. Mỗi vòng nghe đúng được 10 XP. Có dùng giọng ở pha B thì cộng 5 XP **một lần cho cả lượt**. Ví dụ đúng 2/3 vòng và có nói thì được 25 XP, tỷ lệ 0,6667. Điểm ghi cho `regional_ear_discrimination` là 0,6667. Độ tin cậy là 0,90 khi có nói và 0,85 khi chỉ chạm. Nếu mạng lỗi, giao diện vẫn có thể tự dựng bảng tổng kết. Khi điều tra việc thiếu dữ liệu cần đối chiếu cả lần ghi kỹ năng vì lỗi lưu cũng có thể được xử lý mà vẫn trả lời chúc mừng.

**Chuyến tàu đang hoạt động.** [Trang chuyến tàu](../../frontend/app/learning-train/page.tsx) nhận mã bé và nơi mở bài. [Giao diện](../../frontend/components/adaptive/five-minute-reading-train.tsx) khởi động với từ khó, tiếp theo là trò vận dụng, cuối cùng luyện đọc trôi chảy. [Bộ chấm giọng](../../frontend/components/adaptive/train-voice-turn.ts) chấm cụm tối đa bốn tiếng bằng quy tắc của luyện từ. Câu dài dùng bộ đối chiếu karaoke, yêu cầu đúng ít nhất 75% và khớp ít nhất một trong hai tiếng cuối. Khi mic gặp sự cố, có đường chuyển sang chạm.

`handleFinishTrain` gửi thời lượng giới hạn 30–1.800 giây, bộ từ, chế độ, ba cờ hoàn thành và mã hoàn thành ổn định theo bài và cách tương tác. Giao diện này không gửi `car_scores`. Bảng dưới là **giá trị mặc định khi ghi kỹ năng**, không phải tỷ lệ âm thanh mà mic đo trực tiếp.

| Toa hoàn thành | Kỹ năng | Điểm mặc định |
| --- | --- | --- |
| 1, ôn từ | `difficult_word_mastery` | 0,85 |
| 2, mô tả tranh hoặc xếp câu | `descriptive_speaking` hoặc `sentence_ordering` | 0,86 hoặc 0,88 |
| 3, karaoke chậm hoặc đọc trôi chảy | `lyric_delivery` hoặc `reading_fluency` | 0,86 hoặc 0,88 |

[Dịch vụ hoàn thành](../../backend/app/services/adaptive_learning_service.py) yêu cầu có ít nhất một toa xong. Nếu có điểm riêng thì giới hạn trong 0–1. Chỉ chạm là `ESTIMATED` với độ tin cậy 0,58. Kết hợp là `OBSERVED` với 0,72, chỉ giọng là `OBSERVED` với 0,80. Mỗi toa có nguồn `train5m:{mã hoàn thành}:c1`, `c2` hoặc `c3`. Khi nhận 409 cho bản ghi trùng, dịch vụ bỏ qua toa đó, các lỗi khác được trả về. `recorded_evidence_count` là số dòng mới ghi. `today_completed_trains_count` đếm mã chuyến khác nhau trong ngày UTC, không đếm ba toa thành ba chuyến.

## 5. Khi nào điểm trò chơi đi vào tiến bộ

[Bộ ghi lượt nói trong trò chơi](../../backend/app/services/active_weak_words.py) nhận các từ khớp cả dấu từ hoạt động đủ điều kiện. Ví dụ mô tả tranh cần dùng giọng, đúng chủ đề và có từ mục tiêu. Nhớ tranh cần câu nói có từ trọng tâm. Sau khi chuẩn hóa, hàm giữ tối đa sáu từ khác nhau, bỏ từ chuẩn hóa ngắn hơn hai ký tự và tạo UUID ổn định theo nguồn, mã bản ghi và từ. Lượt hợp lệ có `AssessmentVersion=2`, trạng thái hoàn tất và kết quả đúng. Gửi lại cùng nguồn và từ không cần thêm lượt. Quy tắc xác định khi nào một từ ra khỏi danh sách ôn nằm ở [luồng luyện từ](luyen-tu-va-cham-doc.md).

[Hồ sơ kỹ năng](../../backend/app/services/adaptive_learning_service.py) xét dữ liệu theo từng bé. `_profile_snapshot` lấy bằng chứng và lần luyện từ trong 90 ngày, còn phiên chơi theo khoảng thời gian được yêu cầu. `get_parent_analytics` dùng khoảng báo cáo cho cả ba nguồn. Khi cần xác minh, kiểm tra [kho dữ liệu](../../backend/app/repositories/adaptive_learning_repository.py) và mã nguồn của từng dòng. Mã lượt, mã vòng và mã phiên có thể khác nhau dù cùng một hoạt động.

1. **Trung bình từng trò** dùng điểm tốt nhất của mô tả tranh nhân 10, tỷ lệ phiên xếp câu ở mục 3, điểm tổng karaoke đủ bằng chứng hoặc điểm nhớ chi tiết cao nhất của trò nhớ tranh. Mô tả và nhớ tranh phải có lượt thử. Điểm sáng tạo không thay vào cột điểm nhớ tranh.
2. **Tỷ lệ thành thạo** lấy tối đa tám dòng gần nhất cho từng kỹ năng theo thứ tự mới đến cũ. Trọng số dòng thứ `i`, tính từ 1, bằng `max(0,2, độ tin cậy) / i`. Chia tổng điểm đã nhân trọng số cho tổng trọng số rồi đổi sang phần trăm. Ví dụ hai dòng 0,90 và 0,60 cùng độ tin cậy 0,80 cho `(0,90 × 0,80 + 0,60 × 0,40) / 1,20 = 80%`.
3. **Mức chắc chắn** là `UNKNOWN` và để trống điểm khi chưa có dữ liệu. Có dữ liệu nhưng dưới hai dòng độ tin cậy từ 0,60 thì là `ESTIMATED`. Từ hai dòng đạt mốc này, trạng thái tổng hợp là `OBSERVED`. Kiểm tra này đếm trên danh sách bằng chứng của kỹ năng, tách khỏi giới hạn tám dòng của phép tính điểm.
4. **Điều chỉnh độ khó** bắt đầu từ lớp của bé trong khoảng 1–5. Gộp các kỹ năng liên quan theo hoạt động, chỉ lấy dòng có độ tin cậy từ 0,60. Dưới ba dòng thì giữ nguyên. Nếu đủ, lấy tối đa năm dòng mới nhất với trọng số 1, 1/2, 1/3, 1/4, 1/5. Trung bình từ 0,85 và cả hai dòng mới nhất từ 0,80 thì tăng một mức nếu còn mức cao hơn. Trung bình từ 0,45 trở xuống thì giảm một mức nếu đang trên 1. Các trường hợp khác giữ nguyên.

## 6. Hộ chiếu hiện tại và vườn chữ cũ

[Thẻ hộ chiếu trên bảng điều khiển](../../frontend/components/dashboard/reading-passport-panel.tsx) hiển thị dấu mốc của bé. [Liên kết thành tích cũ](../../frontend/app/(app)/achievements/page.tsx) chuyển sang `/reports`, giữ `childId` nếu có. Khi phụ huynh hỏi vì sao đã đạt mốc mà từ vẫn cần luyện, kiểm tra ngày đạt mốc và ngày luyện gần nhất riêng.

| Màn hình | Cách xác định |
| --- | --- |
| [Hộ chiếu đọc sách](../../frontend/lib/api/family-pedagogy-service.ts) | `GET /profiles/children/{childId}/reading-passport`. [Dịch vụ gia đình](../../backend/app/services/family_pedagogy_service.py) tính sáu mốc gồm một buổi hoàn thành, chuỗi ba ngày đọc, ba sách khác nhau, năm từ từng đúng, năm câu hỏi từng trả lời đúng và chuỗi hai kỳ đạt mục tiêu. [Truy vấn](../../backend/app/repositories/family_pedagogy_repository.py) đếm từ chuẩn hóa và mã câu hỏi khác nhau. Đọc lặp cùng một từ không thành năm từ. |
| [Trang thành tích](../../frontend/components/achievements/achievements-screen.tsx) **(mã cũ)** | [Tuyến dùng trong kiểm thử riêng](../../backend/app/api/routes/phoneme_garden.py) là `GET /phoneme-garden/children/{childId}/summary`. [Dịch vụ vườn chữ](../../backend/app/services/phoneme_garden_service.py) gom từng nhóm âm, tạo tem theo sách từ các phiên đã kết thúc và tính mốc 1, 5, 10 buổi cùng mốc luống đầu tiên nở hoa. Nhiều lần đọc cùng sách có thể tăng số buổi nhưng vẫn chỉ có một tem sách. |
| [Luống chữ](../../frontend/components/achievements/phoneme-garden-card.tsx) **(mã cũ)** | Chưa luyện là hạt. Đã luyện hoặc có một từ thành thạo là mầm. Hai từ thành thạo là nụ. Từ ba từ thành thạo trong cùng nhóm thì nở hoa. Nhóm chung không vào luống riêng. Bộ tính xét cả những thời điểm trước đó từng đủ điều kiện để giữ thành tích đã đạt. |
| [Danh sách cần ôn](../../backend/app/services/child_difficult_word_feed.py) | Dùng tình trạng gần đây và bằng chứng theo ngữ cảnh. Bé có thể từng đạt mốc nhưng lại sai ở một lần sau. Vì vậy cần mở [lịch sử](lich-su-va-dong-bo.md) và xem đúng lần luyện gần nhất để giải thích. |

## 7. Từ luyện tập đi vào truyện thế nào

**Tạo sách gia đình.** Từ [Sách của tôi](../../frontend/components/books/parent-my-books-screen.tsx), phụ huynh mở [FamilyStoryweaverModal](../../frontend/components/books/family-storyweaver-modal.tsx). Khi bấm tạo, `writePreview` kiểm tra chủ đề và tối đa sáu từ luyện. Bản xem trước đi kèm bộ dữ liệu đã dùng để tạo ra nó, gồm mã bé nếu có, lớp, tên sách, chủ đề, số trang, phong cách và các từ phụ huynh nhập. Khi viết lại, yêu cầu mang theo bản nháp trước đó. Khi lưu, `savePreview` gửi đúng `preview.input` và `preview.result.draft` qua [dịch vụ sách riêng](../../frontend/lib/api/parent-private-book-service.ts). Nếu hồ sơ vừa tải lại, đối chiếu mã bé trong bản xem trước. Tạo sách chưa phải một lượt đọc đúng từ.

**Truyện ngắn cá nhân hóa (mã cũ).** [CreateMicroStoryModal](../../frontend/components/reports/create-micro-story-modal.tsx) có [dịch vụ riêng](../../frontend/lib/api/micro-story-service.ts) và [các tuyến tách biệt](../../backend/app/api/routes/personalized_micro_story.py). Trong kiểm thử, chọn bé để lấy gợi ý từ và hạn mức, chọn từ hoặc nhập thêm, rồi tạo truyện. Chuyển bé hoặc đóng hộp thoại phải hủy lượt đang chờ. Phản hồi đến muộn hoặc trả về mã bé khác không được thay bản nháp, kết quả hay hạn mức của bé hiện tại. Khi cùng một hồ sơ được tải lại, giữ lựa chọn từ của phụ huynh. Đây là hành vi của thành phần được kiểm thử riêng. Màn hình Sách của tôi dùng luồng ở đoạn trên.

## 8. Kiểm thử đối chiếu

- **Phiên và cách chấm** có [nhớ tranh](../../backend/test_memory_game.py), [mô tả tranh](../../backend/test_picture_description.py), [xếp câu](../../backend/test_sentence_shooter.py) và [nhiệm vụ từ](../../backend/test_magic_word_quest.py). Phía trình duyệt có [nhớ tranh](../../frontend/test/memory-game-ui.test.tsx), [mô tả](../../frontend/test/picture-description-ui.test.tsx), [xếp câu](../../frontend/test/sentence-shooter-ui.test.tsx) và [điền từ](../../frontend/test/magic-word-quest.test.tsx).
- **Chuyến tàu** có [bộ chấm giọng](../../frontend/components/adaptive/__tests__/train-voice-turn.test.ts), [màn hình ba toa](../../frontend/components/adaptive/__tests__/five-minute-reading-train.test.tsx) và [ghi kết quả](../../backend/tests/test_feat9_five_minute_train.py).
- **Tổng hợp và sử dụng từ** có [học thích ứng](../../backend/test_adaptive_learning.py), [hộ chiếu](../../backend/test_wave1_pedagogy_family.py) và [tạo sách gia đình](../../frontend/tests/books/family-storyweaver-modal.test.tsx).
- **Tính năng đã gỡ** có [kiểm tra đường dẫn luyện nghe không còn phục vụ](../../backend/tests/test_feat3_regional_phonetics.py) và [kiểm tra màn giải trí không còn dẫn tới bài luyện nghe hay khu vườn](../../frontend/components/entertainment/__tests__/tai-thinh-regional-dialect.test.tsx).
- **Kiểm thử độc lập mã cũ** có [API vườn chữ được đăng ký riêng cho bài thử](../../backend/tests/test_feat7_phoneme_garden.py), [hiển thị thành tích](../../frontend/components/achievements/__tests__/phoneme-garden.test.tsx) và [đổi bé khi đang tạo truyện](../../frontend/components/reports/__tests__/create-micro-story-modal.test.tsx). Các ca này không chứng minh tính năng còn xuất hiện trên ứng dụng.
