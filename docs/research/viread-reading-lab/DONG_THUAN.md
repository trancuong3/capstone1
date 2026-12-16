# Hai cách nhận giọng cùng trả lời có đáng tin hơn không?

Đây là phép đo độ bất định của bộ chép lời trong nghiên cứu phi thương mại. Mục đích là xem ViRead có thể tránh ngắt lời oan khi hai cách giải mã cùng một đoạn âm thanh cho kết quả khác nhau hay không. **ViMD không có đáp án cho việc một em bé cụ thể đã đọc đúng sách hay chưa.** Không dùng sự đồng thuận để quyết định bé phát âm sai.

## Quyết định sau phép thử

**Giữ một lượt giải mã cuối làm mặc định.** Khi đã có hai kết quả cùng đoạn, bất đồng là lý do để hoãn nhận xét. Phép thử không ủng hộ việc chạy hai lượt thường xuyên, tự động yêu cầu bé đọc lại hoặc xem hai câu giống nhau là hai bằng chứng độc lập.

Trên 189 đoạn có 12.249 tiếng tham chiếu, beam có 989 lỗi (8,07%), greedy có 1.056 lỗi (8,62%). Kết quả beam khớp toàn bộ bộ đếm từng đoạn của [lần đo vùng miền](speech-regions.json). Có 111 đoạn hai nhánh chép giống hệt nhau. **96 trong 111 đoạn đó vẫn có ít nhất một lỗi.** Đây là tỷ lệ theo đoạn, dễ cao khi đoạn dài. Để đánh giá từng tiếng, xem bảng dưới.

| Phần kết quả beam | Tổng tiếng phát ra | Chép đúng | Chép sai | Tỷ lệ sai [khoảng 95%] |
| --- | ---: | ---: | ---: | ---: |
| Bị đánh dấu do bất đồng hoặc căn mơ hồ | 168 | 131 | 37 | 22,02% [13,00 đến 33,80] |
| Đồng ý ổn định | 11.749 | 11.333 | 416 | 3,54% [2,80 đến 4,41] |
| Tổng | 11.917 | 11.464 | 453 | 3,80% |

**Bất đồng tập trung nhiều lỗi hơn nhưng bỏ lọt phần lớn lỗi.** Nó chỉ đánh dấu 37/453 tiếng beam thay hoặc chèn sai, tức 8,17% [5,35 đến 10,88]. Nếu luôn yêu cầu đọc lại khi bất đồng, 131/168 tiếng bị ngắt (77,98%) vốn đã được beam chép đúng. Tỷ lệ bị đánh dấu trong toàn bộ tiếng chép đúng là 131/11.464, tức 1,14%. Đây là hai mẫu số khác nhau. Chưa có số liệu về số lần trẻ thật phải đọc lại.

**Hai nhánh còn có thể cùng sai ở nơi tưởng là chắc chắn.**

- Chúng thay cùng một tiếng bằng cùng một đáp án sai tại 229 vị trí tham chiếu. Trong 18 lỗi beam chỉ khác thanh, 17 lỗi không được đánh dấu. Số trường hợp nhỏ nên không suy rộng cho các cặp thanh riêng lẻ.
- Hai nhánh cùng bỏ 501 trong 536 vị trí beam bỏ sót (93,47%). Bộ đối chiếu đánh dấu 42 khoảng hở có thể có tiếng dư ở greedy. Chỉ 11 trong 42 khoảng thực sự trùng nơi beam bỏ tiếng. Các khoảng này bao phủ 42 tiếng bị bỏ. Một khoảng có thể chứa nhiều tiếng, kể cả những tiếng cả hai nhánh đều bỏ. Đánh dấu khoảng không khôi phục được số tiếng hay nội dung đã mất.
- Tính cả chỗ thiếu, **910/989 lỗi của beam vẫn ở ngoài vùng cảnh báo**, tương đương 92,01% [88,13 đến 95,30]. Trong đó có 416 tiếng thay hoặc chèn và 494 tiếng thiếu. Ngay cả nếu tạm gác toàn bộ vị trí đánh dấu thì phần còn lại vẫn có 7,43 lỗi trên 100 tiếng tham chiếu ban đầu. Đây không phải tỷ lệ lỗi sau sửa.
- So một cách căn tối ưu đơn lẻ với xét mọi cách căn tối ưu làm số tiếng bị đánh dấu tăng từ 162 lên 168. Số tiếng chép sai được đánh dấu vẫn là 37. Cả sáu tiếng đánh dấu thêm đều đã được chép đúng. Cần thận trọng khi gặp lời lặp hoặc tự sửa.

### Kết quả theo nhóm

| Nhóm | Lỗi trong tiếng bị đánh dấu | Tỷ lệ sai ở tiếng ổn định | Tiếng chép đúng bị đánh dấu | Mọi lỗi còn ngoài vùng đánh dấu |
| --- | ---: | ---: | ---: | ---: |
| Bắc | 12/60 | 2,83% | 48 | 342/382 (89,53%) |
| Trung | 15/64 | 5,17% | 49 | 332/355 (93,52%) |
| Nam | 10/44 | 2,99% | 34 | 236/252 (93,65%) |
| Trong Bắc, 14 tỉnh trung du và miền núi theo địa giới 2024 | 1/30 | 2,18% | 29 | 162/183 (88,52%) |
| Trong Bắc, 11 tỉnh và thành phố còn lại | 11/30 | 3,55% | 19 | 180/199 (90,45%) |

Mỗi tỉnh chỉ có ba mã người nói. Mức 1/30 trong nhóm trung du và miền núi cho thấy nguy cơ tạo nhiều lời nhắc thừa trên mẫu này. Không đặt quy tắc khác nhau theo quê quán. [Tệp số liệu gộp](speech-agreement.json) có khoảng bất định và mẫu số của từng nhóm.

### Giá thời gian nếu chạy thêm một lượt

Các đoạn có trung vị 19,72 giây, phân vị 95 là 29,47 giây. Đo trên một máy Windows chạy Intel Core i7-10750H đang có tác vụ khác, ưu tiên tiến trình thấp. Mô hình chạy bằng Sherpa trên CPU. Kết quả không dự báo được thời gian chờ trong trình duyệt, thiết bị Android hay một tiếng ngắn.

| Bước đo | Trung vị (ms) | Phân vị 95 (ms) |
| --- | ---: | ---: |
| Xử lý đầu vào dùng chung | 17 | 28 |
| Giải mã beam | 1.336 | 2.227 |
| Giải mã greedy | 1.117 | 1.813 |
| Đối chiếu hai chuỗi | 0,05 | 11,80 |
| Thêm greedy và đối chiếu khi đã có beam | 1.118 | 1.823 |
| Thêm beam và đối chiếu khi đã có greedy | 1.339 | 2.237 |
| Xử lý đầu vào một lần, hai lượt giải mã và đối chiếu | 2.489 | 4.135 |

### Nếu thử trong luồng đọc

1. Ưu tiên bám dòng và giữ nhịp đọc. Để bé tiếp tục khi mic yếu, máy bỏ tiếng, gặp biến thể phát âm có thể chấp nhận, hoặc hai lượt bất đồng. Không chấm sai chỉ vì một trong những dấu hiệu này.
2. Chỉ thử lượt đối chiếu bổ sung cho đoạn đã có lý do nghi ngờ và sắp dẫn tới một lời sửa. Không khóa nút, không chặn lật trang. Khi bé đã đọc tiếp, tắt mic, ẩn ứng dụng hay chuyển trang thì bỏ kết quả muộn. Đo giới hạn thời gian trên thiết bị đích trước khi chọn ngưỡng chờ.
3. Trong nghiên cứu có sự đồng ý phù hợp, lấy thêm mẫu ngẫu nhiên ở cả những tiếng máy cho qua. Hai người nghe quen giọng địa phương đánh giá độc lập. Đo song song tỷ lệ sửa oan, bỏ sót lỗi thật, số lần bị ngắt và phân vị 95 thời gian chờ. Phải kiểm chứng bằng dữ liệu đọc của trẻ trước khi chọn cơ chế phản hồi.

## Giả thuyết và phản biện

**Lý do thử.** Hai phương pháp tìm câu khác nhau có thể cho thấy nơi mô hình phân vân. Công trình về [độ tin cậy theo từ của Apple](https://machinelearning.apple.com/research/on-modeling-asr-word-confidence) nhấn mạnh việc kiểm tra điểm tin cậy bằng kết quả thực. [Một nghiên cứu kết hợp hai kiến trúc nhận dạng khác nhau](https://aclanthology.org/2024.lrec-main.547/) minh họa rằng kết hợp có thể giúp ích khi các hệ thống có lỗi khác nhau.

**Lý do thận trọng.** Ở đây cả hai nhánh dùng cùng trọng số Zipformer, nghe cùng bản ghi và chịu cùng giới hạn âm học. Chúng có thể chép sai giống hệt nhau, cùng bỏ một tiếng, hoặc cùng thay lời nói thành cách viết quen thuộc. Hai lần đo tương quan không cho phép nhân hai xác suất lỗi. Ví dụ giả lập với “bé đi học”, nếu cả hai cùng chép “bé đi hộc” thì không có điểm bất đồng, dù cả hai cùng sai. Nếu chúng sai ở hai vị trí khác nhau, số lỗi từng nhánh vẫn bằng một nhưng có hai điểm bất đồng.

**Bài toán thực sự của sản phẩm.** Một bộ nhận giọng có thể tự sửa câu theo ngữ cảnh. Máy khớp văn bản trong sách chưa chứng minh bé đã đọc đúng, và ngược lại. [Gothi và cộng sự, Interspeech 2024](https://www.isca-archive.org/interspeech_2024/gothi24_interspeech.html) nghiên cứu riêng việc phát hiện lỗi đọc và hạn chế báo sai trên trẻ đọc tiếng Anh. Cần kiểm chứng với người đánh giá tiếng Việt trước khi dùng bất kỳ tín hiệu nào để phản hồi cho trẻ.

## Quy tắc đặt trước khi so với bản chép

- Dùng **đúng 189 đoạn và 189 mã người nói** của [thử nghiệm vùng miền](GIONG_VUNG_MIEN.md). Mỗi đoạn qua bộ xử lý âm thanh của ViRead đúng một lần. Không thêm nhiễu, không lọc DPDFNet2, không gợi ý từ khóa hoặc đưa câu tham chiếu vào mô hình.
- Dùng chung mảng âm thanh thu về, chỉ đọc, trọn đoạn ở 16 kHz. Một nhánh chọn phương án tốt nhất tại từng bước (*greedy*, một đường), nhánh kia giữ tối đa bốn phương án (*modified beam search*, bốn đường). Chọn beam làm nhánh chính để đo vì ứng dụng ưu tiên nó ở lượt cuối. [Bộ xử lý ứng dụng](../../../frontend/public/workers/sherpa-stt-worker.js) giới hạn lượt tạm thời ở 2,6 giây. So thẳng lượt tạm thời với toàn bộ kết quả cuối sẽ lẫn lỗi do khác độ dài. Thử nghiệm này cho hai nhánh cùng điểm đầu, điểm cuối và tín hiệu.
- **Bước quyết định chỉ xem hai chuỗi đầu ra.** Dùng khoảng cách chỉnh sửa với chi phí 1 cho thay, xóa hoặc thêm một tiếng. Một tiếng beam được xem là ổn định nếu mọi cách căn có tổng chi phí thấp nhất đều ghép nó với cùng một vị trí greedy có chữ giống hệt. Còn lại đánh dấu “máy chưa chắc”. Khi một nhánh có hai lần “bé” còn nhánh kia chỉ có một lần, cả hai vị trí có thể mơ hồ. Có phép so phụ dùng một cách căn tối ưu đơn lẻ để kiểm tra ảnh hưởng của lựa chọn này.
- **Bỏ tiếng được đo riêng.** Có một khoảng trước tiếng đầu, giữa các tiếng và sau tiếng cuối. Nếu tồn tại cách căn tối ưu có một tiếng dư bên greedy tại khoảng nào, đánh dấu khoảng đó để kiểm tra. Không tự đánh dấu hai tiếng bên cạnh. Một tiếng thừa có thể tạo nhiều khoảng nghi vấn khi lời bị lặp. Khi hai chuỗi cùng rỗng thì không có tiếng nào được xác nhận.
- **Chỉ sau đó mới chấm.** Căn độc lập từng đầu ra với lời chép bằng RapidFuzz. Trong số tiếng beam sinh ra, tiếng bị thay hoặc chèn được tính là chép sai. Tiếng thiếu được gắn vào khoảng hở của beam. Đếm riêng khi hai nhánh cùng thay một tiếng tham chiếu bằng chuỗi sai giống nhau, cùng bỏ một vị trí hoặc cùng khác dấu thanh. Khi lời lặp có nhiều cách căn đúng về mặt toán học, việc chỉ ra đúng vị trí tham chiếu nào bị bỏ phụ thuộc cách phá hòa của phép chấm. Phần đối chiếu lời chép không được dùng để dịch chuyển điểm đánh dấu.
- Kiểm tra lại số lỗi beam, số tiếng bị bỏ, số ký tự và lỗi thanh với bộ đếm ban đầu trên từng đoạn. Không xem lỗi của nhánh lọc như bằng chứng hai cách giải mã đã cùng nghe sai. Báo cáo gộp kèm khoảng phân vị 95% qua 10.000 lần rút lại cụm tỉnh trong mỗi miền, giữ nguyên cặp âm thanh. Nếu mẫu số bằng 0, tỷ lệ không xác định. Các phép so thăm dò không kiểm định nhiều giả thuyết có hiệu chỉnh.

## Cách đọc các chỉ số

| Chỉ số | Tử số | Mẫu số |
| --- | --- | --- |
| Tỷ lệ tiếng ổn định | Tiếng beam không bị đánh dấu | Mọi tiếng beam sinh ra |
| Sai trong phần ổn định | Số tiếng bị thay hoặc chèn nhưng hai nhánh đồng ý ổn định | Số tiếng ổn định |
| Sai trong phần bị đánh dấu | Số tiếng bị thay hoặc chèn trong phần đánh dấu | Số tiếng bị đánh dấu |
| Phát hiện lỗi đã phát ra | Số tiếng chép sai bị đánh dấu | Mọi tiếng bị beam thay hoặc chèn |
| Đánh dấu nhầm tiếng chép đúng | Số tiếng beam chép đúng bị đánh dấu | Mọi tiếng beam chép đúng |
| Lỗi còn ngoài vùng đánh dấu | Tiếng sai ổn định cộng tiếng thiếu tại khoảng chưa đánh dấu | Mọi lỗi của beam, kể cả bỏ tiếng |

Hai tỷ lệ đầu về độ chính xác có mẫu số là tiếng máy đã sinh ra. Muốn biết hai nhánh có cùng bỏ sót hay không phải xem riêng phần tiếng thiếu. Một vị trí bị đánh dấu không tự sửa được đáp án. Việc bớt đưa ra nhận xét có thể giảm số lần làm phiền bé mà không hề cải thiện tỷ lệ chép đúng.

## Tái lập cục bộ

Chỉ chạy sau khi đã hoàn tất [bộ đo vùng miền](GIONG_VUNG_MIEN.md) và còn dữ liệu riêng trong bộ nhớ đệm. Xem [thẻ dữ liệu](https://huggingface.co/datasets/nguyendv02/ViMD_Dataset) và [CC BY-NC-ND 4.0](https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode.en). Ghi công Nguyen Van Dinh, Thanh Chi Dang, Luan Thanh Nguyen và Kiet Van Nguyen, [*Multi-Dialect Vietnamese: Task, Dataset, Baseline Models and Challenges*](https://aclanthology.org/2024.emnlp-main.426/), EMNLP 2024. Công cụ đồng thuận không tải âm thanh, không gọi dịch vụ nhận dạng bên ngoài, không ghi lại câu dự đoán và không dùng dữ liệu để huấn luyện. Chỉ phổ biến số liệu gộp.

```powershell
$env:PYTHONPATH = (Resolve-Path '.cache/reading-research/regions/vendor').Path
$python = '.\.cache\reading-research\.venv\Scripts\python.exe'
& $python -B scripts/test_viread_agreement.py
& $python -B scripts/benchmark_viread_agreement.py --output docs/research/viread-reading-lab/speech-agreement.json
```

[Công cụ](../../../scripts/benchmark_viread_agreement.py) chạy hai lượt nối tiếp, một luồng mỗi lượt, đảo thứ tự luân phiên theo đoạn. Đã nạp mô hình và chạy thử một đoạn trước khi bấm giờ. Thời gian gồm lần xử lý âm thanh dùng chung, từng lượt nhận lời và bước đánh dấu. Không tính đọc tệp, đổi tần số lấy mẫu hay chấm với bản tham chiếu. Tính trung vị và phân vị 95 từ chi phí cộng trên từng đoạn, không cộng các phân vị của nhiều bước. [Bài kiểm tra](../../../scripts/test_viread_agreement.py) có các ví dụ hai nhánh cùng sai, cùng bỏ, cùng chèn, khác thanh và lặp. Việc kiểm tra hết 225 cặp chuỗi ngắn dùng thuật toán liệt kê độc lập để đối chiếu đánh dấu theo mọi cách căn tối ưu.
