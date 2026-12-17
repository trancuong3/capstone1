# Khi nào nên thử lọc tiếng ù điện?

Ở buổi đọc có micro, bấm **Đọc dễ hơn** và chọn **Lọc tiếng ù điện** nếu tiếng ù đều kéo dài. Tùy chọn này áp dụng cho đoạn đọc được chốt bằng bộ nhận giọng cục bộ trong trình duyệt. Có thể tắt trong buổi đọc. Khi mở buổi mới, bộ lọc mặc định tắt. Không thay cách truyền đoạn tới dịch vụ nhận giọng từ xa và không chờ thu một mẫu phòng riêng.

**Kết quả quan trọng nhất.** Bản thu sau lọc gần âm trước lúc thêm ù hơn, nhưng kết quả chép thay đổi theo từng câu. Có cả câu tốt lên lẫn câu kém đi. Bật mặc định có thể gây bất lợi. Nên để gia đình chủ động, không dùng kết quả này để hứa rằng trẻ đọc đúng sẽ được chấm đúng hay ViRead có thể tách giọng của bạn cùng bàn.

## Cơ chế và giới hạn

[Bộ lọc tại máy](../../../frontend/lib/reading/steady-hum.ts) chỉ xét bản sao 16 kHz của đoạn cuối, trong khoảng 0,8 đến 15 giây. Nó kiểm tra trên từng khối 200 ms xem âm gần 50 hoặc 60 Hz có duy trì biên độ và pha ổn định không. Nếu đủ điều kiện mới trừ sóng cơ bản và các thành phần khớp pha ở bội nguyên, cao nhất bậc sáu. Tín hiệu lỗi, cắt ngưỡng, có dải số 0 đủ dài hoặc không ổn định sẽ được giữ nguyên. Tín hiệu cơ bản yếu còn cần ít nhất một giây và một bội khớp pha. Chỉ bỏ qua điều kiện bổ sung này khi ước lượng riêng thành phần cơ bản đã chiếm khoảng một nửa năng lượng trở lên. Không dùng chữ trong bài để chọn tần số. Đây là một thử nghiệm xử lý tín hiệu, không sao chép mã của bên thứ ba.

Việc đo độ ổn định theo thời gian có cơ sở từ [nghiên cứu nhận biết tiếng ù của AES](https://aes.org/publications/elibrary/elibrary-page/?id=17388) và [nghiên cứu khử nhiễu âm đơn của Microsoft Research](https://www.microsoft.com/en-us/research/publication/stationary-tones-interference-cancellation-using-adaptive-tracking/). Các ngưỡng ở đây do nhóm sản phẩm chọn trên tập hiệu chỉnh. Âm có cao độ ổn định cũng có thể thuộc giọng đọc. Vì [biến dạng sau lọc có thể làm nhận dạng tệ hơn](https://www.isca-archive.org/interspeech_2022/iwamoto22_interspeech.pdf), phép đo chính đếm lỗi chép và mất tiếng trên cùng lời tham chiếu.

## Tách riêng dữ liệu dùng để chỉnh và kiểm tra

Dùng [FLEURS tiếng Việt](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/vi_vn), mỗi mã câu lấy một bản đọc. Có ba nhóm, không có dữ liệu xác minh người đọc là trẻ em.

1. **Hiệu chỉnh** gồm 24 câu phát triển. Trên 72 bản trộn có 1.629 lượt tiếng, số lỗi cả câu từ 70 xuống 62.
2. **Khảo sát** gồm 60 câu, vị trí 61–120 trong danh sách mã câu kiểm tra. Mẫu này đã dùng trong [nghiên cứu ranh giới](RANH_GIOI_GIONG_DOC.md). Ở phiên bản đầu, có 13 trong 982 đoạn chốt đối chứng thay đổi dù không chủ động thêm ù. Sau khi kiểm tra, đã thêm điều kiện về bội và thời lượng với âm yếu. Không tính nhóm này là kiểm tra độc lập.
3. **Xác nhận** gồm 60 mã câu tiếp theo, vị trí 121–180, mã dùng để sinh pha riêng, giữ nguyên ngưỡng. Có 20 câu không quá 10,5 giây và 40 câu dài hơn 10,5 đến 15 giây vì không còn đủ mã ngắn khác nhau. Tách theo mã câu, chưa xác nhận người nói hoàn toàn khác nhau. Không so sánh tỷ lệ lỗi giữa hai nhóm như một tiến bộ theo phiên bản.

Ba bản mỗi câu gồm ù 50 Hz, ù gần 60 Hz lệch +0,08 hoặc −0,13 Hz cố định, và ù 50,03 Hz trên nền căng tin [DEMAND](https://zenodo.org/records/1227121). Mức tín hiệu so với ù luân phiên −5, 0, +5 dB. Bản có căng tin trộn lời với nền ở +5 dB trước. Giữ dấu tiếng Việt khi tính số tiếng thay, thêm và bỏ. Một câu có ba bản trộn, nên khoảng 95% tính bằng lấy mẫu lại 10.000 lần theo cụm câu.

## Kết quả xác nhận trên 180 cặp, 5.400 lượt tiếng

| Cách chép | Tổng lỗi trước → sau | Bỏ tiếng | Chỉ sai thanh | Bản tốt hơn / kém hơn |
| --- | ---: | ---: | ---: | ---: |
| Nguyên câu, không có đề | 294 → 288 | 30 → 23 | 11 → 12 | 13 / 10 |
| Chia đoạn, tắt chép tạm và đề | 1.054 → 1.029 | 255 → 256 | 11 → 15 | 30 / 34 |
| Chia đoạn, bật chép tạm và đối chiếu bài | 1.017 → 988 | 251 → 251 | 10 → 12 | 29 / 30 |

**Cách gần với ứng dụng nhất.** Bản thử dùng [bộ điều khiển](../../../frontend/lib/reading/local-segment-speech-recognition.ts), [bản sao gửi cho bộ nhận giọng](../../../frontend/lib/reading/browser-wasm-stt.ts) và bước chuẩn bị tín hiệu của ứng dụng. Nguồn vào là các khung 20 ms, giới hạn phần đang nói 3,6 giây, chồng 320 ms, có đệm ngắn. Giả lập thời điểm thu, chờ tính xong mỗi lần, dùng Sherpa ONNX bản CPU thay cho phép suy luận WebAssembly. Hai nhánh có cùng 8.161 lần chép tạm, 636 lần chốt và cùng số mẫu đưa vào nhận dạng. Bộ lọc thay đổi 568 đoạn chốt. Trung vị và phân vị 95 của bước sao chép kèm lọc là 3,155 và 4,94 ms, chưa gồm suy luận và độ trễ thiết bị.

Tỷ lệ lỗi từ 18,8333% thành 18,2963%. Khoảng 95% của chênh lệch là −1,0789 đến 0 điểm phần trăm. Kết quả theo mã câu gồm 19 tốt hơn, 15 kém hơn và 26 bằng nhau. Khi tắt bản chép tạm và đề, khoảng là −1,0313 đến +0,1152 điểm phần trăm. Chưa đủ cơ sở để bật mặc định.

**Theo loại nhiễu và mức trộn khi bật chép tạm.** Ba hàng đầu và ba hàng sau là hai cách chia cùng 180 bản. Không cộng cả sáu hàng.

| Nhóm | Lượt tiếng | Tổng lỗi | Bỏ tiếng | Chỉ sai thanh |
| --- | ---: | ---: | ---: | ---: |
| Ù 50 Hz | 1.800 | 322 → 332 | 82 → 83 | 4 → 6 |
| Ù gần 60 Hz | 1.800 | 324 → 302 | 79 → 79 | 3 → 3 |
| Ù trên nền căng tin | 1.800 | 371 → 354 | 90 → 89 | 3 → 3 |
| −5 dB | 1.800 | 427 → 402 | 141 → 140 | 4 → 5 |
| 0 dB | 1.800 | 325 → 322 | 102 → 100 | 2 → 3 |
| +5 dB | 1.800 | 265 → 264 | 8 → 11 | 4 → 4 |

**Cả câu.** Có 146 bản thay đổi tín hiệu. Trung vị mức giảm sai lệch so với âm trước khi thêm ù là 10,57 dB. Ở nhánh có căng tin, nền vốn có vẫn nằm trong âm so sánh. Con số này không đo độ dễ hiểu. Khoảng 95% của chênh lệch tổng lỗi cả câu là −19 đến +8 lỗi.

## Kết quả khảo sát trên 180 cặp, 4.197 lượt tiếng

| Cách chép | Tổng lỗi trước → sau | Bỏ tiếng | Chỉ sai thanh | Bản tốt hơn / kém hơn |
| --- | ---: | ---: | ---: | ---: |
| Nguyên câu, không có đề | 181 → 169 | 29 → 26 | 9 → 7 | 15 / 5 |
| Chia đoạn, tắt chép tạm và đề | 677 → 674 | 194 → 192 | 5 → 4 | 27 / 22 |
| Chia đoạn, bật chép tạm và đối chiếu bài | 655 → 648 | 193 → 192 | 4 → 4 | 25 / 21 |

Khoảng 95% khi chia đoạn là −0,7433 đến +0,4435 điểm phần trăm khi bật chép tạm và −0,744 đến +0,6854 khi tắt chép tạm và đề. Giải mã cả câu không phản ánh hết rủi ro ở ranh giới phát âm.

## Đối chứng và phản biện

- **Nguy cơ mất tiếng thật.** Trong 736 bản không chủ động thêm ù, tất cả mẫu PCM đầu ra trùng từng byte với đầu vào. Gồm 504 lượt FLEURS gốc hoặc có nền, 189 đoạn [ViMD](GIONG_VUNG_MIEN.md), 20 đoạn nền, 16 lượt tiếng lẻ, 6 lượt giọng mẫu và một đoạn im lặng. Có đoạn nằm ngoài phạm vi thời lượng xử lý. Kết quả này không chứng minh an toàn với mọi cách phát âm hay tiếng trẻ vùng núi.
- **Kiểm tra đoạn ngắn.** Khi tắt chép tạm, bộ lọc giữ nguyên 385 đoạn chốt phát triển, 982 đoạn chốt khảo sát và 1.129 đoạn chốt ViMD. Nó thay đổi 164/194 đoạn có chủ động thêm ù ở tập phát triển. Các phép kiểm tra này chỉ so sánh dữ liệu đầu vào của bộ nhận giọng.
- **Ngoại lệ.** Trên 360 bản đối chứng xác nhận gồm âm ban đầu và năm nền mô phỏng, bộ lọc can thiệp vào 2 trong 1.334 đoạn chốt. Cả hai thuộc nhóm âm gốc. Tổng lỗi giữ ở 1.694. So sánh riêng 60 câu gốc thấy 0 bản chép cuối thay đổi. Không thể kết luận mọi đoạn không thêm ù đều được giữ nguyên.
- **Tiếng ù bị chép thành lời.** Bốn tín hiệu ù tổng hợp không người nói tạo bốn tiếng thừa khi ép giải mã cả đoạn. Sau lọc còn 0. Chưa thể suy ra có bốn lần chấm oan trong thực tế, vì khâu phát hiện có người nói cũng quyết định có giải mã không.
- **Đo đầy đủ.** Đánh giá trên cả câu dễ đánh giá thấp lỗi ở ranh giới và lúc chờ. Cần kiểm tra riêng việc trẻ lặp thật, đọc ngập ngừng hoặc tự sửa. Không bỏ tiếng lặp chỉ để giảm tổng lỗi và không suy địa phương từ giọng.
- **Chọn giải pháp.** Các ứng viên khử ồn rộng như DPDFNet2, GTCRN, DeepFilterNet và RNNoise được so ở [bảng đối chiếu](GIONG_DOC_VA_TIENG_ON.md). Không có một lựa chọn thắng mọi điều kiện. Khử ù chỉ xử lý một loại nhiễu hẹp có thể kiểm tra được. Không ghép nhiều bộ lọc liên tiếp theo mặc định.

## Tái lập

[Số liệu tổng hợp](steady-hum.json) không chứa tệp giọng hoặc bản chép. Có thể kiểm tra cấu trúc, số lượng và phiên bản mã bằng `python -B scripts/viread_noise/report_steady_hum.py` mà không cần tải dữ liệu. Để đo lại, chuẩn bị môi trường theo [hướng dẫn âm thanh](GIONG_DOC_VA_TIENG_ON.md) và [hướng dẫn ViMD](GIONG_VUNG_MIEN.md). Chỉ tải ViMD nếu có quyền dùng cho mục đích nghiên cứu. Không phân phối lại dữ liệu hay dùng ViMD trong sản phẩm thương mại.

~~~powershell
$py = '.\.cache\reading-research\.venv\Scripts\python.exe'
$cache = '.cache/reading-research'
$env:OPENBLAS_NUM_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
$env:PYTHONPATH = (Resolve-Path "$cache/regions/vendor").Path
& $py -B scripts/benchmark_viread_steady_hum.py dev --output "$cache/steady-dev.json"
& $py -B scripts/benchmark_viread_steady_hum.py test --output "$cache/steady-test.json"
& $py -B scripts/benchmark_viread_steady_hum.py controls --output "$cache/steady-controls.json"
& $py -B scripts/viread_noise/replay_steady_hum.py test --output "$cache/steady-replay-test.json"
& $py -B scripts/viread_noise/replay_steady_hum.py test --no-previews --output "$cache/steady-replay-blind.json"
& $py -B scripts/viread_noise/replay_steady_hum.py controls --no-previews --output "$cache/steady-replay-controls.json"
& $py -B scripts/benchmark_viread_steady_hum.py holdout --output "$cache/steady-holdout.json"
& $py -B scripts/viread_noise/replay_steady_hum.py holdout --output "$cache/steady-replay-holdout.json"
& $py -B scripts/viread_noise/replay_steady_hum.py holdout --no-previews --output "$cache/steady-replay-holdout-blind.json"
& $py -B scripts/viread_noise/replay_steady_hum.py holdout-controls --no-previews --output "$cache/steady-replay-holdout-controls.json"
& $py -B scripts/viread_noise/check_steady_windows.py --output "$cache/steady-windows.json"
& $py -B scripts/viread_noise/report_steady_hum.py --collect
& $py -B scripts/viread_noise/report_steady_hum.py
~~~
