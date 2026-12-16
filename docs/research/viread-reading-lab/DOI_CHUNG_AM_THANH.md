# Khi không có bé đọc, ViRead có thể nghe ra chữ không?

**Có.** Nếu ép bộ nhận dạng chép toàn bộ đoạn âm thanh, 17 trong 20 đoạn nền cho ra ít nhất một tiếng. Cả âm gốc, Wiener và DPDFNet2 đều gặp tình huống này. Trong 17 đoạn đó, 15 đoạn cũng vượt ngưỡng hoạt động 90 mili giây của phép dò đơn giản. Chưa có cơ sở để nói bé sẽ bị nhắc sai 15 lần. Phòng đọc còn cắt câu, đối chiếu văn bản và quyết định có phản hồi hay không.

Giọng từ máy bên cạnh là trường hợp quan trọng nhất cho lớp học đông. Dù bộ dò rất nhạy với lời nói, máy vẫn có thể nghe nhầm lượt của một bạn khác. Vì vậy, nguyên tắc cần kiểm chứng là **khi chưa chắc ai đang đọc, giữ nguyên vị trí và cho bé quyền tiếp tục**.

[Khan và cộng sự, EDM 2025](https://educationaldatamining.org/edm2025/proceedings/2025.EDM.short-papers.199/index.html) thử trên hai nguồn lớp học nói tiếng Anh. Họ ghi nhận sự đánh đổi giữa phát hiện giọng và nhầm người nói khi tách lượt phát biểu. [Gautheron và cộng sự, 2026](https://doi.org/10.3758/s13428-026-03029-6) chỉ ra rằng lỗi gán nguồn giọng còn có thể làm lệch kết luận nghiên cứu hành vi của trẻ. Vì vậy, khi thử ViRead, cần đánh giá riêng các lần bạn bên cạnh đọc hộ, rồi đối chiếu báo cáo tiến bộ với người nghe độc lập. Hai công trình không đưa ra tỷ lệ sai dự báo cho lớp học Việt Nam.

## 1. Ba câu hỏi phải đo riêng

| Câu hỏi | Phép đo | Kết quả dùng để làm gì |
| --- | --- | --- |
| Có âm thanh giống giọng nói không? | Bộ dò xác định có tối thiểu 90 ms khung dương tính hay không | Quyết định có nên mở một lượt xử lý tốn tài nguyên |
| Máy chép được gì? | Số lần trả ra chữ, số tiếng thêm, bỏ, thay và đổi thanh | Tìm lỗi bộ nhận dạng, kể cả khi không có người đọc mục tiêu |
| Máy có làm gián đoạn oan không? | Số lần hiện lời sửa hoặc đổi trạng thái sai trong một lượt được người chấm độc lập xác nhận | Đánh giá tác động thật. Chưa có số liệu lớp học cho chỉ số này |

## 2. Đối chứng với bản chép

[Chương trình](../../../scripts/viread_noise/check_negatives.py) tạo 47 đầu vào và giải mã 141 lượt. Bộ dò được chạy riêng trên tín hiệu gốc. Máy chép không nhận câu gợi ý, không nhận thời lượng giọng do người thử gán và không dùng kết quả bộ dò để loại đầu vào trước. Quy tắc này cho phép thấy cả những lỗi bình thường có thể bị chặn sớm.

| Đầu vào | Số đoạn | Đạt 90 ms | Có chữ khi ép chép | Vừa đạt 90 ms vừa có chữ |
| --- | ---: | ---: | ---: | ---: |
| Im lặng hoàn toàn | 1 | 0 | 0 | 0 |
| Tiếng ù 50 và 60 Hz, có hoặc không có âm bội | 4 | 0 | 4 | 0 |
| Tiếng môi trường, không trộn người đọc | 20 | 18 | 17 | 15 |
| “thức” và “thực” | 16 | 16 | 16 | 16 |
| Câu mẫu tổng hợp | 6 | 6 | 6 | 6 |

Các cột trên giống nhau ở cả ba cách xử lý. Số tiếng máy tự trả ra trong 20 đoạn nền là 18 với âm gốc, 19 với Wiener và 18 với DPDFNet2. Khoảng nền có thể chứa người khác nói, do đó không quy mọi chữ thành lời máy tự bịa. Với tiếng ù tổng hợp không có lời, cả bốn lượt cho ra chữ nếu bỏ qua bước dò. [Số đếm đồng thời trên từng đoạn](speech-negatives.json) có thể dùng để đối chiếu.

- Mỗi môi trường góp bốn đoạn dài hai giây, bắt đầu ở giây 1, 19, 43 và 77 của bản ghi. Mức hiệu dụng đặt ở 0,012 trên thang biên độ số chuẩn hóa. Các số này không quy đổi được thành dB âm thanh tại tai.
- Hai tệp tiếng lẻ do dự án cung cấp được phát ở hai mức hiệu dụng 0,005 và 0,025. Với mỗi mức có một bản không thêm nền và ba bản trộn 0 dB ở quán ăn, cạnh sông và trong bếp. Cả ba cách chép đúng 16/16. Đây là hai tiếng lặp lại qua nhiều điều kiện.
- Ba giọng giáo viên tổng hợp được thử ở hai mức. Cả ba cách xử lý mắc hai lỗi trên 102 lượt tiếng, đều là lỗi thanh. Các bản chép khớp toàn câu ở bốn trong sáu lượt.

## 3. Đối chiếu bộ phát hiện lời nói

Đã thử [Silero VAD 6.3](https://github.com/snakers4/silero-vad/releases/tag/v6.3) cùng [Earshot 2.0.0](https://github.com/pykeio/earshot/releases/tag/2.0.0) và [WebRTC VAD qua gói wheels](https://github.com/daanzu/py-webrtcvad-wheels) trên **623 đầu vào**. Cùng dùng tín hiệu đơn kênh 16 kHz, không khử ồn trước. Đây là phép thử thăm dò bổ sung sau khi thấy vấn đề nền. Không dùng số liệu này để tuyên bố ngưỡng tối ưu cho trẻ.

| Cấu hình | Nền ban đầu /20 | Nền thêm /200 | Có câu đọc /360 | Tiếng lẻ /16 | Chỉ có người khác /16 |
| --- | ---: | ---: | ---: | ---: | ---: |
| ViRead, bộ dò theo năng lượng sau sửa | 18 | 182 | 360 | 16 | 16 |
| WebRTC, chế độ 2 | 9 | 75 | 358 | 16 | 16 |
| WebRTC, chế độ 3 | 4 | 32 | 299 | 14 | 16 |
| Earshot, ngưỡng 0,5 | 8 | 69 | 360 | 16 | 16 |
| Silero, ngưỡng 0,2 | 2 | 38 | 360 | 16 | 16 |
| **Silero, ngưỡng 0,5** | **0** | **9** | **360** | **16** | **16** |

Những hàng trên là số đoạn vượt ngưỡng hoạt động, không phải số tiếng nhận dạng đúng. Còn 11 đầu vào không hiện thành cột gồm một khoảng im, bốn tiếng ù và sáu câu giáo viên. Bảng đầy đủ ở [speech-vad.json](speech-vad.json) và [speech-earshot.json](speech-earshot.json).

**Cách đọc kết quả.** Chín lượt Silero báo hoạt động trong 200 đoạn nền đều đến từ 40 cửa sổ của một bản ghi quán ăn. Con số 9/200 chỉ cho thấy tần suất kích hoạt trong bộ thử. Có thể có giọng nói khác trong bản ghi. 200 đoạn là 40 cửa sổ hai giây không chồng nhau ở mỗi bản ghi, tổng cộng chỉ có năm nguồn, cùng nguồn nền với các phép trộn ở bước nhận dạng. Không thể suy ra 95,5% chính xác trong lớp học.

**Rủi ro bỏ tiếng ngắn.** WebRTC chế độ 3 ít nhận nền hơn chế độ 2 nhưng bỏ hai trong 16 lượt tiếng lẻ và 61 trong 360 lượt câu. Việc một câu dài có 90 ms vượt ngưỡng chưa đảm bảo giữ được âm đầu, âm cuối, thanh hoặc đoạn trẻ ngập ngừng. Tất cả đều nhận giọng giáo viên ở cột cuối. Không dùng riêng bộ dò để xác nhận danh tính hoặc cộng điểm.

**Đối chứng rất nhỏ.** [Phát lại 389 lượt luyện tiếng lẻ](TIENG_NHO.md) cho thấy khi dùng thêm Silero 0,5 để quyết định có nên chép lại sau khi hết hạn, số lượt lấy lại đúng giảm từ 9 xuống 5 trên 27 lượt có tiếng đích. Bốn lượt chỉ có loa mô phỏng vẫn khớp đáp án. Các lượt nền chỉ còn 0 bản có chữ trong 109 lượt đủ điều kiện. Các cửa sổ và mức âm khác với 200 lượt nền ở bảng trên. Đây là lý do cần kiểm tra hai tình huống riêng trước khi đổi cách phản hồi.

### Quy trình kỹ thuật

- [Mã so sánh](../../../scripts/viread_noise/compare_activity.py) dùng WebRTC ở khung 20 ms, số nguyên 16 bit. Silero chạy mỗi 32 ms, 512 mẫu mới và 64 mẫu ngữ cảnh, trạng thái được đặt lại theo đoạn. Tệp 16 kHz có 1.250.932 byte, ghim mã băm trong chương trình. Cách đưa ngữ cảnh theo [mã tác giả](https://github.com/snakers4/silero-vad/blob/63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/utils_vad.py).
- Đếm ít nhất 1.440 mẫu dương tính, xóa bộ đếm sau 320 ms liên tiếp không đạt. Phần đệm cuối khung không được cộng. ViRead dùng riêng ngưỡng bắt đầu và duy trì theo [bộ dò trong sản phẩm](../../../frontend/lib/reading/speech-band-meter.ts). Đây là phép so sánh quy tắc quyết định theo đoạn, chưa tái tạo mọi cài đặt mặc định của từng thư viện.
- [Bản thử trên trình duyệt](http://localhost:3000/reading-lab) dùng mục **Máy nghe gì? → Thử dò giọng với Silero**. Mỗi cột là 32 ms, đường ngang là ngưỡng 0,5. Khoảng vàng chính xác 25 khung tương ứng 0,8 giây đầu chưa ghép giọng. Mốc xác nhận tính từ đầu tệp, không đo độ trễ suy luận.
- [Bản Earshot được biên dịch lại](../../../scripts/viread_noise/build_earshot.py) dùng 256 mẫu mới mỗi khung, tương ứng 16 ms. Cùng 0,8 giây nền đầu tương ứng 50 khung. Bộ dò có trạng thái riêng cho từng đoạn và dùng cùng cách đếm 90 ms. Hai ngưỡng cùng ghi 0,5 chưa chắc có ý nghĩa xác suất giống nhau.
- Chạy thử theo [hướng dẫn chung](GIONG_DOC_VA_TIENG_ON.md). Không cấp quyền micro. Trên web, mô hình và thư viện chạy tổng cộng khoảng 16,2 MB chưa nén. Bản thử chỉ nạp khi được yêu cầu.

## 4. Quyết định cho ViRead

**Đã áp dụng vào luồng đọc.** Bộ dò nhẹ giảm khởi phát do tiếng ù nhưng giữ nguyên âm thanh cho bước chép. [Bài thử tín hiệu không có lời](speech-activity.json) gồm 288 lượt ù đơn, 144 lượt có âm bội, 576 đợt âm nhỏ và 288 lượt âm nhỏ trộn ù. Khởi phát ở ù đơn giảm 288 → 0, ở ù có âm bội giảm 144 → 2. Không ghi nhận bỏ sót ở hai nhóm đợt âm đã dựng. Đây là phép kiểm tín hiệu, chưa đo nhận dạng lời trẻ. Khi luyện từ mà hết thời gian và chỉ có nền, dừng micro rồi cho nghe lại hoặc bỏ qua.

**Đang thử riêng.** Silero 0,5 là ứng viên ưu tiên để hạn chế việc gửi tiếng nền vào bộ chép. Chưa dùng để loại bỏ lời thật hay sửa điểm. DPDFNet2 là ứng viên khác cho bước giảm nền của một câu đã thu. Hai thành phần làm hai việc khác nhau.

**Đã thử giảm số lần chép tạm.** Trong [139 cặp phát lại](speech-preview-replay.json), cách giãn nhịp theo Earshot tiết kiệm 47 lượt trên 2.519. Đổi lại, chữ đầu đến chậm hơn ở 13/72 bản phối FLEURS, có lúc chậm tới 1,5 giây trên trục thời gian âm thanh. Giữ nhịp cũ cho bé. Đã giảm cấp phát trong [vòng đệm âm](speech-capture.json) mà vẫn giữ từng mẫu và mốc gửi của bộ kiểm tra. Xem [diễn giải và cách đo lại](GIONG_DOC_VA_TIENG_ON.md).

**Thí nghiệm tiếp theo.** Gắn hai đầu ra song song khi phát lại một bộ câu được phép dùng, giữ nguyên phản hồi chính. Đếm số lượt ghép vần nhẹ bị cắt mất, thời điểm máy bắt đầu nghe, số lần người khác kích hoạt, lỗi thanh và tỷ lệ nhắc oan. Phân tích theo người đọc và lớp, dành riêng một trường chưa dùng để chọn ngưỡng. Nếu mất âm nhỏ hoặc tăng nhắc oan ở một nhóm thì quay về cách cũ. Cho bé tiếp tục lật trang, nghe mẫu hoặc nghỉ ngay cả khi hệ thống chưa xác nhận có tiếng.
