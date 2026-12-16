# ViRead nhận tiếng Việt ở các vùng ra sao?

Phép thử nghiên cứu phi thương mại này đặt hai câu hỏi. Khi giữ nguyên mô hình nhận giọng nói, tỷ lệ chép sai tiếng và khác dấu thanh trên các nhóm giọng chênh nhau bao nhiêu? Khi lọc ồn, cùng một câu có được chép chính xác hơn không?

## Kết quả và quyết định

**Chưa có cơ sở bật lọc ồn mặc định từ phép đo này.** Trên 12.249 tiếng tham chiếu, Zipformer chép sai 989 lần khi dùng âm gốc và 984 lần sau lọc. Mức giảm 5 lỗi tương ứng 0,041 điểm phần trăm. Khoảng 95% của chênh lệch trải từ giảm 0,288 đến tăng 0,202 điểm. Trong 189 đoạn có 35 đoạn ít lỗi hơn, 34 đoạn nhiều lỗi hơn và 120 đoạn bằng số lỗi. Bằng số lỗi không chứng minh hai bản chép giống nhau.

| Nhóm | Tiếng tham chiếu | Lỗi gốc | Lỗi sau lọc | Chênh lệch theo điểm % [khoảng 95%] | Số tiếng chỉ khác thanh, gốc → lọc |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tất cả | 12.249 | 989 (8,07%) | 984 (8,03%) | −0,04 [−0,29 đến +0,20] | 18 → 14 |
| Bắc | 5.054 | 382 (7,56%) | 373 (7,38%) | −0,18 [−0,67 đến +0,30] | 4 → 2 |
| Trung | 3.467 | 355 (10,24%) | 358 (10,33%) | +0,09 [−0,25 đến +0,43] | 9 → 7 |
| Nam | 3.728 | 252 (6,76%) | 253 (6,79%) | +0,03 [−0,33 đến +0,36] | 5 → 5 |
| Trong Bắc, 14 tỉnh trung du và miền núi | 2.656 | 183 (6,89%) | 170 (6,40%) | −0,49 [−1,25 đến +0,15] | 2 → 1 |
| Trong Bắc, 11 tỉnh và thành phố còn lại | 2.398 | 199 (8,30%) | 203 (8,47%) | +0,17 [−0,40 đến +0,80] | 2 → 1 |

**Vì sao tổng lỗi gần như không đổi?** Lọc giúp giảm số tiếng bị bỏ từ 536 xuống 514, đồng thời số tiếng bị thay tăng từ 249 lên 258 và số tiếng bị chèn tăng từ 204 lên 212. Tính trung bình với mỗi mã người nói có trọng số bằng nhau cho kết quả 8,86% và 8,71%. Ở miền Trung, phép tính này cho 10,69% và 10,63%, đổi chiều so với phép tính theo tổng tiếng. Vì vậy không dùng vài phần trăm nhỏ để chọn bộ lọc riêng cho một miền.

**Khác thanh rất ít so với tổng số lỗi.** Hai nhánh lần lượt có 19 và 15 thay thế chỉ liên quan dấu thanh, trong đó mỗi nhánh có một cặp chỉ đổi vị trí của cùng dấu. Còn 18 và 14 cặp khác thanh thật sự theo định nghĩa bên dưới, tương đương 0,147 và 0,114 lần trên 100 tiếng. Khoảng 95% thăm dò của chênh lệch là −0,066 đến −0,008 điểm. Số thay đổi tuyệt đối nhỏ, chỉ số này bỏ qua tiếng bị mất và những trường hợp đồng thời sai âm khác. Không thấy cặp chỉ đổi hỏi–ngã trong mẫu không có nghĩa máy phân biệt được mọi trường hợp hỏi–ngã.

**Chênh lệch quan sát chưa xác định nguyên nhân.** Trên âm gốc, nhóm Trung cao hơn Bắc 2,68 điểm [−1,06 đến +7,11]. Nhóm Nam thấp hơn Bắc 0,80 điểm [−3,31 đến +1,65]. Nhóm trung du và miền núi phía Bắc thấp hơn 11 tỉnh, thành Bắc còn lại 1,41 điểm [−5,34 đến +2,49]. Mỗi khoảng đều chứa 0. Chỉ ba mã người nói mỗi tỉnh, khác câu, khác chủ đề và khác điều kiện thu. Nên ưu tiên thử thêm trên cùng bài đọc ở các miền, không xếp hạng địa phương hay dự đoán năng lực của bé.

Xem [số liệu đầy đủ](speech-regions.json) và [phép kiểm tra độ đồng thuận của hai cách giải mã](DONG_THUAN.md).

**Nếu thay cách cắt và ghép lời thì sao?** Trên cùng các đoạn phỏng vấn, [phép thử ghép đoạn không dùng gợi ý từ sách](RANH_GIOI_GIONG_DOC.md) giảm 1.918 → 1.533 lỗi nhưng tăng số tiếng bị bỏ ở cả ba miền. Trong 42 đoạn thuộc nhóm trung du và miền núi phía Bắc, tổng lỗi giảm 338 → 256, số tiếng bị bỏ tăng 56 → 63. Đây là lần phát lại theo đoạn ngắn. Bảng phía trên dùng trọn từng bản ghi để cô lập tác động của lọc ồn. Không lấy hiệu hai bảng làm kết quả của riêng một bộ lọc.

## Dữ liệu và cách chọn trước khi chạy nhận dạng

[Dinh, Dang, Thanh Nguyen và Nguyen, EMNLP 2024](https://aclanthology.org/2024.emnlp-main.426/) xây dựng ViMD từ các cuộc phỏng vấn người dân trên sóng địa phương, loại giọng người dẫn chương trình. [Mục 4 và phụ lục B của bài báo](https://aclanthology.org/2024.emnlp-main.426.pdf#page=4) mô tả cách rà soát bản chép, tách người nói giữa các tập và những khó khăn với tên riêng, từ địa phương. Không có nhãn độ tuổi hoặc khả năng đọc trong các trường dùng ở đây.

Dùng riêng tập kiểm tra từ [ViMD bản ghim 3a5b3015](https://huggingface.co/datasets/nguyendv02/ViMD_Dataset/tree/3a5b30157034e7eadd5c75fae1a820c6f9383398), gồm 2.026 đoạn. Với mỗi mã tỉnh, thành năm 2024, ưu tiên nhóm hàng nhỏ thứ hai của từng tệp Parquet, sau đó theo thứ tự dòng trong nhóm và số thứ tự tệp. Đi theo thứ tự này đến khi có ba mã người nói khác nhau, mỗi mã một đoạn. Không chọn theo nội dung, độ dễ nghe hoặc kết quả máy. Mã được khử trùng lặp trên cả tập, không nhận diện sinh trắc người nói. Cách lấy mẫu giúp giới hạn dung lượng tải xuống và có thể thiên lệch theo thứ tự lưu trữ.

| Nhóm theo nhãn nguồn | Tỉnh, thành | Đoạn, mỗi đoạn có một mã người nói riêng |
| --- | ---: | ---: |
| Bắc | 25 | 75 |
| Trung, kể cả Tây Nguyên theo ViMD | 19 | 57 |
| Nam | 19 | 57 |
| Tổng | 63 | 189 |

Tổng thời lượng xấp xỉ 60 phút 13 giây. Đoạn ngắn nhất dài 3,613 giây, đoạn dài nhất 31,369 giây. Chín đoạn vượt ngưỡng 30 giây nêu trong phương pháp thu thập của bài báo. Cả chín được giữ nguyên. Có 95 đoạn lấy qua trình xem chính thức và 94 đoạn đọc trực tiếp từ Parquet. Ở mỗi trong 14 tệp, kiểm tra chéo đoạn đầu của nhóm nhỏ cho thấy bản WAV từ trình xem trùng từng byte với tệp gốc.

Dùng [bảng 10 của ViMD](https://aclanthology.org/2024.emnlp-main.426.pdf#page=16) và [Quyết định 369/QĐ-TTg ngày 04/05/2024](https://xaydungchinhsach.chinhphu.vn/toan-van-quy-hoach-vung-trung-du-va-mien-nui-phia-bac-thoi-ky-2021-2030-tam-nhin-den-nam-2050-119240504194208172.htm) để tách thêm **14 tỉnh trung du và miền núi phía Bắc** (42 đoạn) và 11 tỉnh, thành Bắc còn lại (33 đoạn). Đây là hai nhóm con của 75 đoạn miền Bắc. Không cộng thêm chúng vào tổng 189. Phạm vi địa lý khớp thời điểm công bố ViMD, không xác định người nói sống ở vùng cao, nói tiếng mẹ đẻ nào hay thuộc dân tộc nào. ViMD không xác nhận một phương ngữ thống nhất cho tất cả các tỉnh miền núi.

## Đối chứng trên cùng đoạn nói

1. Đọc trọn đoạn, lấy trung bình các kênh và đổi về 16 kHz bằng bộ lọc đa pha. Giữ nguyên tiếng nền có sẵn. Không trộn thêm nhiễu nhân tạo.
2. Ở nhánh gốc, đưa tín hiệu vào [bộ xử lý tiếng nói của ViRead](../../../frontend/public/workers/sherpa-stt-worker.js). Ở nhánh lọc, chạy [DPDFNet2 ngoại tuyến](https://k2-fsa.github.io/sherpa/onnx/speech-enhancement/dpdfnet.html) với giới hạn suy giảm 12 dB, khớp mức năng lượng, trộn 75% tín hiệu đã xử lý với 25% đầu vào rồi mới qua cùng bộ xử lý. Giới hạn 12 dB bên trong mô hình và phép trộn bên ngoài là hai bước khác nhau. Cấu hình đã chọn trong [phép thử lọc ồn trước đó](noise-selection.json).
3. Cả hai nhánh dùng [Zipformer 30M INT8 bản 83e140db](https://huggingface.co/csukuangfj2/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/tree/83e140db6d23fbb8480fd5fb868f74ab80e7092c), giải mã cuối với bốn đường tìm kiếm, một luồng CPU. Không truyền sẵn nội dung tham chiếu cho máy. Mã của bộ xử lý trên web được thực thi bằng Node, còn bước giải mã dùng Sherpa trên CPU. Chỉ tăng giới hạn độ dài của ống truyền dữ liệu thử nghiệm từ 30 lên 120 giây để tránh cắt hay bỏ mẫu. Có kiểm tra đầu ra trùng từng byte với cầu nối ban đầu trên tín hiệu ngắn.
4. Ghép hai kết quả theo đúng đoạn, kiểm tra số tiếng và số ký tự tham chiếu. Tính riêng cho mỗi nhóm và toàn tập. Dùng 10.000 lượt lấy mẫu lại theo **cụm tỉnh**, mỗi lượt giữ cả ba người và cả hai nhánh của mỗi tỉnh được rút. Khi gộp toàn tập, số tỉnh trong từng miền được giữ cố định. Khoảng 95% lấy hai phân vị 2,5% và 97,5%. Đây là ước tính thăm dò, không điều chỉnh cho nhiều phép so sánh, không khắc phục thiên lệch chọn mẫu.

### Hiểu đúng một lỗi

- **Lỗi tiếng trên 100 tiếng tham chiếu** bằng 100 × tổng số tiếng bị thay, bị bỏ và chèn thêm, chia cho tổng tiếng tham chiếu. Chuẩn hóa Unicode NFC, đổi về chữ thường rồi tách theo chuỗi ký tự chữ, số và gạch dưới. Đơn vị này gần với tiếng viết rời trong tiếng Việt. Không dùng từ ghép làm đơn vị. Đoạn có nhiều tiếng có trọng số lớn hơn.
- **Khác thanh trên 100 tiếng tham chiếu** chỉ đếm một cặp thay thế khi chữ cái và dấu cấu tạo nguyên âm giống nhau sau khi bỏ năm dấu thanh, nhưng thanh thay đổi. Ví dụ tự tạo, “mả” → “mã” được tính, “mơ” → “mô” không được tính. “hòa” → “hoà” tính vào lỗi tiếng theo chính tả, được ghi riêng là khác vị trí dấu và bỏ khỏi chỉ số khác thanh. Lỗi mất hẳn tiếng hoặc sai cả âm lẫn thanh cũng không đi vào chỉ số này. Vì thế đây là một phần lỗi chép lời, không phải phép đo chính xác khả năng xử lý mọi thanh điệu.
- **Chênh lệch do lọc** được tính bằng tỷ lệ sau lọc trừ tỷ lệ gốc, theo điểm phần trăm. Giá trị âm cho biết ít lỗi hơn trên mẫu. Khoảng đi qua 0 chưa cho thấy một hướng thay đổi ổn định. Lỗi của bộ nhận dạng có thể đến từ âm thanh, từ địa phương, tên riêng, chủ đề hoặc bản tham chiếu.
- **Kiểm tra ảnh hưởng của độ dài** bằng cách tính tỷ lệ lỗi từng đoạn rồi lấy trung bình, để mỗi mã người nói có trọng số ngang nhau. Đây là chỉ số bổ sung trong tệp số liệu, khác với cách gộp tất cả các tiếng ở chỉ số chính.

## Điều cần kiểm chứng trước khi phản hồi cho bé

[Abeer Alwan, SLaTE 2025](https://www.isca-archive.org/slate_2025/alwan25_slate.html) lưu ý cần xét riêng tuổi, kiểu nói tự do hay đọc thành tiếng, phương ngữ và khó khăn đọc hoặc ngôn ngữ. Trong ViRead, cùng một nhãn địa phương có thể bao gồm bé dùng tiếng Việt hằng ngày và bé mới dùng tiếng Việt để học. Dùng các nhóm do gia đình và giáo viên tự nguyện mô tả khi mục đích nghiên cứu đã được giải thích. Không suy những đặc điểm này từ âm sắc. Nếu hai nhóm có cùng số câu nhưng khác độ dài bài, báo cả tỷ lệ theo tiếng và trung bình theo từng học sinh để thấy khác biệt.

Một bản chép khác văn bản chưa đủ để kết luận bé đọc sai. [VLSP VMD 2023](https://vlsp.org.vn/vlsp2023/eval/vmd) mô tả tập giọng trẻ Việt Nam 5–7 tuổi, có chú giải của người và tách hai loại sai lầm khi chấm phát âm. [Huu và cộng sự](https://www.isca-archive.org/interspeech_2023/huu23_interspeech.html) nghiên cứu riêng việc nhận biết thanh điệu. [Gothi và cộng sự](https://www.isca-archive.org/interspeech_2024/gothi24_interspeech.html) cho thấy thách thức khi phải phát hiện lỗi đọc mà vẫn hạn chế báo nhầm trên dữ liệu trẻ đọc tiếng Anh. Ba nguồn này gợi ý cách đánh giá. Không dùng bản ghi trẻ em từ các nghiên cứu đó trong thử nghiệm ViMD.

1. **Khi máy thiếu chắc chắn**, cho bé nghe mẫu, đọc lại nếu muốn hoặc đi tiếp. Không trừ điểm vì giọng địa phương, nói nhỏ, tự sửa hoặc mic thu kém. Không tự đoán quê quán của bé.
2. **Đối chứng với người nghe** trong một thử nghiệm đã xác nhận quyền tham gia và sử dụng dữ liệu. Hai người đánh giá độc lập, quen giọng địa phương, cùng nghe các câu tương đương và phân loại đọc đúng, biến thể được chấp nhận, đã tự sửa, đọc sai và không đủ âm thanh. Khi bất đồng, thống nhất lại trước khi so với máy. Tách người học giữa các vòng chỉnh và đánh giá.
3. **Đo tỷ lệ báo sai** bằng số tiếng bé đọc đúng nhưng ứng dụng báo sai chia cho tổng tiếng người nghe xác nhận đúng. Đo song song tỷ lệ bỏ sót trong các tiếng thực sự đọc sai, tỷ lệ ứng dụng xin nghe lại và số lần bé bị ngắt lời. Tách theo nhóm tuổi, vùng, hoàn cảnh tiếng nền và thiết bị khi cỡ mẫu cho phép. Dùng số liệu này để xem một cải tiến có giảm báo sai mà không làm tăng bỏ sót hoặc tăng thời gian chờ hay không.

## Quyền sử dụng và tái lập

[Thẻ dữ liệu gốc](https://huggingface.co/datasets/nguyendv02/ViMD_Dataset) ghi giấy phép [CC BY-NC-ND 4.0, điều 2(a)(1)](https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode.en). Đây là đánh giá học thuật phi thương mại trên máy cục bộ. Không phân phối âm thanh gốc hay đã lọc, lời chép, mã người nói, kết quả từng đoạn hoặc mô hình học từ dữ liệu này. Chỉ xuất số liệu gộp. [Thẻ trọng số Zipformer](https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h) liệt kê các nguồn huấn luyện, không nêu ViMD. Chưa loại trừ trùng nội dung giữa các nguồn công khai. Xem thêm [đánh giá quyền sử dụng mô hình của ViRead](QUYEN_SU_DUNG_MO_HINH.md) trước khi cân nhắc thương mại hóa.

Nguồn cần ghi công là Nguyen Van Dinh, Thanh Chi Dang, Luan Thanh Nguyen và Kiet Van Nguyen (2024), [*Multi-Dialect Vietnamese: Task, Dataset, Baseline Models and Challenges*](https://doi.org/10.18653/v1/2024.emnlp-main.426), EMNLP 2024, tr. 7476–7498.

[Công cụ đo](../../../scripts/benchmark_viread_regions.py) dùng môi trường Python 3.12 cùng năm tệp mô hình đã được kiểm tra mã băm theo [công cụ giọng nói](../../../scripts/benchmark_viread_speech.py) và Node. Các lệnh dưới đây chạy từ thư mục gốc của kho, sau khi chuẩn bị các tệp mô hình và thư viện của phép đo giọng nói. PyArrow cài tách riêng, không đổi môi trường dùng chung.

```powershell
$regionDir = Join-Path (Get-Location) '.cache\reading-research\regions'
$python = '.\.cache\reading-research\.venv\Scripts\python.exe'
$env:UV_CACHE_DIR = Join-Path $regionDir 'uv-cache'
$env:PYTHONPATH = Join-Path $regionDir 'vendor'
uv pip install --python $python --target $env:PYTHONPATH --no-deps 'pyarrow==20.0.0'
& $python -B scripts/test_viread_regions.py
& $python -B scripts/benchmark_viread_regions.py --prepare
& $python -B scripts/benchmark_viread_regions.py --output docs/research/viread-reading-lab/speech-regions.json
```

Trong công cụ đo, chỉ bước `--prepare` truy cập mạng. Trình đọc kiểm tra phiên bản nguồn, nhãn, thứ tự ánh xạ từ điển Parquet và độ dài đoạn. Các nhóm nhỏ dùng WAV từ trình xem chính thức, các nhóm lớn dùng các khoảng byte của tệp gốc và dừng ngay sau mục cần thiết. Công cụ giới hạn tải ở 3,8 GB cho phần dữ liệu và dừng nếu nguồn thay đổi. Dữ liệu tạm chỉ nằm trong `.cache/reading-research/regions/`, ngoài thư mục phục vụ web và được Git bỏ qua. Không gửi thư mục này cho người khác. [Các kiểm tra tự động](../../../scripts/test_viread_regions.py) dùng dữ liệu giả lập và không cần tải ViMD.
