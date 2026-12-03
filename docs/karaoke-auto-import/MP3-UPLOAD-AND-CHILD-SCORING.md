# Tải MP3 tự lấy lời và chấm hát cho bé

Nhánh triển khai là `linh-karaoke-mp3-auto-lyrics`.

## Từ tệp nhạc đến bản nháp

API lưu bản nháp và mã yêu cầu trong cùng giao dịch. Admin có thể tải lại đường dẫn để mở tiếp. Gửi lại cùng tệp và cùng mã trả về cùng bản nháp. Việc sửa bản nháp trong khi nhận diện làm kết quả của phiên bản cũ hết hiệu lực.

Hệ thống đọc lời trong MP3, lời admin cung cấp và bản ghi đã xuất bản có cùng dấu vân tay âm thanh. Nếu thiếu lời, hệ thống có thể gọi dịch vụ nhận diện tiếng Việt đã cấu hình. Worker cục bộ cũng có thể tách giọng và nhận diện trực tiếp. Mỗi lần lặp điệp khúc có ID riêng. Admin có thể nghe lại câu bị đánh dấu trên bản có giọng. Bản do máy tự sinh cần được duyệt trước khi bé thấy bài.

Trước khi triển khai API, áp dụng migration `20261203010000_karaoke_import_receipts.sql`. Bảng này lưu tiến độ theo phiên bản bài và chỉ backend được truy cập. Worker cục bộ cần bộ trọng số và cấu hình xử lý karaoke của dự án. Khi thiếu nguồn phù hợp, admin vẫn có thể thêm lời hoặc LRC vào bản nháp.

## Chấm hát

Các tiếng nhận diện được so với lời bài hát theo thứ tự và dấu tiếng Việt. Khoảng im lặng đo được có thể xác nhận bỏ qua. Khoảng sau khi dừng và dữ liệu mic thiếu được giữ ở trạng thái chưa đánh giá. LRC theo câu chỉ cung cấp mốc cấp câu. Với lời chia đều toàn bài, mốc ước lượng dùng để hiển thị. Điểm cao độ cần giai điệu tham chiếu. Chỉ số ổn định giọng hiển thị riêng khi có tín hiệu đủ tốt.

## Dữ liệu và phép đo

Dùng tám bài ELLA tiếng Việt đã có trong dự án. Ba bài hiệu chỉnh là 2, 5, 6. Năm bài còn lại thuộc tập kiểm tra đã cố định. Danh mục và quyền sử dụng có trong [hồ sơ bộ mẫu](ELLA-CALIBRATION-20261119.md).

```text
python scripts/benchmark_karaoke_mp3_import.py --manifest <benchmark-manifest-frozen.json> --ai-root <karaoke-ai> --engine-python <python-cua-karaoke-ai> --report <report.json> --instrumental-control docs/karaoke-demo/ngoi-sao-nho.mp3
```

Lời nguồn cho phép tính tỷ lệ lỗi theo tiếng. Để đo tỷ lệ mốc đầu tiếng trong sai số 250 ms cần mốc do người nghe gán độc lập. Để đo độ chính xác chấm trẻ hát và độ trễ mic Android thật cần bản thu phù hợp và thiết bị tương ứng. Bộ mẫu hiện có chưa cung cấp các phép đo đó.

## Kết quả trên bộ mẫu

Tám MP3 gốc được chạy từ đầu qua Demucs, nhận diện tiếng Việt bằng CTC và tạo bản nháp. Hàm đánh giá chỉ đọc lời chuẩn sau khi nhận diện. “Lỗi” trong bảng là số thao tác thêm, xóa hoặc thay tiếng để khớp lời nguồn. Cột cuối đếm các tiếng mà model đưa ra được cả hai mốc.

| Bài ELLA | Tập | Tiếng chuẩn | Tiếng máy nghe | Lỗi | Có cặp mốc |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 · Hello | Kiểm tra | 56 | 59 | 8 | 50 |
| 2 · Colours | Hiệu chỉnh | 30 | 30 | 5 | 29 |
| 3 · Numbers | Kiểm tra | 23 | 23 | 6 | 21 |
| 4 · Fruits | Kiểm tra | 39 | 39 | 13 | 39 |
| 5 · Head, arms, legs and feet | Hiệu chỉnh | 41 | 44 | 37 | 35 |
| 6 · Actions | Hiệu chỉnh | 13 | 20 | 16 | 17 |
| 7 · Goodbye | Kiểm tra | 35 | 33 | 17 | 32 |
| 8 · Let's go to school | Kiểm tra | 47 | 47 | 2 | 47 |

Tỷ lệ lỗi theo tiếng trên năm bài kiểm tra là 46/200 (23%). Trên cả tám bài là 104/284 (36,6%). Bài 8 có đủ cặp mốc nhưng vẫn lệch hai tiếng. Bản piano “Ngôi sao nhỏ” trả về `NO_USABLE_VOCALS`, với 0 tiếng nhận diện. Chạy riêng bài 8 qua upload, PostgreSQL và worker thật cũng tạo được bản nháp có giọng tham chiếu để admin nghe duyệt. Storage trong phép thử tích hợp được thay bằng kho cô lập trong bộ nhớ.

Bộ phát lại tín hiệu chấm hát có 16 tình huống với 52 tiếng. Kết quả trên cả phiên bản gốc và phiên bản mới đều khớp nhãn cho 20 tiếng hát đúng, 4 tiếng hát khác, 2 tiếng bỏ qua và 26 tiếng chưa đủ dữ liệu. Các ca bổ sung kiểm tra im lặng, dừng giữa câu, thanh điệu và cách xử lý mốc ước lượng. Đây là dữ liệu chấm có kiểm soát.

Trên Chromium mô phỏng điện thoại, kiểm thử phát một đoạn có tiếng rồi hai câu im lặng, tổng cộng sáu tiếng. Sau khi sửa bộ đọc mic, cả bốn lần chạy liên tiếp đều ghi sáu tiếng bỏ qua trong khi hát và trong kết quả cuối. Luồng trình duyệt tải một MP3, tải lại trang và mở lời đã nhận diện đạt trên cả máy tính lẫn màn hình di động. Bộ kiểm thử này dùng tín hiệu mic tổng hợp và API giả lập. Bộ tích hợp PostgreSQL kiểm riêng gửi trùng đồng thời, duyệt, xuất bản và phát bài từ tài khoản có quyền của bé.
