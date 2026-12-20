# Khi nào ViRead nên để bé đọc tiếp?

Mục tiêu của phép thử là giảm số lần trẻ phải đọc lại vì máy nhận sai chữ, nghe nhầm tiếng Việt hoặc nhìn không rõ khuôn mặt.

Một học sinh đọc “Mây nghỉ chân”. ViRead có thể mất dấu hỏi ở trang chụp, nghe thành “nghĩ” hoặc thấy mí mắt hẹp hơn khi em cúi xuống dòng cuối. Cả ba đều có thể là lỗi quan sát. Hệ thống cần biết đang có bằng chứng gì trước khi sửa em.

Ảnh tải lên cần có đủ kết quả kiểm tra chính tả, nội dung và hình ảnh trước khi em đọc. Trong lúc đợi, em có thể quay lại bài đã duyệt gần nhất.

## Trẻ nào được lợi và bằng chứng nào còn thiếu?

- **Trẻ đang gặp khó khăn khi đọc** có thể cần theo từng cụm, nghe mẫu, giữ vị trí và dừng lúc muốn. Không giả định mọi em cần một phông chữ hay cùng một tốc độ. [W3C COGA](https://www.w3.org/TR/coga-usable/) gợi ý giới hạn thao tác, giữ điều khiển quen thuộc và giúp phục hồi sau lỗi. [Hướng dẫn IES](https://ies.ed.gov/ncee/WWC/Docs/PracticeGuide/wwc_found_reading_summary_051517.pdf#page=7) ủng hộ việc luyện đọc trong văn bản có nghĩa. Chưa có căn cứ lấy một mốc chờ cố định để mô tả mọi trẻ.
- **Trẻ dùng một ngôn ngữ khác ở nhà** có thể đang học tiếng Việt như ngôn ngữ thứ hai. [Bộ Giáo dục và Đào tạo](https://chinhphu.vn/?classid=1&docid=209250&pageid=27160&typegroupid=6) có hướng dẫn riêng cho giai đoạn chuẩn bị vào lớp Một. Hoàn cảnh này khác với khó khăn giải mã chữ và khác với việc máy nhận dạng giọng vùng miền kém. ViRead không lấy địa chỉ, dân tộc hoặc chất giọng làm căn cứ chấm.
- **Khi lớp ồn hoặc đường truyền yếu**, xem lại một đoạn ngắn đã duyệt và nghe mẫu cục bộ giúp duy trì hoạt động. Nút nghe phụ thuộc giọng sẵn có trên máy. Chức năng nhận chữ đầy đủ cần dịch vụ OCR và không được hứa là luôn ngoại tuyến.

## Ba phép thử có đối chứng

| Hạng mục | Kết quả quan sát được | Giới hạn có thể làm thay đổi kết luận |
| --- | --- | --- |
| [OCR và dấu tiếng Việt](OCR_VA_HIEU_NANG.md#lọc-đốm-trên-chữ-in) | 96 trang mô phỏng sau khi chốt bộ lọc. Bộ chính giảm 328 xuống 271 lỗi trên 5.940 ký tự. 1.086 lên 1.237 trong 1.470 tiếng có cả chữ và vị trí đúng. | Có 7 ảnh tăng một lỗi. 96 ảnh chỉ đến từ 16 đoạn. Không suy ra mức cải thiện trên ảnh điện thoại thật. |
| [Nghe lại trong cụm](#khi-ngữ-cảnh-giúp-máy-đoán) | Trong 128 lượt của bộ đầu, tiếng đích xuất hiện ở 26 bản chép tiếng lẻ và 106 bản chép cả cụm. Khi cố ý thay tiếng đầu vào, hai số này là 14 và 50. | Hai giọng tổng hợp dùng cùng cách phát âm. Không có kiểm định phát âm độc lập hoặc dữ liệu trẻ. |
| [Khung camera](CAMERA.md#đối-chứng-với-ảnh-người-lớn) | Nhắc đúng 16 lên 24 trên 24 chuỗi tiến gần hoặc nghiêng. Cả hai phiên bản không nhắc nhầm ở 112 chuỗi đối chứng. | 136 chuỗi biến đổi từ hai ảnh người lớn. Không chứng minh nhận diện nheo mắt thật, cột sống hay bất kỳ bệnh nào. |

## Khi ngữ cảnh giúp máy đoán

**Giả thuyết có thể kiểm tra** · Cụm ba tiếng có thể làm cho tiếng đích xuất hiện thường hơn trong bản chép, kể cả khi đầu vào khác chữ in. Đo cả hai chiều để tránh đánh đồng việc đoán theo câu với đọc đúng. Nghiên cứu về [phát hiện sai khác khi trẻ đọc thành tiếng](https://www.isca-archive.org/interspeech_2024/gothi24_interspeech.html) và [đối chiếu tín hiệu âm vị](https://www.microsoft.com/en-us/research/publication/mispronunciation-detection-childrens-reading-sentences/) cũng tách mục tiêu phát hiện sai khác khỏi chép chính tả thông thường. Các công trình này không xác nhận độ chính xác của ViRead với trẻ Việt Nam.

**Cách đo** · Mỗi bộ có 16 cụm tự soạn, tám cặp khác thanh và tám cặp khác âm đầu. Cùng một tốc độ, hai giọng VITS, cùng cấu hình phát âm vi miền Bắc. Mỗi mẫu được trộn theo bốn điều kiện gồm yên tĩnh, [DEMAND](https://zenodo.org/records/1227121) căng tin ở 10 dB và 0 dB, tiếng ù 100 Hz cùng họa âm 200 Hz ở 0 dB. SNR tính theo năng lượng trung bình trên cả đoạn, kể cả khoảng nghỉ. Hai đoạn có cùng mức năng lượng ở 0 dB. Không chuẩn hóa theo cảm nhận của người nghe.

Mỗi tổ hợp có sáu vai trò gồm tiếng lẻ, cụm đủ, tiếng lẻ thay thế, cụm thay thế, cụm bỏ tiếng đích và chỉ có nền. Mỗi bộ có 768 lượt, 128 lượt mỗi vai trò. [Mã thử](../../../frontend/scripts/benchmark-reading-context.mjs) gọi đúng tiến trình tổng hợp, chuẩn bị âm thanh ngắn, Zipformer và bộ so từ của ViRead. Máy nhận dạng chỉ nhận âm 16 kHz. Không truyền câu in hoặc danh sách đáp án. Không thu âm hoặc phát ra loa. Chỉ lưu số gộp và mã kiểm tra.

| Điều kiện | Tiếng đích đọc riêng | Tiếng đích trong cụm | Đổi tiếng, đọc riêng | Đổi tiếng trong cụm |
| --- | ---: | ---: | ---: | ---: |
| [Giữa cụm](speech-context-middle.json), không thêm ồn | 10/32 | 27/32 | 5/32 | 13/32 |
| Căng tin, 10 dB | 6/32 | 28/32 | 4/32 | 13/32 |
| Căng tin, 0 dB | 3/32 | 24/32 | 1/32 | 12/32 |
| Tiếng ù, 0 dB | 7/32 | 27/32 | 4/32 | 12/32 |
| **Giữa cụm, tổng** | **26/128** | **106/128** | **14/128** | **50/128** |
| [Lặp lại cùng chữ](speech-context-repeat.json), tạo tiếng mới | 29/128 | 103/128 | 12/128 | 46/128 |
| [Bộ mới, đầu hoặc cuối cụm](speech-context-edges.json) | 40/128 | 101/128 | 12/128 | 62/128 |

Các ô là số lượt bộ so từ tìm thấy tiếng đích của sách. Ở hai cột cuối, đầu vào bộ tổng hợp đã đổi chữ. Có thể có cách đọc đồng âm, phát âm tổng hợp sai, tiếng địa phương hoặc máy suy đoán theo câu. Không gọi các số này là tỷ lệ trẻ đọc sai. Ở bộ giữa cụm, nếu đòi cả ba tiếng phải khớp hoàn toàn, 36/128 cụm đã đổi chữ vẫn khớp với sách. Chỉ đòi thêm chữ trùng chưa giải quyết được vấn đề.

**Áp vào luồng đọc** · Thí nghiệm chủ động đưa mọi tiếng qua cả hai dạng. Sản phẩm chỉ mời luyện cụm khi cần. Trong bộ giữa cụm, riêng quy tắc so âm sẽ nhận ra 22 lượt cần hỏi lại ở nhóm nhập chữ đích và 24 lượt ở nhóm nhập chữ thay thế. Trong số đó, bản chép cụm khớp tiếng đích tương ứng 18 và 9 lượt. Quy tắc này không có thông tin về giọng gốc của bé. Sau một lần nghe lẫn thanh hoặc âm đầu, nếu có đủ ngữ cảnh trong cùng câu, ViRead cho luyện một cụm ngắn. Khi có lời đáp, kể cả chỉ nghe được tiếng bên cạnh, hệ thống đi tiếp với trạng thái chưa đủ bằng chứng, không cộng lỗi và không tính tự sửa. Lượt đầu được bảo toàn. Nếu tín hiệu mất hẳn, ứng dụng vẫn có quy tắc riêng để bé chủ động tiếp tục. Khi bé đọc lại độc lập, dấu thanh và chữ đ vẫn phải khớp.

**Hai đối chứng âm tính** · Không thấy tiếng đích trong 128 đoạn bỏ tiếng và 128 đoạn chỉ có nền của từng bộ. Tuy nhiên ở bộ đầu, 53 đoạn chỉ có nền cho bản chép khác tiếng đích và 11 đoạn chưa rõ. Đây là phép thử phần chuẩn bị âm và giải mã, không mô phỏng trọn cổng phát hiện giọng, lệnh nói hay kiểm tra chất lượng của một buổi đọc. Nền căng tin có thể chứa tiếng người. Không dùng tiếng nền để khẳng định bé đã nói hay đã đọc sai.

**Giới hạn về mẫu** · Bốn điều kiện chia sẻ cùng một đoạn âm gốc. Các lượt không độc lập. Bộ đầu và bản lặp có cùng chữ. Hai bộ vị trí dùng câu khác nhau nên không thể kết luận chỉ riêng vị trí gây khác biệt. [Thử nghiệm ViMD](GIONG_VUNG_MIEN.md) có 189 đoạn phỏng vấn, trong đó 42 đoạn thuộc nhóm trung du và miền núi phía Bắc. Đây là đối chứng về giọng tự nhiên, chưa xác nhận giọng trẻ. Mức chênh khi lọc trên nhóm nhỏ chưa loại trừ khả năng không cải thiện. Vì vậy giữ lọc tiếng ù theo lựa chọn, không bật lọc mạnh cho mọi em.

## Chạy lại phép thử lời nói

Dùng Node 24, Chromium của Playwright và bộ nhớ đệm phục vụ nghiên cứu. Lệnh chuẩn bị tải và kiểm tra mã SHA-256 của 17 tài nguyên công khai đã khai báo bởi hai tiến trình giọng nói. Cần kênh PCAFETER 16 kHz từ [bộ chuẩn bị DEMAND](../../../scripts/viread_noise/corpus.py) trong `.cache/reading-research/noise/PCAFETER.wav`. Không đưa tài nguyên hoặc âm thanh vào Git. [Xem phạm vi giấy phép trước khi đưa mô hình vào sản phẩm](QUYEN_SU_DUNG_MO_HINH.md).

~~~powershell
node frontend/scripts/benchmark-reading-context.mjs --prepare
node frontend/scripts/benchmark-reading-context.mjs --smoke
node frontend/scripts/benchmark-reading-context.mjs
node frontend/scripts/benchmark-reading-context.mjs --edges
~~~

Sau chuẩn bị, mọi yêu cầu trong Chromium được trả từ bộ đệm đã kiểm tra hoặc bị chặn. VITS có thể cho dạng sóng khác giữa các lượt. So cả hướng thay đổi, không chọn lần đẹp nhất. Số liệu trên là các lần chạy theo thứ tự, không gộp lượt lặp vào cỡ mẫu.
