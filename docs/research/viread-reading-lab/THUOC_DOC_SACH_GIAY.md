# Thước đọc sách giấy

**Một em vừa chụp trang sách. Trong lúc máy tìm chữ, em có thể bắt đầu đọc từ đâu?** ViRead mở một dải phóng to từ chính ảnh, đánh dấu dòng trên trang và cho em chạm vào chỗ muốn đọc. Nếu máy đoán sai thứ tự dòng, em có thể chuyển sang **Tự chọn chỗ**. Ảnh vẫn là căn cứ để kiểm tra một dấu thanh hoặc con số gây nghi ngờ.

## Cách thử trong một phút

1. Ở [Góc thử nghiệm](http://localhost:3000/reading-lab), mở **Sách giấy → Thử trang mẫu**. Chọn dòng giữa trang, nhấn phóng to hoặc vuốt ngang trên dải chữ rồi quay lại. Hai phím lên, xuống và hai nút mũi tên vẫn dùng được. Không cần tài khoản hay camera để mở mẫu trên bản phát triển.
2. Đổi sang **Trang hai cột**. Chạm vào cột bên phải rồi chuyển xuống. Ứng dụng giữ vị trí ngang và cố gắng nới mép dải đến khoảng trống gần đó. Nó không ghép cột trái với cột phải thành một câu.
3. Trong ứng dụng, mở **Quét**. **Thước đọc sách giấy → Chọn ảnh** hoặc **Chụp trang** chỉ xử lý ảnh tại máy. Để đối chiếu bằng OCR, dùng riêng các nút quét bên dưới. Khi đã chủ động gửi ảnh để nhận chữ, có thể mở **Đọc từng dòng** trong lúc chờ. Kết quả đến không kéo em khỏi vị trí đang xem. Chọn **Xem kết quả** khi em muốn.
4. Đóng thước hoặc chuyển ứng dụng để dừng phân tích. Thử cả ảnh một cột và ảnh hai cột không chứa thông tin cá nhân. Trong lớp không cần chụp mặt hay thu tiếng của em để dùng tính năng này.

## Cơ sở lựa chọn

- [Nghiên cứu về độ dài dòng trên máy đọc sách](https://journals.plos.org/plosone/article?id=10.1371%2Fjournal.pone.0075634) ghi nhận lợi ích ở một số học sinh khó đọc, với khác biệt giữa người đọc. Bài đó không đánh giá trẻ Việt Nam hay ảnh chụp qua ViRead. Vì vậy, người đọc có thể đổi cỡ, chọn lại vị trí hoặc xem ảnh toàn trang.
- [Hướng dẫn W3C về khả năng tiếp cận nhận thức](https://www.w3.org/TR/coga-usable/design_guide.html) đề cập đến việc giúp người dùng tập trung và nhận biết vị trí. [WCAG 2.2 về cử chỉ](https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html) yêu cầu có cách thao tác bằng một điểm chạm cho các cử chỉ theo quỹ đạo khi chúng không thiết yếu. Vì vậy, vuốt luôn đi kèm mũi tên. Thả ngón, cuộn dọc, thu phóng bằng hai ngón và chọn chữ không được coi là yêu cầu lật trang.
- [Lookout](https://support.google.com/accessibility/android/answer/9031274) hỗ trợ đọc tài liệu qua camera. [Kính phóng đại Juno](https://media.aph.org/app/uploads/2021/05/Juno-User-Guide.pdf#page=29) có hướng dẫn đọc. Điểm nhóm muốn kiểm tra ở ViRead là dùng ảnh tiếng Việt trước khi có bản chép, giữ dấu, giữ chỗ và biết khi nào nên để em tự chọn. Không tuyên bố phát minh ra kính phóng đại hoặc thước đọc.

## Cách giữ chữ và dấu

[Khâu mở ảnh](../../../frontend/lib/reading/paper-photo.ts) kiểm tra phần đầu của JPEG, PNG hoặc WebP trước khi giải mã. Giới hạn của tính năng là 32 MiB, tối đa 50 triệu điểm ảnh, mỗi cạnh từ 64 đến 12.000 px. Ảnh có phần đầu quá dài hoặc loại tệp không được hỗ trợ có thể bị từ chối. Trình duyệt áp dụng [hướng ảnh EXIF khi giải mã](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap). Ưu tiên ảnh vừa đủ để xem, cạnh dài dự kiến tới 2.048 px trước khi chỉnh nghiêng. Không thể cam kết giới hạn đỉnh bộ nhớ của bộ giải mã trên mọi điện thoại.

[Bộ tìm dòng](../../../frontend/lib/reading/paper-lines.ts) chạy riêng với cạnh dài tối đa 1.024 px. Nó so độ sáng với nền lân cận, đo góc nghiêng qua mức độ tập trung của mực theo hàng rồi kiểm tra khoảng cách và rãnh giữa các cột. Có thể đọc thêm về [phân tích hình ảnh tài liệu](https://cse.usf.edu/~r1k/DocumentImageAnalysis/DIA.pdf#page=75) và [cách ước lượng góc nghiêng](https://www.mdpi.com/1424-8220/22/20/7944). ViRead chọn các ngưỡng cho giao diện này. Nếu ước lượng nghiêng quá 6 độ, thân chữ điển hình dưới 12 px, các hàng quá sát hoặc có dấu hiệu trộn cột, thước chuyển sang dải chọn tay. Khi bộ phân tích không sẵn sàng hoặc quá 1,8 giây kể từ khi gửi ảnh cho nó, ảnh vẫn dùng được ở chế độ chọn tay.

[Phần hiển thị](../../../frontend/lib/reading/paper-draw.ts) lấy điểm ảnh gốc. Nó chỉ xuống hàng ở dải trống theo chiều dọc, chừa thêm lề cho dấu tiếng Việt và không tự sửa chữ. Ở chế độ tự chọn, hai dải kế tiếp chồng một phần để dễ tìm lại vị trí. Nếu cạnh dải cắt qua nét, chương trình thử nới ra đến khoảng trống. Nền hoa văn, cột lệch nhau, sách cong hoặc nghiêng phối cảnh vẫn có thể làm mất một phần nét ở viền. Người đọc có thể chạm lại vào vùng đó.

## Phép thử có thể kiểm tra lại

Hai câu hỏi được tách riêng. Với trang một cột, có đủ dòng theo đúng thứ tự từ trên xuống và đủ khoảng trống để không cắt giữa một tiếng ở cả hai cỡ hiển thị không? Với trang không xác định được thứ tự an toàn, máy có tự ghép dòng không?

**Ảnh dựng giữ riêng** gồm 576 trang tạo trong Chromium trên Windows, hạt giống 70931, 10 tên phông, độ rộng 440–800 px. Tập này tách khỏi 220 trang phát triển, 384 trang thử khó và 512 trang thử cỡ chữ nhỏ đã xem khi chỉnh quy tắc. Những lỗi từng thấy gồm nhận nhầm dải giữa hai cột, dấu đứng tách khỏi thân chữ, kẽ trống cạnh dấu phẩy và chữ rất nhỏ. Kết quả phụ thuộc phông có trên máy và cách vẽ chữ. Đây là kiểm tra nội bộ trên một bộ sinh ảnh, chưa phải một nghiên cứu độc lập.

| Kiểu trang một cột | Đúng số dòng và khung | Chọn tay | Số tiếng đã xét khung |
| --- | ---: | ---: | ---: |
| Chữ thẳng | 33/36 | 3 | 2.021 |
| Dòng sát nhau | 16/36 | 20 | 1.091 |
| Có thụt đầu dòng | 33/36 | 3 | 1.989 |
| Xen câu ngắn | 34/36 | 2 | 1.785 |
| Các dòng dài ngắn khác nhau | 33/36 | 3 | 1.159 |
| Số và câu hỏi | 33/36 | 3 | 2.136 |
| Hai dòng thưa | 32/36 | 4 | 458 |
| Bóng, nhiễu và nén JPEG | 34/36 | 2 | 1.989 |
| **Tổng** | **248/288** | **40** | **12.628** |

- Độ bao phủ của cách bám dòng tự động là **86,1%** trên nhóm một cột. Trong 248 trang đã nhận, không thấy sai số dòng, khung dòng cắt chữ hay ngắt giữa một tiếng theo phép đo. Dung sai khung vẽ là 2 px theo chiều ngang, 1 px theo chiều dọc. Khi kiểm tra chỗ ngắt, bỏ qua 1 px ở mép mỗi khung tiếng. Khung ước lượng bằng số đo phông, chưa có người đọc chấm độc lập. Kiểm tra hai cỡ chỉ tính mỗi tiếng một lần.
- **288/288 trang đối chứng** chuyển sang chọn tay. Gồm hai cột ngang, hai cột lệch hàng, chữ bị hình che, nghiêng 10 độ, giấy trắng, dòng kẻ, hình minh họa và trang chỉ có một dòng. Các nhóm này có 36 trang mỗi nhóm. Chuyển sang chọn tay không có nghĩa em sẽ tự tìm đúng vị trí.
- **195 ảnh đã dùng kiểm tra OCR** gồm 63 trang cơ sở, 48 trang phụ, 48 biến thể nhiễu và 36 mô phỏng chụp bằng điện thoại. Số dòng khớp 195/195. Trong 173 trang có đủ khung cho 3.132 tiếng, không thấy cắt lệch khung quá 2 px hoặc ngắt giữa một tiếng ở hai cỡ, trừ 1 px ở mỗi mép khi xét điểm ngắt. Các biến thể có liên quan với nhau. Không cộng ba bộ thành một tỷ lệ chung.
- Thời gian riêng cho tìm dòng ở tám nhóm một cột có trung vị từng nhóm từ **19,6 đến 34,2 ms**, phân vị 95 từ **41,9 đến 66,1 ms**. Phép đo này chỉ tính hàm phân tích trên ảnh đã giải mã. Xem [số liệu tổng hợp](paper-lines.json) để đối chiếu theo nhóm. Không dùng các số này làm thời gian mở trang hay tốc độ OCR.

## Từ lúc chọn xong ảnh tới dòng đầu tiên

Ảnh JPEG 2.520 × 2.700 px, 316.645 byte, gồm tám dòng nghiêng 3,5°. Ở mỗi khổ màn hình, tải lại trang quét năm lần và chọn cùng ảnh ba lần mỗi lượt. Bảng ghi trung vị của năm lần đầu và mười lần tiếp theo, đơn vị mili giây. Chromium chạy trên Windows, bản phát triển, mạng ứng dụng giả lập, không dùng bộ nhớ đệm HTTP. Khổ hẹp mô phỏng thao tác chạm trên cùng máy tính.

| Khổ màn hình | Cách chọn | Hộp mở lần đầu | Dòng đầu lần đầu | Dòng đầu các lần sau |
| --- | --- | ---: | ---: | ---: |
| 1.440 × 1.000 | Đưa thẳng ảnh vào ô chọn | 21 | 309 | 287 |
| 1.440 × 1.000 | Bấm Chọn ảnh | 24 | 291 | 277 |
| 390 × 844 | Đưa thẳng ảnh vào ô chọn | 24 | 305 | 271,5 |
| 390 × 844 | Bấm Chọn ảnh | 23 | 291 | 252 |
| 1.440 × 1.000, giảm tốc CPU ×4 | Bấm Chọn ảnh | 161 | 994 | 869 |
| 390 × 844, giảm tốc CPU ×4 | Bấm Chọn ảnh | 166 | 959 | 848 |

Cả hai đường đo từ sự kiện trình duyệt giao tệp. Đường bấm nút có 550 ms giả lập trong bộ chọn trước sự kiện này. Trong thời gian đó ViRead có thể nạp mã tìm dòng, chưa đọc ảnh. ViRead dừng phần chờ khi hủy, vào nền, rời trang hoặc sau 12 giây. Nếu mạng mất sau khi đã mở trang, chế độ tự chọn vẫn dùng được kể cả khi mã tìm dòng chưa tải xong. Đây không phải khả năng tải mới toàn bộ ứng dụng khi ngoại tuyến.

Mốc hộp mở dựa trên khung hình đầu quan sát thấy hộp thoại. Mốc đọc dựa trên dải ảnh đã được vẽ và một nhịp hiển thị tiếp theo. Từng lượt đều kiểm tra đúng tám dòng và không phát sinh yêu cầu gửi ảnh. Đây là hai loạt riêng, thứ tự cố định và có thể chịu ảnh hưởng của tải máy. Không cộng 550 ms vào mức tiết kiệm và không coi chênh lệch là hiệu quả học tập. [Dữ liệu từng lượt](paper-time.json) có cả phép thử chuyển trang.

### Vì sao chỉ phóng phần chữ đang đọc?

Bản thử ban đầu xoay toàn bộ ảnh lớn rồi mới lấy dải. Khi giảm tốc xử lý của thẻ trình duyệt bốn lần, riêng thao tác đưa ảnh lớn về để lấy mẫu có lượt mất hơn 200 ms. Đổi chỗ lấy mẫu chưa giải quyết được vì trình duyệt vẫn phải hoàn tất ảnh lớn. Bản hiện tại xoay một bản đồ nhỏ và vẽ dải đang đọc trực tiếp từ ảnh đã giải mã. Với máy giải mã bỏ qua yêu cầu thu nhỏ, ViRead tự thu ảnh rồi giải phóng ảnh lớn ngay.

Với cùng ảnh và khoảng chọn tệp, trung vị lần đầu ở khổ hẹp giảm từ 1.174 xuống 959 ms, mười lần sau từ 1.046,5 xuống 848 ms. Ở khổ rộng, hai cặp là 1.191 xuống 994 ms và 1.071 xuống 869 ms. Đây là các loạt thử trước và sau khi đổi cách vẽ, không phải thử ngẫu nhiên trên điện thoại. Trong dữ liệu, `upright-full-page` ghi bản cũ chưa phát hành, `visible-strips` ghi bản hiện tại. Chỉ có bản hiện tại trong ứng dụng. Ở tốc độ bình thường, trung vị lần đầu qua nút chọn tại khổ hẹp thay đổi ít hơn, từ 305 xuống 291 ms.

[Kiểm tra dải phóng](../../../frontend/test/browser/paper-reader.pw.ts) dùng tám dòng tiếng Việt đổi màu tuần tự, nghiêng 3,5° và −4,5°, phóng lớn từ dòng thứ tư. Không thấy màu của dòng bên cạnh hoặc mực ở hàng điểm ảnh đầu và cuối dải. Kiểm tra thêm tám hướng EXIF, xóa nguồn khi đóng và chế độ chọn vùng khi thiếu bộ xử lý. Đây là kiểm tra trên ảnh dựng với các màu tách rõ. Chưa chứng minh giữ mọi nét trên sách bị nhòe hoặc gấp nếp.

## Giới hạn khi trình diễn

Ảnh không cung cấp chữ cho công cụ đọc màn hình. Muốn nghe giọng đọc hoặc đánh vần cần có văn bản riêng được kiểm tra. Cách này không cải thiện số lỗi của bộ nhận chữ và không chứng minh trẻ đọc nhanh, hiểu hơn hoặc kiên nhẫn hơn. Điểm cần đo riêng là thời gian tới nội dung đọc được, số lần phải tìm lại dòng, số lần chuyển nhầm và mức độ hiểu bài.

Xem [bản máy tính](paper-desktop-first.png) và [màn hình chọn ảnh trên điện thoại](paper-mobile-entry.png). Ở đường đọc ảnh tại máy, ViRead không tải ảnh lên, không tạo mục sách, không gọi dịch vụ chấm giọng và không ghi ảnh vào kho trình duyệt. Bộ chọn ảnh của hệ điều hành có quy tắc lưu ảnh riêng. Ảnh đã chủ động gửi qua đường OCR vẫn theo quy trình đó. Đóng thước không hủy tác vụ OCR.

## Trình diễn khi không có mạng

Tạo một tệp HTML mới khi đã cài thư viện frontend. Tệp đích phải chưa tồn tại để tránh ghi đè bản mang đi thi. Chỉ cần chép tệp đó sang máy trình chiếu, mở bằng Chromium hoặc Edge. Mẫu có ba giọng giáo viên tổng hợp, không dùng giọng trẻ. [Mã dựng](../../../frontend/scripts/build-reading-lab-exhibit.mjs) kiểm tra dấu vân tay của hai hàm đã đo rồi đưa mã và số liệu vào bản trình diễn. [Kiểm tra ngoại tuyến](../../../frontend/tests/reading-lab/offline-exhibit.mjs) chặn mạng, micro và camera.

~~~powershell
$dir = Join-Path '.cache/reading-research' ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $dir | Out-Null
node frontend/scripts/build-reading-lab-exhibit.mjs "$dir/ViRead.html"
node frontend/tests/reading-lab/offline-exhibit.mjs "$dir/ViRead.html" "$dir"
~~~

Xem [bài nói ba phút và phần phản biện](trinh-bay/BA_PHUT_TREN_TRANG_SACH.md). Trong ba phút, thử chọn dòng 4 rồi phóng to, mở bảng kết quả ảnh một cột và giải thích trường hợp tự chọn. Chuyển sang âm thanh, chọn giọng và ù 50 Hz, nghe hai bản ở âm lượng nhỏ và nêu kết quả trái chiều ở nhóm này. Cuối cùng chuyển sang tư thế, đối chiếu ba lần riêng với một lần kéo dài và chớp mắt. Mô phỏng chỉ chạy lại số đo dựng sẵn. Không suy ra bệnh mắt từ một biểu hiện.

## Cách chạy lại

Từ thư mục gốc với các thư viện kiểm thử của dự án, dùng Python có OpenCV và NumPy, Node hỗ trợ đọc TypeScript và Chromium của Playwright. Chỉ chạy lệnh kiểm tra cuối nếu đã có báo cáo và không cần dựng lại ảnh.

~~~powershell
$cache = '.cache/reading-research'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
python -B scripts/benchmark_viread_paper_lines.py --output "$cache/paper-fixtures.json"
foreach ($kind in 'development','stress','tiny','validation') {
  node frontend/tests/reading-lab/paper-lines-browser.mjs $kind | Set-Content -Encoding utf8 "$cache/paper-$kind.json"
  if ($LASTEXITCODE) { throw "Kiểm tra $kind thất bại" }
}
python -B scripts/report_viread_paper_lines.py --collect
python -B scripts/report_viread_paper_lines.py
python -B scripts/report_viread_paper_time.py
~~~

[Kiểm thử trình duyệt](../../../frontend/test/browser/paper-reader.pw.ts) dùng ảnh vẽ lại trong phiên, hai khổ màn hình, quyền thiết bị bị chặn và dịch vụ giả lập. [Kiểm tra thu phóng](../../../frontend/tests/reading/paper-lines.test.ts) và [quản lý ảnh đến muộn](../../../frontend/tests/reading/paper-photo.test.ts) có thể chạy từ thư mục frontend bằng lệnh dưới đây.

~~~powershell
npx vitest run tests/reading/paper-lines.test.ts tests/reading/paper-photo.test.ts
$env:PLAYWRIGHT_ROUTE_FILTER = '/book-scanner,/reading-lab'
$env:VIREAD_PAPER_TIME = '1'
npx playwright test --config=playwright.real-data.config.ts --workers=1 paper-reader.pw.ts
$env:VIREAD_PAPER_PICKER = '1'
npx playwright test --config=playwright.real-data.config.ts --workers=1 paper-reader.pw.ts -g 'time the first'
$env:VIREAD_PAPER_CPU = '4'
npx playwright test --config=playwright.real-data.config.ts --workers=1 paper-reader.pw.ts -g 'time the first'
~~~
