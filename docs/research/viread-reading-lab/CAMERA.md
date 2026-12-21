# Nhắc bé đọc thoải mái

**Bản thử ngày 21/12/2026.** Trong ứng dụng, chọn hồ sơ rồi chạm bìa hoặc mở buổi đọc, tìm biểu tượng kính **Đọc dễ hơn**. Trên [Góc thử nghiệm](http://localhost:3000/reading-lab), chọn **Tư thế đọc** để thử các tình huống mà không cần camera, mô hình, tài khoản hay dữ liệu của bé. Chỉ đường dẫn trình diễn được giới hạn ở môi trường phát triển.

**Mục đích** là thử xem một lời nhắc nhẹ có hữu ích khi người đọc tiến gần, nghiêng đầu hoặc thu hẹp hai mí mắt trong một khoảng thời gian hay không. Không đo khoảng cách bằng cm, không đánh giá cột sống, không suy diễn mất tập trung và không chấm điểm sức khỏe. Nếu bé thường xuyên nheo mắt hoặc than nhìn mờ, ba mẹ nên đưa bé đi khám mắt. Nheo mắt có thể xuất hiện ở cả [cận thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/nearsightedness-myopia) và [loạn thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/astigmatism). Loạn thị có thể xuất hiện từ khi sinh hoặc phát triển sau đó. Hành vi trong một buổi đọc không cho biết nguyên nhân, số độ hoặc thời điểm khởi phát.

## Trong buổi đọc

1. Chọn **Phóng to từng cụm** nếu bé muốn chữ lớn. Tùy chọn này dùng được ngay cả khi máy thiếu camera hoặc không cài mô hình. Bé vẫn ở cụm hiện tại trong chế độ đọc thử.
2. Nếu cùng muốn thử, ba mẹ và bé lần lượt xác nhận, rồi chọn **Bật cho lượt này**. Tự phóng to là lựa chọn riêng, mặc định tắt. Nếu chọn, chữ chỉ tự to lên một lần khi có nhắc nhìn gần hoặc mắt hẹp hơn. Nút **Cỡ cũ** trả về cách hiển thị trước đó mà vẫn ở đúng cụm. Nút này còn sẵn khi lời nhắc đã ẩn. Nút **Tắt camera** ở thanh đọc dừng ngay cả trong lúc chuẩn bị. Chuyển ứng dụng hoặc rời bài cũng dừng. Không tự bật lại sau đó.
3. Chỉ sau ba lần nhắc cùng loại trong 10 phút, ViRead mới để lại **một lời nhắn** ở mục Tổng quan của hồ sơ đang đọc. Hai lần phải có ít nhất 2 giây trở lại mốc với mắt mở và cách nhau ít nhất 90 giây. Không cộng dồn nghiêng đầu, một thay đổi kéo dài, lần chớp mắt, hai loại thay đổi khác nhau hay hai lần hiệu chuẩn. Không thay đổi điểm hay dừng buổi vì một tín hiệu tư thế.
4. [Lời nhắn](../../../frontend/lib/reading/comfort-note.ts) nằm trong bộ nhớ của thẻ hiện tại. Chỉ mở được theo đúng tài khoản và hồ sơ, xóa được ngay, tự hết hạn sau hai giờ và mất khi tải lại trang, đóng thẻ hoặc đổi tài khoản. Không có thư điện tử, thông báo đẩy, lịch sử sức khỏe hay đồng bộ sang điện thoại khác. Điều này cũng có nghĩa phụ huynh có thể bỏ lỡ lời nhắn.
5. Thiết lập [nhắc vắng mặt](../../../frontend/hooks/use-reading-presence.ts) có sẵn là mục đích riêng. Trong buổi có chấm, khi đang kiểm tra cài đặt này hoặc đã dành camera cho nó, không mở thêm luồng nhắc tư thế. Đóng cửa sổ cài đặt hay tạm dừng không xóa lựa chọn lọc tiếng ù của buổi đọc.

Các ô xác nhận thể hiện lựa chọn tại chỗ, chưa xác minh tư cách phụ huynh. Đây là mẫu thử có người lớn đồng hành. Trước thí điểm cần rà soát cơ chế xác nhận, quyền rút lại và cách bảo vệ thông tin trẻ theo [Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15](https://datafiles.chinhphu.vn/cpp/files/vbpq/2025/7/91qh.signed.pdf#page=14). Không lấy việc chọn ô làm bằng chứng đủ điều kiện triển khai trong trường.

Xem [bảng lựa chọn ở máy tính](camera-consent-desktop.png) và [lời nhắc ở khổ 320 px](camera-hint-mobile.png). Ảnh chụp khi thử dùng hồ sơ hư cấu và tín hiệu mô phỏng. Trong ảnh máy tính, người thử đã chọn cả ba ô. Các ô đều để trống khi vừa mở.

## Dùng thử không cần quay ai

Chọn một trong chín tình huống, sau đó chọn mốc thời gian. Mỗi nút phát lại một chuỗi số giả lập qua [cùng bộ quy tắc](../../../frontend/lib/reading-lab/comfort-monitor.ts) với camera. Trẻ không cần đợi thời gian thật và không phải làm theo tư thế trong hình.

| Tình huống | Lúc đầu | Sau 12 giây | Lặp lại sớm | Sau khi nghỉ |
| --- | --- | --- | --- | --- |
| Lại gần | Chưa nhắc | Gợi ý lùi ra hoặc phóng to chữ | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Nghiêng đầu | Chưa nhắc | Gợi ý chỉnh màn hình | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Nheo mắt | Chưa nhắc | Gợi ý nghỉ hoặc đổi ánh sáng | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Chớp mắt ngắn | Không nhắc | Không nhắc | Không nhắc | Không nhắc |
| Cúi đọc | Không nhắc | Không nhắc về mí | Không nhắc | Không nhắc |
| Hạ thấp đầu | Chưa nhắc | Gợi ý thả lỏng vai, nâng đầu | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Gần sát khung, đã có mốc | Chưa nhắc | Chỉ nhắc độ gần | Không nhắc dồn | Cho phép nhắc lại nếu lặp đủ lâu |
| Hai người | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Chờ một người trong hình rồi lấy lại mốc |
| Thiếu sáng | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Tạm ngừng nhận xét | Chờ ánh sáng phù hợp rồi lấy lại mốc |

Trong mục **Khi nào ba mẹ thấy lời nhắn?**, chọn **Lại gần** hoặc **Nheo mắt**. So sánh ba lần riêng biệt với một lần duy nhất. Bảng chạy lại 204 giây mô phỏng qua cùng bộ quy tắc của ứng dụng. Ba mốc 12, 108 và 204 giây giúp người xem phân biệt ba sự kiện với một sự kiện kéo dài. Chuyển sang **Chớp mắt** rồi **Nghiêng đầu** để xem vì sao không có lời nhắn phụ huynh. Tính năng trình diễn không ghi lời nhắn vào trang thật.

## Bật camera trong Góc thử nghiệm

Chỉ thử ở nơi riêng tư với một người trong khung. Mở **Thử với camera trước (tùy chọn)**, đọc thông báo và chỉ đánh dấu khi cả ba mẹ lẫn bé đều muốn thử. Bấm **Bật camera trước**. Trong khi tải tài nguyên hoặc chờ quyền, có thể chọn **Hủy bật camera**. Từ chối không cản trở mô phỏng.

Khi có hình xem trước, giữ thiết bị cố định, ngồi theo cách thoải mái rồi nhìn vào giữa màn hình vài giây để lấy mốc. Không yêu cầu trẻ tiến sát hoặc cố nheo mắt. Bấm **Tắt camera**, đóng bảng, đổi mục thử hoặc chuyển ứng dụng để dừng. Nếu đã đổi tư thế ngồi hoặc vị trí đặt máy, chọn **Lấy lại mốc ngồi** để lấy mốc mới.

Hai ô đánh dấu chỉ là cách hỏi ý kiến trong bản thử. Chúng không xác minh người đánh dấu và chưa phải cơ chế quản lý sự đồng ý có thể dùng trong trường học. Không sử dụng quyền camera của tính năng quét sách hoặc của [nhắc vắng mặt](../../../frontend/hooks/use-reading-presence.ts) làm sự đồng ý cho mục đích khác. Xem [đề xuất thử nghiệm tại trường](HANH_VI_VA_SU_PHAM.md) trước khi cân nhắc thử với trẻ.

## Dữ liệu đi đâu

1. [Giao diện thử](../../../frontend/components/reading-lab/comfort-lab.tsx) chỉ tải mô hình sau khi ba mẹ và bé đồng ý rồi bấm bật. [Bộ điều khiển](../../../frontend/lib/reading-lab/comfort-camera.ts) giữ camera tắt nếu trình duyệt thiếu chức năng cần thiết, báo dưới hai luồng xử lý hoặc dưới 2 GB bộ nhớ. Trình duyệt có thể [báo ít luồng hơn thực tế](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/hardwareConcurrency) và [làm tròn dung lượng bộ nhớ](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/deviceMemory). Ở mức hai luồng hoặc 2 GB, ViRead thử lấy hình thưa hơn, giữ độ chi tiết cho khuôn mặt nhỏ và tự dừng khi xử lý bị kẹt. Mô phỏng thông số trình duyệt chưa thay thế phép đo trên điện thoại thật.
2. [Tiến trình phân tích riêng](../../../frontend/lib/reading-lab/comfort-vision-worker.mjs) tải mã, mô hình và WebAssembly từ cùng địa chỉ phục vụ trang. Ứng dụng chỉ hỏi quyền camera sau khi mô hình sẵn sàng. ViRead yêu cầu camera trước và tắt âm thanh. Nếu máy tính không báo hướng webcam và trình duyệt từ chối riêng ràng buộc này, ViRead thử một lần với ưu tiên hướng trước. Trên điện thoại, ViRead vẫn yêu cầu camera trước. Nếu thiết bị báo hướng khác hoặc người dùng từ chối quyền, ViRead dừng.
3. Mỗi lần chỉ chuyển một khung. Lượt đầu dùng cạnh dài tối đa 640 điểm ảnh. Khi khuôn mặt ở xa, ViRead có thể đọc khung mới ở tối đa 960 điểm ảnh nếu camera cung cấp đủ độ phân giải. Khi mặt đủ rõ, kích thước giảm còn 384 hoặc 320 điểm ảnh. Trong lúc lấy mốc và ở Góc thử nghiệm, ViRead phân tích tối đa 5 khung mỗi giây. Khi đọc ổn định, nhịp giảm còn khoảng 2,5 khung mỗi giây. Tiến trình riêng tính ánh sáng và các tỷ lệ từ mốc hình học, đóng khung đã dùng, chỉ trả về các tỷ lệ hoặc trạng thái thiếu dữ kiện. Không ghi hình, không tạo mẫu danh tính, không chép ảnh hoặc tọa độ vào nhật ký, bộ nhớ lưu trữ hay tài khoản. Khung xem trước và dữ liệu tạm có trong bộ nhớ khi chạy.
4. Khi dừng, mã kết thúc tiến trình phân tích, hủy hẹn giờ, dừng từng luồng hình và tháo hình xem trước. Nếu người dùng đã hủy mà trình duyệt cấp quyền muộn, luồng vừa được cấp cũng bị dừng. Ứng dụng không thể tự đóng mọi hộp thoại quyền của hệ điều hành. Đọc [quyền truy cập thiết bị](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [sự kiện trang bị ẩn](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event) và [giới hạn của việc dừng một luồng](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/stop).
5. [Thông báo của MediaPipe](https://developers.google.com/edge/mediapipe/solutions/privacy) phân biệt xử lý hình tại máy với việc gửi chỉ số sử dụng. Bản thử giới hạn yêu cầu tải của tiến trình riêng vào hai tài nguyên nhị phân cùng nguồn, chỉ cho đọc trong lúc khởi tạo, không gửi thông tin xác thực, không theo chuyển hướng và không dùng đường tải XMLHttpRequest dự phòng. Mã gói được ghim phiên bản, không tải từ máy chủ bên ngoài vào lúc mở camera. Phải kiểm tra lại khi thay phiên bản. Trước khi phát hành, cần rà soát [điều khoản](https://developers.google.com/edge/mediapipe/legal/tos), chính sách mạng riêng cho tiến trình và danh mục dữ liệu cùng người phụ trách quyền riêng tư.

## Quy tắc quan sát và phản biện

[MediaPipe Face Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker?tab=Web) cung cấp các mốc trên khuôn mặt. Bản thử đặt giới hạn hai khuôn mặt để có thể từ chối nhận xét khi thấy nhiều người. Tắt đầu ra biểu cảm và ma trận biến đổi. [Thẻ mô hình FaceMesh V2](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Face%20Mesh%20V2.pdf) nêu mục đích chính là ứng dụng thực tế tăng cường và cảnh báo về góc nhìn, độ sáng, chuyển động, che khuất. Không có cơ sở để xem đây là thiết bị khám mắt.

Mọi con số dưới đây là **tham số thử nghiệm giao diện**, chưa được hiệu chuẩn cho trẻ em Việt Nam.

| Tín hiệu | Cách tính trong bản thử | Lý do có thể sai |
| --- | --- | --- |
| Mốc ban đầu | Trung vị của ít nhất 7 khung liên tiếp, ổn định trong ít nhất 1,2 giây. Khi đổi độ phân giải, khung đầu lệch bị loại khỏi cả phép tính và thời gian chờ. | Nếu đã ngồi quá sát khi lấy mốc, hệ thống có thể không nhắc. Một người khác thay chỗ mà không có gián đoạn có thể bị so với mốc cũ. |
| Tiến gần tương đối | So độ dài đường nối hai khóe mắt ngoài chia chiều rộng ảnh với mốc ban đầu. Thử nhắc từ mức tăng 24%. | Camera tự phóng, cắt ảnh, người dùng di chuyển máy hay xoay mặt đều có thể thay đổi tỷ lệ. |
| Nghiêng đầu | So góc của đường nối hai khóe mắt ngoài với góc ban đầu. Thử từ chênh lệch 14 độ. | Máy nghiêng tạo ra tín hiệu tương tự. Không thấy vai, lưng hoặc chân. Không có kết luận về tư thế toàn thân. |
| Hai mắt hẹp hơn | Mỗi mắt lấy khoảng cách giữa hai mí chia bề rộng mắt. Thử khi cả hai cùng còn trên 20% và dưới 65% mốc riêng. | Cười, kính phản quang, chói, nhìn xuống, nét mặt và góc máy đều ảnh hưởng. [Nghiên cứu về độ mở mắt](https://cmp.felk.cvut.cz/ftp/articles/cech/Soukupova-CVWW-2016.pdf) chỉ gợi ý cách đo hình học. Đây là biến thể đơn giản, không dùng để đếm chớp mắt hoặc phát hiện bệnh. |

Cần cùng một thay đổi kéo dài ít nhất 12 giây mới nhắc. Lời nhắc xuất hiện tối đa khoảng 5 giây, rồi nghỉ ít nhất 90 giây kể từ lần nhắc trước. Tình huống kéo dài liên tục không tạo lời nhắc lặp. Khi mất dấu, hình quá tối hoặc quá sáng, thấy nhiều người, đổi tỷ lệ khung hình hoặc ngắt quãng quá lâu, ViRead bỏ mốc để lấy lại. Giới hạn gián đoạn thường là 1,1 giây, có thể tăng đến 1,6 giây theo thời gian xử lý khung trước. Bỏ qua kết quả mất hơn 1,4 giây. Nếu hình đứng hoặc một lượt phân tích treo khoảng 4 giây, camera dừng. ViRead có thể im lặng vì thiếu dữ kiện.

Khi camera đã phát hình nhưng không có mốc ổn định liên tục trong 30 giây, ViRead tắt camera và để bé đọc tiếp. Thông báo tự ẩn sau 6 giây. Trong Góc thử nghiệm, người lớn có 2 phút để căn góc máy. Việc tải mô hình và chờ cấp quyền không tính vào thời gian này. Mốc ở xa vẫn dùng được để so độ lớn của khuôn mặt, kể cả khi chưa đủ rõ để xem mí mắt. Muốn bật lại cần cả hai người đồng ý lần nữa.

## Khuôn mặt nhỏ và chớp mắt

Nếu hai mí cùng hẹp trong lúc đọc, một khung nhắm cả hai mắt có thể tạm ngắt phép tính. Chỉ nối lại khi khung trước và sau đều cho thấy hai mí hẹp ở cùng góc và khoảng cách, mỗi khung cách khung nhắm mắt tối đa 450 ms. Cả hai khoảng này đều bị trừ khỏi 12 giây. Chuỗi có gián đoạn chỉ dùng cho lời nhắc tại chỗ, không tính vào lời nhắn cho ba mẹ.

Trong [tám video EyeBlink8](https://www.blinkingmatters.com/research) của bốn người, lấy mẫu cách nhau khoảng 400 ms. Trong 5.930 khung có nhãn nhìn rõ cả hai mắt, số khung so được với mốc tăng từ 4.473 ở bản cũ dùng cạnh 320 px lên 5.749 khi tự chọn độ phân giải. Không có lời nhắc về mí trong 314 khung có nhãn chớp. Bộ nhận diện vẫn trả về điểm trên mặt ở 4 trong 6 khung bị che tự nhiên. Kết quả này chưa chứng minh khả năng nhận diện nheo mắt kéo dài.

Thử riêng hai đoạn ở giây 0 và 60 của mỗi video. Thu nhỏ để hai khóe mắt ngoài cách nhau khoảng 26 px trên khung rộng 640 px. Từ giây 5,2, tăng dần kích thước lên 1,56 lần. ViRead nhắc đúng **14/16** lần kéo dài, không nhắc sớm. Ở hai lượt bỏ sót, một lượt mất dấu trong 9 khung, lượt còn lại mất dấu ở 1 khung. Không có lời nhắc trong **64** lượt đối chứng gồm giữ nguyên, ghé gần 2,4 giây, che mắt hoặc ghép thêm người. Không dùng mốc nhỏ để so mí mắt hay gửi lời nhắn. Các đoạn lặp cùng người và không cho biết khoảng cách thực theo cm.

Khi khuôn mặt nhỏ, ViRead kiểm tra thêm sáu vùng dọc rìa khung hình để tìm người thứ hai, kể cả khi người đọc vừa tiến gần. Nếu các vùng cho kết quả mâu thuẫn, ViRead tạm ngừng nhận xét. Trong 1.458 khung ghép thêm người hoặc che mắt có chủ đích, không khung nào được chấp nhận để đo. Phép thử này dùng biến đổi nhân tạo, tách riêng với các khung bị che tự nhiên ở trên.

[Kết quả gộp](camera-video.json) ghi mã kiểm tra nguồn và chương trình. Để lặp lại, chuẩn bị mô hình như bên dưới và lưu bản gốc EyeBlink8 tại `.cache/reading-research/blink28/eyeblink8.zip`. [Chương trình](../../../scripts/benchmark_viread_blinks.py) cần Python có PyAV, OpenCV, NumPy, cùng Node 24 và Chromium của Playwright. Chạy cả hai nhóm với `--split first` và `--split second`.

~~~powershell
python scripts/benchmark_viread_blinks.py --split first --edge 640 --adaptive
python scripts/benchmark_viread_blinks.py --split first --edge 640 --adaptive --small-face --start-ms 0
python scripts/benchmark_viread_blinks.py --split first --edge 640 --adaptive --small-face --start-ms 60000
~~~

### Thử lại với mốc 12 giây

Bản đang chạy lấy được mốc trong 504 chuỗi dựng từ hai ảnh người lớn, tổng cộng 19.856 khung. Trong 136 chuỗi tiến gần hoặc nghiêng kéo dài, ViRead nhắc đúng loại 136 lần, không lần nào trước 12 giây. Có 288 chuỗi đối chứng đủ dài để có thể phát lời nhắc, không chuỗi nào bị nhắc. Tách riêng 80 chuỗi chỉ có 6 khung thử vì chúng quá ngắn để kiểm tra nhắc nhầm. Đây là phép kiểm lặp lại trên ảnh tĩnh. Các đoạn video chuyển động ở trên khó hơn và còn hai lần bỏ sót.

Trong [báo cáo](camera-framing.json), mục `current` ghi kết quả từng nhóm. Với mỗi ảnh mẫu bên dưới, chạy `benchmark-reading-vision.mjs` với `--edge 640 --adaptive` trước. Sau đó thử ở cả cạnh 640 và 960 với `--adaptive --distance`, lần lượt không thêm tùy chọn, thêm `--framing`, rồi thêm `--seated-motion`.

## Thử nghiệm ban đầu với ảnh người lớn

Camera có thể bỏ sót một người vừa tiến gần vì trán hoặc cằm vượt khung. Ngược lại, góc đầu thay đổi khi cúi xuống sách khiến hai mí có vẻ hẹp. Hai trường hợp cần cách xử lý khác nhau. [Nghiên cứu về tư thế nhìn và mí mắt](https://pubmed.ncbi.nlm.nih.gov/20098897/) cho thấy độ mở mí thay đổi theo hướng nhìn. Nghiên cứu đó không cung cấp ngưỡng cho trẻ trên webcam.

- Bộ phân tích đọc từng ảnh độc lập. Mỗi lần lấy trung vị của ba khoảng cách giữa các cặp mí mỗi bên, chiếu vuông góc với trục mắt. Khi tỷ lệ vị trí mũi so với đường mắt chênh quá 0,08 so với mốc, tạm bỏ nhận xét về mí. Góc đầu chỉ là dấu hiệu gây nhiễu, không cho biết trẻ đang nhìn từ nào.
- Kiểm tra vùng quanh từng mắt trên lưới 24 × 18. Bỏ hai đầu 5% của phân bố độ sáng trước khi so độ tương phản. Nếu một mắt bị che, ngược sáng, có nhiều người hoặc hình không ổn định, chờ lấy mốc mới. Kính, nụ cười và bóng đổ khác với những gì hai ảnh này có thể kiểm tra.
- Khi trán hoặc cằm ra ngoài hình nhưng vẫn thấy rõ hai mắt và mũi, chỉ xét tiến gần nếu đã có mốc hợp lệ. Khi hai mắt và mũi vẫn rõ, có thể lấy mốc giới hạn để so sánh độ lớn và độ nghiêng của đầu. Không suy xét mí mắt từ mốc này. Một khung sát ngưỡng tăng 19–24% được phép ngắt chuỗi, nhưng hai quãng thời gian sát khung đó không tính vào 12 giây quan sát.
- Chờ [khung hình mới](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) để tránh tính ảnh đứng thành một lần nhìn gần kéo dài. Trên trình duyệt cũ, kiểm tra tổng số khung khi có và đồng hồ phát. Thử trên Chromium cho thấy số khung bị bỏ qua ở hình xem trước ẩn có thể bằng tổng khung dù điểm ảnh vẫn đổi. Không lấy phép trừ hai bộ đếm đó để kết luận camera bị treo.

**Bộ thử khóa bằng SHA-256.** Hai ảnh minh họa người lớn từ [scikit-image](https://scikit-image.org/docs/stable/api/skimage.data.html#skimage.data.astronaut) và [Matplotlib](https://matplotlib.org/stable/gallery/images_contours_and_fields/image_demo.html), trong đó có một ảnh đeo kính. Mỗi ảnh đi qua bốn khổ 320 × 240, 240 × 320, 320 × 180, 180 × 320 và 17 kịch bản. Mỗi kịch bản có 9 khung ban đầu, 15 khung thử và mốc thời gian cách nhau 400 ms. Tổng 136 chuỗi, 3.264 khung mỗi phiên bản. So với mã nguồn tại `b87bfc2a`. [Báo cáo theo từng cảnh](camera-framing.json) giữ cả đếm sai và thời gian xử lý.

| Phép kiểm | Trước | Sau |
| --- | ---: | ---: |
| Nhắc đúng khi tiến gần, rất gần hoặc nghiêng | 16/24 | 24/24 |
| Trong đó, nhắc đúng khi rất gần | 0/8 | 8/8 |
| Nhắc nhầm dù không cần nhắc | 0/112 | 0/112 |
| Từ chối khung che một mắt | 0/120 | 120/120 |
| Từ chối khung che hai mắt | 1/120 | 120/120 |
| Tạm ngừng vì ngược sáng | 0/120 | 120/120 |
| Nhận biết có hai người | 112/120 | 120/120 |

**Giá phải trả** · Trung vị thời gian xử lý một khung trên hai ảnh là 37,6 và 37,3 ms trước, 37,3 và 37,1 ms sau. Phân vị 95 tăng từ 60,4 và 59,3 lên 66,0 và 65,1 ms. Thời gian đo trên Chromium máy tính, chưa gồm camera vật lý hay tiêu thụ pin của điện thoại.

**Điều chưa thể kết luận** · Đây là chuỗi biến đổi ảnh tĩnh có chủ đích, không phải 136 người. Không ước lượng độ chính xác với trẻ, khả năng nhận diện nheo mắt tự nhiên hoặc chẩn đoán sức khỏe. Kịch bản nheo, chớp và cúi đọc ở lab phát lại tỷ lệ giả lập. Cần kiểm tra trên thiết bị và điều kiện thực tế trước mọi tuyên bố rộng hơn.

Dùng Node 24 và Chromium của Playwright. Sau khi chuẩn bị tài nguyên cho luồng đọc, trỏ hai lệnh dưới đến đúng ảnh mẫu trong các gói tương ứng. [Mã thử](../../../frontend/scripts/benchmark-reading-vision.mjs) từ chối ảnh không khớp mã kiểm tra, chặn mọi yêu cầu bên ngoài và chỉ in số đo.

~~~powershell
node frontend/scripts/benchmark-reading-vision.mjs "<đường-dẫn>/astronaut.png"
node frontend/scripts/benchmark-reading-vision.mjs "<đường-dẫn>/grace_hopper.jpg"
~~~

## Cài đặt và tái kiểm tra

**Chuẩn bị riêng cho luồng đọc.** Chạy từ thư mục gốc trước khi khởi động hoặc đóng gói bản muốn thử. Lệnh đầu tái sử dụng tệp trong bộ nhớ đệm đã kiểm tra, hoặc tải tệp từ nguồn bên dưới. Không có chuỗi tải mô hình từ bên thứ ba trong trình duyệt gia đình. Các tệp sinh ra tại `frontend/public/reading-comfort/v1/` không lưu trong Git. Nếu thiếu hoặc hỏng, ViRead báo chưa dùng được camera, chữ và chức năng đọc vẫn hoạt động. Không có thay đổi tự động nào trên môi trường đã triển khai.

~~~powershell
npm.cmd --prefix frontend run comfort:prepare
npm.cmd --prefix frontend run comfort:prepare -- --check
# Cần máy chủ phát triển trên localhost cổng 3000 để kiểm tra tiếp
node frontend/tests/reading-lab/reader-vision-browser.mjs
~~~

**Khi thiếu hoặc hỏng mô hình.** Bài thử trình duyệt ở trên còn mô phỏng ba lỗi ngay trên máy, gồm tệp mô hình trả 404, tệp mô hình trả sai nội dung và tệp WebAssembly trả sai nội dung. Trong cả ba trường hợp, tiến trình trả về trạng thái không khả dụng trước khi báo sẵn sàng và không nhận khung hình nào. Ứng dụng yêu cầu quyền camera sau tín hiệu sẵn sàng. Bé vẫn có thể dùng nút phóng chữ bằng tay.

**Đo thời gian sẵn sàng.** Với Chromium trên máy tính và thêm 350 ms cho mỗi tệp, trung vị năm lượt trước thay đổi là 2.801 ms và sau là 2.096 ms, giảm khoảng 25%. Trước thay đổi, năm lần lần lượt mất 2.974, 2.893, 2.801, 2.729, 2.714 ms. Sau thay đổi là 2.200, 2.096, 2.077, 2.144, 2.089 ms. Mỗi lượt dùng một ngữ cảnh trình duyệt mới. Đặt `VIREAD_VISION_RUNS=5` và `VIREAD_VISION_DELAY_MS=350` cho kịch bản trên để lặp lại. Lượt đo cũ và mới chạy kế tiếp nhau trên cùng máy, có tác vụ khác chạy nền. Kết quả mô tả chi phí khởi tạo, chưa gồm xin quyền, hiệu chuẩn, băng thông mạng di động hay thời gian mở sách.

Bộ phân tích tải đồng thời mã thư viện và hai tệp nhị phân có kiểm tra toàn vẹn. Mã thư viện chỉ được nhận lại tài nguyên WebAssembly đã tải một lần. [Phép thử trình duyệt](../../../frontend/tests/reading-lab/reader-vision-browser.mjs) yêu cầu đúng năm lượt đọc tệp nội bộ, kiểm tra chính sách mạng và xác nhận ba ảnh đen, xám, trắng cho kết quả thiếu điều kiện sáng, không có mặt, thiếu điều kiện sáng. Dòng hình nhân tạo trong [thử từ tủ sách](../../../frontend/test/browser/quiet-book-cover.pw.ts) kiểm tra thêm giữ vị trí và dừng khi xuống nền. Khi đặt `VIREAD_COMFORT_EPISODES=1`, phép thử chạy hơn ba phút theo đồng hồ thật với tỷ lệ khuôn mặt mô phỏng, chuyển về Tổng quan và xóa lời nhắn. Không có ảnh người thật trong các phép đo này.

**Chuẩn bị riêng cho Góc thử nghiệm.**

Từ thư mục gốc, dùng Node theo yêu cầu của dự án. Mô phỏng không cần lệnh tải tài nguyên. Khi chuẩn bị phần camera lần đầu, [mã cài đặt](../../../frontend/scripts/prepare-reading-lab-vision.mjs) tải [gói npm chính thức 1.4.0](https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.4.0.tgz) và [Face Landmarker float16 v1](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task), kiểm tra SHA-256 của gói và từng tệp được chọn. Giữ LICENSE và NOTICE tại máy. Không thay đổi phụ thuộc ứng dụng. Chạy lại lệnh đầu khi sửa mã tiến trình riêng. Chế độ kiểm tra chỉ đọc tệp hiện có.

~~~powershell
node frontend/scripts/prepare-reading-lab-vision.mjs --reader --also-lab
node frontend/scripts/prepare-reading-lab-vision.mjs --reader --also-lab --check
npm.cmd --prefix frontend run test -- tests/reading-lab/comfort-camera.test.tsx tests/reading-lab/comfort-monitor.test.ts
~~~

Với máy chủ phát triển đang chạy tại cổng 3000, chạy bài thử trình duyệt dưới đây. [Kịch bản Chromium](../../../frontend/tests/reading-lab/comfort-browser.mjs) thay quyền camera bằng nguồn hình nhân tạo, chặn truy cập ngoài địa chỉ cục bộ và kiểm tra các tài nguyên đã tải.

~~~powershell
node frontend/tests/reading-lab/comfort-browser.mjs
~~~

**Kiểm tra vòng đời trên Chromium với nguồn hình nhân tạo.** Khi giả lập máy chỉ có một luồng xử lý ở 360 px, trang không tải mô hình và không xin quyền. Khi từ chối quyền ở 390 px, trang không xử lý khung hình. Khi chuyển trang sang nền ở 390 px hoặc chuyển sang mục Cùng đọc ở 1.366 px, luồng hình đang chạy đều dừng. Có thể truyền đường dẫn đến ảnh mẫu `astronaut.png` làm đối số cuối để thử thêm mặt ở xa, máy hai luồng và hình đứng. Đây là các khung nhìn trên máy tính.

**Điều kiểm chứng được và điều còn thiếu.** Dữ liệu số giả kiểm tra mốc, chống nhắc dồn, chớp ngắn, nút dừng và quyền trả muộn. Trong lần chạy tiến trình thật với khung xám, đen rồi xám, bộ phân tích trả lần lượt “không thấy mặt”, “ánh sáng không phù hợp”, “không thấy mặt”. Quan sát hơn 65 giây ghi nhận năm tài nguyên cục bộ gồm tiến trình, gói xử lý, tệp mô hình, mã nạp và WebAssembly. Đây là kiểm tra đường truyền và vòng đời. Phép thử hai ảnh người lớn ở trên chưa cho biết tỷ lệ báo nhầm trên video đời thực, với trẻ có nhu cầu hỗ trợ, thiết bị di động hay môi trường trong trường. Chưa xác nhận mức tiêu thụ pin và ảnh hưởng tới nhận dạng giọng khi chạy đồng thời.

**Điều kiện trước khi xét mở rộng.** Thử độc lập với người lớn tự nguyện trước, so với ghi nhận của người quan sát và đối chứng không camera có cùng nút phóng to, nghỉ mắt. Đo số lời nhắc sai trên thời gian sử dụng, tỷ lệ không đủ dữ kiện, thời gian để tắt, chi phí pin, độ trễ nút đọc và số lần lời nhắc làm mất mạch. Dừng nếu phát hiện dữ liệu rời thiết bị trái mô tả, camera không tắt, bé thấy khó chịu, ứng dụng chậm đi đáng kể hoặc lời nhắc không giúp ích hơn cách để bé tự chọn.
