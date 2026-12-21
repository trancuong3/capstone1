# OCR tiếng Việt và thời gian chờ khi đọc

**Kết luận cho ViRead ngày 16/12/2026.** Trên bộ 63 trang dựng sẵn, nhánh dự phòng Tesseract giảm từ 96 xuống 75 lỗi ký tự. Chỉ riêng ba ảnh có ô vuông thay chữ đã chiếm 50 lỗi ở mỗi bản. Khi tách ba ảnh ấy để kiểm tra độ nhạy của kết quả, 60 ảnh còn lại có 46 lỗi trước và 25 lỗi sau. Toàn bộ phép đo này dùng văn bản tác giả soạn và ảnh tạo bằng máy. Chưa có cơ sở để suy ra độ chính xác trên sách chụp bằng điện thoại hoặc hiệu quả học tập của trẻ.

## Điều quan trọng với một lượt đọc

Xem [thử nghiệm lọc đốm](#lọc-đốm-trên-chữ-in) và [kịch bản trình diễn](THI_NGHIEM_DOC_TIEP.md) để phân biệt các kết quả mới với số liệu lịch sử bên dưới.

Một chữ “nghỉ” thành “nghĩ” có thể khiến trẻ bị chấm sai dù đọc đúng sách. Một khung chữ lệch có thể hướng mắt trẻ sang tiếng kế bên. Vì vậy, ViRead cần kiểm tra riêng chữ, dấu, vị trí và nguồn xác nhận. Khi chỉ có Tesseract, mọi từ vẫn phải chờ duyệt. Không dùng việc hai dạng tiếng Việt trùng nhau sau khi bỏ dấu để xác nhận từ đúng. Không lấy điểm tin cậy thô của máy để chấm trẻ.

Đề xuất vận hành là cho trẻ mở trang đã được kiểm tra gần nhất ngay khi sách sẵn sàng. Việc nhận dạng sách mới diễn ra ở bước chuẩn bị nội dung. Khi máy đang bận, cho phép quay lại thư viện và tiếp tục đọc sách đã có. Không sửa câu đang đọc giữa chừng theo một kết quả mới đến. Phần này là quyết định thiết kế, cần kiểm tra riêng trong luồng xuất bản sách.

## Mở chữ đã duyệt

Khi trẻ chọn đọc thử, máy chủ kiểm tra quyền, lấy đúng phiên bản của trang và sắp các tiếng theo thứ tự đọc trong một truy vấn. Trước đây dịch vụ cần bốn lượt đọc. Trang chỉ lấy thông tin ngắt đoạn và thụt dòng từ hồ sơ OCR. Không cần tải lịch sử xét duyệt, tạo liên kết ảnh hoặc chuẩn bị âm thanh. Nếu một trang đã bị thay thế, máy chủ yêu cầu lấy lại danh sách trang. Không tự đổi sang trang khác.

| Độ dài | PostgreSQL cục bộ, trước → sau | Giả lập thêm 40 ms mỗi truy vấn, trước → sau |
| --- | ---: | ---: |
| 8 tiếng | 16,6 → 9,8 ms | 198,0 → 55,3 ms |
| 96 tiếng | 23,9 → 11,3 ms | 194,6 → 55,4 ms |
| 384 tiếng | 31,4 → 16,3 ms | 201,3 → 61,9 ms |

[Số đo từng lượt](text-preview-comparison.json) ghi trung vị 12 lượt sau một lượt làm nóng cho từng điều kiện. So với [bản 19b124e9](https://github.com/trancuong3/capstone1/tree/19b124e9), cả 6 cặp phản hồi JSON đều trùng mã băm sau khi bỏ giờ tạo. Hai lần chạy tách biệt trên cùng máy. Thời gian gồm xử lý của dịch vụ và tạo JSON, chưa gồm xác thực HTTP, tải qua mạng hoặc hiển thị. Độ trễ thêm là thời gian yêu cầu bộ lập lịch tạm dừng trước mỗi truy vấn. Với 12 lượt, phân vị 95 theo thứ hạng gần nhất chính là lượt lâu nhất.

Sau khi thêm lối chạm bìa, phép đo lại trên yêu cầu đã biết phiên bản vẫn cho cùng sáu mã băm với một truy vấn mỗi lượt. Trung vị của trang 96 tiếng là 12,8 ms tại máy và 52,4 ms khi giả lập độ trễ. Xem trường `after_recheck` để đối chiếu độ dao động giữa các lượt.

Để đo lại, dùng PostgreSQL 17 thử nghiệm trên máy, đặt `APP_ENVIRONMENT=test` và `PARENT_PRIVATE_BOOK_TEST_ADMIN_URL` trỏ vào cơ sở dữ liệu quản trị thử nghiệm tại `127.0.0.1`. Từ thư mục `backend`, chạy `python -m scripts.benchmark_text_preview`. [Chương trình đo](../../../backend/scripts/benchmark_text_preview.py) tạo và dọn một cơ sở dữ liệu riêng, chèn các tiếng theo thứ tự ngược và thêm lịch sử OCR giả lập. Khi đối chiếu bản cũ, dùng cùng chương trình trên cả hai bản. [Kiểm tra quyền](../../../backend/test_parent_private_book_access.py) bao gồm hai gia đình, khách chưa đăng nhập, quản trị viên, trang sai sách, phiên bản sai, sách thư viện và sách ngừng phát hành.

Lối mở từ bìa dùng `GET /reading/books/{book_id}/quiet-start`. Phản hồi gồm chữ trang đầu và danh sách mã trang, số trang, mã phiên bản. [Cửa sổ PostgreSQL](https://www.postgresql.org/docs/17/functions-window.html) lấy đủ danh sách theo số trang dù chỉ trả về một trang chữ. Các lần lật tiếp theo vẫn đối chiếu đúng cặp mã trang và phiên bản. Với [các tiếng cần tô](../../../backend/app/repositories/reading_content_repository.py), thứ tự được đặt ngay trong [hàm tổng hợp](https://www.postgresql.org/docs/17/functions-aggregate.html) để không phụ thuộc thứ tự ghi dữ liệu. Bảng trên đo yêu cầu lấy một trang đã biết mã, không đo cả hành trình từ bìa.

**Sách dài thì sao?** Để đo riêng lối từ bìa, lệnh `python -m scripts.benchmark_text_preview --cover` tạo sách thử có 96 tiếng mỗi trang. Mỗi trang có phiên bản, khung từ và hồ sơ duyệt giả lập riêng. Chạy trên PostgreSQL 17 cục bộ cùng lúc với kiểm tra giao diện và phát lại âm thanh. Mỗi cỡ sách có một lượt làm nóng và 12 lượt đo dịch vụ đến khi tạo xong JSON, bỏ trường giờ tạo. Không cộng trễ giả lập.

| Độ dài sách | Truy vấn | Trang có chữ trả về | Dung lượng JSON | Trung vị |
| --- | ---: | ---: | ---: | ---: |
| 1 trang | 1 | 1 | 14.498 byte | 14,6 ms |
| 24 trang | 1 | 1 | 17.664 byte | 19,6 ms |
| 120 trang | 1 | 1 | 30.933 byte | 31,6 ms |

Sách dài vẫn mất thêm thời gian kiểm tra trạng thái từng trang và truyền danh sách phiên bản. [Dữ liệu từng lượt](text-preview-comparison.json) nằm trong mục `cover`. Phép đo này chưa tính thời gian chờ trình duyệt. Xem thêm [so sánh từ lúc chạm đến khi hiện chữ](HANH_VI_VA_SU_PHAM.md#2-những-chỗ-nên-sửa-trong-hành-trình-thực-tế).

## Rút ngắn bước đối chiếu OCR

Trên máy Windows dùng Intel Core i7-10750H và RAM 16 GB, ViRead cho Tesseract đọc ảnh trong lúc VietOCR đọc các dòng theo lô. Bước ghép các cách đọc và cập nhật khung từ vẫn chạy theo thứ tự cũ. [Kết quả hai lượt](ocr-overlap-comparison.json) gồm 63 ảnh tổng hợp, mỗi ảnh chạy cả hai cách rồi đảo thứ tự ở lượt thứ hai. Lấy trung bình hai lần của từng cách trên mỗi ảnh trước khi tổng hợp. Loại riêng hai lượt khởi động 35,48 và 35,56 giây.

| Chỉ số sau khi nạp mô hình | Tuần tự | Song song có giới hạn |
| --- | ---: | ---: |
| Trung vị thời gian mỗi trang | 4.560 ms | 4.085 ms |
| Phân vị 95 theo thứ hạng gần nhất | 5.900 ms | 5.546 ms |
| Tổng thời gian 63 trang, bình quân hai lượt | 286,14 giây | 263,74 giây |
| Lỗi ký tự trên 5.752 ký tự | 93 | 93 |

Tổng thời gian giảm **7,83%**. Có 61/63 trang nhanh hơn sau khi lấy trung bình. Trung vị phần thời gian tiết kiệm của từng trang là 333 ms. Trong cả 126 cặp, mã băm của chữ, danh sách từ kèm khung và bằng chứng theo dòng trùng nhau giữa hai cách chạy. Phép so sánh này kiểm tra riêng thay đổi về lịch xử lý, trước khi thêm gợi ý kiểm tra dấu ngoặc kép. Không bỏ qua bộ nhận dạng nào. Số liệu chưa bao gồm thời gian tải ảnh, chờ hàng hoặc duyệt sách. Trẻ mở sách đã duyệt sẽ không phải chạy lại ba bộ nhận dạng.

[Mã xử lý](../../../backend/app/services/ocr_engine.py) chỉ bật mặc định trên Windows có từ bốn CPU logic. Mỗi tiến trình chỉ đọc trước một ảnh, với mảng ảnh tối đa 12.000.000 byte. Khi đang bận, ảnh quá lớn, không chạy theo lô hoặc thiếu ngân sách thời gian, hệ thống giữ đường xử lý tuần tự và giới hạn thời gian có sẵn. Có thể tắt bằng `VIREAD_OCR_OVERLAP_TESSERACT=0`. Chỉ bật thử bằng `1` trên máy chủ khác sau khi kiểm tra CPU và bộ nhớ. Chưa đo mức tăng tốc trên máy chủ Linux.

Để lặp lại phép đo, chạy [chương trình so sánh](../../../backend/scripts/benchmark_ocr_overlap.py) trong `backend` với thư viện và mô hình có sẵn như phần cuối tài liệu. Cấu hình dưới đây tương ứng với máy xử lý OCR đã thử. Tệp kết quả chỉ có thời gian, số lỗi, mã băm ảnh dựng và các cờ đối chiếu.

```powershell
Remove-Item -LiteralPath Env:OMP_THREAD_LIMIT -ErrorAction SilentlyContinue
$env:VIREAD_OCR_CPU_THREADS = "2"
$env:OMP_NUM_THREADS = "1"
$env:OPENBLAS_NUM_THREADS = "1"
$env:MKL_NUM_THREADS = "2"
$env:FLAGS_omp_num_threads = "2"
$env:NUMEXPR_NUM_THREADS = "2"
$env:VECLIB_MAXIMUM_THREADS = "2"
$env:BLIS_NUM_THREADS = "2"
python -B scripts/benchmark_ocr_overlap.py --output ../.cache/pairs.json
python -B scripts/benchmark_ocr_overlap.py --reverse --output ../.cache/reverse.json
python -B scripts/benchmark_ocr_overlap.py --combine ../.cache/pairs.json ../.cache/reverse.json --output ../.cache/comparison.json
```

## Khi máy đọc ngoặc kép thành số

[Xem hai vùng ảnh cạnh kết quả OCR](trinh-bay/Co-that-la-37.html). Bản minh họa dùng được ngoại tuyến và có nút ẩn khung để khán giả tự tìm số.

Trong hai ảnh lời thoại của bộ 63 trang, máy tách dấu đóng ngoặc kép ra thành một dòng mang số **37**. Một bộ đọc ra 77, bộ khác đọc ra 37, còn Tesseract đo được dấu đóng nằm trong vùng chữ ở dòng bên cạnh. Nếu xóa mọi số 37, ViRead sẽ làm sai cả câu “Có 37 hạt đậu.”.

[Quy tắc mới](../../../backend/app/services/ocr_punctuation.py) chỉ thêm gợi ý đối chiếu cho người duyệt khi một cụm số đứng riêng, chưa được xác nhận, trùng vị trí với góc có dấu ngoặc kép của từ đã đo ở dòng sát bên. Số được một bộ độc lập xác nhận thì không nhận gợi ý này. ViRead giữ nguyên chữ, vị trí, kết quả từng bộ và trạng thái duyệt. Khi có bản đã được người duyệt xác minh, bản ấy vẫn là căn cứ để mở đọc.

| Bộ đối chứng | Số gốc còn theo đúng thứ tự | Cụm số thêm | Cảnh báo | Trang có dãy số khớp hoàn toàn |
| --- | ---: | ---: | ---: | ---: |
| 12 trang dùng để phân tích và chỉnh điều kiện | 18/18 | 5 | 5 | 9/12 |
| 18 trang câu và cỡ chữ mới | 39/39 | 4 | 3 | 14/18 |

[Báo cáo theo từng bố cục](ocr-number-controls.json) có cả số trang, chữ số đứng trước hoặc sau lời thoại, câu có giờ, số đếm và câu không có ngoặc kép. Trên 30 trang, không có tâm khung cảnh báo nào nằm trong khung từ chứa số gốc. Một trường hợp ở nhóm số đứng ngay sau lời thoại (`new_end`) còn lọt. Cách kiểm tra bằng tâm khung chưa thay thế việc người duyệt đối chiếu từng ảnh. Chưa có bằng chứng giảm lỗi chữ đầu ra hoặc giảm thời gian duyệt sách thật. Dùng `python -B scripts/ocr_reading_benchmark.py --engine hybrid --number-controls` với cấu hình luồng ở trên để đo lại. [Kiểm thử điều kiện](../../../backend/test_ocr_quote_fragments.py) kiểm tra thêm số trang, khung lệch, phần chữ đã được xác minh và phiếu xác nhận từ bộ đọc độc lập.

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

## Lọc đốm trên chữ in

Gặp ảnh có đốm trắng đen li ti, xóa mọi điểm nhỏ có thể làm mất dấu nặng, chấm trên chữ i, nét chữ và dấu câu. ViRead thử cách chỉ thay điểm cực trị cô lập hoặc dính thành cặp, giữ đầu nét nối với phần mực còn lại. Tham khảo [Chan và cộng sự](https://pubmed.ncbi.nlm.nih.gov/16238054/), [Wang và Zhang](https://research.polyu.edu.hk/en/publications/progressive-switching-median-filter-for-the-removal-of-impulse-no/) và [hướng dẫn cải thiện đầu vào của Tesseract](https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html). Các ngưỡng dưới đây do nhóm tự đặt để thử nghiệm.

### Vị trí đặt bộ lọc

- Giới hạn cạnh ngắn từ 96 điểm ảnh và diện tích tối đa 2.048² điểm ảnh. Cần từ 1 đến 30 điểm đen bất thường trên 1.000 điểm ảnh và phân bố đủ rộng ở ít nhất 12 trong 16 ô. Ảnh không đạt ngưỡng được trả nguyên vẹn. Xử lý theo dải có lề hai hàng, luôn đọc từ bản gốc để đầu nét qua ranh giới không bị cắt.
- PaddleOCR vẫn tìm dòng và phân xử vùng chữ trên ảnh gốc. Bản thử lọc từ trước khi tìm dòng từng sinh thêm “1” hoặc “-1” trên hai ảnh trong bộ chọn thuật toán. Bản đã chọn chỉ cấp ảnh cùng kích thước đã sửa cho bước đọc dòng và đối chiếu trang. Không tăng số lượt chạy mô hình hoặc tự sửa từ theo từ điển.
- Tesseract dự phòng vẫn giữ các nhánh xử lý nét đậm. Chỉ thử lọc điểm khi nét mảnh, sau chuẩn hóa nền. Toàn bộ từ dự phòng vẫn chờ duyệt.

### Thiết kế đối chứng

[Mã thực nghiệm](../../../backend/scripts/benchmark_ocr_impulses.py) chạy tại máy với dữ liệu tự soạn. Trong từng cặp, tắt hoặc bật đúng hàm lọc trên cùng ảnh, đảo thứ tự A/B theo lượt sau một lần làm nóng. Mã báo lỗi nếu đường chính âm thầm đổi sang dự phòng. Kiểm tra mảng ảnh đầu vào của 174 đối chứng không gắn nhiễu đốm gồm 60 ảnh chuẩn, 48 ảnh đa phông, 36 ảnh chụp giả lập và 30 ảnh số. Cả hai đường không thay đổi điểm ảnh ở 174 đối chứng. Đây là kiểm tra đầu vào, không phải chạy thêm 174 lần nhận chữ.

| Bộ ảnh | Vai trò | Lỗi ký tự của bộ chính | Lỗi ký tự của bộ dự phòng |
| --- | --- | ---: | ---: |
| 3 ảnh nhiễu đã có, 225 ký tự | Hồi quy | 8 → 7 | 0 → 0 |
| 48 ảnh, 8 phông, 3.600 ký tự | Phát triển | 194 → 79 | 158 → 30 |
| 48 ảnh, 6 đoạn mới, 3.176 ký tự | Chọn thuật toán | 187 → 154 | 194 → 74 |
| **96 ảnh, 16 đoạn khác, 5.940 ký tự** | **Xác nhận sau khi chọn** | **328 → 271** | **468 → 130** |

Mốc 389 → 158 ở nghiên cứu trước là thay đổi tiền xử lý sớm hơn trên bộ phát triển. Không cộng kết quả của hai giai đoạn hoặc coi các bộ chọn thuật toán là kiểm tra độc lập.

### Kết quả trên 96 ảnh xác nhận

Mỗi đoạn được dựng với hai phông và ba điều kiện gồm mực nhạt, bóng nếp gấp, phối cảnh chụp xiên. Tất cả đều có nhiễu đốm do chương trình thêm. Chuẩn hóa Unicode NFC và khoảng trắng, giữ dấu, chữ hoa và dấu câu khi tính khoảng cách sửa ký tự. Khi kiểm tra khung tô, cặp tiếng phải đúng chữ theo bộ so tiếng và có tỷ lệ diện tích giao trên hợp ít nhất 0,5. [Số đếm, khoảng ước lượng và mã băm đầu vào](ocr-impulses.json).

| Thước đo | Bộ chính trước → sau | Dự phòng trước → sau |
| --- | ---: | ---: |
| Tỷ lệ lỗi ký tự | 5,52% → 4,56% | 7,88% → 2,19% |
| Tiếng đúng trên 1.470 | 1.362 → 1.389 | 1.196 → 1.403 |
| Tiếng có dấu đúng trên 1.152 | 1.046 → 1.072 | 967 → 1.100 |
| Đúng cả chữ và vị trí trên 1.470 | 1.086 → 1.237 | 1.090 → 1.384 |
| Đúng dãy số trên 96 ảnh | 95 → 96 | 89 → 93 |
| Đúng ranh giới câu trên 288 | 132 → 154 | 214 → 274 |
| Ảnh ít lỗi hơn / bằng / nhiều hơn | 46 / 43 / 7 | 89 / 6 / 1 |
| Thời gian trung vị trên máy đo | 3.367 → 2.816 ms | 289 → 287 ms |
| Phân vị 95 | 4.446 → 4.012 ms | 332 → 343 ms |

Lấy mẫu lại theo **16 đoạn**, giữ sáu biến thể ảnh và cả hai phía của cùng cặp, 10.000 lần, hạt giống 7412. Khoảng phân vị 95% của thay đổi tỷ lệ lỗi ký tự là −1,314 đến −0,609 điểm phần trăm ở bộ chính và −6,660 đến −4,852 ở dự phòng. Khoảng này chỉ mô tả mức dao động giữa các đoạn tự soạn. Đối chứng số của bộ chính có khoảng từ 0 đến 3,125 điểm phần trăm, chưa đủ để khẳng định cải thiện chữ số nói chung.

**Điểm yếu còn lại** · Một lần chạy lại độc lập trên cùng bộ ảnh cho số lỗi và vị trí giống hệt. Bảy ảnh kém hơn của bộ chính đều tăng một lỗi ký tự. Hai ảnh chụp xiên mất dấu chấm cuối, hai ảnh chữ nhạt có sai khác ở “đò” hoặc “đỏ” và dấu câu, ba ảnh bóng gấp liên quan đến “gọi”, “Vịt”, “tổ” hoặc dấu câu. Ảnh dự phòng kém hơn đổi “câu đố” thành “câu đồ”. Không dùng bộ xác nhận để chỉnh theo đáp án. Thời gian thay đổi theo tải máy, đặc biệt ở phân vị 95. Lần chạy lại cho trung vị chính 3.355 → 2.847 ms và dự phòng 292 → 298 ms. Không hứa tăng tốc trên mọi thiết bị.

### Tái lập

Dùng tài nguyên OCR đã chuẩn bị ở máy, Tesseract tiếng Việt, hai luồng OCR và các phông trong mã tạo mẫu. Từ thư mục backend, chạy các lệnh sau. Bộ `controls` chỉ cần chạy một lần vì so cả hai đường. Thay `confirmation` bằng `legacy`, `development` hoặc `evaluation` để kiểm tra ba bộ trước. Thêm `--audit` với một đường dẫn cục bộ khi cần đối chiếu từng ảnh của bộ xác nhận tự soạn.

~~~powershell
python -B scripts/benchmark_ocr_impulses.py --engine fallback --set controls
python -B scripts/benchmark_ocr_impulses.py --engine hybrid --set confirmation
python -B scripts/benchmark_ocr_impulses.py --engine fallback --set confirmation
~~~

## Cách đo lại

**Kiểm tra ngày 17/12/2026.** Lượt kiểm thử OCR thường chạy 482 ca, 467 đạt và 15 bỏ qua theo cấu hình. Chạy riêng 14 ca tích hợp bắt buộc với các bộ máy thật trên ảnh tổng hợp đều đạt, không bỏ qua ca nào. Ca ảnh sách chụp thật vẫn thiếu dữ liệu. Cả 115 ca liên quan tới khung chữ, ghép dữ liệu và kiểm duyệt đều đạt. Dịch vụ API nạp thành công. Đối chiếu thêm 440 cặp chuỗi ngẫu nhiên với mã gốc cho kết quả trùng cả vị trí, thao tác và độ tương đồng.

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
