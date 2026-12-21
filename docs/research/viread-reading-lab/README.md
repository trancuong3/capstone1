# ViRead · Hỗ trợ trẻ đọc tiếng Việt

**Câu hỏi trung tâm**
Khi một em đọc đúng mà ViRead vẫn hỏi lại, lỗi đến từ trang sách, âm thanh hay cách máy đối chiếu? Bản này tách ba nguồn sai lệch và chỉ cho em đọc nội dung đã được duyệt. Khi chưa đủ bằng chứng về giọng đọc, ViRead tránh quy lỗi cho em.

## Mở bản trình diễn

- Bắt đầu với [phương pháp thử và kết quả đối chứng](THI_NGHIEM_DOC_TIEP.md). Ở **Kết quả thử → ViRead còn nhầm ở đâu?**, đổi điều kiện của ảnh, tiếng và khung camera. Không cần cấp quyền thiết bị.

- Thử [thước đọc từ ảnh sách](THUOC_DOC_SACH_GIAY.md). Ở **Quét**, chỉ mở thước cho ảnh trùng khớp với phiên bản đã duyệt và được phép đọc. Khi ảnh mới đang được kiểm tra, có thể quay lại bài đã duyệt gần nhất. Ở [Góc thử nghiệm](http://localhost:3000/reading-lab), chọn **Sách giấy** để có sẵn hai trang minh họa. Dùng phím mũi tên, chạm hoặc vuốt. [Tạo bản trình diễn ngoại tuyến](THUOC_DOC_SACH_GIAY.md#trình-diễn-khi-không-có-mạng) với ba giọng đọc mẫu, thước và mô phỏng tư thế.
- Xem [10 trang trình bày](trinh-bay/ViRead.pdf) hoặc [trình chiếu ngoại tuyến](trinh-bay/ViRead.html) cùng [kịch bản ba phút](trinh-bay/KICH_BAN_3_PHUT.md).
- Mở [Có thật là số 37?](trinh-bay/Co-that-la-37.html) để minh họa một lỗi OCR trong 30 giây. Chọn **Trời mưa** và **Hạt đậu** để đối chiếu vị trí, nội dung từng bộ đọc và lý do cần người duyệt. Tệp chứa sẵn ảnh và số đo, dùng được ngoại tuyến.
- Với môi trường phát triển đã cấu hình theo [hướng dẫn của dự án](../../../README.md), chạy `npm --prefix frontend run dev -- --webpack --hostname localhost --port 3000`, rồi vào [Góc thử nghiệm](http://localhost:3000/reading-lab). Trang này chỉ mở ở chế độ phát triển. Truyện mẫu dùng nhân vật hư cấu. Có thể trình diễn không cần bật micro hoặc camera thật.
- Trong ứng dụng, chọn hồ sơ bé rồi chạm bìa có nhãn **Đọc thử** để xem trang đầu đã duyệt. Chọn **Xem sách** nếu muốn bắt đầu ở trang khác. Chạm một tiếng để xem đánh vần. Nếu máy có giọng tiếng Việt cục bộ, chọn **Nghe đến hết trang**. Ở phần đọc hiểu, bỏ chọn **Tự chuyển câu** để xem đáp án theo nhịp riêng.
- Đã có [bản thử A/B](thi-diem/Doc-thu-AB.html) và [phiếu thí điểm](thi-diem/Phieu-thi-diem-ViRead.pdf). Không sửa bản thử đã chốt khi chuẩn bị nghiên cứu tiếp theo.

## Căn cứ cho quyết định sản phẩm

| Vấn đề | Kết quả kỹ thuật | Quyết định và giới hạn |
| --- | --- | --- |
| [Tốc độ mở ảnh](THUOC_DOC_SACH_GIAY.md#từ-lúc-chọn-xong-ảnh-tới-dòng-đầu-tiên) | Trong phép đo cũ chỉ tính phần hiển thị ảnh, dòng đầu hiện sau 291 ms ở khổ 390 px trên Chromium, 959 ms khi giảm tốc CPU bốn lần. Bản thử xoay toàn ảnh lớn mất lần lượt 305 và 1.174 ms. | Trung vị năm lần chọn đầu, ảnh mẫu 2.520 × 2.700 px. Ghi từ lúc bộ chọn giao ảnh. Mốc này không bao gồm thời gian kiểm duyệt. |
| [Thước đọc từ ảnh](THUOC_DOC_SACH_GIAY.md) | Trên ảnh dựng giữ riêng, máy tìm đúng số dòng và giữ khung tiếng ở 248/288 trang một cột. 40 trang còn lại cùng 288 trang đối chứng chuyển sang chọn tay. | Đọc được nét chữ gốc sau khi ảnh khớp với trang được phép đọc. Thước không tạo văn bản hay chấm giọng. Xem [điện thoại](paper-mobile-first.png) và [trang hai cột](paper-mobile-column.png). |
| [Chạm bìa để đọc](HANH_VI_VA_SU_PHAM.md#2-những-chỗ-nên-sửa-trong-hành-trình-thực-tế) | Một lần chạm thay cho hai. Ở khổ 390 px với ba bìa, Chromium báo hiện chữ đầu sau 423,5 ms, so với 1.605 ms khi qua chi tiết. Thông báo chờ hiện sau 30,5 ms. | Trung vị bốn lần mỗi cách trên máy tính với API giả lập trễ 350 ms mỗi yêu cầu. [Xem thư viện](quiet-mobile-shelf.png) và [trang đọc](quiet-mobile-reader.png) ở 320 px. |
| [Đợi máy và số lần chạm](HANH_VI_VA_SU_PHAM.md) | Trong [phép thử lật trang](../../../frontend/test/browser/quiet-page-speed.pw.ts), thời gian từ bấm tới cập nhật chữ là 471–496 ms khi tải theo yêu cầu và 14–20 ms khi chữ đã sẵn sàng. | Chuẩn bị tối đa một trang thư viện khi đến cụm cuối hoặc khi bé xin đánh vần trên trang chỉ có một cụm. Không tự lật, không tính điểm. Xem điều kiện đo bên dưới. |
| [Tủ đầy khi máy chậm](HANH_VI_VA_SU_PHAM.md#khi-tủ-sách-đầy-và-máy-xử-lý-chậm) | Với chín bìa, tách hộp đọc giúp thông báo chờ hiện sau 168 ms thay vì 530,5 ms. Chữ đầu từ bìa hiện sau 728 ms thay vì 1.091,5 ms. | Bốn lượt mỗi cách, giảm tốc CPU của thẻ Chromium với hệ số 4. Chưa đo trên điện thoại thật. |
| [Mở chữ đã duyệt](OCR_VA_HIEU_NANG.md#mở-chữ-đã-duyệt) | Từ 4 lượt đọc cơ sở dữ liệu xuống 1. Với trang 96 tiếng, trung vị trên máy thử giảm từ 23,9 xuống 11,3 ms. | Đo dịch vụ và bước tạo phản hồi. Đã thử quyền của hai gia đình riêng biệt. Không tính thời gian mạng hoặc vẽ lên màn hình. |
| [Thời gian đối chiếu OCR](OCR_VA_HIEU_NANG.md#rút-ngắn-bước-đối-chiếu-ocr) | Tổng thời gian giảm 7,83% khi chồng hai bước độc lập. Trong 126 cặp đo, cả chữ, khung từ và bằng chứng theo dòng đều trùng nhau. | Đo trên một máy Windows đã nạp mô hình với 63 ảnh dựng. Trên máy chủ Linux vẫn chạy tuần tự theo mặc định. |
| [Dấu ngoặc kép bị nhận thành số](OCR_VA_HIEU_NANG.md#khi-máy-đọc-ngoặc-kép-thành-số) | Trên 18 trang mới, giữ đủ 39 số gốc theo thứ tự. Máy thêm 4 cụm số, có 3 cảnh báo. | Dành cho người duyệt sách. Không xóa chữ tự động. |
| [Chữ và vị trí](OCR_VA_HIEU_NANG.md) | Trên 63 ảnh dựng, nhánh dự phòng giảm 96 xuống 75 lỗi ký tự trên 5.752 ký tự. Bộ chính giữ 93 lỗi. Trên 15 trang riêng có tiếng lặp, số lần gán nhầm vị trí giảm từ 18 xuống 0. | Giữ trang đã xác minh theo phiên bản. Kiểm tra thủ công chữ khó và vùng máy không định vị được. Chưa suy rộng sang ảnh điện thoại thật. |
| [Âm thanh và tiếng nền](GIONG_DOC_VA_TIENG_ON.md) | Trên 8.112 lượt tiếng, âm gốc có 450 lỗi, DPDFNet2 có 445, [GigaEdge](GIGAEDGE.md) có 560. Riêng nền căng tin lần lượt là 114, 119 và 166. | Chưa bật thêm bộ lọc mặc định. Đọc [đối chứng](DOI_CHUNG_AM_THANH.md), [tiếng nhỏ](TIENG_NHO.md) và [ranh giới giọng đọc](RANH_GIOI_GIONG_DOC.md) trước khi thay đổi cấu hình. |
| [Lọc tiếng ù điện](LOC_TIENG_U.md) | Trên 180 bản trộn xác nhận, khi chia đoạn và chép tạm, số lỗi giảm từ 1.017 xuống 988 trên 5.400 lượt tiếng. Có 29 bản tốt lên và 30 bản kém đi. | Riêng ù 50 Hz, số lỗi tăng từ 322 lên 332. Chỉ thử nếu gia đình chọn, giới hạn ở bộ nhận giọng cục bộ. Chưa đánh giá với trẻ. |
| [Giọng vùng miền](GIONG_VUNG_MIEN.md) | Có 189 đoạn ViMD, trong đó 42 đoạn từ trung du và miền núi phía Bắc. | Mẫu phỏng vấn chưa xác minh tuổi. Không dùng địa phương để suy ra tiếng mẹ đẻ hay năng lực đọc. Xem [hai bản chép trùng nhau](DONG_THUAN.md) và [nguy cơ đoán theo đề](LOI_DOC_VA_DE_BAI.md). |
| [Camera tự chọn](CAMERA.md) | Trong **Đọc dễ hơn**, phóng chữ bằng tay hoặc thử nhắc tư thế tại máy. Chuẩn bị bộ phân tích từ 2.801 xuống 2.096 ms ở trung vị 5 lượt mỗi cách, giả lập trễ 350 ms mỗi tệp. | Ba lần nhắc cùng loại trong 10 phút mới để lại lời nhắn tạm trong thẻ hiện tại. Đã kiểm tra với hình dựng. Không thể suy ra cận, loạn hay nguyên nhân bẩm sinh. |
| [Quyền sử dụng mô hình](QUYEN_SU_DUNG_MO_HINH.md) | Giấy phép của mã, trọng số và dữ liệu có thể khác nhau. | Cần giải quyết quyền đối với trọng số nhận dạng trước khi bán tính năng liên quan. |

Phép đo lật trang ngày 16/12/2026 dùng Chromium trên máy tính với hai kích thước hiển thị. Cùng API giả lập trễ 450 ms, cùng khoảng 750 ms ở cụm cuối. Mỗi kích thước có bốn lượt mỗi cách, đảo thứ tự theo cặp. Mỗi lượt chỉ lấy một lần nội dung trang hai. Cả hai cách đều tốn thời gian tải dữ liệu. Số liệu chỉ đo phần chờ sau khi bấm đến khi chữ xuất hiện trong DOM, chưa tính thời gian vẽ màn hình. Đây chưa phải đo trên điện thoại thật hoặc với trẻ.

| Thời gian từng lượt (ms) | Tải sau khi chạm | Chuẩn bị trước |
| --- | --- | --- |
| Khổ máy tính | 489, 482, 480, 471 | 20, 17, 16, 14 |
| Khổ điện thoại | 482, 496, 474, 483 | 15, 14, 14, 17 |

## Phân công để làm song song

Nhóm sản phẩm giữ phần mã, hiệu năng, OCR, âm thanh, quyền riêng tư và kiểm thử. [Prompt cho cộng tác viên](PROMPT_NHOM.md) dành riêng cho phần nghiên cứu thực địa và nhu cầu trường học. Không đưa thông tin tài khoản, hình ảnh, giọng nói hay hồ sơ cá nhân vào Git.
