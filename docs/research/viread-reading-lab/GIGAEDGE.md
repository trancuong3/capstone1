# GigaEdge có giúp ViRead nghe trẻ đọc đúng hơn?

**Quyết định cho ViRead.** Giữ GigaEdge `quality48` trong phòng thử. Trên 360 lượt tiếng Việt, bộ lọc tăng 110 lỗi chép so với đầu vào gốc, kể cả 57 lần bỏ tiếng thêm. Nhóm đã kiểm tra tốc độ của bộ lọc trên máy tính. Chưa có trẻ tham gia và chưa đo thời gian từ lúc trẻ lên tiếng đến lúc thấy chữ.

## Kết quả chép tiếng Việt

| Đo cùng 8.112 lượt tiếng | Gốc | DPDFNet2 pha 25% gốc | GigaEdge quality48 |
| --- | ---: | ---: | ---: |
| Tổng lỗi | 450 | 445 | 560 |
| Tỷ lệ lỗi | 5,55% | 5,49% | 6,90% |
| Chèn thêm | 30 | 26 | 35 |
| Bỏ tiếng | 121 | 122 | 178 |
| Thay tiếng | 299 | 297 | 347 |
| Trong số thay, cùng chữ sau khi bỏ dấu thanh | 24 | 25 | 22 |
| Lỗi trên nền căng tin | 114 | 119 | 166 |
| Lỗi ở 0 dB, gộp 5 loại nền | 238 | 230 | 327 |
| Lỗi ở 10 dB, gộp 5 loại nền | 153 | 157 | 171 |
| Lỗi không thêm nền | 59 | 58 | 62 |

Theo [bảng ghép cặp](gigaedge-comparison.json), chênh lệch GigaEdge trừ gốc là **+1,356 điểm phần trăm**, khoảng 95% từ +0,887 đến +1,847. Trong 360 cặp có 18 cặp ít lỗi hơn, 67 nhiều hơn, 275 hòa. Khi gộp theo 60 câu, các số tương ứng là 5, 38 và 17. Chênh lệch với DPDFNet2 là +1,418 điểm, khoảng 95% từ +1,006 đến +1,865. Cả ba phương án đều cho ra chữ ở 360 lượt. Chỉ số bỏ tiếng đếm phần lời bị thiếu bên trong các bản chép đó.

Riêng 0 dB, số tiếng bỏ tăng từ 72 lên 128. Cột chỉ khác dấu thanh lại giảm từ 24 xuống 22 khi gộp mọi điều kiện. Chỉ số sau không tính các tiếng biến mất hoàn toàn. Chọn theo số lỗi thanh riêng lẻ sẽ bỏ qua tổn thất này. Hàng căng tin đã có trong hai hàng theo mức nhiễu, không cộng lại.

### Nhanh ở bước lọc có đủ để đưa vào phiên đọc?

Trong [đối chứng trên cùng máy](gigaedge-controls.json), lấy hai giây giữa của hai câu hiệu chỉnh, trộn mỗi câu với năm nền, lặp hai lần và đảo thứ tự hai phương án. GigaEdge chạy nhanh hơn trong 19/20 cặp. Trung vị và phân vị 95 lần lượt là 343 và 744 ms với GigaEdge, 860 và 1.696 ms với DPDFNet2. Phép đo 20 lượt mỗi bộ lọc này có 10 tín hiệu đầu vào khác nhau. Đã bỏ lượt khởi động, không tính nhận dạng, trình duyệt, micro hay tải mô hình. Với 360 bản dài ngắn khác nhau ở phép đo chính, riêng GigaEdge cần tổng thời gian lọc bằng 0,128 lần tổng thời lượng âm. Các số này phụ thuộc tải máy lúc chạy và cách nối thư viện. Phiên đọc giữ âm gốc sẽ tránh chi phí lọc bổ sung ấy.

Trong 20 đoạn môi trường không đặt giọng đích, cả ba phương án đều sinh chữ ở 17 lượt khi buộc giải mã, trong đó 15 lượt cũng qua điều kiện 90 ms hoạt động trên tín hiệu gốc. Có thể có tiếng người khác trong đoạn môi trường. Với bốn đoạn ù tổng hợp, GigaEdge cho 0 bản có chữ, hai phương án còn lại đều cho 4. Cả bốn đoạn vốn đã bị bộ dò hoạt động trên âm gốc loại. Khả năng làm im tiếng ù khi ép chép chưa chứng minh sẽ giảm ngắt lời bé trong lớp.

## Phạm vi thử ngày 16/12/2026

**GigaEdge nhận được luồng 16 kHz, nhưng không phát hành mô hình gốc 16 kHz ở phiên bản này.** [Danh mục của tác giả](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/web/apps/site/docs/models.md) có `fast8` cho điện thoại 8 kHz, `quality48` lọc nhiễu ở 48 kHz và `hybrid48` thêm bước tái tạo âm thanh ở 48 kHz. [SDK hỗ trợ đổi tần số](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/web/apps/site/docs/capabilities.md). ViRead đưa từng đoạn đơn kênh 16 kHz vào SDK, đổi lên 48 kHz, xử lý rồi đổi về 16 kHz. Việc tăng tần số lấy mẫu không khôi phục được dải âm bị mất khi ghi.

Đã chọn **một cấu hình duy nhất** trước khi chạy GigaEdge trên bộ 60 câu. Dùng `quality48` FP32, cấu hình mặc định được tác giả đề xuất cho giọng nói, không thêm tầng tạo sinh, chuẩn hóa âm lượng, khử vọng hay pha tín hiệu vào. Không thử chọn lại mô hình dựa trên các kết quả bên dưới. Hai mô hình khác chưa được đo. Đây là thăm dò bổ sung sau khi nhóm đã biết kết quả của các bộ lọc khác trên chính tập này.

### Vì sao cần đo riêng cho ViRead?

[Bài báo của Sokolov và cộng sự](https://arxiv.org/abs/2611.13243) công bố lần đầu ngày 09/11/2026. [Thẻ mô hình](https://huggingface.co/ai-sage/GigaEdge-Enhance) mô tả 886 cặp EARS–WHAM v2, các thước đo chất lượng âm và khả năng xử lý đồng thời. Tác giả ghi rõ bản `quality48` trong bài báo cũ hơn bản phát hành. Mốc thông lượng cao gấp 3,2 lần đối chiếu `hybrid48` với DPDFNet2 48 kHz HR khi chia sẻ trọng số. Không dùng con số này để dự báo thời gian chờ của một trẻ hay độ chính xác tiếng Việt.

**Hai quan điểm cần phân xử.** Nhóm kỹ thuật có lý do khảo sát mô hình chạy trên CPU và có SDK web. Nhóm sư phạm cần bằng chứng về số lần máy bỏ tiếng nhỏ, nhầm thanh và yêu cầu đọc lại oan. Giảm nhiễu nghe được chỉ có ý nghĩa đối với chấm đọc khi chữ máy chép và phản hồi cho trẻ cũng tốt lên. Phép thử ở đây đo khâu chép, chưa đo phản hồi cho trẻ.

## Cách đo và giới hạn

- Dùng lại [quy trình FLEURS–DEMAND](GIONG_DOC_VA_TIENG_ON.md) và hai bảng đối chứng đóng băng. Có 60 câu tiếng Việt, mỗi câu một bản gốc và năm nền thêm vào, tổng 360 lượt. Mỗi môi trường có 30 bản phối ở 0 dB và 30 bản ở 10 dB. Chỉ tín hiệu đầu vào được đưa vào bộ lọc. Giữ nguyên đoạn, mức ồn, vị trí cắt nền, khâu chuẩn bị âm thanh JavaScript của ViRead, Zipformer INT8 và tìm kiếm bốn đường. DPDFNet2 dùng giới hạn giảm 12 dB, pha lại 25% đầu vào đã chọn ở bước hiệu chỉnh trước đó.
- Mỗi đoạn có trạng thái lọc mới. SDK nhận từng khung 256 mẫu ở 16 kHz. Đệm cho tròn khung và thêm tám khung im để xả bộ đổi tần số, gọi hàm kết thúc rồi bù một khung trễ theo [cách tính của tác giả](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/python/src/giga_edge_enhance/denoiser.py). Kiểm độ dài và giá trị hữu hạn từng đầu ra. Trên ba câu hiệu chỉnh và ba đoạn cắt 3.459 mẫu, đỉnh tương quan toàn đoạn và 2.600 mẫu cuối đều lệch 0 mẫu. Phép thử căn thời gian không chứng minh đã giữ đủ âm cuối ở mọi giọng.
- Giữ dấu khi tính lỗi thay, thêm, bỏ trên các đơn vị tách theo chữ và khoảng trắng. Một tiếng có thể là một phần của từ ghép. Tỷ lệ là tổng số lỗi chia tổng số tiếng tham chiếu. Lỗi chỉ sai thanh đã nằm trong tổng. Khoảng 95% được lấy mẫu lại 10.000 lần theo 60 cụm câu, luôn giữ sáu bản phối của một câu cùng nhau. Dấu âm thể hiện ít lỗi hơn đối chứng. Khoảng này chưa hiệu chỉnh cho việc xem nhiều ứng viên, người nói lặp hoặc dùng chung bản ghi nền.
- [FLEURS](https://huggingface.co/datasets/google/fleurs) và [DEMAND](https://zenodo.org/records/1227121) là dữ liệu công khai. [Tác giả Zipformer](https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h) liệt kê FLEURS trong dữ liệu huấn luyện, chưa rõ có trùng các câu đánh giá hay không. Không suy ra hiệu quả cho trẻ khó đọc, nói nhỏ, đánh vần, ngập ngừng hoặc nói giọng vùng miền. Không suy ra khả năng nhận đúng người đang đọc giữa nhiều giọng.

## Nguồn tải và quyền sử dụng

1. Dùng [bản phát hành chính thức v1.0.0 ngày 27/11/2026](https://github.com/salute-developers/giga-edge-enhance/releases/tag/v1.0.0) tại [mã nguồn cố định](https://github.com/salute-developers/giga-edge-enhance/tree/d55d693be6c73df4804f296687e4e4bbb5783938). Mã SHA-256 của gói Windows khớp cả thông tin bản phát hành và tệp `SHA256SUMS`. Mã cân nặng mô hình trên [Hugging Face](https://huggingface.co/ai-sage/GigaEdge-Enhance/tree/f1553bd1859bcef52d0037a0ebe4d17da293548e) khớp con trỏ Git LFS của cùng phiên bản. Mô hình ONNX là 9.068.327 byte. Không chạy trình cài đặt hay chương trình mẫu trong tệp nén. [Bộ nạp](../../../scripts/viread_noise/gigaedge.py) chỉ giải nén hai thư viện có tên, kích thước và SHA-256 cố định, dùng tiến trình riêng để tránh xung đột hai phiên bản ONNX Runtime. Đối chiếu nguồn và mã băm xác nhận đúng tệp phát hành, chưa phải kiểm toán mã nguồn hay tái dựng độc lập tệp nhị phân.
2. [Mã SDK](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/LICENSE.txt) và [trọng số](https://huggingface.co/ai-sage/GigaEdge-Enhance#license) dùng MIT. Khi phân phối bản sao hoặc phần đáng kể, giữ thông báo bản quyền của Giga và giấy phép kèm miễn trừ bảo hành. [ONNX Runtime 1.20.1](https://raw.githubusercontent.com/microsoft/onnxruntime/v1.20.1/LICENSE) cũng dùng MIT, có các thông báo thành phần đi kèm cần rà riêng.
3. [Tệp ghim phụ thuộc](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/package-lock.cmake) khai báo [SoXR 0.1.3](https://raw.githubusercontent.com/chirlu/soxr/0.1.3/LICENCE) kèm bản vá. SoXR dùng LGPL-2.1 hoặc phiên bản sau. Trước khi phát hành thư viện hoặc WebAssembly, cần kiểm cách liên kết thực tế, giấy phép, mã nguồn tương ứng gồm sửa đổi và cách cho người nhận thay thế hoặc liên kết lại thư viện theo [các mục 2, 4 và 6 của LGPL-2.1](https://opensource.org/license/lgpl-2-1). Quyền dùng mô hình nhận dạng là một vấn đề độc lập, xem [rà soát của ViRead](QUYEN_SU_DUNG_MO_HINH.md).
4. [Web SDK](https://github.com/salute-developers/giga-edge-enhance/blob/v1.0.0/web/packages/web-sdk/README.md) có bộ đệm khởi tạo mặc định 64 ms và bước tăng 32 ms. Gói ZIP của cả SDK web là 23.710.665 byte. Đây là kích thước gói phát hành, chưa đo lượng dữ liệu thực tế mà một thiết bị phải tải. Chưa đưa SDK hay mô hình vào ứng dụng, chưa chạy thử trình duyệt và không truy cập micro.

## Cách chạy lại

Từ thư mục dự án trên Windows x64, dùng môi trường nghiên cứu và dữ liệu đã chuẩn bị theo [hướng dẫn phép đo gốc](GIONG_DOC_VA_TIENG_ON.md). Cần hai tệp `test-base.jsonl`, `test-dpdfnet2-blend.jsonl` trong `.cache/reading-research/noise/fleurs-v1`, các tệp âm công khai, mô hình nhận dạng và Node. Chỉ lệnh `--prepare` dưới đây tải SDK và trọng số GigaEdge. Các lệnh còn lại dùng tệp trên máy.

```powershell
$py = '.cache/reading-research/.venv/Scripts/python.exe'
& $py -B scripts/compare_viread_gigaedge.py --prepare
& $py -B scripts/test_viread_gigaedge.py --native
& $py -B scripts/compare_viread_gigaedge.py --output .cache/reading-research/gigaedge-recheck.json
& $py -B scripts/check_viread_gigaedge.py --output .cache/reading-research/gigaedge-controls-recheck.json
```

[Chương trình đối chiếu](../../../scripts/compare_viread_gigaedge.py) chỉ ghi số đếm, độ dài và thời gian vào bộ nhớ đệm cục bộ. Có thể chạy tiếp nếu ngắt giữa hai lượt. Dùng `--report-only` để tổng hợp lại từ bảng đầy đủ. [Kiểm tra riêng](../../../scripts/check_viread_gigaedge.py) chạy sau phép đo chính. [Kiểm thử](../../../scripts/test_viread_gigaedge.py) bỏ tùy chọn `--native` sẽ chỉ dùng dữ liệu giả, không cần tải SDK. Không đưa bản thu, câu gốc, câu chép, trọng số hay thư viện nhị phân vào báo cáo.
