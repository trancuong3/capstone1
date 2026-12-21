# Thử nhận dạng lời karaoke tiếng Việt trong trình duyệt

Ngày thử 21/12/2026 tại nhánh `feat/reading-play-learn`. Mục tiêu là kiểm tra xem quản trị viên có thể chọn một MP3 rồi nghe, sửa và duyệt bản nháp mà không cần chuẩn bị tệp lời riêng hay không.

## Kết quả chính

Trên nhóm kiểm tra cuối gồm 12 đoạn từ 12 bài khác nhóm phát triển, bộ nhận dạng trên máy tạo được 12 bản nháp có lời. So với 375 tiếng tham chiếu, cần 123 thao tác sửa. Chỉ 197 tiếng vừa khớp chữ vừa lệch mốc đầu không quá 250 ms. Quản trị viên vẫn cần nghe cả bài. Không dùng kết quả này để khẳng định độ chính xác cho toàn bộ kho nhạc hoặc giọng trẻ.

| Nhóm | Tạo được lời | Số tiếng tham chiếu | Thao tác sửa trước → sau | Tiếng bị bỏ sót trước → sau | Đúng chữ và lệch đầu ≤250 ms trước → sau |
| --- | ---: | ---: | ---: | ---: | ---: |
| Thăm dò | 5/6 | 101 | 19 sau sửa | 4 sau sửa | 61 sau sửa |
| Phát triển | 12/12 | 311 | 114 → 93 | 67 → 32 | 121 → 131 |
| Kiểm tra cuối | 12/12 | 375 | 139 → 123 | 75 → 51 | 191 → 197 |

Đã thử 30 đoạn thuộc 29 bài, không phải 30 bài hoàn chỉnh. [Bảng số liệu từng đoạn](browser-lyrics-samples-20261221.csv) chỉ có mã, độ dài và số đếm. Các dòng `pilot` là nhóm thăm dò, `tune` là nhóm phát triển và `check` là nhóm kiểm tra cuối. `old_` và `new_` là trước và sau sửa cách xử lý ranh giới. Cột trống là chưa đo. `lines_wrong` đếm câu chứa tiếng bị thay hoặc chèn, không gán những tiếng bị bỏ hẳn cho câu khác.

Trên nhóm cuối, tỉ lệ thao tác sửa giảm từ 37,1% xuống 32,8%. Mức giảm tập trung ở hai đoạn, lần lượt bớt 7 và 9 thao tác. Mười đoạn còn lại có số thao tác không đổi. Cả 12 đoạn đều còn ít nhất một tiếng khác tham chiếu. Tỉ lệ thao tác sửa từng đoạn dao động từ 6,5% đến 64,5%. Việc giữ được nhiều lời hơn cũng làm số thay thế tăng từ 58 lên 65 và số chèn tăng từ 6 lên 7. Với riêng những tiếng khớp, trung vị lệch đầu tăng từ 109 lên 110 ms và phân vị 95 từ 590 lên 630 ms. Ở nhóm phát triển phân vị 95 tăng từ 1.800 lên 2.140 ms. Không kết luận độ chính xác thời gian đã cải thiện trên mọi bài. Mốc tham chiếu được lấy từ bộ dữ liệu và chưa có người thẩm định độc lập.

## Thay đổi được đo

- Gặp một tiếng cuối vướng vào khoảng im lặng mà bộ giải mã thêm sau đoạn, ViRead loại tiếng bị cắt và giữ những tiếng hoàn chỉnh nếu chúng vượt bộ lọc. Khi đối chiếu lời có sẵn, vẫn phải khớp toàn văn. Tôn trọng cả dấu cách đứng riêng do mô hình phát ra.
- Khi cắt một bản thu liên tục thành hai đoạn mà chỉ một phía thiếu chắc chắn, hệ thống có thể nghe lại cả hai phía cùng lúc, tối đa 20 giây. Chỉ chấp nhận phần yếu nếu lần sau đủ tin cậy và lặp lại toàn bộ các tiếng đúng thứ tự, lệch mốc đầu mỗi tiếng không quá 250 ms. Những câu này được đánh dấu để nghe lại. Đây là hai lượt giải mã cùng mô hình, không phải hai đánh giá độc lập.
- Quản trị viên có thể chạm câu đang phát để sửa và nghe lại. Nút nghe nhanh chuyển lần lượt qua các câu cần kiểm tra. Gợi ý không tạo quyền xuất bản.

## Mẫu và phương pháp

- Sáu đoạn thăm dò lấy từ [bộ dữ liệu tiếng hát tiếng Việt trên Hugging Face](https://huggingface.co/datasets/sunbv56/song_dataset_training_20s_cleaned), phần `train`, tại các vị trí 0, 12, 26, 42, 58 và 76. Hai đoạn đầu cùng một bài. Không phát hành lại âm thanh hoặc lời của bộ mẫu. Không đưa những đoạn này vào thư viện của trẻ.
- Hai nhóm tiếp theo được lấy cùng cách, theo vị trí hàng chọn không hoàn lại bằng Python 3.12 với `random.Random(seed).sample(range(100, 50000), 12)`. Dùng hạt giống `20261221` cho nhóm phát triển và `20261222` cho nhóm kiểm tra cuối. Mỗi nhóm có 12 mã bài riêng, không trùng với nhóm khác. Các đoạn thuộc cùng kho dữ liệu và đều ngắn hơn 20 giây. Giữ nguyên các ca khó. Đây không phải mẫu đại diện cho mọi thể loại hay tất cả bài thiếu nhi.
- So sánh mã `27cca348` trước sửa ghép tiếng với `06c5e26c` sau sửa trên nhóm cuối. Nhóm phát triển ban đầu cũng dùng quy tắc cắt của phiên bản đó và có thêm gợi ý nghe câu. Khóa thay đổi xử lý âm thanh trước khi đo nhóm cuối. Cả hai lần dùng cùng tệp đã chuyển đổi, mô hình và trình duyệt. Các nhãn không được dùng khi nhận dạng.
- Chuyển đoạn âm thanh sang MP3 mono 16 kHz, 96 kbit/s, loại siêu dữ liệu. Cho [bộ nhận dạng trong trình duyệt](../../frontend/lib/karaoke/local-lyrics.ts) cùng [worker tiếng Việt](../../frontend/public/workers/sherpa-stt-worker.js) chạy trong Chromium. Không chuyển lời tham chiếu cho bộ nhận dạng. Mô hình và giấy phép được ghi trong [thông báo thư viện](../../frontend/public/wasm/sherpa/NOTICE.txt).
- Chỉ sau nhận dạng mới so sánh với lời tham chiếu. Chuẩn hóa Unicode NFC, chuyển chữ thường và bỏ dấu câu, giữ dấu tiếng Việt. Tách theo từng tiếng, dùng khoảng cách chỉnh sửa Levenshtein. Khi có nhiều cách căn chuỗi cùng chi phí, ưu tiên khớp hoặc thay thế, sau đó xóa, cuối cùng chèn khi đi ngược bảng. Chỉ so sánh mốc đầu ở những tiếng khớp sau căn chuỗi và quy mốc của nhãn về đầu đoạn. Tỉ lệ thao tác sửa bằng tổng số lần thay, xóa và chèn chia cho tổng số tiếng tham chiếu, không phải trung bình cộng các tỉ lệ từng đoạn. Mốc của bộ dữ liệu chưa được nhóm kiểm chứng thủ công.
- Với riêng nhóm thăm dò, chạy tiếp sáu MP3 qua trang quản trị Next.js, tuyến FastAPI và nơi lưu thử trong bộ nhớ. Tắt dịch vụ nhận dạng bên ngoài và worker máy chủ để chỉ đo phần nhận dạng trên máy. Kiểm tra lưu nháp, khôi phục sau tải lại khi có lời, thư viện của tài khoản thử vẫn trống và không gửi lệnh xuất bản.

## Chi tiết sáu đoạn thăm dò

Trong năm đoạn trả lời, cần 16 thao tác trên 98 tiếng tham chiếu, gồm 14 thay, một chèn và một xóa. Đoạn 3,51 giây không vượt bộ lọc được tính thêm ba tiếng bỏ sót vào bảng tổng hợp.

| Mã đoạn | Giây | Câu nhận được | Số thao tác sửa / tiếng tham chiếu | Trung vị sai lệch mốc đầu của tiếng khớp |
| --- | ---: | ---: | ---: | ---: |
| `ZZ8CC7AZ_001` | 17,05 | 5 | 2 / 16 | 450 ms |
| `ZZ8CC7AZ_013` | 16,08 | 4 | 3 / 15 | 440 ms |
| `Z6ABDWB9_011` | 16,75 | 4 | 3 / 21 | 125 ms |
| `ZW7UDD9E_002` | 15,99 | 5 | 5 / 28 | 111 ms |
| `Z77III00_006` | 3,51 | 0 | Không tạo lời, tham chiếu có 3 tiếng | — |
| `ZW6CFZ8D_002` | 18,95 | 5 | 3 / 18 | 110 ms |

Trong 83 tiếng khớp, trung vị độ lệch tuyệt đối của mốc đầu là 131 ms. Phân vị thứ 90 là 550 ms theo phần tử thứ 75 sau khi sắp xếp tăng dần. Đây là số đo để rà soát chữ chạy theo nhạc. Các mốc ước tính được gắn `timing_basis: "estimated"` và không dùng để chấm nhịp của trẻ.

## Câu cần nghe lại

Trong nhóm thăm dò, mỗi câu có ít nhất một mảnh từ được mô hình trả về với log xác suất dưới −1,5 được đưa vào danh sách nghe lại. Đây là gợi ý thử nghiệm, không phải xác suất đúng đã hiệu chuẩn. Ngưỡng được chọn sau khi xem chính các đoạn trên. Trong lần thử này có 7 tiếng được gợi ý, trong đó 4 tiếng không khớp tham chiếu. Nhiều lỗi không được phát hiện, kể cả tiếng bị bỏ sót. Trong nhóm kiểm tra cuối, 20 trong 70 câu được gợi ý. Chỉ 13 trong 40 câu có tiếng bị thay hoặc chèn nằm trong danh sách gợi ý. Bộ lọc này có thể bỏ sót nhiều lỗi và không đánh giá được độ đầy đủ của bài hát.

Với `Z6ABDWB9_011`, sau khi tải lại đúng bản nháp, nút nghe nhanh chuyển lần lượt qua câu 1, 2 và 4. [Bộ nhớ của thẻ trình duyệt](../../frontend/lib/karaoke/local-review.ts) chỉ giữ mã bài, mã bản nháp, số phiên bản và mã câu của lượt gần nhất. Khi không đọc được bộ nhớ này, bản nháp đã lưu và việc nghe duyệt vẫn dùng được. Gợi ý không thay thế kiểm tra quyền, nội dung và lời.

## Kiểm tra bổ sung

| Đầu vào | Kết quả quan sát |
| --- | --- |
| Giọng đọc tổng hợp của dự án ghép một đoạn [piano của Alexander Blu](https://orangefreesounds.com/twinkle-twinkle-little-star-song/) cắt ngắn và giảm âm lượng, khoảng 13 giây, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) cho phần nhạc | 6 câu, 34 tiếng. Hai đoạn bắt đầu ở 1,15 và 7,40 giây, mốc ước tính tương ứng 1,22 và 7,48 giây. Thử sửa một câu, nghe lại, xác nhận trong môi trường thử, phát bằng hồ sơ lớp 2 và chạm cụm từ để nghe ở 0,85×. |
| Lặp mẫu tổng hợp đến 298,318 giây | 138 câu, 782 tiếng. Một lần tải lên và một lần lưu lời. Mở lại đúng bản nháp. Đây là kiểm tra thời lượng và lưu dữ liệu. |
| MP3 có LRC nhúng | Giữ đủ bốn mốc câu, không chạy nhận dạng trên thiết bị. |
| Mẫu nhạc không lời | Không tự điền lời. Chọn bản thu khác tạo lượt nhập mới và giữ nguyên bản nháp trước. |
| [Bản hợp xướng công khai](https://commons.wikimedia.org/wiki/File:TienQuanCa_PAVN_records.ogg) khoảng 91,48 giây | Không đủ bằng chứng để tạo lời. |

## Phạm vi nghiệm thu

Kiểm thử tự động nằm trong [xử lý âm thanh](../../frontend/test/karaoke-local-lyrics.test.ts), [màn hình quản trị](../../frontend/test/karaoke-simple-admin.test.tsx) và [luồng trình duyệt](../../frontend/test/browser/karaoke-admin.pw.ts). Các phép đo trên âm thanh công khai là thử nghiệm cục bộ riêng. Bản nghe theo có thể giữ giọng ca sĩ. Tách nhạc đệm cần nguồn phù hợp hoặc dịch vụ xử lý đã cấu hình. Chưa kiểm chứng trên hệ thống đang vận hành, với trẻ thật hay trên thiết bị thu của gia đình.
