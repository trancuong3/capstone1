# OCR tiếng Việt và thời gian chờ khi đọc

**Kết luận cho ViRead ngày 16/12/2026.** Trên bộ 63 trang dựng sẵn, nhánh dự phòng Tesseract giảm từ 96 xuống 75 lỗi ký tự. Chỉ riêng ba ảnh có ô vuông thay chữ đã chiếm 50 lỗi ở mỗi bản. Khi tách ba ảnh ấy để kiểm tra độ nhạy của kết quả, 60 ảnh còn lại có 46 lỗi trước và 25 lỗi sau. Toàn bộ phép đo này dùng văn bản tác giả soạn và ảnh tạo bằng máy. Chưa có cơ sở để suy ra độ chính xác trên sách chụp bằng điện thoại hoặc hiệu quả học tập của trẻ.

## Điều quan trọng với một lượt đọc

Một chữ “nghỉ” thành “nghĩ” có thể khiến trẻ bị chấm sai dù đọc đúng sách. Một khung chữ lệch có thể hướng mắt trẻ sang tiếng kế bên. Vì vậy, ViRead cần kiểm tra riêng chữ, dấu, vị trí và nguồn xác nhận. Khi chỉ có Tesseract, mọi từ vẫn phải chờ duyệt. Không dùng việc hai dạng tiếng Việt trùng nhau sau khi bỏ dấu để xác nhận từ đúng. Không lấy điểm tin cậy thô của máy để chấm trẻ.

Đề xuất vận hành là cho trẻ mở trang đã được kiểm tra gần nhất ngay khi sách sẵn sàng. Việc nhận dạng sách mới diễn ra ở bước chuẩn bị nội dung. Khi máy đang bận, cho phép quay lại thư viện và tiếp tục đọc sách đã có. Không sửa câu đang đọc giữa chừng theo một kết quả mới đến. Phần này là quyết định thiết kế, cần kiểm tra riêng trong luồng xuất bản sách.

## Đã thay đổi những gì

- **Giữ dấu thanh mảnh.** Nhánh dự phòng đo độ dày tương đối của nét. Với chữ đậm, giữ ảnh đen trắng. Với chữ mảnh, chỉ tăng độ rõ nhẹ trên ảnh xám rồi để Tesseract tách nền. Chỉ lọc trung vị nếu ảnh có nhiều chấm nhiễu biệt lập và nét đủ dày. Mỗi trang vẫn gọi Tesseract một lần. Ảnh dùng để ước lượng ánh sáng có thể được thu nhỏ, còn khung chữ dùng kích thước gốc. [Tài liệu xử lý ảnh của Tesseract](https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html) giải thích các trường hợp tách nền, nhiễu và độ dày nét ảnh hưởng đến nhận dạng. Các ngưỡng ở đây là lựa chọn thực nghiệm của ViRead.
- **Giữ nhịp câu.** Giữ gạch thoại và dấu câu tách rời trong văn bản có chữ. Dấu câu không nhận chỉ số từ, khung riêng hay điểm đọc. Kiểm tra chuỗi từ từ văn bản khớp với danh sách sẽ được tô.
- **Ghép hai bản đọc nhanh hơn.** Chuẩn hóa mỗi tiếng một lần, lập chỉ mục nhóm tiếng tách hoặc dính và chỉ tìm trong phạm vi vẫn có thể chứa đường ghép tốt nhất. Chuỗi con trùng khớp chỉ giúp ước lượng phạm vi. Thuật toán cũ vẫn quyết định vị trí khi có hòa điểm. Bộ nhớ tạm chỉ sống trong một lần ghép. Có kiểm thử đối chiếu với ma trận đầy đủ, gồm tiếng lặp, lệch dấu, thiếu, thừa và Unicode tổ hợp.
- **Giảm đọc đĩa khi mở mô hình.** Bỏ một lần tính dấu kiểm trùng trên tệp VietOCR gốc 151.815.373 byte. Giữ kiểm tra khi tìm tệp lưu sẵn và ngay trước khi tạo bộ nhận dạng. Thử thay đổi tệp sau khi tìm thấy cho kết quả từ chối nạp. Không chuyển việc nạp mô hình sang lúc mở máy chủ web.
- **Giảm ảnh trung gian.** Dùng lại vùng nhớ riêng của ảnh xám và mặt nạ khi lọc nhiễu. So sánh trước và sau riêng bước tái sử dụng bộ nhớ cho kết quả trùng từng điểm ảnh trên cả 198 ảnh thử. Với một ảnh kiểm tra 2.600 × 2.600 điểm ảnh, phần bộ nhớ tăng thêm ở đỉnh quan sát được giảm từ khoảng 32 xuống 26 MiB. Đây là một lần đo ở bước xử lý ảnh, không đại diện cho toàn bộ bộ nhớ của tiến trình.
- **Sửa cách tạo đề kiểm tra.** Trình tạo ảnh kiểm tra phông có vẽ được toàn bộ chữ tiếng Việt trong câu hay không trước khi sử dụng. Ba ảnh cũ vẫn nguyên vẹn để so sánh lịch sử. Có thể [xem một ảnh có chữ bị mất](../../../backend/tests/fixtures/ocr/childrens_font/vi_childrens_font_01.png) và dựng riêng ba trang này trong bộ nhớ với một phông có đủ chữ.

## Số liệu trước và sau

So sánh với [mã gốc 49dccf4c](https://github.com/trancuong3/capstone1/tree/49dccf4c). Mỗi cặp chạy trên cùng ảnh, cùng thứ tự xáo trộn cố định. Chỉ ghi thời gian gọi bộ nhận dạng sau một trang khởi động, không tính tải mạng, chờ hàng đợi, tải ảnh lên hay vẽ giao diện. Máy dùng Windows, Core i7-10750H, Python 3.12, Tesseract 5.5.3 với tiếng Việt, pytesseract 0.3.13, PaddleOCR 2.7.3, VietOCR 0.3.12. Do môi trường ảo trong thư mục dự án thiếu tệp cấu hình, các phép đo chạy bằng Python 3.12 đã cài trên máy. Không thay đổi phiên bản các thư viện trong dự án.

[Dữ liệu tổng hợp của từng phép đo](ocr-reading-results.json) lưu cả mẫu số, thời gian và số lỗi để có thể đối chiếu các bảng dưới đây.

### Nhánh dự phòng chỉ dùng Tesseract

| Phép đo | Mã gốc | Sau thay đổi |
| --- | ---: | ---: |
| Lỗi ký tự trên 5.752 ký tự, 63 trang | 96 (1,67%) | 75 (1,30%) |
| Lỗi trên 1.319 đơn vị cách nhau bằng khoảng trắng, kể cả dấu rời | 66 (5,00%) | 50 (3,79%) |
| Tiếng đúng, so với 1.314 tiếng | 1.264 | 1.275 |
| Tiếng có dấu hoặc đ đúng trọn vẹn, trên 1.112 tiếng | 1.063 | 1.073 |
| Đúng loại dấu thanh, trên 931 tiếng có thanh khác ngang | 891 | 899 |
| Đúng dấu cấu tạo nguyên âm, trên 568 tiếng | 544 | 545 |
| Đúng cả chữ và vị trí, trên 1.187 khung của 57 trang | 1.129 | 1.143 |
| Thời gian trung vị mỗi trang khi đã khởi động | 328 ms | 309 ms |
| Phân vị 95 mỗi trang khi đã khởi động | 380 ms | 336 ms |

Các chỉ số ký tự và từ bề mặt dựa trên khoảng cách chỉnh sửa sau khi chuẩn hóa Unicode NFC và khoảng trắng. Phép so tiếng bỏ dấu câu ngoài từ, giữ dấu tiếng Việt và so không phân biệt hoa thường. Một khung được tính đúng cả chữ và vị trí khi chữ trùng chính xác theo NFC và phần giao chia cho phần hợp của hai khung đạt ít nhất 0,50. Mỗi khung chỉ được ghép một lần. Không chấm hình học 6 trang bị xoay hoặc uốn mà không có khung chuẩn sau biến đổi.

| Tập thử bổ sung | Trước | Sau |
| --- | ---: | ---: |
| 60 ảnh cũ sau khi tách nhóm phông lỗi, 5.527 ký tự | 46 lỗi | 25 lỗi |
| 60 ảnh trên, tiếng có dấu hoặc đ đúng trên 1.064 | 1.041 | 1.050 |
| 60 ảnh trên, đúng cả chữ và vị trí trên 1.133 | 1.101 | 1.114 |
| 3 ảnh dựng lại bằng Verdana, đúng cả chữ và vị trí trên 54 | 54 | 54 |
| 48 ảnh từ 6 đoạn mới × 8 phông, 3.600 ký tự | 22 lỗi | 11 lỗi |
| 48 ảnh cùng nội dung có thêm nhiễu, 3.600 ký tự | 389 lỗi | 158 lỗi |
| 48 ảnh nhiễu, số trang không đọc được chữ nào | 3 | 0 |
| 48 ảnh nhiễu, đúng cả chữ và vị trí trên 688 | 517 | 564 |
| 36 ảnh mô phỏng góc chụp, bóng đổ và nén JPEG, 2.610 ký tự | 162 lỗi | 109 lỗi |
| 36 ảnh mô phỏng, đúng cả chữ và vị trí trên 552 | 431 | 472 |

Không cộng các nhóm này thành một mẫu độc lập. 60 trang là tập con của 63 trang. Ba trang dựng lại cho thấy ảnh đầu vào quyết định kết quả, chưa thể kết luận về mọi kiểu chữ thiếu nhi. Hai nhóm 48 ảnh dùng lại cùng sáu đoạn. Trang không đọc được vẫn bị tính mất toàn bộ nội dung. Ở nhóm nhiễu, trung vị 298,46 và 298,60 ms gần như nhau. Ở nhóm tám phông ít nhiễu, trung vị tăng nhẹ từ 289 lên 292 ms. Lợi ích ổn định hơn ở số lỗi nhận dạng. Dưới tải khác, lần chạy xác nhận có thể chậm hơn.

**Thử với câu chưa dùng để chỉnh thuật toán.** Sau khi chốt cách xử lý, tạo 6 đoạn mới, mỗi đoạn có 2 phông và 3 mức biến dạng. Dùng cùng phép biến đổi phối cảnh cho bốn góc mỗi khung rồi tính lại hình bao. Đây là 36 ảnh mô phỏng, chưa có ảnh từ camera thật. Số tiếng đúng tăng từ 462 lên 501/552, nhưng trung vị tăng từ 286 lên 294 ms và phân vị 95 từ 316 lên 360 ms. Ở mức chữ nhỏ kèm bóng đổ, vẫn sai 26/184 tiếng. Nên cho người chụp kiểm tra vùng khó đọc hoặc chụp lại trước khi xuất bản.

**Điểm còn yếu.** Phép so dấu cấu tạo nguyên âm giảm một trường hợp trong nhóm chữ nghiêng, một trong nhóm đối chiếu dấu, một trong nhóm mô phỏng nhẹ và hai trong nhóm làm mờ của bộ tám phông. Tổng số tiếng đúng tăng, nhưng vẫn cần kiểm tra riêng các cặp ă/â/a, ô/ơ/o, ư/u. Không tự động sửa theo từ điển vì tên riêng, tiếng luyện phân biệt âm và từ hiếm có thể là chủ ý của bài học.

### Bộ nhận dạng chính và tốc độ ghép

Cả PaddleOCR, VietOCR và Tesseract đều hoạt động ở lần đối chiếu 63 trang. Cả hai bản có 93 lỗi ký tự trên 5.752, đúng 1.274/1.314 tiếng và đúng cả chữ lẫn vị trí ở 1.117/1.187 khung. Các chỉ số chất lượng từng trang trùng nhau. Trung vị quan sát 5,23 và 5,12 giây, phân vị 95 là 8,83 và 6,97 giây. Hai lượt chạy dưới tải khác nhau nên chưa thể khẳng định mức tăng tốc toàn bộ quy trình. Không lấy số 309 ms của Tesseract dự phòng để hứa thời gian quét sách mới.

Kiểm tra riêng bản mới trên ba trang dựng lại bằng Verdana cũng cho kết quả đúng 54/54 tiếng và vị trí với cả ba bộ máy cùng chạy. Số này không được cộng vào kết quả của bộ 63 trang gốc.

| Việc ghép hai phiên bản của đoạn 144 tiếng, trung vị 7 lượt | Trước | Sau |
| --- | ---: | ---: |
| Hai đoạn trùng nhau | 283,54 ms | 0,74 ms |
| Một khác biệt dấu thanh | 273,47 ms | 2,14 ms |
| Thiếu một tiếng trong đoạn có lặp | 271,23 ms | 16,80 ms |
| Văn xuôi có tiếng sửa, thiếu và thừa | 331,84 ms | 16,56 ms |

Bảng này chỉ đo bước ghép và tìm tiếng tách hoặc dính. OCR chính thường ghép từng dòng ngắn hơn. Phần lớn thời gian chờ của nó nằm ở nhận dạng hình ảnh. Một lần đo khởi động trên CPU mất 34,5 giây, trong đó ba lượt tính dấu kiểm mất tổng cộng 1,64 giây. Số này cho thấy lý do cần chuẩn bị mô hình ở tiến trình OCR riêng. Nó không phải thời gian chuẩn của mọi máy.

## Khi chữ đúng nhưng con trỏ chỉ sai tiếng

Trong câu “Bé đi từ từ đến lớp”, nếu một bộ máy bỏ mất tiếng “từ” thứ hai, có hai cách ghép chữ với cùng chi phí. Trước đây, máy có thể chuyển khung của tiếng đầu sang tiếng sau. Hai khung có thể chồng lên nhau. Đo tỷ lệ lỗi ký tự sẽ bỏ sót trường hợp chữ vẫn đúng nhưng hướng dẫn đặt mắt sai.

Sau thay đổi, nếu hai khung trong một cặp phủ nhau dưới một nửa diện tích khung nhỏ hơn, ViRead kiểm tra các tiếng bị bỏ hoặc thêm và cả chuỗi tiếng lặp liền kề. Khi một khung trong cặp phủ hơn một nửa với một tiếng khác cùng chữ cái gốc trong nhóm này, ViRead giữ khung ước lượng trước đó, từ chối lấy kết quả Tesseract làm bằng chứng cho cặp đang xét và vẫn lưu dòng gốc để xem xét. ViRead chỉ dùng phép so chữ cái gốc để từ chối một cặp, tuyệt đối không dùng để xác nhận dấu đúng. Việc này dùng số liệu vị trí đã có, không gọi nhận dạng thêm lần nữa. Ngưỡng một nửa là quy tắc kỹ thuật cần kiểm chứng trên ảnh chụp.

| Kiểm tra riêng bước ghép khung | Trước | Sau |
| --- | ---: | ---: |
| Lần chuyển khung có tâm rơi ra ngoài tiếng cần tô | 18 | 0 |
| Lần chuyển khung có tâm còn bên trong tiếng cần tô | 287 | 287 |
| Tổng lượt nhận khung đo từ Tesseract | 305 | 287 |
| Trang qua kiểm tra hình học nội bộ | 12/15 | 15/15 |

[Kết quả theo từng phông và tình huống](ocr-repeated-words.json) và [chương trình tạo lại phép thử](../../../backend/scripts/ocr_repeated_word_benchmark.py) dùng 4 câu tự soạn trên 3 phông, mỗi phông có một trang đầy đủ và 4 trang chủ động bỏ một tiếng thuộc từng cặp lặp ở một trong hai phía. Nhánh thứ nhất được mô phỏng bằng chữ và khung đã biết khi vẽ, nhánh kia chạy Tesseract tiếng Việt thật. Mô-đun ghép khung cũ lấy từ phiên bản `49dccf4c` qua kiểm tra SHA-256. Cả hai dùng cùng bộ ghép chuỗi đã đối chiếu với mã cũ. Đầu ra Tesseract của hai lượt được kiểm tra trùng từng dòng.

ViRead đã bỏ 21 cặp mâu thuẫn vị trí, gồm 18 cặp từng dẫn tới chuyển khung và 3 cặp chỉ tham gia đối chiếu chữ. Không mất lượt chuyển khung đúng tâm nào trong phép thử. Cả 3 trang đầy đủ giữ nguyên 75 lượt chuyển khung. Tâm nằm trong tiếng là tiêu chí riêng cho việc dịch sang tiếng bên cạnh, dễ đạt hơn yêu cầu chính xác cả chữ và diện tích khung. Kết quả này chưa đo khả năng ước lượng vị trí của bộ nhận dạng chính, tần suất lỗi ngoài thực tế hoặc ảnh hưởng đến việc học. Khi đưa vào thí điểm, cần đếm cả số lần máy từ chối một khung thực ra đúng.

**Vì sao không loại mọi cặp lệch khung?** Chạy lại toàn bộ 63 trang bằng ba bộ nhận dạng thật cho thấy [quy tắc chỉ xét vị trí](ocr-position-review.json) đã từ chối 4 cặp. Số khung đúng cả vị trí và chữ giảm từ 1.117 xuống 1.115 trên 1.187 khung có đáp án. Nhóm ảnh nhiễu mất một khung đúng, nhóm dấu câu mất một khung. Sau khi chỉ xét trường hợp dễ lẫn cùng chữ cái gốc, số khung đúng trở về 1.117. Trên 63 trang này quy tắc cuối không từ chối cặp nào, còn phép thử riêng 15 trang vẫn ngăn được 18 lần chuyển nhầm. [Sáu ca kiểm thử](../../../backend/test_ocr_repeated_word_boxes.py) bao gồm cụm ba tiếng lặp, khác biệt dấu và trường hợp một tiếng duy nhất có khung ước lượng lệch. Nên giữ quy tắc hẹp này khi ghép và tiếp tục quy trình người lớn duyệt nội dung.

**Chi phí chờ khi máy bận.** Trong [lượt kiểm tra lại](ocr-position-review.json), mã băm từng ảnh khớp đủ 63 trang. Tất cả chỉ số chất lượng đã công bố ở bảng gốc đều được tái lập cho hai nhánh. Tesseract dự phòng mất 2,19 giây cho trang khởi động, trung vị 470 ms và phân vị 95 là 1,33 giây trên 63 trang sau. Bộ chính ở bản cuối mất 116,78 giây cho trang khởi động, trung vị 6,84 giây và phân vị 95 là 14,94 giây. Các lượt này cùng lúc có tác vụ khác trên máy, mức tải thay đổi nên không thể quy biến động tốc độ cho một thay đổi mã. Đây là lý do cần đo riêng lần chạy đầu và giữ việc khởi động OCR bên ngoài màn hình trẻ đang đọc. Các số trên không đo thời gian mở trang đã duyệt hoặc thời gian trẻ sẵn sàng chờ.

## Kiểm tra lỗi trên chính trang ảnh

Trong [phòng thử](http://localhost:3000/reading-lab), mở **Kết quả thử** rồi xem ảnh mẫu. [Bảng 63 trang](ocr-example-results.json) lưu đáp án, chữ máy đọc trước và sau cùng mã băm ảnh. [Bộ tạo kết quả](../../../backend/scripts/ocr_lab_examples.py) chạy hai bản Tesseract trên cùng ảnh và đối chiếu tổng với [bảng gốc](ocr-reading-results.json). Có 16 trang giảm lỗi, 45 trang giữ nguyên số lỗi và 2 trang tăng một lỗi. Ảnh chữ nghiêng từng được chép đúng “gốc cây” lại thành “góc cây”. Cả hai chữ đều có nghĩa, nên từ điển cũng không bảo đảm phát hiện được. Trong phòng thử có thể chọn riêng **Phát sinh lỗi** để xem hai trường hợp xấu đi. Giữ quy trình người lớn duyệt trước khi cho điểm.

## Điện thoại có thể xoay ảnh hai lần

Chromium 153 đã đưa ảnh về chiều hiển thị dù phiên bản trước yêu cầu bỏ qua hướng EXIF, rồi ViRead xoay thêm lần nữa. Theo [WHATWG về ImageBitmap](https://html.spec.whatwg.org/multipage/imagebitmap-and-animations.html) và [MDN về createImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap), không thể dựa vào một tùy chọn cũ để luôn lấy được điểm ảnh thô. [Mã chuẩn bị ảnh](../../../frontend/lib/reading/scan-image-preprocess.ts) đọc tối đa 64 KiB đầu, kiểm tra giới hạn cấu trúc EXIF, tách các khối APP1, APP13 và COM tiêu chuẩn trước phần nén khi xác định được ranh giới rồi áp hướng một lần. Khi không đủ thông tin, ViRead để trình duyệt định hướng và vẽ lại. Không coi đây là công cụ xóa mọi siêu dữ liệu của mọi định dạng ảnh.

| Kiểm tra riêng từng khâu | Trước | Sau |
| --- | ---: | ---: |
| Đúng bốn góc trên 24 ảnh hình học, 3 kích cỡ × 8 hướng | 3 | 24 |
| Thời gian chuẩn bị một JPEG thẳng, trung vị 24 cặp | 14,4 ms | 0,9 ms |
| Phân vị 95 của cùng phép đo | 15,5 ms | 1,1 ms |
| Lỗi ký tự của bộ chính, 32 ảnh trên 2.128 ký tự | 1.700 | 8 |
| Tiếng có dấu hoặc đ đúng của bộ chính, trên 448 | 56 | 448 |
| Lỗi ký tự của Tesseract, cùng 32 ảnh | 1.553 | 14 |
| Tiếng có dấu hoặc đ đúng của Tesseract, trên 448 | 54 | 434 |

[Bài thử hình học và thời gian](ocr-scan-input.json) dùng ảnh chữ nhật, ảnh vuông và ảnh phải thu nhỏ. Bộ đo thời gian dùng một JPEG 1.840 × 1.380, 279.311 byte, đổi thứ tự chạy và làm nóng hai lần mỗi phiên bản. Với ảnh này, bản mới không cần giải mã điểm ảnh. Kết quả chỉ đo chuẩn bị trong trình duyệt, chưa gồm tải lên hoặc OCR.

[Bộ chính](ocr-scan-hybrid.json) chạy đúng nhánh PaddleOCR và VietOCR kết hợp ở cả 64 đầu ra. [Bộ dự phòng](ocr-scan-text.json) chạy Tesseract riêng. Trong từng bảng chỉ đổi mã mở ảnh, giữ nguyên mã nhận dạng. Bốn trang do nhóm tự soạn, mỗi trang lặp ở tám hướng. Bốn ảnh vốn đúng chiều giữ nguyên 1 lỗi trên 266 ký tự ở bộ chính và 2 lỗi ở bộ dự phòng. **Trong bộ này có 28/32 ảnh bị xoay hoặc lật có chủ đích.** Mức giảm chung không đại diện cho tỷ lệ lỗi ảnh chụp thực tế. Không cộng lần thử này vào bộ 63 trang.

## Giảm thời gian trước khi quét trang đầu

Sau khi người dùng bật camera quét sách và khi tự quét còn bật, [bộ kiểm tra cục bộ](../../../frontend/lib/reading/scan-page-stability.ts) lấy mẫu phần giữa khung hình ở 192 × 144. Phải có ít nhất năm khung hình mới, ổn định trong tối thiểu 0,84 giây và nhiều hàng tương phản trên nền sáng mới gửi sớm lần đầu. Đây chỉ là dấu hiệu bố cục, không xác nhận nội dung hoặc đọc được chữ. Phép kiểm tra không tạo thêm đường tải ảnh. Lượt chụp đầy đủ vẫn qua dịch vụ nhận dạng trang của ViRead. Nếu không đủ điều kiện, giữ nhịp cũ 3,5 giây. Khi khung hình đầu tới trễ, hệ thống đợi dữ liệu video. Lượt mới nhất phải xong trước khi tính thời gian cho lượt tiếp.

| Một lượt Chromium cho mỗi bố cục, tính từ khi cấp luồng đến yêu cầu đầu tiên | Trang chữ ổn định | Khung trống | Chờ từ khi cho phép trả lời tới yêu cầu kế |
| --- | ---: | ---: | ---: |
| Máy tính mô phỏng | 1.327 ms | 3.548 ms | 3.565 ms |
| Điện thoại mô phỏng | 1.346 ms | 3.562 ms | 3.549 ms |

[Kiểm thử trình duyệt](../../../frontend/test/browser/scan-first-page.pw.ts) phát luồng video từ ảnh chữ tự tạo ở 20 khung mỗi giây, chặn yêu cầu để kiểm tra không gửi chồng, tắt tự quét, thử chụp tay và chuyển ứng dụng. Không sử dụng thiết bị ghi hình thật hoặc micro. [Kiểm thử điều kiện](../../../frontend/tests/reading/scan-page-stability.test.ts) bao gồm khung lặp, chuyển động, thiếu sáng, họa tiết dày, thiếu dữ liệu và hủy khi đang chờ. Các ngưỡng này cần đo lại khi có điện thoại thật. Chế độ nhắc tư thế trong [phòng thử camera](CAMERA.md) là chức năng độc lập, không gửi hình đi nhận trang.

## Phản biện và quyết định

| Góc nhìn | Đề xuất dễ gây sai | Quyết định sau thử nghiệm |
| --- | --- | --- |
| Tốc độ | Chỉ dùng Tesseract vì máy này xử lý nhanh hơn | Giữ đúng vai trò dự phòng. Một bộ nhận dạng không cung cấp kiểm chứng chéo. |
| Tiếng Việt | Lọc nhiễu mạnh trên mọi ảnh hoặc bỏ dấu khi so từ | Chỉ lọc khi có điều kiện. Dấu thanh vẫn tham gia xác nhận chữ và chấm độ chính xác. |
| Hạ tầng | Bật mặc định oneDNN cho bộ dò trên CPU | Chưa bật. Thử xen kẽ trên 8 trang cho trung vị riêng phần phát hiện và nhận dạng PaddleOCR từ 1.186 lên 1.496 ms. Máy hoặc cấu hình khác cần đo lại. |
| Kiểm thử | Loại ba ảnh thiếu ký tự khỏi mọi báo cáo | Giữ kết quả đầy đủ và báo riêng độ nhạy khi tách nhóm, đồng thời cho phép dựng lại đúng chữ. |
| Sư phạm | Phạt trẻ khi kết quả OCR chưa chắc chắn | Giữ duyệt nội dung, tách bất định của máy khỏi điểm đọc và cho phép đọc tiếp trang đã duyệt. |

## Cách đo lại

**Kiểm tra ngày 16/12/2026.** Lượt kiểm thử OCR thường chạy 467 ca, 452 đạt và 15 bỏ qua theo cấu hình. Chạy riêng 14 ca tích hợp bắt buộc với các bộ máy thật trên ảnh tổng hợp đều đạt, không bỏ qua ca nào. Ca ảnh sách chụp thật vẫn thiếu dữ liệu. Cả 115 ca liên quan tới khung chữ, ghép dữ liệu và kiểm duyệt đều đạt. Dịch vụ API nạp thành công. Đối chiếu thêm 440 cặp chuỗi ngẫu nhiên với mã gốc cho kết quả trùng cả vị trí, thao tác và độ tương đồng.

Dùng [chương trình đo](../../../backend/scripts/ocr_reading_benchmark.py) trong thư mục `backend` với các thư viện đã cài và mô hình lưu sẵn. Lệnh cho tám phông sử dụng các phông Windows. Công cụ không gửi ảnh hay văn bản ra ngoài. Phần `first_page_ms` tách trang đầu khỏi thống kê các trang sau. Khi so với mã gốc, giải nén bản gốc vào thư mục tạm, chép đúng hai tệp đo `ocr_reading_benchmark.py` và `ocr_color_benchmark.py` hiện tại vào thư mục `backend/scripts` của bản tạm. Giữ nguyên các tệp dịch vụ của từng phiên bản.

Lượt đo lại trên máy này phát hiện hệ thống không còn tệp VietOCR trong thư mục tạm. Bản gốc được tải lại từ địa chỉ công khai và kiểm tra cả kích thước lẫn SHA-256 theo [khóa mô hình của dự án](../../../ai/vietocr_v2/original_artifact.json). Tệp mô hình nằm ngoài Git. Khi thử không có mạng, đặt `VIREAD_OCR_MODEL_CACHE_DIR` đến thư mục đang giữ bản đã kiểm tra, giữ nguyên tên `vgg_transformer.pth`. Nếu thiếu một bộ nhận dạng, bài đo ba bộ sẽ dừng thay vì ghi kết quả pha trộn.

```powershell
$env:VIREAD_OCR_CPU_THREADS = "2"
$env:OMP_THREAD_LIMIT = "1"
$env:OPENBLAS_NUM_THREADS = "1"
if (Test-Path ../.cache/reading-research/ocr-models/vgg_transformer.pth) {
    $env:VIREAD_OCR_MODEL_CACHE_DIR = (Resolve-Path ../.cache/reading-research/ocr-models).Path
}
python -B scripts/ocr_reading_benchmark.py --engine alignment
python -B scripts/ocr_reading_benchmark.py --engine fallback
python -B scripts/ocr_reading_benchmark.py --engine fallback --redraw-child-font
python -B scripts/ocr_reading_benchmark.py --engine fallback --extra-fonts
python -B scripts/ocr_reading_benchmark.py --engine fallback --extra-fonts --noise
python -B scripts/ocr_reading_benchmark.py --engine fallback --simulate-phone
python -B scripts/ocr_reading_benchmark.py --engine hybrid
python -B scripts/ocr_reading_benchmark.py --engine hybrid --redraw-child-font
python -B -m unittest discover -p "test_ocr_*.py"
$env:VIREAD_REAL_OCR_GATE = "1"
python -B scripts/run_real_ocr_gate.py
```

Để thử riêng đường xử lý ảnh từ trình duyệt, chạy từ thư mục gốc sau khi có Chromium của Playwright, Node 24 và môi trường OCR cục bộ. Thư mục đích là vùng tạm để không ghi đè kết quả gốc.

~~~powershell
New-Item -ItemType Directory -Force .cache/reading-research | Out-Null
node frontend/scripts/benchmark-scan-input.mjs .cache/reading-research/scan-check.json
Set-Location backend
python -B scripts/ocr_scan_orientation.py --engine fallback --output ../.cache/reading-research/text-check.json
python -B scripts/ocr_scan_orientation.py --engine hybrid --output ../.cache/reading-research/hybrid-check.json
python -B scripts/ocr_lab_examples.py --output ../.cache/reading-research/ocr-examples-check.json
python -B scripts/ocr_repeated_word_benchmark.py --output ../.cache/reading-research/repeated-check.json
~~~

Bước kiểm chứng kế tiếp là [bộ ảnh chụp sách đã được phép sử dụng và có người soát đáp án](../../ocr-photo-acceptance-and-worker-plan.md). Tách theo cuốn sách giữa tập hiệu chỉnh và tập đánh giá, phân nhóm ánh sáng, góc chụp, chữ nhỏ và tranh nền. Đo từ lúc bấm chụp tới khi có trang đầu đọc được, gồm cả tải ảnh và đợi hàng. Báo riêng lần khởi động, máy yếu và các trang không nhận ra chữ. Chỉ dùng ảnh trang sách, tránh đưa mặt hoặc tiếng của trẻ vào bộ đo OCR.
