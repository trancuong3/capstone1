# Để trẻ bắt đầu đọc sớm và có đủ thời gian để hiểu

**Phản biện thiết kế ViRead, 16/12/2026.** Mốc khảo sát là [bản mã 49dccf4c](https://github.com/trancuong3/capstone1/tree/49dccf4c). Các đề xuất và tiêu chí thử nghiệm dưới đây chưa được kiểm chứng trên học sinh dùng ViRead. Chúng không phải thang đo lâm sàng.

**Quyết định ưu tiên** là cho bé biết máy đã nhận thao tác, đưa chữ đã kiểm tra lên màn hình sớm và trả kết quả ngay khi có. Giữ thời gian bé cần để đánh vần, nghĩ, nghe lại hoặc tự sửa. Khi máy nghe không rõ, cho phép tiếp tục và tách lượt đó khỏi điểm phát âm.

## 1. Bé đang đợi máy hay máy đang đợi bé?

Hai việc có thể trông giống nhau. Sau khi chạm “Nghe mẫu”, bé chạm lần nữa vì chưa biết máy có nhận lệnh hay chưa. Trước tiếng “nghiêng”, bé cũng có thể dừng để ghép vần. Chỉ trường hợp đầu mới là vấn đề về tốc độ phản hồi của ứng dụng.

| Dấu hiệu quan sát được | Cách kiểm tra trước khi kết luận | Phản hồi nên thử |
| --- | --- | --- |
| Bé chạm liên tiếp vào một nút | Nút đã đổi trạng thái chưa? Có hai yêu cầu cho cùng một lượt không? | Giữ nguyên vị trí nút, đánh dấu ngay thao tác đã nhận và chỉ xử lý một lần. |
| Bé dừng giữa câu | Máy có đang tải, đang phát mẫu, mất micro hay chờ bé nghĩ? | Hiện đúng trạng thái. Khi tới lượt bé, giữ dấu chỉ chỗ và cho bé tự gọi trợ giúp. |
| Bé quay mặt hoặc cúi sát | Có sách giấy, chữ nhỏ, ánh lóa, người đứng cạnh hoặc thiết bị đặt lệch không? | Cho đổi cỡ chữ hoặc nghỉ. Không suy ra mức chú ý, sức khỏe hay năng lực đọc từ hình ảnh. |
| Bé chọn rời bài sau một lần báo lỗi | Đối chiếu trang gốc, dấu tiếng Việt, chất lượng âm thanh, tiếng bạn và thao tác quay lại. | Mở đúng câu đang đọc. Nếu máy nghe không rõ, nói “Mình chưa nghe rõ. Con có thể đọc lại hoặc đọc tiếp.” |

### Căn cứ và giới hạn

- [Soni và cộng sự, mục 28 và 34](https://init.cise.ufl.edu/wp-content/uploads/sites/775/2019/04/TIDRC-Framework-soni-et-al-IDC19-final.pdf) khuyến nghị xác nhận thao tác chạm và báo khi ứng dụng bận. Mục 26 gợi ý nhắc cách thao tác sau 3–5 giây không tương tác cho lứa 2–7 tuổi. Dùng con số đó làm hạn chót đọc một tiếng, hoặc tuyên bố trẻ chỉ có thể chờ 3 giây, đều vượt quá bằng chứng.
- Trong [nghiên cứu 199 trẻ 6–12 tuổi](https://onlinelibrary.wiley.com/doi/10.1002/pits.23160), các dạng chú ý phát triển khác nhau. [Nghiên cứu 103 trẻ 5–7 tuổi qua nhiều buổi học trực tuyến](https://onlinelibrary.wiley.com/doi/10.1111/mbe.70041) ghi nhận cùng một trẻ có thể tập trung khác nhau giữa các buổi. Nghiên cứu thứ hai khảo sát giờ khoa học, không đo thời gian chờ khi đọc tiếng Việt.
- [Tổng quan 44 công trình về phản hồi cho trẻ 3–11 tuổi](https://pmc.ncbi.nlm.nih.gov/articles/PMC10373990/) cho thấy bằng chứng so sánh các thời điểm phản hồi còn hạn chế. ViRead có lý do kỹ thuật để bỏ khoảng chờ vô ích. Muốn biết trẻ có học tốt hơn, cần đo thêm khả năng đọc lại và hiểu bài.
- [Hướng dẫn phản hồi của W3C](https://www.w3.org/WAI/WCAG2/supplemental/patterns/o4p10-status-feedback/) và [WCAG 4.1.3](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html) hỗ trợ việc báo trạng thái mà vẫn giữ tiêu điểm. Dùng một thông báo ngắn cho mỗi lần đổi việc. Tránh để trình đọc màn hình đọc lại phần trăm liên tục, nhất là khi giọng mẫu đang phát.

## 2. Những chỗ nên sửa trong hành trình thực tế

### Đã áp dụng và kiểm tra bằng trình duyệt

**Từ tủ sách đến câu đầu tiên.** Khi đã chọn đúng hồ sơ, bé có thể chạm lên bìa có nhãn **Đọc thử**. ViRead mở trang chữ ngay trong tủ sách, giữ nguyên vị trí cuộn và bộ lọc. Nút **Xem sách** vẫn dùng để chọn trang hoặc chuẩn bị buổi đọc có chấm. Vùng chạm bao trọn bìa, nên bé không cần nhắm đúng nhãn nhỏ. Trên điện thoại, trợ lý nằm cạnh ô tìm kiếm để không che nút đánh dấu sách.

Trong [phép thử trên trình duyệt](../../../frontend/test/browser/quiet-book-cover.pw.ts), khi máy chủ chưa trả lời, bé thấy trạng thái chờ và nút quay lại. Hai lần chạm liên tiếp chỉ gửi một yêu cầu. Phím Escape trả tiêu điểm về đúng bìa. Khi đưa ứng dụng xuống nền, yêu cầu đang chờ bị hủy. Nếu lần mở bị từ chối, bé có thể thử lại hoặc chuyển sang xem thông tin sách. Cách xử lý này theo [hướng dẫn phản hồi thao tác của W3C](https://www.w3.org/WAI/WCAG2/supplemental/patterns/o4p10-status-feedback/) và [hướng dẫn bàn phím cho hộp thoại](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/).

Lối từ bìa cần mạng để kiểm tra quyền và phiên bản đang có hiệu lực. Nếu trình duyệt báo mất mạng khi bé chạm bìa, ViRead giữ yêu cầu ngay trong hộp đọc. Khi kết nối trở lại, sách được yêu cầu một lần nếu hộp vẫn mở đúng hồ sơ. Bé có thể bấm **Thử lại** vì [trạng thái mạng của trình duyệt](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine) chỉ là một gợi ý. [Tín hiệu kết nối lại](https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event) không bảo đảm máy chủ đang hoạt động. Khi máy chủ đã từ chối, ứng dụng không dùng tín hiệu này để thử lại. Thoát hoặc chuyển ứng dụng sẽ hủy việc chờ.

Luồng mở sách đã tải trước vẫn tách riêng. Không tự mở micro, ghi tiến độ, gửi bản chép lời hay lấy nội dung trang thứ hai khi bé còn ở đầu trang. Đây là thử nghiệm phần mềm trên sách dựng, chưa có dữ liệu cho biết trẻ ít bỏ bài hơn.

**Từ lúc chạm bìa đến tiếng đầu tiên.** Phép đo ở Chromium cục bộ với Next.js ở chế độ phát triển dùng cùng nội dung giả lập và trì hoãn 350 ms cho mỗi yêu cầu đọc sách. Mỗi nhánh được làm nóng một lượt. Bốn cặp đo tiếp theo đảo vị trí trước sau. Lần nào cũng bắt đầu từ tủ sách vừa tải lại. Ở lối qua chi tiết, chương trình bấm **Đọc thử** ngay khi nút sẵn sàng. Không cộng thời gian người dùng tìm và bấm nút.

| Khổ hiển thị | Qua chi tiết, 3 yêu cầu (ms) | Từ bìa, 1 yêu cầu (ms) | Trung vị trước → sau |
| --- | --- | --- | --- |
| 1.440 px | 1.596, 1.680, 1.711, 1.613 | 413, 422, 414, 419 | 1.647 → 417 ms |
| 390 px | 1.611, 1.620, 1.704, 1.567 | 417, 417, 423, 415 | 1.616 → 417 ms |

Số liệu đếm yêu cầu lấy thông tin sách, xem trước và lấy chữ. Ở bảng này, đồng hồ dừng khi chữ “Bé” xuất hiện trong cấu trúc trang (DOM). Trình duyệt còn phải vẽ chữ.

**Bé thấy phản hồi lúc nào?** Ngày 17/12/2026, trước khi [tách hộp đọc khỏi danh sách bìa](#khi-tủ-sách-đầy-và-máy-xử-lý-chậm), nhóm chạy riêng phép đo khung hình bằng Chromium 153 trên Windows. Bài thử đánh dấu thông báo chờ và tiếng “Bé” bằng [Element Timing](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceElementTiming). Chỉ nhận mốc `presentationTime` của chữ có vùng hiển thị khác rỗng. Không quy mốc thiếu thành 0 hay lấy thời điểm sửa DOM thay thế. Dấu đo chỉ có trong bài thử.

| Khổ hiển thị | Thông báo chờ sau chạm bìa | Chữ đầu khi qua chi tiết | Chữ đầu khi chạm bìa |
| --- | ---: | ---: | ---: |
| 1.440 px | 65,5 ms | 1.691,5 ms | 462,5 ms |
| 390 px | 54 ms | 1.636,5 ms | 457 ms |

Đây là trung vị [bốn lượt mỗi cách](text-preview-comparison.json) trong cùng điều kiện trễ giả lập. Máy còn chạy các kiểm tra khác ở nền. Mốc hiển thị do trình duyệt báo trong phiên chạy không có cửa sổ. Chưa đo màn hình vật lý, thời gian trẻ nhận ra chữ hay tốc độ máy chủ triển khai. Không lấy chênh lệch giữa hai bảng khác lượt chạy để tính thời gian vẽ. Ở khổ 390 px, trong cùng bốn lượt chạm bìa, khoảng cách từ lúc có chữ trong DOM tới khung hình là 30–55 ms.

**Đo lại khi các bộ kiểm thử khác đã dừng.** Giữ nguyên máy, bốn lượt mỗi cách và độ trễ 350 ms. Ở khổ 390 px, thông báo chờ hiện sau 49,5 ms, chữ đầu sau 442,5 ms so với 1.612 ms qua chi tiết. Ở khổ 1.440 px, ba mốc tương ứng là 58,5 ms, 450,5 ms và 1.580 ms. Cả hai lượt đo đều cho cùng hướng thay đổi. Dữ liệu từng lượt ở `browser.frames.recheck`.

Để đo lại từ thư mục `frontend`, dùng bản Chromium đầy đủ của Playwright. Đặt `VIREAD_MEASURE_TEXT_FRAMES=1` rồi chạy `npx playwright test --config=playwright.real-data.config.ts --workers=1 quiet-book-cover.pw.ts --grep "compares first text"`. Trình duyệt rút gọn mặc định có thể không trả mốc hiển thị. Khi không đặt biến trên, bài thử chỉ đo DOM.

**Kiểm tra dữ liệu sách.** Ngoài bài đo tốc độ, nhóm đã phát lại phản hồi trang đầu do FastAPI tạo từ PostgreSQL 17 cục bộ vào giao diện. Sách chung và sách riêng đều hiện đúng tiếng đầu. Khi phát lại phản hồi từ chối của gia đình khác, giao diện không hiện chữ đã mở trước đó. Thử cả hai khổ hiển thị với hồ sơ giả lập, không dùng micro. Có thể xem các trường hợp quyền và phiên bản trong [bài kiểm tra API](../../../backend/test_parent_private_book_access.py).

Ảnh bên dưới dùng tên và nội dung giả lập. Khổ điện thoại được thu hẹp thêm còn 320 px để kiểm tra hàng nút ở đáy thẻ sách.

| Thư viện | Trang đầu |
| --- | --- |
| [![Bìa trên màn hình 320 px](quiet-mobile-shelf.png)](quiet-mobile-shelf.png) | [![Đọc thử không cần micro](quiet-mobile-reader.png)](quiet-mobile-reader.png) |
| [Thư viện trên máy tính](quiet-desktop-shelf.png) | [Hộp đọc trên máy tính](quiet-desktop-reader.png) |

- **Một chạm để thấy chữ.** Từ [chi tiết sách](../../../frontend/components/books/book-detail-screen.tsx) có trang hợp lệ, chọn **Đọc thử**. Ở [bước chuẩn bị](../../../frontend/components/reading/reading-preparation-screen.tsx) cũng có lối đọc không cần micro. Chỉ nạp chữ đúng phiên bản đã duyệt của trang được yêu cầu, hoặc dùng bản ngoại tuyến tương ứng. Luồng này không tạo buổi chấm. Chạm một tiếng để xem cách ghép âm, nghe mẫu khi máy có giọng tiếng Việt cục bộ. Nếu máy thiếu giọng, chữ vẫn dùng được.
- **Mở và đóng dễ dàng.** [Kiểm thử](../../../frontend/test/browser/reading-preparation-latency.pw.ts) bao gồm thay đổi tài khoản, giữ tiêu điểm, không phải chờ mô hình nhận dạng, chuyển trang và tình huống mạng chậm. Đã kiểm tra nút vào thẳng trên bố cục máy tính và độ rộng 320, 360, 390, 640, 767 px, gồm vùng có nút trợ lý nổi. Một chạm tính từ lúc đã có chi tiết sách hợp lệ, không tính các bước chọn tài khoản hay sách.
- **Trả kết quả khi có.** Với [tình huống chạm hai lần vào cùng đáp án đúng](../../../frontend/test/browser/reading-feedback-speed.pw.ts), máy chủ mô phỏng mất 100 ms. Trung vị từ chạm đến khi giao diện có kết quả giảm từ 2.034 ms xuống 169,5 ms, mỗi phiên bản đo 3 lượt máy tính và 3 lượt điện thoại mô phỏng. Chỉ gửi một yêu cầu. Đây là thời gian phần mềm phản hồi trong bài thử. Không suy ra giới hạn kiên nhẫn của một em cụ thể hoặc mức tăng đọc hiểu.
- **Quét khi sẵn sàng.** Trong [bài thử khung hình tạo sẵn](../../../frontend/test/browser/scan-first-page.pw.ts), trang chữ đứng yên được gửi đi sau khoảng 1,3 giây, khung trống chờ đủ 3,5 giây. [Báo cáo OCR](OCR_VA_HIEU_NANG.md) tách rõ thời gian này khỏi hàng đợi và nhận chữ.

### Khi tay đang ở trên sách

Trong chế độ **Đọc thử**, bé có thể vuốt ngang ngay trên đoạn đang đọc hoặc dùng phím trái, phải. Đến cụm cuối, một lần vuốt nữa mới mở trang kế. Các nút vẫn hiện để người không vuốt được cũng theo bài. Máy bỏ qua cử chỉ khi đang phát mẫu, mở trợ giúp, chọn chữ, phóng bằng hai ngón hoặc cuộn dọc. Hết sách thì dừng. Việc cầm máy, xem chữ lâu hay lật lại không được tính là lỗi đọc. Xem [các trường hợp đã thử](../../../frontend/test/browser/quiet-book-cover.pw.ts).

Một trang chỉ có một cụm chưa cho biết bé có muốn đọc tiếp khi vừa mở. ViRead đợi bé chạm vào một tiếng để xem đánh vần rồi mới chuẩn bị trang sau nếu có. Quy tắc này chỉ áp dụng cho văn bản thư viện đã có phiên bản được duyệt. Mỗi lần giữ tối đa một trang trong 30 giây. Bỏ qua nếu đang ở nền, tài khoản thay đổi, sách riêng, mất mạng hoặc trình duyệt báo tiết kiệm dữ liệu hay mạng 3G trở xuống. Khi trình duyệt không cung cấp thông tin tốc độ, máy có thể không biết mạng đang yếu.

[Phép thử trang một cụm](../../../frontend/test/browser/quiet-page-speed.pw.ts) dùng câu “Bé mở sách.”, chạm “Bé”, đợi 750 ms rồi chuyển trang. Máy chủ giả lập đợi 450 ms. Đảo thứ tự hai cách theo từng cặp, bốn lần mỗi cách. Từ khi bấm đến khi chữ mới xuất hiện trong nội dung trang, trung vị giảm từ 483 còn 17,5 ms ở khổ máy tính và từ 484 còn 17,5 ms ở khổ điện thoại. Mỗi lượt chỉ yêu cầu trang sau một lần. [Bảng từng lượt](paper-time.json) ghi thời gian chờ sau cú bấm. Nếu bé bấm sớm hơn khi dữ liệu còn đang tải, ứng dụng chỉ có thể tận dụng phần đã tải. Bé rời sách ngay sau khi xem đánh vần có thể làm lãng phí một yêu cầu.

Với sách giấy, bé vẫn có thể tự chọn chỗ trên [ảnh gốc](THUOC_DOC_SACH_GIAY.md). Hãy thử chạm cột phải, đi xuống một dòng rồi phóng to. Kiểm tra cả trường hợp OCR trả kết quả khi bé đang đọc dở. Màn hình cần giữ đúng chỗ và để bé tự quyết định lúc xem chữ máy nhận được. Ảnh có chữ chưa đáp ứng nhu cầu nghe của người dùng trình đọc màn hình, nên vẫn cần lối đến văn bản đã kiểm tra.

### Khi tủ sách đầy và máy xử lý chậm

Mỗi trang tủ sách có thể hiện chín bìa. Ban đầu, mở hộp đọc cũng khiến React tính lại các thẻ sách ngay bên dưới. Thử làm chậm CPU của riêng thẻ Chromium bằng [`Emulation.setCPUThrottlingRate`](https://chromedevtools.github.io/devtools-protocol/tot/Emulation/#method-setCPUThrottlingRate) với hệ số 4. Giữ nguyên khổ 390 × 844 px và trễ giả lập 350 ms cho mỗi yêu cầu sách. Với ba bìa, thông báo chờ hiện sau 320 ms. Khi tăng lên chín bìa, nó hiện sau 530,5 ms. Nhóm chuyển trạng thái mở sách vào một thành phần riêng. Các bìa được giữ nguyên khi mở và đóng hộp đọc.

| Tủ chín bìa, CPU chậm 4 lần | Hiện thông báo chờ từ bìa | Hiện chữ đầu từ bìa | Hiện chữ đầu qua chi tiết |
| --- | ---: | ---: | ---: |
| [Trước khi tách](https://github.com/trancuong3/capstone1/tree/e86d9731bb778b517292a68aaf95a63996fdcfcd) | 530,5 ms | 1.091,5 ms | 2.574,5 ms |
| Lần thử tách hộp đọc | 180 ms | 748 ms | 2.608 ms |
| Bản có xử lý kết quả tìm kiếm muộn | 168 ms | 728 ms | 2.558 ms |

Mỗi hàng là một đợt riêng. Mỗi đợt bỏ một lần làm nóng mỗi cách, rồi lấy trung vị bốn lượt mỗi cách với thứ tự đảo theo cặp. Không loại lần chậm nhất. Các bản phần mềm được đo nối tiếp, chưa đảo thứ tự giữa các bản. Theo [tài liệu Chrome](https://developer.chrome.com/docs/devtools/device-mode/), thử trên máy tính chỉ cho phép ước lượng trải nghiệm di động. Hệ số 4 không tương ứng với một dòng điện thoại cụ thể. Chưa thể quy mọi chênh lệch cho riêng React.

**Đo lại trên máy không hãm CPU.** Với ba bìa và cùng mức trễ, ở khổ 390 px, thông báo chờ hiện sau 30,5 ms, chữ đầu sau 423,5 ms khi chạm bìa và 1.605 ms khi qua chi tiết. Ở khổ 1.440 px, các mốc tương ứng là 38, 433,5 và 1.558 ms. Dữ liệu thô nằm trong `browser.shelf_rendering` của [báo cáo](text-preview-comparison.json). Để đo tủ đầy, thay biến đo khung hình ở trên bằng `VIREAD_MEASURE_SLOW_SHELF=1` và thêm `--project=mobile`.

**Nếu bé chọn sách ngay sau khi nhập từ khóa.** Kết quả tìm kiếm có thể về sau khi bé đang đọc. Hộp đọc tiếp tục hiện đúng sách trong cùng hồ sơ. Khi thoát, nếu bìa cũ đã biến mất, ViRead trả tiêu điểm về ô tìm kiếm và giữ từ khóa. Đổi tài khoản hoặc đổi hồ sơ vẫn đóng sách. [Kiểm tra thành phần](../../../frontend/tests/books/book-library-screen.test.tsx) đếm số lần dựng lại bìa sau khi sách và danh sách yêu thích đã tải xong. Cả mở lẫn đóng đều không dựng lại chín bìa. [Kiểm tra trình duyệt](../../../frontend/test/browser/quiet-book-cover.pw.ts) tái hiện riêng tình huống tìm kiếm muộn trên hai khổ màn hình.

### Đối chiếu với hành trình ban đầu

Các quan sát trong cột giữa mô tả mốc khảo sát. Cột cuối là cách nghiệm thu, kể cả khi mã đã thay đổi sau đó.

| Bước | Quan sát trong mã | Điều cần kiểm tra trên máy thật |
| --- | --- | --- |
| Chọn sách | [Thư viện](../../../frontend/components/books/book-library-screen.tsx) chờ người dùng ngừng gõ trước khi tìm. Khi không có kết quả, có nhánh gọi thêm để phân biệt tủ trống và không khớp. | Đổi từ khóa liên tục trên mạng yếu. Chỉ kết quả cuối được hiển thị. Ưu tiên “Đọc tiếp” khi có phiên hợp lệ. Đổi hồ sơ phải xóa ngay sách riêng của hồ sơ trước. |
| Quét trang | [Trình xem](../../../frontend/components/reading/book-page-viewer.tsx) có thể hiển thị chữ độc lập khi vùng tô không đáng tin. | Ảnh chưa tải nhưng đã có chữ được duyệt thì cho đọc chữ. Nếu bản chữ chưa chắc, giữ phần đó cho người lớn kiểm tra. Lỗi nhận dạng chữ và lỗi đặt khung tô phải được ghi nhận riêng. |
| Chuẩn bị | [Màn chuẩn bị](../../../frontend/components/reading/reading-preparation-screen.tsx) tải thông tin sách và trang song song, kiểm tra micro và xác minh lại hồ sơ trước khi tạo phiên. | Có thể làm nóng giọng đọc ở nền. Không bỏ xác minh hồ sơ để tiết kiệm một lượt gọi. Đề xuất lối “Xem chữ và nghe mẫu” riêng khi micro bị từ chối, tránh ghi nhận thành buổi đã chấm. |
| Đọc | [Phòng đọc](../../../frontend/components/reading/reading-screen.tsx) từng dùng [tiến trình theo thời gian](../../../frontend/hooks/use-ai-progress.ts) trong lúc mở bài và xử lý giọng. | Nếu chưa biết tổng khối lượng, dùng “Đang mở trang” hoặc “Đang chuẩn bị giọng đọc”. Chỉ báo phần trăm khi đo được. Không để nhãn cập nhật đẩy dòng chữ sang vị trí mới. |
| Trả lời | [Câu hỏi đọc hiểu](../../../frontend/components/reading/comprehension-question.tsx) từng giữ trạng thái kiểm tra tối thiểu 2 giây song song với việc gửi đáp án. Còn có khoảng chờ riêng để nghe trọn lời và xem lời giải. | Với máy chủ trả sau 300 ms, phần chờ nhân tạo xấp xỉ 1,7 giây. Với phản hồi 3 giây, bỏ mức sàn sẽ không tiết kiệm thời gian mạng. Kiểm tra khóa chống nộp đôi, lời nói ngập ngừng, phản hồi mất và câu trả lời thật do máy chủ lưu. |
| Ôn và báo cáo | [Tổng kết](../../../frontend/components/reading/session-complete.tsx) và [báo cáo](../../../frontend/components/reports/reading-assessment-summary.tsx) đã phân biệt lần đầu, tự sửa và tín hiệu chưa đủ. | Cho bé thấy một việc đã làm được và một lựa chọn tiếp theo. Ba mẹ cần biết mẫu số, số tiếng chưa chấm và một gợi ý cùng đọc. Nếu không có lượt đáng tin, không hiện 0% đúng. |

Ví dụ cần giữ trong kiểm thử là trang in “Bé **nghỉ** dưới gốc cây” nhưng OCR nhận “Bé **nghĩ** dưới gốc cây”. Trẻ đọc đúng sách có thể bị chấm oan. Tách dấu thanh khỏi dấu cấu tạo nguyên âm khi phân tích lỗi, giữ nguyên cả hai khi so chữ, kiểm tra mã phiên bản trang và tiếng đang tô. Sau khi chữa trang, rà soát các kết quả liên quan trước khi gửi bài ôn cho gia đình. Không âm thầm viết lại lần đọc đầu.

## 3. Cá nhân hóa theo việc trẻ đang cần

Điểm khởi đầu theo lớp dưới đây là giả thuyết để giáo viên và gia đình điều chỉnh. Cùng một lớp có thể có nhiều mức đọc và nhiều mức thông thạo tiếng Việt.

| Tình huống | Lớp 1–2 | Lớp 3–5 |
| --- | --- | --- |
| Bắt đầu | Cho chọn đọc một câu hoặc nhìn toàn trang. Làm nổi một tiếng và giữ hình giúp hiểu câu. | Cho đọc một đoạn ngắn, vẫn mở được chế độ từng câu và quay lại trang gốc. |
| Gặp tiếng khó | Nghe “cá”, ghép “cờ – a – ca – sắc – cá”, đọc “con cá” rồi quay lại “Con cá bơi.” | Nghe cụm “nghiêng đầu”, tìm từ trong câu và nói nghĩa bằng lời của mình. Vẫn có thể xin đánh vần. |
| Kiểm tra hiểu | Hỏi “Con gì đang bơi?”, cho nghe lại hoặc chọn tranh tương ứng. | Hỏi ý chính và mời chỉ chi tiết trong đoạn làm căn cứ. Phân biệt câu tự đọc với câu đã nghe mẫu. |
| Khi mệt | Cho nghỉ và về đúng tiếng cũ. Người lớn có thể đọc cùng. | Cho đánh dấu chỗ đọc, tắt tự chuyển và chọn ôn sau. Không xếp hạng theo tốc độ. |

[Nghiên cứu theo dõi 82 trẻ tại Hà Nội](https://pubmed.ncbi.nlm.nih.gov/33737767/) ghi nhận vai trò của nhận thức âm vị đối với giải mã chữ và của cả giải mã lẫn vốn từ với đọc hiểu. Mẫu này không đại diện cho toàn bộ trẻ khó đọc hoặc trẻ học tiếng Việt như ngôn ngữ thứ hai. [Hướng dẫn đầu cấp của IES](https://ies.ed.gov/ncee/wwc/PracticeGuide/21) nhấn mạnh liên hệ âm với chữ và đọc văn bản liền mạch. [Hướng dẫn lớp 4–9](https://ies.ed.gov/ncee/wwc/PracticeGuide/29) bổ sung luyện trôi chảy có mục đích, từ vựng và ý chính. Cách ghép âm, vần, thanh cần bám [đặc tả tiếng Việt của ViRead](../../reading/PEDAGOGY_AND_TUTOR_BEHAVIOR_SPEC.md) và được giáo viên địa phương kiểm tra.

**Ba phản biện về thiết kế.**

- Giảm chi tiết trang trí có cơ sở từ [nghiên cứu 60 học sinh lớp 1–2](https://www.nature.com/articles/s41539-020-00073-5). Tác dụng của việc ẩn mọi hình hoặc chỉ cho nhìn một câu vẫn cần kiểm tra. Trẻ học từ mới đôi khi cần chính bức tranh để hiểu nghĩa.
- [Thử nghiệm với trẻ 8–12 tuổi gặp khó khăn về đọc và ngôn ngữ](https://pubmed.ncbi.nlm.nih.gov/37119436/) cho thấy lợi ích đọc hiểu khi nghe máy đọc so với tự đọc thầm. Chưa thấy khác biệt có ý nghĩa giữa hai cách nghe có và không tô chữ. Giữ nút nghe lại và quyền tắt tô sáng. Cỡ chữ, giãn dòng và độ tương phản cần tùy chỉnh được. [So sánh phông chữ chuyên dụng](https://pubmed.ncbi.nlm.nih.gov/29204931/) không chứng minh lợi thế nhất quán về tốc độ hay độ chính xác.
- Trong [nghiên cứu học sinh lớp 3](https://eric.ed.gov/?id=EJ811774), nhận sách hoặc không nhận quà đi kèm động lực đọc tiếp cao hơn nhận vật thưởng tượng trưng. Chưa thể suy rộng sang mọi trò chơi. Thử ghi nhận cụ thể “Con đã tự sửa tiếng nghỉ” và cho chọn truyện tiếp theo. Tránh lấy số phút nhìn màn hình, chuỗi ngày liên tiếp hoặc số sao làm thước đo tiến bộ.

## 4. Tại điểm trường vùng núi và lớp có nhiều người cùng đọc

**Tách bốn câu hỏi.** Bé đã hiểu từ này chưa? Bé đọc tiếng đó như thế nào trong cộng đồng của mình? Máy có thu đúng giọng bé không? Bản chữ của trang có đúng không? Một kết quả nhận dạng khác sách chưa trả lời được cả bốn.

[Chương trình song ngữ của Bộ GDĐT và UNICEF](https://www.unicef.org/vietnam/bringing-mother-tongues-classroom) từng thí điểm tiếng Mông tại Lào Cai, J’rai tại Gia Lai và Khmer tại Trà Vinh. [Tổng quan năm nghiên cứu về phương ngữ tiếng Việt](https://onlinelibrary.wiley.com/doi/10.1111/1460-6984.12992) cho thấy biến thể phụ âm, nguyên âm và thanh có thể ảnh hưởng đánh giá lời nói. [ASHA](https://www.asha.org/practice-portal/professional-issues/multilingual-service-delivery/) lưu ý việc dùng nhiều ngôn ngữ tự nó không phải rối loạn giao tiếp. Không gắn nhãn khó đọc từ nơi ở, dân tộc, ngôn ngữ gia đình hay một điểm nhận dạng.

1. **Trước buổi học**, giáo viên chọn truyện cùng gia đình, thử trên máy trường và tải trước phần được phép dùng ngoại tuyến. Chọn vài từ có thể lạ như “bậc thềm”, “bến phà”. Cho mở tranh, lời giải thích tiếng Việt đơn giản hoặc bản giải thích tiếng mẹ đẻ đã được cộng đồng duyệt. Giữ nguyên chính tả tiếng Việt của bài. Không tự chọn giọng mẫu hay ngôn ngữ theo địa chỉ.
2. **Khi lớp ồn**, ưu tiên lượt đọc ngắn, giảm nguồn âm cạnh micro và cho dùng chạm để trả lời. Nhắc “Mình nghe nhiều tiếng cùng lúc. Con có thể thử lại hoặc xem chữ.” Chỉ dùng câu này khi có bằng chứng về âm chồng. Nếu chỉ biết tín hiệu yếu, dùng “Mình chưa nghe rõ.” Cho phép đọc cùng cô mà không tạo điểm máy.
3. **Khi phân tích**, [bộ đo âm thanh](../../../frontend/lib/reading/audio-quality.ts) và [bộ kiểm tra tín hiệu nhận dạng](../../../frontend/lib/reading/recognition-evidence.ts) chỉ cho biết điều kiện xử lý. Độ lớn, xác suất nhận dạng và giọng mẫu vùng miền đều không xác minh ai vừa nói. Kiểm tra cả tình huống bạn bên cạnh đọc đúng câu khi bé im lặng, âm đầu nhẹ, âm cuối ngắn, bé tự sửa, nói xen tiếng mẹ đẻ và máy phát mẫu vọng lại. Không quy hết hỏi/ngã, s/x hay tr/ch thành tương đương trên mọi bài.
4. **Sau buổi học**, mời giáo viên biết ngôn ngữ địa phương phân biệt “cần giải thích từ”, “cần luyện ghép tiếng”, “cách nói địa phương”, “máy chưa nghe rõ” và “trang sách cần soát”. Kiểm tra chuyển tài khoản trên máy dùng chung theo [cơ chế xóa dữ liệu ngoại tuyến](../../../frontend/lib/offline/offline-hygiene.ts). Không để trẻ sau xem sách riêng, giọng thu hoặc kết quả của trẻ trước.

[Hai nghiên cứu ở học sinh lớp 2 dùng tiếng Tây Ban Nha và tiếng Anh](https://pubmed.ncbi.nlm.nih.gov/16175885/) ghi nhận tiếng ồn làm giảm nhận biết từ ở cả hai nhóm, mạnh hơn với nhóm học bằng ngôn ngữ thứ hai. Quan sát hành vi tập trung không cho thấy khác biệt có ý nghĩa trong phép so sánh được báo cáo. Đây là kết quả về **người nghe**. Phải đo riêng **máy nhận dạng** trên tiếng Việt. [Thử nghiệm nhận dạng lỗi đọc của trẻ nói tiếng Hà Lan](https://www.isca-archive.org/interspeech_2024/gao24d_interspeech.html) cũng phân biệt nhận dạng lời nói và phát hiện lỗi đọc. Không dùng kết quả của tiếng Hà Lan làm chỉ tiêu cho ViRead.

## 5. Camera và quyền chủ động

[Cơ chế theo dõi sự có mặt](../../../frontend/hooks/use-reading-presence.ts) hiện gắn với cài đặt nhắc qua email và quyền camera sẵn có. Phân tích tư thế là mục đích riêng. [Bản thử trong luồng đọc](CAMERA.md) mặc định tắt, có nút phóng chữ không cần camera và nút dừng ngay trên thanh đọc. Khi dấu hiệu lặp đủ nhiều lần, lời nhắn cho phụ huynh chỉ tồn tại trong thẻ đang dùng tối đa hai giờ. Nếu thử, xử lý trên máy, bỏ khung hình sau mỗi lần tính và không gửi tọa độ khuôn mặt, ảnh hoặc suy đoán sức khỏe vào báo cáo. Không lấy tín hiệu này làm điều kiện chấm điểm, dừng buổi hoặc gửi email. Khi nhiều người cùng đọc, thiếu sáng, khuôn mặt bị che hoặc đổi góc máy, ngừng suy luận.

Nheo mắt có thể gặp ở cả [cận thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/nearsightedness-myopia) và [loạn thị](https://www.nei.nih.gov/eye-health-information/eye-conditions-and-diseases/astigmatism). Camera thông thường quan sát thói quen đọc không xác định được loại tật, số độ hay nguồn gốc bẩm sinh. Khi trẻ hay nheo mắt hoặc than nhìn mờ, khuyên gia đình đưa con đi khám mắt. [AAPOS](https://aapos.org/glossary/learning-disabilities) phân biệt hỗ trợ học tập với điều trị thị giác. Một lựa chọn an toàn cho mọi trẻ là “Con muốn phóng to chữ hay nghỉ một chút?”.

Trước thử nghiệm với trẻ, rà soát mục đích xử lý, căn cứ, thời hạn giữ, quyền rút lại và trách nhiệm của nhà trường theo [Luật 91/2025/QH15, đặc biệt Điều 24](https://datafiles.chinhphu.vn/cpp/files/vbpq/2025/7/91qh.signed.pdf#page=14) và [Nghị định 356/2025/NĐ-CP](https://vanban.chinhphu.vn/?docid=216387&pageid=27160). Điều 24 khoản 2 nêu yêu cầu đồng ý của cả trẻ từ đủ 7 tuổi và người đại diện khi xử lý nhằm công bố, tiết lộ thông tin đời sống riêng tư, bí mật cá nhân. Quy định này có phạm vi cụ thể. Quy trình thử đề xuất xin phép người đại diện và hỏi ý trẻ theo cách dễ hiểu ở mọi tuổi, cho phép dừng bất kỳ lúc nào, phù hợp [hướng dẫn nghiên cứu hòa nhập của UNICEF](https://www.unicef.org/innocenti/media/6156/file/UNICEF-IRB-Ethical-Involvement-Children-Disabilities-Evidence-Generation-2020.pdf).

## 6. Cách kiểm chứng và điều kiện dừng

**Bước 1, kiểm tra bằng dữ liệu mẫu.** So bản gốc và bản sửa với cùng máy, trang, tải lần đầu và lần sau. Thử mạng tốt, mạng chậm, mất kết nối, đã có gói ngoại tuyến, máy Android cấu hình thấp, màn hình 360 px, chữ phóng to, điều hướng bàn phím, trình đọc màn hình và giảm chuyển động. Dùng độ trễ giả lập cho lời đáp tức thì, 300 ms, 3 giây, lỗi, phản hồi lặp và phản hồi tới sau khi đã đổi trang. Đây là điều kiện thử phần mềm.

**Bước 2, đồng thiết kế tại trường.** Mời giáo viên địa phương, phụ huynh và trẻ có nhu cầu tiếp cận khác nhau thử một bài ngắn. Để trẻ chỉ cho biết “Con nghĩ máy đang làm gì?”, “Con muốn nghe lại ở đâu?” và “Chỗ nào con muốn dừng?”. Có thể trả lời bằng chỉ tay, ngôn ngữ quen dùng hoặc qua người hỗ trợ. Không bắt trẻ đọc to trước lớp. Ưu tiên ghi số lần và nhận xét đã bỏ thông tin nhận dạng. Mẫu nhỏ dùng để tìm trở ngại, chưa đủ để công bố hiệu quả.

**Bước 3, so sánh từng thay đổi.** Với hai đoạn tương đương về số tiếng, vốn từ và độ quen thuộc, đổi thứ tự A–B và B–A giữa học sinh. Mỗi thử nghiệm chỉ thay một yếu tố. Đầu tiên so trạng thái chờ cũ và mới, sau đó so cả trang với tùy chọn từng câu. Giữ nguyên quyền xin trợ giúp. Không cố ý gây nhiễu, kéo dài chờ hoặc bật camera để thử sức chịu đựng của trẻ. Ghi nhận lựa chọn dừng, không tính đó là đọc sai.

| Câu hỏi cần trả lời | Chỉ số và mẫu số |
| --- | --- |
| Ứng dụng có nhanh hơn? | Đo riêng chạm → giao diện xác nhận, mở bài → chữ đầu tiên dùng được, gọi nghe → âm đầu, chốt đáp án → kết quả. Báo trung vị và phân vị 95, số mẫu, lỗi và lượt không hoàn thành. [INP phân vị 75 không quá 200 ms](https://web.dev/articles/inp) là mốc kỹ thuật web, không phải ngưỡng kiên nhẫn hay thời gian tải giọng. |
| Bé có bị kẹt? | Lượt chạm lại khi cùng yêu cầu còn chờ / số yêu cầu. Lượt rời trước khi có chữ / số lần mở bài. Đối chiếu lời trẻ, lỗi mạng và thao tác nhầm. |
| Máy có chấm công bằng? | Đếm riêng số tiếng thực sự đúng bị báo sai / số tiếng giáo viên xác nhận đúng, số tiếng thực sự sai được máy chấp nhận / số tiếng xác nhận sai, số lượt không chấm / tổng lượt và số lượt nhận nhầm lời người khác / số tình huống có người khác nói khi trẻ im. |
| Trẻ có học được không? | Tỷ lệ đọc đúng lần đầu trên phần đủ chứng cứ, tỷ lệ tự sửa, số tiếng tự đọc lại trong câu mới vào buổi sau và câu hiểu đúng / câu đã trả lời. Báo thêm câu bỏ qua, lượt được nghe mẫu và tỷ lệ đủ chứng cứ. |

Hai người chấm độc lập nên nghe mẫu được phép đánh giá, trong đó có người hiểu giọng địa phương. Ghi nhận bất đồng và xử lý riêng các lượt không xác định. So theo lớp 1–2 và 3–5, ngôn ngữ học do gia đình tự nguyện mô tả, mức ồn, thiết bị, trạng thái mạng và nhu cầu hỗ trợ. Không suy dân tộc từ âm thanh. Gộp hoặc ẩn nhóm quá ít người có thể bị nhận diện. Khi ước lượng độ bất định, tính tới việc nhiều tiếng thuộc cùng một trẻ và nhiều trẻ học cùng lớp.

### Phản biện trước khi kết luận

| Nhận định cần kiểm tra | Cách nhận định có thể sai | Cách kiểm tra chéo |
| --- | --- | --- |
| “Bé đỡ mất kiên nhẫn vì ít chạm lại.” | Nút bị khóa nên phần mềm bỏ qua lần chạm thứ hai. Bé cũng có thể đã bỏ cuộc. | Khi thử có người quan sát, đếm cả ý định chạm lại và lượt thực sự được xử lý. Hỏi “Con đang đợi điều gì?” bằng ngôn ngữ bé thấy thoải mái. Đặt số lượt bỏ dở cạnh số lượt hoàn thành. |
| “Bản B mở nhanh hơn.” | B luôn chạy sau A, được hưởng dữ liệu đã tải và thao tác quen tay. | Đo lúc chưa có dữ liệu và khi đã có dữ liệu riêng. Với hai bản A/B và hai đoạn X/Y, phân bổ ngẫu nhiên trong từng nhóm lớp theo bốn thứ tự AX→BY, AY→BX, BX→AY, BY→AX. Kiểm tra kết quả theo lượt đầu và lượt sau. |
| “Trẻ đọc tốt hơn vì điểm máy tăng.” | Máy ngừng chấm những tiếng khó hoặc bé chỉ vừa nghe đúng câu ấy. | Nhờ người chấm chưa biết bản ứng dụng đánh giá thêm các lượt máy bỏ qua. Báo cả tỷ lệ đủ dữ liệu. Ở buổi sau, kiểm tra từ đã học trong một câu mới trước khi nghe mẫu. |
| “Đọc theo cụm giúp mọi trẻ.” | Chỉ những trẻ đã quen tiếng Việt chọn chế độ đó. Giáo viên cũng có thể trợ giúp nhiều hơn ở một nhóm. | So sánh theo nhóm được mời dùng tính năng, ghi nhận riêng ai thật sự chọn và số lần người lớn hỗ trợ. Đưa cả lý do từ chối hoặc đổi chế độ vào nhận xét khi trẻ muốn chia sẻ. |

**Tách thử giao diện khỏi thử hiệu quả học.** Đảo thứ tự phù hợp hơn để so thao tác ngắn. Một cách ghép âm bé đã học ở lượt trước vẫn có thể giúp bé ở lượt sau. [Hướng dẫn báo cáo thử nghiệm bắt chéo](https://www.bmj.com/content/366/bmj.l4378) giải thích giới hạn khi tác động kéo dài. Để đánh giá tiến bộ qua nhiều buổi, nên so hai nhóm song song với bài đầu vào và bài đọc mới tương đương. Nếu giáo viên áp dụng cùng một cách dạy cho cả lớp, cân nhắc phân nhóm theo lớp và tính cỡ mẫu theo số lớp. Trước khi thu thập, thống nhất một kết quả chính cho từng thử nghiệm, mức cải thiện đáng để áp dụng và mức suy giảm đọc hiểu hoặc công bằng phải dừng. Trường hợp thiếu mẫu hay kết quả còn dao động, công bố là chưa đủ bằng chứng.

**Dừng ngay một lượt** khi trẻ từ chối, khó chịu hoặc muốn nghỉ. **Chặn phát hành** khi có ghi âm hay camera ngoài lựa chọn đã thông báo, lộ dữ liệu giữa hồ sơ, chấm nhầm do phát lại giọng mẫu, nộp đôi, mất tiến độ hoặc bài học bắt buộc chờ bộ phận phụ trợ đang lỗi. **Giữ thử nghiệm ở phạm vi hẹp** nếu tốc độ tăng nhưng một nhóm bị báo sai nhiều hơn, tỷ lệ không chấm tăng, khả năng hiểu giảm hay số mẫu chưa đủ loại trừ mức hại đã thống nhất trước với trường. Không dùng mức trung bình chung để che một nhóm bị ảnh hưởng.
