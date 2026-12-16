# Nhắc bé đọc thoải mái

**Phạm vi thử nghiệm tại máy, 16/12/2026.** Trên [Góc thử nghiệm](http://127.0.0.1:3000/reading-lab), chọn **Tư thế đọc**. Mô phỏng hoạt động khi không có camera, mô hình, tài khoản hoặc dữ liệu của bé. Đường dẫn này chỉ có trong môi trường phát triển. Việc theo dõi tư thế chưa bật trong phòng đọc thật.

**Mục đích** là thử xem một lời nhắc nhẹ có hữu ích khi người đọc tiến gần, nghiêng đầu hoặc thu hẹp hai mí mắt trong một khoảng thời gian hay không. Không đo khoảng cách bằng cm, không đánh giá cột sống, không suy diễn mất tập trung và không chấm điểm sức khỏe. Nếu bé thường xuyên nheo mắt hoặc than nhìn mờ, ba mẹ nên đưa bé đi khám mắt. Nheo mắt có thể xuất hiện ở cả [cận thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/nearsightedness-myopia) và [loạn thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/astigmatism). Loạn thị có thể xuất hiện từ khi sinh hoặc phát triển sau đó. Hành vi trong một buổi đọc không cho biết nguyên nhân, số độ hoặc thời điểm khởi phát.

## Dùng thử không cần quay ai

Chọn một trong sáu tình huống, sau đó chọn mốc thời gian. Mỗi nút phát lại một chuỗi số giả lập qua [cùng bộ quy tắc](../../../frontend/lib/reading-lab/comfort-monitor.ts) với camera. Trẻ không cần đợi thời gian thật và không phải làm theo tư thế trong hình.

| Tình huống | Lúc đầu | Sau 4 giây | Lặp lại sớm | Sau khi nghỉ |
| --- | --- | --- | --- | --- |
| Lại gần | Chưa nhắc | Gợi ý lùi ra hoặc phóng to chữ | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Nghiêng đầu | Chưa nhắc | Gợi ý chỉnh màn hình | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Nheo mắt | Chưa nhắc | Gợi ý nghỉ hoặc đổi ánh sáng | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Chớp mắt ngắn | Không nhắc | Không nhắc | Không nhắc | Không nhắc |
| Hai người hoặc thiếu sáng | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Tạm ngừng nhận xét khi tín hiệu vẫn không rõ |

## Bật camera thử nghiệm

Chỉ thử ở nơi riêng tư với một người trong khung. Mở **Thử với camera trước (tùy chọn)**, đọc thông báo và chỉ đánh dấu khi cả ba mẹ lẫn bé đều muốn thử. Bấm **Bật camera trước**. Trong khi tải tài nguyên hoặc chờ quyền, có thể chọn **Hủy bật camera**. Từ chối không cản trở mô phỏng.

Khi có hình xem trước, giữ thiết bị cố định, ngồi theo cách thoải mái rồi nhìn vào giữa màn hình vài giây để lấy mốc. Không yêu cầu trẻ tiến sát hoặc cố nheo mắt. Bấm **Tắt camera**, đóng bảng, đổi mục thử hoặc chuyển ứng dụng để dừng. Nếu đã đổi tư thế ngồi hoặc vị trí đặt máy, tắt rồi lấy mốc mới.

Hai ô đánh dấu chỉ là cách hỏi ý kiến trong bản thử. Chúng không xác minh người đánh dấu và chưa phải cơ chế quản lý sự đồng ý có thể dùng trong trường học. Không sử dụng quyền camera của tính năng quét sách hoặc của [nhắc vắng mặt](../../../frontend/hooks/use-reading-presence.ts) làm sự đồng ý cho mục đích khác. Xem [đề xuất thử nghiệm tại trường](HANH_VI_VA_SU_PHAM.md) trước khi cân nhắc thử với trẻ.

## Dữ liệu đi đâu

1. [Giao diện thử](../../../frontend/components/reading-lab/comfort-lab.tsx) không tự khởi động mô hình. [Bộ điều khiển](../../../frontend/lib/reading-lab/comfort-camera.ts) kiểm tra khả năng xử lý khi người dùng bấm bật. Nếu thiếu chức năng cần thiết hoặc máy báo tối đa hai luồng xử lý hay 2 GB bộ nhớ, giữ camera tắt. Đây là lựa chọn thận trọng cho bản thử, có thể loại nhầm thiết bị vẫn đủ sức chạy.
2. [Tiến trình phân tích riêng](../../../frontend/lib/reading-lab/comfort-vision-worker.mjs) tải mã, mô hình và WebAssembly từ cùng địa chỉ phục vụ trang. Ứng dụng chỉ hỏi quyền camera sau khi mô hình sẵn sàng. Yêu cầu camera trước với âm thanh tắt. Không mở camera sau để thay thế khi yêu cầu thất bại.
3. Mỗi lần chỉ chuyển một khung, cạnh dài tối đa 320 điểm ảnh, tối đa khoảng 2,5 khung mỗi giây. Tiến trình riêng tính ánh sáng và các tỷ lệ từ mốc hình học, đóng khung đã dùng, chỉ trả về các tỷ lệ hoặc trạng thái thiếu dữ kiện. Không ghi hình, không tạo mẫu danh tính, không chép ảnh hoặc tọa độ vào nhật ký, bộ nhớ lưu trữ hay tài khoản. Khung xem trước và dữ liệu tạm có trong bộ nhớ khi chạy.
4. Khi dừng, mã kết thúc tiến trình phân tích, hủy hẹn giờ, dừng từng luồng hình và tháo hình xem trước. Nếu người dùng đã hủy mà trình duyệt cấp quyền muộn, luồng vừa được cấp cũng bị dừng. Ứng dụng không thể tự đóng mọi hộp thoại quyền của hệ điều hành. Đọc [quyền truy cập thiết bị](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [sự kiện trang bị ẩn](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event) và [giới hạn của việc dừng một luồng](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/stop).
5. [Thông báo của MediaPipe](https://developers.google.com/edge/mediapipe/solutions/privacy) phân biệt xử lý hình tại máy với việc gửi chỉ số sử dụng. Bản thử giới hạn yêu cầu tải của tiến trình riêng vào hai tài nguyên nhị phân cùng nguồn, chỉ cho đọc trong lúc khởi tạo, không gửi thông tin xác thực, không theo chuyển hướng và không dùng đường tải XMLHttpRequest dự phòng. Mã gói được ghim phiên bản, không tải từ máy chủ bên ngoài vào lúc mở camera. Phải kiểm tra lại khi thay phiên bản. Trước khi phát hành, cần rà soát [điều khoản](https://developers.google.com/edge/mediapipe/legal/tos), chính sách mạng riêng cho tiến trình và danh mục dữ liệu cùng người phụ trách quyền riêng tư.

## Quy tắc quan sát và phản biện

[MediaPipe Face Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker?tab=Web) cung cấp các mốc trên khuôn mặt. Bản thử đặt giới hạn hai khuôn mặt để có thể từ chối nhận xét khi thấy nhiều người. Tắt đầu ra biểu cảm và ma trận biến đổi. [Thẻ mô hình FaceMesh V2](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Face%20Mesh%20V2.pdf) nêu mục đích chính là ứng dụng thực tế tăng cường và cảnh báo về góc nhìn, độ sáng, chuyển động, che khuất. Không có cơ sở để xem đây là thiết bị khám mắt.

Mọi con số dưới đây là **tham số thử nghiệm giao diện**, chưa được hiệu chuẩn cho trẻ em Việt Nam.

| Tín hiệu | Cách tính trong bản thử | Lý do có thể sai |
| --- | --- | --- |
| Mốc ban đầu | Trung vị của ít nhất 7 khung hợp lệ trong ít nhất 2,4 giây với kích thước và góc đầu tương đối ổn định. | Nếu đã ngồi quá sát khi lấy mốc, hệ thống có thể không nhắc. Một người khác thay chỗ mà không có gián đoạn có thể bị so với mốc cũ. |
| Tiến gần tương đối | So độ dài đường nối hai khóe mắt ngoài chia chiều rộng ảnh với mốc ban đầu. Thử nhắc từ mức tăng 24%. | Camera tự phóng, cắt ảnh, người dùng di chuyển máy hay xoay mặt đều có thể thay đổi tỷ lệ. |
| Nghiêng đầu | So góc của đường nối hai khóe mắt ngoài với góc ban đầu. Thử từ chênh lệch 14 độ. | Máy nghiêng tạo ra tín hiệu tương tự. Không thấy vai, lưng hoặc chân. Không có kết luận về tư thế toàn thân. |
| Hai mắt hẹp hơn | Mỗi mắt lấy khoảng cách giữa hai mí chia bề rộng mắt. Thử khi cả hai cùng còn trên 20% và dưới 65% mốc riêng. | Cười, kính phản quang, chói, nhìn xuống, nét mặt và góc máy đều ảnh hưởng. [Nghiên cứu về độ mở mắt](https://cmp.felk.cvut.cz/ftp/articles/cech/Soukupova-CVWW-2016.pdf) chỉ gợi ý cách đo hình học. Đây là biến thể đơn giản, không dùng để đếm chớp mắt hoặc phát hiện bệnh. |

Cần cùng một thay đổi kéo dài ít nhất 4 giây mới nhắc. Lời nhắc xuất hiện tối đa khoảng 5 giây, rồi nghỉ ít nhất 90 giây kể từ lần nhắc trước. Tình huống kéo dài liên tục không tạo lời nhắc lặp. Khi mất dấu, hình quá tối hoặc quá sáng, thấy nhiều người, đổi tỷ lệ khung hình hoặc ngắt quãng quá 1,1 giây, bỏ mốc để lấy lại. Nếu hình đứng hoặc một lượt phân tích treo khoảng 4 giây, dừng và trả người dùng về mô phỏng. Không có lời nhắc không có nghĩa mắt hoặc tư thế đã được đánh giá là bình thường.

## Cài đặt và tái kiểm tra

Từ thư mục gốc, dùng Node theo yêu cầu của dự án. Mô phỏng không cần lệnh tải tài nguyên. Khi chuẩn bị phần camera lần đầu, [mã cài đặt](../../../frontend/scripts/prepare-reading-lab-vision.mjs) tải [gói npm chính thức 1.4.0](https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.4.0.tgz) và [Face Landmarker float16 v1](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task), kiểm tra SHA-256 của gói và từng tệp được chọn. Giữ LICENSE và NOTICE tại máy. Không thay đổi phụ thuộc ứng dụng. Chạy lại lệnh đầu khi sửa mã tiến trình riêng. Chế độ kiểm tra chỉ đọc tệp hiện có.

~~~powershell
node frontend/scripts/prepare-reading-lab-vision.mjs
node frontend/scripts/prepare-reading-lab-vision.mjs --check
npm.cmd --prefix frontend run test -- tests/reading-lab/comfort-camera.test.tsx tests/reading-lab/comfort-monitor.test.ts
~~~

Với máy chủ phát triển đang chạy tại cổng 3000, chạy bài thử trình duyệt dưới đây. [Kịch bản Chromium](../../../frontend/tests/reading-lab/comfort-browser.mjs) thay quyền camera bằng nguồn hình nhân tạo, chặn truy cập ngoài địa chỉ cục bộ và kiểm tra các tài nguyên đã tải.

~~~powershell
node frontend/tests/reading-lab/comfort-browser.mjs
~~~

**Bốn tình huống trên Chromium đã chạy đạt với nguồn hình nhân tạo.** Khi giả lập máy có hai luồng xử lý ở 360 px, trang không tải mô hình và không xin quyền. Khi từ chối quyền ở 390 px, trang không xử lý khung hình. Khi chuyển trang sang nền ở 390 px hoặc chuyển sang mục Cùng đọc ở 1.366 px, luồng hình đang chạy đều dừng. Không ghi nhận yêu cầu ra ngoài địa chỉ cục bộ trong cả bốn tình huống. Các kích thước này là khung nhìn trên máy tính.

**Điều kiểm chứng được và điều còn thiếu.** Dữ liệu số giả kiểm tra mốc, chống nhắc dồn, chớp ngắn, nút dừng và quyền trả muộn. Trong lần chạy tiến trình thật với khung xám, đen rồi xám, bộ phân tích trả lần lượt “không thấy mặt”, “ánh sáng không phù hợp”, “không thấy mặt”. Quan sát hơn 65 giây ghi nhận năm tài nguyên cục bộ gồm tiến trình, gói xử lý, tệp mô hình, mã nạp và WebAssembly. Đây là kiểm tra đường truyền và vòng đời. Chưa đo mức báo nhầm trên khuôn mặt thật, người đeo kính, trẻ có nhu cầu hỗ trợ, thiết bị di động hoặc môi trường trong trường. Chưa xác nhận mức tiêu thụ pin và ảnh hưởng tới nhận dạng giọng khi chạy đồng thời.

**Điều kiện trước khi xét mở rộng.** Thử độc lập với người lớn tự nguyện trước, so với ghi nhận của người quan sát và đối chứng không camera có cùng nút phóng to, nghỉ mắt. Đo số lời nhắc sai trên thời gian sử dụng, tỷ lệ không đủ dữ kiện, thời gian để tắt, chi phí pin, độ trễ nút đọc và số lần lời nhắc làm mất mạch. Dừng nếu phát hiện dữ liệu rời thiết bị trái mô tả, camera không tắt, bé thấy khó chịu, ứng dụng chậm đi đáng kể hoặc lời nhắc không giúp ích hơn cách để bé tự chọn.
