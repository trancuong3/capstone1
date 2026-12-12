# Hướng dẫn Karaoke cho Admin và gia đình

## 1. Thông tin và tải nhạc

1. Đăng nhập tài khoản Admin đang hoạt động. Mở **Bài hát → Tạo bài hát**. Điền tên, tác giả hoặc ghi công và lớp phù hợp. Có thể lưu nháp trước, hoặc tải nhạc ngay tại bước này.
2. Chọn **Nhạc có giọng hát** nếu file là bản thu đầy đủ để bé nghe mẫu. Chọn **Nhạc nền** cho bản không có giọng chính, hoặc bản giảm giọng bạn đã nghe và chấp nhận để bé tự hát. Chỉ cần một file. Bạn có thể thêm nguồn còn lại khi chỉnh nháp.
3. Chọn MP3, nghe bằng thanh phát cục bộ, rồi bấm **Tải nguồn đã chọn**. Trong lúc gửi, thanh tiến trình báo đang tải. Chờ thông báo đã lưu vào bản nháp trước khi rời trang. Khi kết nối lỗi, giữ trang mở và thử lại cùng tệp. Nếu đã sửa thông tin của nháp hiện có, lưu thông tin trước khi tải.
4. MP3 tối đa 20 MiB và 5 phút. Backend kiểm tra dữ liệu MPEG Layer III, lấy duration và SHA-256 từ bytes. Với file đầu tiên, ID3 có thể điền tên, tác giả và lời vào trường còn trống. Ảnh nhúng hợp lệ được chuẩn hóa WebP khi chưa có bìa. Có thể sửa metadata hoặc tải ảnh JPEG/PNG/WebP riêng, tối đa 2 MiB và 4096 px mỗi chiều.
5. Khi chọn loại nguồn đã có, đọc hộp xác nhận. Nếu thêm nền sau bản hát mẫu, hệ thống chuyển bản mẫu sang vị trí phụ và dùng nền làm trục căn mới. Mốc câu/tiếng cũ được xóa. Nếu thêm mẫu sau nền, các mốc của nền được giữ.

## 2. Nhập lời và căn thời gian

1. Mở nháp. Dán lời, thêm từng dòng hoặc nhập TXT/LRC UTF-8 (có thể có BOM), tối đa 256 KiB. TXT tạo từng dòng chưa có thời gian. LRC nhận mốc như `[00:12.50]`; mốc hết câu gợi ý lấy từ câu tiếp theo hoặc cuối bản nhạc. JSON v1/v2 có thể dùng để xuất rồi nhập lại bản đang biên tập.
2. Kiểm tra thứ tự, dấu tiếng Việt và từng lần lặp. Lưu lời rồi chọn **Tải bản nghe thử / Căn thời gian**. Phát nguồn chính, chọn câu và đánh dấu bắt đầu/kết thúc lúc thực sự nghe thấy. Có thể gõ lại số mili giây, đổi thứ tự, nghe lại câu hoặc giảm tốc.
3. Với lời v2, mở **Căn từng tiếng**, nghe từng âm và dùng nút đánh dấu, tinh chỉnh hoặc hoàn tác trong editor. Kiểm tra tiếng ngân và khoảng nghỉ. Lưu nháp. Nếu thay audio chính, căn lại trên bản thu mới.
4. Mỗi câu cần `0 ≤ đầu < cuối ≤ thời lượng`. Các câu có thể cách nhau ở đoạn dạo nhưng không chồng lấn. Các tiếng thuộc một câu phải nằm trong mốc câu và ghép lại khớp nội dung. Có thể tiếp tục lưu nháp khi mốc chưa đủ.

## 3. Nghe duyệt và xuất bản

- Điền nguồn và quyền sử dụng. Lưu nháp rồi kiểm tra điều kiện xuất bản. Mở preview của revision hiện tại, phát và tự đối chiếu lời. Đánh dấu **Tôi đã nghe duyệt nguồn chính** khi đã nghe xong.
- Nếu có hai nguồn, chuyển **Đối chiếu lời trên bản hát mẫu**. So sánh câu đầu, mọi đoạn lặp và câu cuối với nền. Chỉ đánh dấu **Hai bản khớp lời từ đầu đến cuối** khi đã kiểm tra cả hai. Nếu lệch intro, tempo hay thứ tự, để ô trống. Khi đó trẻ vẫn dùng được nhạc nền đã duyệt. Hệ thống dùng một timeline cho mỗi phiên bản.
- Chọn **Xuất bản bài hát**, đọc xác nhận cuối rồi xuất bản. Muốn sửa bài đang dùng, tạo nháp từ bản xuất bản. Trẻ tiếp tục nghe bản cũ cho đến khi bản mới xuất bản thành công.
- **Thêm nhanh 1 file MP3** là luồng bổ sung có tùy chọn nhận diện/xử lý. Đối với nhạc chỉ được phép xử lý local, dùng editor thủ công. Lưu nháp và duyệt thủ công không cần mô hình AI.

Khi đánh dấu lại đầu câu trong **Thêm nhanh**, những tiếng nằm ngoài khoảng mới sẽ cần căn lại ở editor nâng cao. Nếu mất phản hồi lúc tạo nháp, giữ nguyên màn hình và thử lại. Nếu có cảnh báo người khác đã sửa, mở bản nháp được liên kết rồi đối chiếu trước khi tiếp tục. Tích xác nhận nghe sau khi đã nghe đúng phiên bản. Thiếu xác nhận này, API trả 422.

## Bé sử dụng

Phụ huynh đăng nhập, chọn hồ sơ bé rồi mở **Hát vui**. Bé thấy các bài đã xuất bản phù hợp với lớp. **Hát tự do** phát bản thu đã chọn. Với bài có hai nguồn đã duyệt, **Nghe hát mẫu** chọn bản có giọng và **Bé tự hát** chọn bản nền.

Khi bé chọn **Hát có chấm điểm**, hệ thống chuyển sang bản nền nếu có. Có thể bật nhạc đệm qua tai nghe hoặc loa. Nếu bài chỉ có bản có giọng hát hoặc nguồn chưa phân loại, hệ thống tắt tiếng bản thu trong lúc chấm điểm. Lời vẫn chạy theo mốc thời gian để bé hát vào micro.

Bấm bắt đầu, tạm dừng, hát lại, chọn câu hoặc tua đến vị trí mong muốn. Để luyện câu khó, chọn câu, nghe chậm và bật lặp. Chữ tô theo đồng hồ thực của audio. Nếu âm thanh bị trình duyệt chặn, chạm nút phát. Khi liên kết media hết hạn, dùng nút tải lại nguồn. Nếu phiên bản đổi, tải lại bản mới.

## Xử lý lỗi

| Biểu hiện | Thao tác |
|---|---|
| 401 hoặc 403 | Đăng nhập lại hoặc nhờ Admin đang hoạt động thực hiện thao tác quản trị. Parent cần chọn hồ sơ thuộc tài khoản. |
| 409 | Giữ lại lời đang nhập nếu cần. Tải lại bản mới rồi đối chiếu thay đổi của Admin khác trước khi lưu. |
| 413 / 415 / 422 | Kiểm tra kích thước, định dạng MP3 thật, duration, nguồn/quyền sử dụng và các dòng bị báo lỗi. Đổi phần mở rộng không đổi định dạng audio. |
| 424 khi nhập hoặc lưu | Nhờ người vận hành đối chiếu schema và lịch sử migration Karaoke trên đúng môi trường. Nếu chỉ thiếu receipt cho nhập nhanh, có thể dùng editor thủ công khi schema lõi đã đủ. |
| 503 | Kiểm tra API, DB, bucket private, quyền backend và log an toàn theo request. Core upload thất bại cần khắc phục trước khi thử lại. Nếu chỉ phần AI lỗi, chuyển sang thủ công. |
| Thiếu chế độ nghe mẫu | Kiểm tra loại nguồn. Với cặp hai file, cần có bản mẫu, URL hợp lệ và xác nhận hai nguồn dùng chung được timeline. |

## Nghe duyệt Cháu yêu bà

Tài sản thật ở `karaoke-test-asset/chau-yeu-ba/`. Hai file dài xấp xỉ 3 phút 41 giây, lời TXT có bốn dòng. **NEEDS_REVIEW**. Admin nghe đủ hai bản, đối chiếu phần nhạc dạo, số lần lặp, âm thanh còn sót trong beat và khả năng hát theo trước khi căn từng câu. Ghi nguồn/quyền sử dụng nếu dự kiến xuất bản. Hãy giữ nháp cho tới khi hoàn tất.

## Trình bày khi bảo vệ Capstone

- `frontend/components/admin/karaoke/karaoke-editor-screen.tsx` điều phối form, preview, lưu nháp, kiểm tra và xác nhận. `song-media-upload.tsx` nhận lựa chọn loại nguồn. `lyric-timing-editor.tsx` và `syllable-timing-editor.tsx` xử lý câu/tiếng.
- `frontend/lib/api/admin-karaoke-service.ts` gửi multipart khi upload và gửi revision/draft ID khi ghi. Router ở `backend/app/api/routes/karaoke.py` chuyển dữ liệu đã kiểm tra sang `karaoke_service.py`.
- `karaoke_repository.py` kiểm tra phiên bản và giao dịch. PostgreSQL giữ metadata, JSON lời, hash và đường dẫn tương đối. `karaoke_storage_service.py` xác minh object, cấp URL ký và kiểm tra namespace bài. Khóa riêng chỉ ở backend.
- `karaoke-player-screen.tsx` chọn nguồn hợp lệ. `use-karaoke-player.ts` đọc `HTMLAudioElement.currentTime`, dừng nguồn cũ khi đổi phiên và quản lý seek/loop. `lyrics-timeline.ts` xác định câu theo khoảng đầu/cuối; renderer v2 tô theo từng tiếng đã căn.
