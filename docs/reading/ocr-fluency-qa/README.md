# Kiểm thử OCR và báo cáo đọc ViRead

Ngày 11/12/2026. Đã đăng nhập bằng hai vai trò trên https://viread-frontend.vercel.app. Bản sửa được kiểm tra bằng Chromium trên http://127.0.0.1:3106, nhánh `fix/ocr-reading-reports`, commit mã nguồn `c9499c47`. Các ca trình duyệt cục bộ sử dụng API mô phỏng và hai kích thước màn hình 1440 × 1000, 390 × 844. Các ca OCR và thu âm trên Vercel sử dụng dịch vụ đang triển khai.

| Lỗi và cách tái hiện | Nguyên nhân trong mã | Thay đổi | Kết quả thử lại |
|---|---|---|---|
| Upload ảnh không chữ. Máy chủ báo thất bại nhưng hàng tệp vẫn hiện AI 0%. | Thanh tiến độ phụ thuộc vào phần trăm và thông tin AI sau khi tệp đã chuyển sang FAILED. Một số nhánh lỗi giải phóng tệp quá sớm. | Kết thúc hiển thị khi FAILED, giữ tệp để thử lại, đóng các mục đang chờ khi có lỗi truyền. | Trên Vercel, ảnh chỉ có hình tròn thất bại sau khoảng 27,4 giây, vẫn hiện 0%. Ở bản sửa, kiểm thử giao diện với lô hỗn hợp ghi nhận lỗi, ẩn tiến độ, thử lại thành công. |
| Bấm chạy lại từ ảnh đã lưu. | Trên Vercel, POST trả 500 dù tải lại đã có R2. Trong đường lấy kết quả từ cache, việc cập nhật phiên bản sau khi ghi job có thể làm trường thời gian hết hiệu lực trước khi dựng phản hồi. Đường tải ảnh để tính SHA còn có khoảng đua khi đổi phiên bản. | Rerun thủ công thực sự chạy OCR, kiểm tra phiên bản sau khi tải ảnh, gán thời điểm cập nhật trước khi dựng phản hồi và hiện lý do lỗi. | Ảnh trắng thay thế trên Vercel giữ R1/R2. Thay ảnh hợp lệ tạo R3. Trang kia vẫn ở R1 khi mở lại. Ca Playwright trên bản sửa giữ nguyên bản đã duyệt trong khi ảnh thay của trang 1 chờ duyệt và trang 2 giữ phiên bản cũ. |
| Đọc lặp hoặc nghỉ rồi mở lại báo cáo. | Bản đánh giá đầu tiên chỉ lưu trạng thái đúng/sai. Transcript cuối có thể mất một lần lặp và không chứa thời lượng dừng. Một kiểu hiển thị từng che khuất dấu khác. | Lưu hai cờ độc lập theo ID từ trong phiên bản trang. Gắn ngập ngừng vào từ sau khoảng nghỉ, dùng mốc âm thanh khi có và chặn khoảng thời gian do phát giọng trợ lý. | Ca có “Bé mèo mèo đọc” và khoảng nghỉ 1,5 giây giữ “mèo” là từ đọc đúng có dấu lặp, “đọc” có dấu ngập ngừng sau lưu/tải lại/in. Kiểm thử cờ kép trên cùng từ và snapshot có transcript sạch đều đạt. |
| Thoát khỏi câu hỏi cuối bài mà vẫn lưu buổi đọc. | Luồng hỏi chỉ tiến tiếp sau khi xử lý câu trả lời. | Thêm nút bỏ qua đến báo cáo, khóa bản ghi, lưu trạng thái bỏ qua cùng điểm và kết quả đúng/sai để trống. | Playwright đến báo cáo sau một lần bấm. Kiểm thử backend gửi lại cùng thao tác, giữ câu đã trả lời đúng và từ chối câu trả lời đến sau thao tác bỏ qua. |
| Đoạn đọc và dấu khó xem ở lịch sử hoặc bản in. | Các màn dùng nguồn đánh dấu khác nhau. Thống kê đứng trước đoạn chính. | Dùng cùng bằng chứng theo từ, tăng chữ và giãn dòng, ưu tiên đoạn đọc và chú giải trên màn hình và trong bản in. | Đã mở PDF bằng Poppler, thấy màu nền đúng, dấu tím ở “mèo” và gợn sóng ở “đọc”. Ảnh so sánh bên dưới lấy từ cùng một phiên kiểm thử. |
| Mở sách rồi quay lại thư viện. | Thanh tiến trình trước đây nhớ đường dẫn nguồn sau khi kết thúc chuyển trang. Khi quay lại đúng đường dẫn đó, thanh hiện lại dù nội dung đã sẵn sàng. | Gắn thanh vào giao diện chờ của Next.js để vòng đời của điều hướng quyết định thời điểm kết thúc. | Cùng ca Playwright, trước sửa thanh vẫn còn sau 1.500 ms. Sau sửa, từ thao tác quay lại tới thấy sách là 81 ms desktop và 123 ms mobile, đo được 0 thanh sau lần lượt 12 ms và 9 ms tiếp theo. Đây là một lượt ở mỗi kích thước. |

## Tích hợp với PR #274

Bản tích hợp dựa trên `main` tại `1fc55073`. Ngưỡng ngập ngừng trong buổi đọc và đánh giá cuối là 2 giây. Khoảng nghỉ giữa hai câu và thời gian phát giọng thầy/cô được loại khỏi phép đo giữa hai đoạn. Cờ tự sửa, đọc lặp và ngập ngừng có thể cùng được lưu theo ID từ. Các phép đo và ảnh của nhánh trước khi tích hợp được giữ bên dưới để đối chiếu.

## Dữ liệu dịch vụ thật

- Tệp 0 byte bị từ chối trong khoảng 143 ms. Ảnh trắng và ảnh chỉ có hình cho kết quả không tìm được chữ. Trong lô hỗn hợp, ảnh trắng lỗi còn ảnh có chữ đạt 100% và chờ duyệt. OCR ảnh A trả đúng “Bé mang sách đến lớp.” Ảnh thứ hai cho “Trời xanh và nắng c g đẹp.” Tệp lỗi vẫn chiếm số trang trong sách thử đầu tiên.
- Với sách thử thứ hai, hai ảnh hợp lệ tạo đúng trang 1 và 2. Đã đối chiếu trực tiếp ảnh A, văn bản “Bé mang sách đến lớp.”, kiểm tra chính tả và an toàn trước khi xác minh R1. Chạy lại tạo R2 chờ duyệt. Thay ảnh trắng giữ lịch sử R1/R2. Thay ảnh B tạo R3 chờ duyệt, mở lại cho đúng văn bản “Bầu trời xanh biếc.”. Sau tải lại, R1 vẫn là bản hiện hành đã xác minh. Khi chuyển sang trang 2 trong lúc xử lý, trang này vẫn là “Trời xanh.”.
- Trên Vercel trước sửa, một lượt mở chi tiết sách mất khoảng 4.730 ms. Khi quay lại, nội dung xuất hiện sau 86 ms và vẫn còn thanh xanh. Chưa có phép đo cùng điều kiện để kết luận thời gian mở chi tiết trên Vercel đã giảm.
- Trong phiên demo Chromium trên Vercel, dùng TTS tiếng Việt tạo hai phần âm thanh và đưa vào luồng microphone Web Audio, cách nhau 1,5 giây. Trước khi phát, màn hình ghi nhận 0/213 từ. Sau khi phát “1. Đọc Đọc … Đơn xin vào”, màn hình đạt 5/213 từ, đánh dấu “Đọc” lặp và chuyển con trỏ đến “Đội”. Giao diện bản đang chạy chưa thể hiện ngập ngừng tại “Đơn”.
- Đã đưa bảy mẫu WAV qua bộ nhận dạng tiếng Việt cục bộ, có trả mốc đầu/cuối từng từ. Câu chuẩn và câu lặp “mang” được chép đúng. Với 450 ms và 1.500 ms im lặng chèn thêm, STT đo khoảng nghỉ trước “sách” lần lượt 0,85 s và 1,89 s, hai phía của ngưỡng 1 s. Với ca kết hợp, STT thêm tiếng “tính” trước khoảng nghỉ 1,50 s. Ca tự sửa ra “bé mang cặp sách đến lớp”. Ca “Bé đi từ từ” thành “mẹ đi từ từ”, giữ được hai tiếng “từ”. Đây là kết quả nhận dạng WAV riêng, chưa chứng minh lời phản hồi của giáo viên trong bảy ca.

## Ảnh cùng đoạn đọc

| Màn hình | Desktop | Điện thoại mô phỏng |
|---|---|---|
| Cuối buổi | [Ảnh](desktop-end-of-session.png) | [Ảnh](mobile-end-of-session.png) |
| Lịch sử sau tải lại | [Ảnh](desktop-history.png) | [Ảnh](mobile-history.png) |
| Bản in PDF của lịch sử | [PDF](desktop-report.pdf) · [Trang đã mở](desktop-print.png) | [PDF](mobile-report.pdf) |

## Giới hạn đối chiếu

- Lịch sử và PDF trên bản sửa dùng phiên lưu qua API kiểm thử. Chưa đối chiếu cùng phiên lưu thật qua đăng xuất rồi đăng nhập lại. Phiên cũ chỉ có số đếm hiển thị tổng. Khi có chỉ số vị trí, báo cáo khôi phục dấu theo vị trí.
- Đã chạy thêm ca kiểm thử giao diện với mốc từ trong kết quả nhận dạng trực tiếp và sự kiện gửi lặp. Dấu ngập ngừng xuất hiện ngay trước khi dừng mic và được lưu cùng từ.
- Trên commit `7db95dfd`, 12 ca Playwright đạt trên desktop/mobile, gồm từ chối mic không sinh lỗi, tải lại không tự bật mic và luyện lại đúng không đổi kết quả ban đầu.
- Các ca âm thanh sử dụng giọng tổng hợp. Chưa xác nhận bằng giọng trẻ hoặc nghe trực tiếp chất giọng thầy/cô. Không thể suy ra khoảng nghỉ khi nguồn chỉ có transcript và không gửi thời gian âm thanh.
- Trên Vercel, đổi nhanh bốn bộ lọc hoàn tất với bộ lọc cuối được chọn. Một lượt thử cho kết quả 3.449 ms để thay đổi yêu thích, 12.543 ms cho muốn đọc và 7.457 ms tới khi lưu xong gói ngoại tuyến hai trang. Giao diện cũ đợi API xác nhận mới phản hồi thao tác bộ sưu tập. Bản sửa phản hồi ngay trên từng nút, cho phép nút khác hoạt động, khôi phục trạng thái khi API báo lỗi và bỏ một lần truy vấn sách trên đường lưu thành công. Khi giữ yêu cầu ghi ở trạng thái chờ trong Playwright, nút phản hồi sau 126 ms trên desktop và 92 ms trên mobile. API trả 409 thì nút phục hồi trạng thái cũ. Phép đo này đo phản hồi giao diện, chưa đo thời gian ghi cơ sở dữ liệu.
- Chưa đo trên mọi tổ hợp hủy mạng, chuyển trang và tải ngoại tuyến. Các số đo chỉ áp dụng cho thao tác và môi trường đã nêu.
