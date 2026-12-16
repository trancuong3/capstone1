# Máy chép giống câu trong sách đã đủ để khen bé đọc đúng chưa?

**Chưa đủ.** Trong 30 bản có lời tham chiếu đã được người soát sửa khác câu đề nghị đọc, máy chép trùng toàn bộ đề 3 lần. Mỗi lần như vậy, so với đề thì không sai tiếng nào, so với bản người nghe đã sửa thì vẫn có lỗi. Không có câu gợi ý đưa vào bộ nhận dạng. Thử nghiệm này kiểm tra một rủi ro khi dùng kết quả chép làm căn cứ phản hồi.

## Mẫu và giới hạn

Dùng [DNU-ViSpeech v1.1 của Lê Thị Thùy Trang, Đại học Đại Nam](https://huggingface.co/datasets/TrangLe2108/DNU-ViSpeech/tree/33b2a469901cb71b243403254d3cfef25170526c), giấy phép [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). Chỉ dùng cho phép đo nghiên cứu phi thương mại. [Thẻ dữ liệu](https://huggingface.co/datasets/TrangLe2108/DNU-ViSpeech) phân biệt câu đề nghị đọc, bản chép được soát và quy tắc chuẩn hóa DNU-ASR-v1.1.

- Kiểm tra 3.345 dòng của phần test. Lấy toàn bộ 30 dòng có lời sau soát khác đề sau chuẩn hóa. Ghép một đối chứng chưa dùng, cùng nhãn người nói, có đề trùng lời sau soát, thời lượng gần nhất. Thứ tự và cách phá hòa được cố định bằng mã băm. Chênh thời lượng lớn nhất 77 ms.
- Cả 60 đoạn chỉ thuộc **một nhãn người nói**. Không có căn cứ gọi đây là giọng trẻ, giọng vùng núi hoặc người khó đọc. Tổng thời lượng hai nhóm lần lượt là 263,8562 và 264,0108 giây. Lệch giữa lời tham chiếu và đề lên tới 561 thao tác trên nhóm 1.012 tiếng. Nhiều trường hợp khác cả nội dung. Không xem 30 lần sửa là 30 lỗi phát âm hay dùng tỷ lệ này để ước tính tần suất ở trường.
- Mỗi cặp dùng chung điểm bắt đầu trong hai phần ba cuối kênh 01 của [nền căng tin DEMAND](https://zenodo.org/records/1227121). Chọn theo độ dài bản dài hơn, cắt cùng tiền tố theo thời lượng từng bản, bỏ thành phần một chiều, cân năng lượng toàn đoạn tới 0 dB. Giữ thêm bản không trộn nền. Cả hai nhánh lọc và không lọc nhận đúng cùng tín hiệu đầu vào.
- Bộ giải mã cục bộ Zipformer INT8 tìm kiếm bốn đường, không đưa đề hoặc bản chép vào máy. [DPDFNet2](https://github.com/ceva-ip/DPDFNet) dùng cấu hình đã chọn trên bộ dữ liệu khác, giới hạn giảm 12 dB, cân mức rồi pha thêm 25% âm gốc. Chuẩn hóa cả ba văn bản theo quy tắc của kho, giữ dấu. Kiểm tra kết quả chuẩn hóa đề và lời từng dòng với trường do tác giả công bố.

## 240 lần chép cục bộ

| Bản tham chiếu và điều kiện | Số tiếng | Lỗi trước → sau lọc | Bỏ tiếng | Đúng trọn bản tham chiếu | Đoạn ít lỗi hơn / hòa / nhiều lỗi hơn |
| --- | ---: | ---: | ---: | ---: | ---: |
| Đã sửa, không thêm nền | 1.012 | 22 → 22 | 4 → 4 | 18 → 18 | 0 / 30 / 0 |
| Trùng đề, không thêm nền | 903 | 21 → 21 | 10 → 10 | 22 → 22 | 0 / 30 / 0 |
| Đã sửa, căng tin 0 dB | 1.012 | 83 → 76 | 26 → 24 | 4 → 5 | 9 / 13 / 8 |
| Trùng đề, căng tin 0 dB | 903 | 93 → 103 | 50 → 69 | 10 → 8 | 4 / 16 / 10 |

Khi ghép tiếng căng tin, tổng lỗi từ 176 lên 179 trên 1.915 tiếng, số tiếng bị xóa từ 76 lên 93. Số lỗi thay có thể giảm cùng lúc với số tiếng mất tăng. Báo cáo chỉ một con số chung dễ bỏ qua tình huống đó. Ở 30 đoạn khác đề không thêm nền, 23 bản chép gốc gần bản tham chiếu hơn, 5 gần đề hơn và 2 cách đều. Ba bản trùng hẳn đề nằm trong 5 bản gần đề hơn. Dữ liệu thăm dò này chưa cho phép suy ra nguyên nhân khác biệt giữa hai nhóm.

## Áp dụng cho ViRead

1. Có thể dùng sách để tìm vị trí, chia cụm và tìm câu mẫu. Nếu ghép các lần chép tạm theo chữ trong sách, cần đo cả trường hợp người đọc chủ ý thay tiếng, thêm tiếng hoặc tự sửa. Giữ và đánh giá riêng bản máy nghe trước khi dùng ngữ cảnh. Không khen đúng chỉ vì câu sau ghép giống đề.
2. Khi thử ở lớp, cho hai người nghe độc lập ghi điều mình nghe trước khi xem đáp án. Ghi riêng lời bạn bên cạnh, âm loa, đọc lại, khoảng dừng và chỗ không xác định. Đối chiếu cả lượt bị bỏ qua. Tính số lần mời đọc lại khi bé đã đọc đúng và số lần bỏ lọt khác biệt, kèm tỷ lệ đủ bằng chứng.
3. [Gothi và cộng sự, Interspeech 2024](https://www.isca-archive.org/interspeech_2024/gothi24_interspeech.html) nghiên cứu phát hiện phát âm khác dự kiến ở học sinh đọc tiếng Anh như ngôn ngữ thứ hai. Công trình gợi ý tách việc chép chính xác và việc nhận ra tiếng đọc khác. Không lấy tỷ lệ của nghiên cứu đó làm mức dự báo cho tiếng Việt.

## Kiểm lại

Sau khi chuẩn bị môi trường và tài nguyên trong [hướng dẫn âm thanh](GIONG_DOC_VA_TIENG_ON.md), chạy từ gốc dự án.

```powershell
python scripts/test_viread_prompt.py
python scripts/benchmark_viread_prompt.py --research --output .cache/reading-research/prompt-check.json
```

[Chương trình](../../../scripts/benchmark_viread_prompt.py) kiểm mã băm từng tệp công khai, xử lý trong bộ nhớ và chỉ xuất tổng số. [Bảng kết quả](speech-prompt.json) ghi phiên bản mô hình, thư viện và thiết kế. [Kiểm thử](../../../scripts/test_viread_prompt.py) xác minh Unicode, ghép đối chứng không lặp, điểm bắt đầu của nền khi thời lượng thay đổi, và trường hợp chép trùng đề nhưng khác tham chiếu. Không đóng gói tiếng, đề, mã người nói hay dữ liệu huấn luyện vào ViRead.
