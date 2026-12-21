# Khi một trang sách nhỏ hơn 1 MB vẫn làm màn hình đứng

Khi đang kiểm tra một ảnh mới, ViRead vẫn cần phản hồi để bé có thể quay lại bài đã duyệt. Một trang JPEG nén tốt có thể chỉ nặng vài trăm KB nhưng khi mở ra lại gồm hàng triệu điểm ảnh. Vì vậy ViRead đo riêng khoảng khựng của giao diện và thời gian chuẩn bị tệp. Tốc độ nhận chữ trên máy chủ là phép đo khác.

## Lựa chọn ảnh và đối chứng

Dùng phần sách tiếng Việt của [MDPBench](https://huggingface.co/datasets/Delores-Lin/MDPBench/tree/b17f061400103313fd92094395b82e0bf9fcf386). Có 15 trang gốc, mỗi trang gồm một bản số và ba ảnh chụp. Ảnh có thể bị cong, gấp, rung, bóng đổ hoặc vướng tay. 21 trong 45 ảnh chụp có chỉ dẫn xoay EXIF. Bộ này khác với ảnh nhiễu đốm do ViRead tự dựng. Chỉ lưu mã kiểm tra và [thống kê gộp](ocr-book-photos.json). Không đưa ảnh chụp, văn bản sách hay kết quả chép từng trang vào Git.

- **Đọc khi đang chờ** chỉ mở bài đã duyệt gần nhất nếu còn quyền truy cập. Không hiển thị ảnh hoặc bản chép đang kiểm tra.
- **Chuẩn bị bản gửi đi** kiểm tra phần đầu tệp. JPEG thẳng, gọn và không cần đổi kích thước vẫn bỏ được thông tin riêng tư mà không phải giải mã. Khi cần vẽ lại, ưu tiên xử lý nền nếu tệp từ 1 MiB hoặc phần đầu JPEG, [PNG](https://www.w3.org/TR/png-3/#11IHDR) hay [WebP](https://developers.google.com/speed/webp/docs/riff_container) cho biết ảnh có từ hai triệu điểm ảnh. Kích thước khai báo của PNG và WebP chỉ dùng để chọn luồng xử lý. Bộ giải mã vẫn xác định kích thước thật, máy chủ vẫn kiểm tra toàn bộ trang.
- **Máy cũ hoặc mạng yếu** vẫn có đường xử lý trên trang. Chờ mã chạy nền tối đa 650 ms trước khi quay về cách cũ. Nếu tác vụ đã sẵn sàng nhưng không trả ảnh sau 8 giây, giải phóng nó. Khi hủy quét, bỏ luôn kết quả đến trễ và không tự chuyển sang lần đọc khác.

## Đo giao diện ở cạnh dài 2.048 px

So từng ảnh với [bản trước](https://github.com/trancuong3/capstone1/tree/92abc50fe359f1232eff725b9b7822d62dc551d7). Thứ tự trước và sau đảo theo từng tệp. Trình duyệt Chromium chạy trên Windows, mỗi lượt dùng cùng một tệp. Toàn bộ mã được trả từ bộ nhớ, không có mạng thật hoặc quyền truy cập thiết bị. Đo từ lúc nhận tệp tới khi có ảnh đầu ra. Việc tải tệp tới máy chủ và suy luận OCR nằm ngoài khoảng này.

Với mỗi lượt, ghi khoảng dài nhất giữa hai lần trình duyệt gọi `requestAnimationFrame` trong khi chuẩn bị ảnh, kể cả khung đầu tiên ngay sau khi có kết quả. P50 là trung vị của các khoảng lớn nhất đó, P95 là phân vị 95. Đây là chỉ báo về khả năng vẽ lại, chưa phải phép đo độ trễ của một cú chạm thật. Mốc 50 ms để đếm khung chậm là quy ước cho phép thử này. Không dùng nó làm ngưỡng kiên nhẫn của trẻ.

| Nguồn, số lượt mỗi cách | Khoảng khựng P50 | Khoảng khựng P95 | Số khoảng trên 50 ms | Tổng chuẩn bị P50 | Tổng chuẩn bị P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 45 ảnh chụp, trước | 187,1 ms | 419,1 ms | 45 | 350,8 ms | 586,5 ms |
| 45 ảnh chụp, sau | **18,1 ms** | **18,2 ms** | **0** | 348,7 ms | 635,6 ms |
| 15 bản số, trước | 119,2 ms | 154,5 ms | 14 | 287,2 ms | 358,3 ms |
| 15 bản số, sau | **18,0 ms** | **18,1 ms** | **0** | 295,8 ms | 358,3 ms |

**Đổi lại điều gì?** 60/60 ảnh được xử lý trong tác vụ nền. Trình duyệt có thể vẽ lại thường xuyên hơn trong thời gian đó. Tổng thời gian chuẩn bị ảnh chụp ở trung vị thay đổi khoảng 2 ms, còn phân vị 95 tăng 49,1 ms. Chênh lệch nhỏ ở trung vị thay đổi theo tải của máy. Không được diễn giải mức giảm khoảng khựng thành mức tăng tốc nhận chữ. Chưa đo trên điện thoại của học sinh.

Các tệp đầu ra đều phải trùng mã SHA-256, chiều rộng, chiều cao và hướng xoay. Tổng kích thước của 45 ảnh chụp giảm từ 277.171.709 xuống 19.954.525 byte sau khi chuẩn bị để gửi, như ở bản đối chứng. Thử riêng tùy chọn thu nhỏ ngay khi giải mã cho kết quả trùng byte nhưng không giảm khoảng khựng. Chỉ xét kích thước tệp cũng bỏ sót cả 15 bản số.

## Vì sao giữ cạnh dài 2.048 px?

Dùng Tesseract tiếng Việt ở nhánh dự phòng để so bốn kích thước. Chia theo chỉ số trang gốc, không tách các ảnh của một trang sang hai nhóm. Chọn trên chín trang số lẻ rồi đối chiếu hai mức gần nhau trên sáu trang số chẵn. Một trang mỗi nhóm không có cụm đủ điều kiện đo.

| Nhóm | Cạnh dài | Cụm tìm lại trên bản số | Cụm tìm lại trên ảnh chụp |
| --- | ---: | ---: | ---: |
| Chọn phương án | 1.280 | 671/772 | 793/2.316 |
| Chọn phương án | 1.600 | 704/772 | 884/2.316 |
| Chọn phương án | **2.048** | **713/772** | **893/2.316** |
| Chọn phương án | 2.400 | 701/772 | 883/2.316 |
| Đối chiếu | 1.600 | 579/1.030 | 482/3.090 |
| Đối chiếu | **2.048** | **683/1.030** | **650/3.090** |

Ở 18 ảnh chụp đối chiếu, giữ 2.048 px cần gửi 8.502.499 byte thay vì 5.067.192 byte ở 1.600 px. Đổi lại, tìm thêm 168 cụm, trong đó có thêm 167 cụm chứa ký tự ngoài ASCII. Tỷ lệ tìm lại trên ảnh chụp còn thấp. Không nên nói rằng mọi trang cong hoặc bóng đổ đều đọc được.

**Cách đếm** · Chỉ lấy vùng `text_block` được ghi là tiếng Việt, bỏ khối có ký hiệu công thức theo biểu thức trong [mã đo](../../../backend/scripts/benchmark_ocr_book_photos.py). Chuẩn hóa NFC, chữ thường và giữ nguyên dấu. Lấy các bộ ba tiếng liên tiếp trong từng khối. Đếm giao giữa hai tập có tính số lần xuất hiện. Không được tính một cụm lặp nhiều lần hơn bản gốc. Một cụm có thể được tìm thấy ở chỗ khác của trang.

**Giới hạn** · Các cụm chồng lấn, trang dài có trọng số lớn và các ảnh dùng lại cùng nội dung. Phép đo không phạt chữ chèn, không kiểm tra trọn thứ tự đọc và không phải CER hay điểm MDPBench chính thức. Không dùng tọa độ của bản số để chấm khung tô trên ảnh cong. Hai trang thiếu cụm hợp lệ vẫn được dùng để đo thời gian và kiểm tra ảnh. Không dùng tập này thay cho nghiệm thu trên sách địa phương.

## Kiểm tra bộ lọc đốm

Với tệp đầu vào cạnh dài 2.048 px, so từng điểm ảnh sau khi bật và tắt riêng bộ lọc đốm. **0/45 ảnh chụp và 0/15 bản số bị thay đổi** ở cả hai nhánh. Riêng bước kiểm tra điều kiện lọc ở nhánh chính mất trung vị 7,32 ms trên ảnh chụp. Chỉ có thể kết luận bộ lọc không can thiệp nhầm trên tập này. Mức giảm lỗi ở [thí nghiệm nhiễu đốm](OCR_VA_HIEU_NANG.md#lọc-đốm-trên-chữ-in) thuộc tập dựng riêng.

## Cân sáng ở nhánh dự phòng

**Vấn đề.** Mép bàn, bàn tay hoặc bóng tối có thể lấn át nét in khi máy chọn một ngưỡng sáng tối cho cả ảnh. Trên chín trang chọn phương án, nhóm thử ảnh gốc, chỉnh nghiêng, định dạng trang khác, tăng nét, ước lượng nền và ngưỡng cục bộ. Tăng nét vô điều kiện có nguy cơ làm mất dấu hoặc tạo nét giả. Phương án giữ lại chỉ can thiệp với ảnh lớn, nền không đều, nét tối nhiều hơn nét sáng và chữ phân bố trên ít nhất 8 trong 12 dải ngang. Ước lượng nền ở một phần tư chiều rộng và chiều cao, chừa vùng sáng cho dấu nhạt rồi tăng nét vừa phải. Không dịch ô tô hoặc chạy thêm lượt nhận chữ.

| Ảnh chụp | Được xử lý thêm | Cụm trước | Cụm sau | Tốt hơn / bằng / kém hơn |
| --- | ---: | ---: | ---: | ---: |
| Chọn phương án, 9 trang | 22/27 | 893/2.316 | 1.100/2.316 | 14 / 12 / 1 |
| Đối chiếu, 6 trang | 15/18 | 650/3.090 | 1.051/3.090 | 10 / 8 / 0 |

Trong nhóm đối chiếu, số cụm chứa ký tự ngoài ASCII tìm lại được tăng từ 645 lên 1.044 trên 3.060. Đồng thời số tiếng máy đưa ra tăng từ 4.565 lên 5.416 và trung vị xử lý tăng từ 1,45 lên 1,84 giây. Phép đo này không kiểm tra đủ chữ chèn. Trong mỗi nhóm có ba ảnh từ một trang không có cụm đủ điều kiện, được tính là bằng. Cả 15 bản số đều giữ nguyên cách xử lý. Tất cả tiếng do bộ dự phòng đọc vẫn chờ duyệt.

**Cách tách các lần thử.** Chốt bộ cân sáng ban đầu trên nhóm lẻ trước khi xem nhóm chẵn. Sau khi xem cả hai, phép thử có đáp án trên trang chữ thưa bên dưới cho thấy cần giới hạn theo độ phủ. Điều chỉnh đó không thay đổi lựa chọn hoặc kết quả ở hai nhóm ảnh thật khi chạy lại. Vì đã xem nhóm chẵn trước lần điều chỉnh cuối, nhóm này chỉ là đối chiếu cho lựa chọn ban đầu. Không gọi đây là kiểm định độc lập cho mọi phiên bản.

### Có tìm thêm chữ bằng cách chèn sai không?

Kiểm tra thêm bằng [bộ tạo trang và đo lỗi](../../../backend/scripts/benchmark_ocr_shadows.py) có sẵn toàn bộ chữ và tọa độ từ lúc vẽ. Xem [số đếm từng điều kiện, kể cả phương án bị loại](ocr-shadows.json). Các trang 1.200 × 1.600 px có số, chữ có dấu, nét đậm, ảnh sáng, tối, bóng chuyển dần, nếp gấp và ảnh xoay 4 độ. Ở nhóm chữ dày có thêm mô phỏng cạnh bàn và nhòe quang học cho bốn điều kiện nền không đều. Một lượt nhận bằng Tesseract tiếng Việt ở mỗi phía.

| Tập dựng | Lỗi ký tự | Đúng cả tiếng và khung tô | Trang có chuỗi số đúng | Số ảnh ít lỗi / bằng / nhiều lỗi |
| --- | ---: | ---: | ---: | ---: |
| 48 ảnh chữ thưa, chưa giới hạn độ phủ | 80 → 86 trên 10.884 | 2.401 → 2.397 trên 2.478 | 45 → 44 | 1 / 43 / 4 |
| Cùng 48 ảnh sau giới hạn | 80 → 80 | 2.401 → 2.401 | 45 → 45 | 0 / 48 / 0 |
| 48 ảnh chữ dày từ 8 đoạn khác, kiểm tra sau khi chốt | **291 → 172 trên 18.222** | **3.856 → 3.970 trên 4.134** | **44 → 47** | 18 / 26 / 4 |

Giới hạn độ phủ tránh xử lý cả 48 ảnh thưa. Trong 48 ảnh dày, máy chọn 24 ảnh. Số tiếng có dấu khớp tăng từ 3.228 lên 3.331 trong 3.480 tiếng. Số dấu ngắt cuối câu đúng giảm từ 709 xuống 708 trên 720. Một trang vẫn thừa số. Cần giữ ảnh gốc để người lớn kiểm tra. Trung vị thời gian một lượt tăng từ 761 lên 841 ms. Tổng thời gian thay đổi theo máy và tải nền.

Điểm khung đòi hỏi đúng chữ và tỷ lệ diện tích giao trên hợp ít nhất 0,5. Lỗi ký tự tính cả chèn, xóa và thay. Trên nhóm chữ dày, lấy mẫu lại theo cặp trên tám đoạn văn, mỗi lần giữ sáu ảnh của một đoạn cùng nhau. Với 10.000 lần lấy mẫu, thay đổi tỷ lệ lỗi ký tự là −0,65 điểm phần trăm, khoảng phân vị 95% từ −1,07 đến −0,26. Tỷ lệ khớp chữ và khung tăng 2,76 điểm, khoảng từ 1,18 đến 4,51. Chỉ có tám nội dung độc lập. Khoảng này không mô tả sai số trên ảnh sách thật hoặc trong lớp học.

## Bộ chính trên cùng tập ảnh

Với 2.048 px, PaddleOCR và VietOCR tìm lại **3.099/5.406 cụm trên 45 ảnh chụp** và **1.670/1.802 trên 15 bản số**. Cả 60 ảnh đều có kết quả từ VietOCR. Không trang nào dừng ở giới hạn cứng, 20 trang chạm giới hạn mềm nên có thể thiếu bước đối chiếu bổ sung. Mốc này đo trước tối ưu bộ giải mã, khi trên máy còn có các phép thử khác. Trung vị 41,01 giây trên ảnh chụp phản ánh chi phí của một lần chạy này. Không dùng nó để hứa thời gian đợi cho gia đình. Luồng đọc có thể bắt đầu bằng ảnh tại máy khi dịch vụ đang làm việc.

## Chạy lại

Từ gốc dự án, dùng Node 24, Chromium của Playwright và Python có các thư viện OCR đã ghim. Xem phần cài đặt của [bộ đo OCR](OCR_VA_HIEU_NANG.md) để chuẩn bị mô hình tại máy. Cần sẵn mã nguồn bản đối chứng trong lịch sử Git. Chỉ lệnh đầu tải dữ liệu. Kiểm tra giấy phép của tập dữ liệu trước khi sử dụng.

~~~powershell
hf download Delores-Lin/MDPBench --repo-type dataset --revision b17f061400103313fd92094395b82e0bf9fcf386 --include 'MDPBench_public.json' 'MDPBench_img_public/vi_book_*' 'MDPBench_img_public/vi_textbook_*' --local-dir .cache/reading-research/mdp27
node frontend/scripts/benchmark-reading-pages.mjs --compare 2048
foreach ($edge in 1280,1600,2048,2400) {
  node frontend/scripts/benchmark-reading-pages.mjs $edge
  python -B backend/scripts/benchmark_ocr_book_photos.py --mode fallback --edge $edge --split odd
}
foreach ($edge in 1600,2048) {
  python -B backend/scripts/benchmark_ocr_book_photos.py --mode fallback --edge $edge --split even
}
python -B backend/scripts/benchmark_ocr_book_photos.py --mode pixels --edge 2048
foreach ($split in 'odd','even') {
  python -B backend/scripts/benchmark_ocr_book_photos.py --mode lighting --edge 2048 --split $split
}
python -B backend/scripts/benchmark_ocr_shadows.py --layout sparse
python -B backend/scripts/benchmark_ocr_shadows.py --layout dense
$env:VIREAD_OCR_CACHED_DECODER='0'
python -B backend/scripts/benchmark_ocr_book_photos.py --mode hybrid --edge 2048
Remove-Item Env:VIREAD_OCR_CACHED_DECODER
~~~

Chế độ `fallback` tắt riêng bước cân sáng mới để tái lập lựa chọn kích thước cũ. `lighting` chạy cả hai nhánh trên cùng ảnh, đảo thứ tự theo lượt. `pixels` chỉ kiểm tra việc sửa đốm. `hybrid` đo bộ chính. Ở lượt đo đầu, ảnh được tạo bằng bộ chuẩn bị cũ. Phép đo so từng byte ở trên xác nhận 60 tệp không thay đổi khi chuyển sang tác vụ nền.

[Mã chuẩn bị trang](../../../frontend/scripts/benchmark-reading-pages.mjs) từ chối bộ ảnh khác dấu kiểm. Mã Python kiểm tra thêm tệp nhãn và từng ảnh đã chuẩn bị, chặn kết nối mạng khi chạy và ghi nhận nếu bộ chính bị ngắt vì hết thời gian. Tốc độ phụ thuộc máy, tải đồng thời, phiên bản trình duyệt và bộ đệm. Cần chạy cả hai phía trên cùng máy khi so sánh.
