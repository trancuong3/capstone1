# ViRead có vô tình nghe một tiếng hai lần?

Khi bé đọc liền một mạch, ViRead phải chia âm thanh để trả kết quả dần. Nếu chỗ cắt nằm giữa một tiếng, phần sau cần nghe lại một chút âm phía trước để nhận đủ lời. Phần trùng quá dài có thể khiến cùng một tiếng được chép hai lần. Nếu bé thật sự nói “mẹ mẹ ơi”, xóa một chữ “mẹ” cũng là một lỗi. Hai tình huống ấy cần được kiểm riêng.

**Kết quả chính.** Trên 60 câu tiếng Việt giữ riêng và sáu điều kiện mỗi câu, rút phần âm dùng chung từ 320 xuống 160 ms tại chỗ cắt bắt buộc giúp giảm từ **1.104 xuống 890 lỗi chép trên 8.394 lượt tiếng**. Cả 360 bản có cùng mốc gửi đoạn chốt đầu tiên. Mức giảm chủ yếu ở tiếng chèn thêm. Có 19 bản nhiều lỗi hơn và số tiếng bị thay tăng từ 353 lên 367. Đây là bằng chứng kỹ thuật cho một ứng viên. Chưa thể suy ra tỷ lệ trẻ được hỗ trợ tốt hơn hay thời gian chờ trên điện thoại.

**Quyết định sau phản biện.** Giữ cấu hình 320 ms cho hoạt động thường ngày. Trong 189 đoạn phỏng vấn tiếng Việt, cấu hình mới vẫn giảm tổng lỗi nhưng số tiếng bị bỏ tăng 272 → 295. Trong 10 vị trí mà lời tham chiếu lặp liền một cụm hai tiếng, máy giữ được cả hai lượt của cụm ở 7 vị trí với cấu hình cũ và 4 vị trí với cấu hình mới. Chưa có căn cứ loại bỏ nguy cơ mất lời thật khi trẻ đọc lặp hoặc tự sửa.

## 1. Chọn trước khi xem kết quả đánh giá

Mỗi câu của [Google FLEURS, phần tiếng Việt](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/vi_vn) góp một bản gốc và năm bản phối với [DEMAND của Thiemann, Ito và Vincent](https://zenodo.org/records/1227121). Quy tắc lấy một bản cho mỗi mã câu và chọn khoảng nền theo mã băm nằm trong [bộ tạo đầu vào](../../../scripts/viread_noise/corpus.py) và [hàm phối](../../../scripts/compare_viread_denoisers.py). Mức 0 hoặc 10 dB luân phiên theo chỉ số câu và môi trường. Mỗi môi trường trong tập kiểm tra có 30 bản ở mỗi mức. Năm bản phối cùng câu vẫn dùng chung một nguồn lời.

Giữ giới hạn đoạn đang nói 3.600 ms ở các nhánh đầu. Khi có khoảng nghỉ đủ dài, vẫn chốt như cũ. Chỉ thay phần âm chuyển tiếp khi chạm giới hạn hoặc khi thử quy tắc cắt sớm. Phần đệm trước lúc phát hiện có lời vẫn tối đa 450 ms. Bộ thu và khâu chuẩn bị âm thanh chạy bằng mã ViRead. Thay đổi được áp dụng tạm trong [bộ thử](../../../frontend/scripts/reading-boundary-trials.mjs) và [trình phát lại](../../../frontend/scripts/replay-reading-previews.mjs).

| Phương án trên 24 câu hiệu chỉnh, 144 bản, 3.258 lượt tiếng | Lỗi | Chốt đầu sớm hơn | Chốt đầu muộn hơn |
| --- | ---: | ---: | ---: |
| Mốc 320 ms | 464 | 0 | 0 |
| 160 ms | **411** | 0 | 0 |
| Tìm khoảng lặng ngắn, giữ 320 ms | 465 | 60 | 0 |
| Tìm khoảng lặng ngắn, giữ 100 ms tại điểm đó | 444 | 60 | 0 |
| Nâng giới hạn lên 5.400 ms | 441 | 0 | 111 |
| Nâng giới hạn và tìm khoảng lặng ngắn | 427 | 60 | 58 |

Ở bước [hiệu chỉnh](speech-segments-dev.json), tắt chép tạm và không dùng sách. Chọn phương án ít lỗi nhất trong các phương án không làm muộn lần chốt đầu. Hai phương án kéo dài có lúc muộn hơn tới 1,8 giây. Quy tắc tìm khoảng lặng cần tối thiểu 80 ms có năng lượng thấp sau mốc 2.800 ms. [Kế hoạch lựa chọn](segment-selection.json) ghi lựa chọn 160 ms cùng các đối chứng cần kiểm tra. Đây là hồ sơ nội bộ của dự án, chưa đăng ký trước trên kho nghiên cứu độc lập.

Phép kiểm tra chính chỉ dùng hai phương án 320 và 160 ms trên các câu có chỉ số từ 60 đến 119 của phần test sau khi chọn và sắp xếp. Nhóm này tách khỏi 60 câu dùng để [so bộ lọc ồn](GIONG_DOC_VA_TIENG_ON.md). Có 1.399 tiếng gốc, lặp theo sáu điều kiện thành 8.394 lượt. [Tác giả mô hình](https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h) liệt kê FLEURS trong nguồn huấn luyện, chưa xác định tập con. Việc tách câu chỉ áp dụng cho nghiên cứu của ViRead.

## 2. Điều gì khiến số lỗi giảm?

| [Tập kiểm tra](speech-segments-test.json) | 320 ms | 160 ms | Thay đổi |
| --- | ---: | ---: | ---: |
| Tỷ lệ lỗi theo tiếng | 13,1523% | 10,6028% | −2,5494 điểm % |
| Chèn thêm | 552 | 325 | −227 |
| Bỏ tiếng | 199 | 198 | −1 |
| Thay tiếng | 353 | 367 | +14 |
| Trong số thay, cùng chữ sau khi bỏ dấu thanh | 11 | 12 | +1 |
| Lỗi trước đối chiếu chữ tạm và ghép đoạn | 1.353 | 1.123 | −230 |
| Lỗi sau các bước trên | 1.104 | 890 | −214 |

Mỗi phép chèn, bỏ hoặc thay tính một lỗi. Giữ dấu và dạng nguyên âm khi chuẩn hóa NFC. Đơn vị là chuỗi ký tự chữ, số, gạch dưới viết liền. Tiếng khác vị trí dấu cũng có thể vào hàng chỉ khác dấu. Không tính hàng đó lần thứ hai. Chênh lệch tính từ số nguyên trước khi làm tròn.

Trong 360 bản, có 116 bản giảm lỗi, 19 tăng lỗi và 225 hòa. Gộp theo từng câu thì tương ứng là 32, 6 và 22. [Lấy mẫu lại](../../../scripts/analyze_viread_denoisers.py) theo 60 cụm câu, giữ sáu điều kiện và hai phương án cùng nhau, 10.000 lần với hạt giống 20261216. Hai phân vị 2,5% và 97,5% của chênh lệch là **−3,6921 đến −1,5294 điểm phần trăm**. Khoảng này mô tả biến thiên giữa câu trên bộ thử, chưa xét các phụ thuộc khác do người nói hoặc nguồn nền.

| Mỗi hàng đầu gồm 1.399 tiếng | Lỗi 320 ms | Lỗi 160 ms | Bỏ tiếng trước → sau |
| --- | ---: | ---: | ---: |
| Không thêm nền | 131 | 110 | 27 → 27 |
| Căng tin | 255 | 220 | 66 → 66 |
| Bếp | 167 | 125 | 20 → 20 |
| Hành lang | 151 | 119 | 16 → 16 |
| Giao thông | 181 | 131 | 18 → 17 |
| Ven sông | 219 | 185 | 52 → 52 |
| Gộp 0 dB, 3.465 lượt tiếng | 562 | 469 | 120 → 119 |
| Gộp 10 dB, 3.530 lượt tiếng | 411 | 311 | 52 → 52 |

Hai hàng cuối gộp lại năm môi trường ngay phía trên. Không có bộ lọc ồn mới ở hai nhánh. Thay đổi cách ghép giúp giảm cả lỗi trên âm không thêm nền. Từ kết quả này chưa thể xác định cụ thể từng tiếng chèn là do cắt giữa âm, lẫn người bên cạnh hay bộ giải mã.

### Bé có phải chờ lâu hơn?

- Cả hai phương án có 982 lượt chốt, 479 lần buộc cắt, 11.035 lượt chép tạm. Vị trí mẫu âm tại lúc gửi đoạn chốt đầu tiên bằng nhau ở 360/360 bản. Bản tạm đầu có chữ cùng mốc ở 359 bản và sớm hơn ở một bản, không có bản muộn hơn hay mất hẳn chữ tạm.
- Tổng số mẫu âm gửi chép tạm giảm 341.397.760 → 328.478.400, tương đương 3,78%. Mẫu gửi chốt giảm 48.738.720 → 47.600.160, tương đương 2,34%. Đoạn chốt dài nhất của cả hai là 64.800 mẫu, tương đương 4,05 giây. Không quy đổi trực tiếp các mức giảm này thành phần trăm pin, RAM hay tốc độ.
- [Mô phỏng](../../../scripts/viread_noise/replay_boundaries.py) đẩy khung 20 ms ở 16 kHz, xử lý xong một lượt mới đưa vào khung kế tiếp. Thiết bị thật còn có hàng đợi và tranh chấp tài nguyên. Mốc chốt là lúc **gửi** yêu cầu. Chữ tạm là kết quả không rỗng đầu tiên, có thể còn sai. Chưa tính việc vẽ chữ lên màn hình hay lúc bé nhận phản hồi hữu ích.

Trong đánh giá chính, lần chép tạm dùng tìm kiếm tham lam, lần chốt dùng bốn đường, giải mã cục bộ với Sherpa-ONNX 2.0.2 trên một luồng CPU thay cho WebAssembly. Bản chép tham chiếu được dùng như nội dung sách khi đối chiếu bản tạm với bản chốt. Đây là điều kiện thuận lợi khi người đọc theo đúng câu. Không dùng nó làm bằng chứng máy phát hiện được bé đọc khác sách. [Kiểm tra câu khác đề](LOI_DOC_VA_DE_BAI.md) giải thích rủi ro này.

**Có nên chờ cho hết câu?** Đối chứng đưa trọn đoạn vào bộ chép một lần có 430 lỗi trên 8.394 lượt tiếng. Phương án ấy nhìn thấy cả phần âm đến sau và không phát chữ tạm. Không đưa vào lựa chọn cho luồng tương tác. Khoảng cách cho thấy vẫn còn bài toán ghép và giữ ngữ cảnh khi xử lý dần.

## 3. Giữ lời lặp và giọng vùng miền

[Đối chứng ViMD](GIONG_VUNG_MIEN.md) dùng 189 đoạn phỏng vấn tự nhiên từ 63 tỉnh, thành theo địa giới năm 2024. Giữ nguyên các đoạn, âm nền và mô hình. Không đưa câu gốc vào bộ nhận dạng hay ghép lời, không dùng chép tạm, không lọc bổ sung. Lần này chỉ thay độ dài âm dùng chung tại điểm buộc cắt. Không so trực tiếp tỷ lệ lỗi của phép đo này với tỷ lệ dùng ngữ cảnh sách ở trên.

| [Kết quả theo nguồn ViMD](speech-segment-controls.json) | Đoạn | Tiếng | Lỗi 320 → 160 ms | Bỏ tiếng | Chênh lệch điểm % [khoảng 95%] |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tất cả | 189 | 12.249 | 1.918 → 1.533 | 272 → 295 | −3,14 [−3,74 đến −2,56] |
| Bắc | 75 | 5.054 | 740 → 573 | 108 → 115 | −3,30 [−4,46 đến −2,16] |
| Trung | 57 | 3.467 | 622 → 547 | 91 → 96 | −2,16 [−3,16 đến −1,24] |
| Nam | 57 | 3.728 | 556 → 413 | 73 → 84 | −3,84 [−4,56 đến −3,16] |
| Trong Bắc, 14 tỉnh trung du và miền núi | 42 | 2.656 | 338 → 256 | 56 → 63 | −3,09 [−4,50 đến −1,66] |

Hai nhánh đều chốt 1.129 lần, gồm 816 lượt buộc cắt trên 187 đoạn. Có 117 đoạn giảm lỗi, 45 hòa, 27 tăng. Tỷ lệ lỗi gộp giảm từ 15,66% xuống 12,52%. Lỗi chèn giảm 1.252 → 829, lỗi thay tăng 394 → 409, trong đó số cặp thực sự đổi thanh mà giữ nguyên ký tự cơ sở và dạng nguyên âm tăng 21 → 24. Riêng nhóm trung du và miền núi phía Bắc có 23 đoạn giảm lỗi và 6 đoạn tăng lỗi. Nhãn tỉnh là thông tin nguồn ghi. Chưa xác minh tuổi, nơi ở, tiếng mẹ đẻ hay tình trạng đọc của người nói.

Trên lời tham chiếu, đánh dấu các vị trí có hai bản liên tiếp của cùng cụm dài một, hai hoặc ba tiếng. Kiểm tra xem cả hai lượt của cụm có nằm liên tiếp, đúng chữ, trong bản chép theo ít nhất một cách căn chỉnh ít lỗi nhất hay không. Kiểm tra thêm trường hợp chặt hơn, khi mọi cách căn chỉnh ít lỗi nhất đều trỏ đến đúng cùng dãy vị trí. Ví dụ “mẹ mẹ” được chép thành “mẹ mẹ mẹ” có thể giữ đủ hai tiếng theo cách thứ nhất, song không xác định được duy nhất hai tiếng nào. Các độ dài có thể chồng lên nhau. Không cộng dồn các hàng để tính số lần nói lặp.

| Độ dài cụm được lặp liền nhau | Vị trí trong lời tham chiếu | Có cách căn giữ đủ, 320 → 160 ms | Căn duy nhất, 320 → 160 ms |
| --- | ---: | ---: | ---: |
| Một tiếng | 25 | 18 → 17 | 15 → 16 |
| Hai tiếng | 10 | 7 → 4 | 7 → 4 |
| Ba tiếng | 6 | 2 → 4 | 1 → 3 |

**Đối chứng tiếng lẻ.** Hai tệp “thức” và “thực” ở hai mức âm, một bản gốc và ba nền ở 0 dB mỗi mức, cho 16/16 lượt chép đúng ở cả hai cấu hình. Không có đoạn nào đủ dài để buộc cắt. Đây là kiểm tra tính cô lập của thay đổi. Phép thử riêng [tiếng rất nhỏ lúc luyện từ](TIENG_NHO.md) mới xét nguy cơ không phát hiện được âm đầu.

ViMD chưa gắn mốc từng tiếng cho phép thử này. Một cụm lặp có thể nằm ở giữa đoạn hoặc cạnh chỗ cắt. Con số giữ cụm đo khả năng bảo toàn lời trong cả bản chép. Không thể coi mọi thay đổi là do bộ xóa chữ trùng. Lời tham chiếu có thể chứa từ láy, nhắc lại có chủ ý hoặc ngập ngừng. Chưa có nhãn nào xác nhận lỗi đọc.

### Nếu bé ngừng rồi gọi “mẹ” lần nữa

Xét hai đoạn “gọi mẹ” và “mẹ ơi”. Nếu chúng dùng cùng phần ghi âm của một tiếng “mẹ”, ghép thành “gọi mẹ ơi” có thể đúng. Nếu một đoạn thu khác xen giữa hai lần gọi, hoặc hai đoạn chỉ có chung mẫu im lặng tuyệt đối, cách ghép đó làm mất lời. [Nghiên cứu về nhận dạng đoạn dài](https://arxiv.org/abs/2202.10593) cũng xem vị trí có tiếng nói là yếu tố khi xử lý phần trùng. Kết quả của họ không xác định ngưỡng cho trẻ đọc tiếng Việt.

[Kiểm tra bằng tín hiệu dựng và kết quả nhận dạng giả lập](../../../frontend/tests/reading/local-segment-speech-recognition.test.ts) tái hiện ba ca bị xóa nhầm trên bản trước. Đoạn giữa rỗng, đoạn giữa chỉ có chữ đã được ghép hết, hoặc hai lượt cách nhau 460 ms và phần âm chung còn lại chỉ gồm số 0. [Mã ghép mới](../../../frontend/lib/reading/local-segment-speech-recognition.ts) chỉ so với đoạn ngay trước. Nếu đoạn ấy rỗng, thất bại hoặc chỉ chép trùng thì không kéo đuôi chữ của đoạn cũ qua khoảng trống. Nếu mẫu âm trùng đều bằng 0 thì không xóa chữ. Không đặt thêm ngưỡng âm lượng có thể nhầm lời nói nhỏ với im lặng.

Cả 35 kiểm tra của bộ ghép lời đều đạt, gồm trường hợp vẫn cần ghép chữ trùng, mốc âm thanh riêng cho từng tiếng, nghỉ lâu và lỗi nhận dạng. Đây là kiểm tra thuật toán ghép với đầu vào biết trước. Trong môi trường có tiếng nền, các mẫu âm thường khác 0. Khi máy không trả mốc từng tiếng, hai lần nói thật vẫn có thể bị nhầm với một lần chép trùng. ViRead tiếp tục dùng khoảng 320 ms trong sản phẩm.

**Đo lại ngày 17/12/2026.** Với bản sửa trên, nhóm phát lại 144 bản phát triển và 360 bản kiểm tra FLEURS, sau đó đối chiếu 189 đoạn ViMD và 16 lượt tiếng lẻ. So với [bản trước](https://github.com/trancuong3/capstone1/tree/19b124e93775cced0fdec480bcafb2d9e533301e/docs/research/viread-reading-lab), mọi trường số liệu ở ba báo cáo đều giữ nguyên, gồm lỗi theo vùng, số tiếng bị bỏ, cụm lặp và mốc gửi âm. Chỉ mã băm của bộ ghép và chương trình đo thay đổi. Các ca dựng đã chứng minh lỗi có thể xảy ra và được khắc phục. Chưa quan sát được lợi ích định lượng trên bộ ghi âm công khai, chưa thể kết luận về giọng của trẻ.

## 4. Phản biện trước khi áp dụng vào sản phẩm

1. **Kỹ thuật.** Ít lỗi chung và không dời mốc gửi đầu là lý do để thử 160 ms. Dùng cùng thiết bị đo số lần trả chữ chậm hơn, độ trễ từ lúc có âm đến lần tô sáng đầu đúng và ổn định, cùng thời gian từ âm cuối đến lúc bé được tiếp tục. Giữ riêng lỗi chèn, bỏ và thay. Đừng dùng tốc độ chạy bộ lọc để thay cho thời gian bé thực sự chờ.
2. **Sư phạm.** [Gao và cộng sự, 2024](https://www.isca-archive.org/interspeech_2024/gao24d_interspeech.pdf) phân biệt lần đọc lại rồi sửa đúng với lỗi cần nhắc trong tiếng Hà Lan. [Smith và cộng sự, 2025](https://www.isca-archive.org/interspeech_2025/smith25_interspeech.html) tách việc chép sát lời và phát hiện khác biệt khi đọc. Với tiếng Việt, cần giáo viên địa phương chốt quy tắc cho từ láy, lặp để tự sửa, đánh vần, ngập ngừng và biến thể vùng miền. Không quy một chữ máy chèn thành một lỗi của bé.
3. **Lớp học.** Cho hai người nghe độc lập ghi lại điều họ nghe trước khi xem câu mẫu. Đánh dấu lời người khác, vị trí lặp và khoảng không nghe rõ. Đối chiếu số lần nhắc oan trên các tiếng được người nghe xác nhận đúng, số lỗi bị bỏ lọt và tỷ lệ máy xin nghe lại. Báo cả số lượt máy không dám nhận xét. Tách theo người đọc và trường giữa vòng chỉnh với vòng kiểm tra. Mời trẻ tham gia tự nguyện theo quy trình được phép, cho dừng hoặc đọc không micro bất kỳ lúc nào.
4. **Sản phẩm.** Một máy nghe cả người bên cạnh có thể chép đúng đáp án ngay khi bé chưa đọc. Giữ quyền đọc tiếp và nghe mẫu trong [tình huống tín hiệu nhỏ](TIENG_NHO.md). Không tự mở mic lại hay nâng số lần đọc sai khi máy chưa chắc. Chỉ chuyển cấu hình mặc định khi kiểm tra lời lặp, sai dấu, tốc độ thật và nhắc oan không cho thấy nhóm nào bị thiệt.

## 5. Tái lập và kiểm tra

Dùng môi trường Python 3.12, Node và đầu vào đã chuẩn bị theo [phép thử âm thanh](GIONG_DOC_VA_TIENG_ON.md). ViMD là phần nghiên cứu phi thương mại riêng với [nguồn, cách chuẩn bị và điều kiện sử dụng](GIONG_VUNG_MIEN.md). Không đưa âm thanh, lời chép hoặc bộ nhớ đệm vào bản demo. Ghi công [Dinh, Dang, Luan Thanh Nguyen và Kiet Van Nguyen, EMNLP 2024](https://aclanthology.org/2024.emnlp-main.426/) cho ViMD. [Thẻ dữ liệu](https://huggingface.co/datasets/nguyendv02/ViMD_Dataset) ghi CC BY-NC-ND 4.0.

Các lệnh sau chỉ dùng tệp đã có. Chạy từ gốc kho mã. Hai phép FLEURS đầy đủ có thể mất nhiều phút. Dùng `--set smoke` để kiểm tra đường chạy trên bốn trường hợp. Đối chiếu trường `design.sha256` trước khi so các số đếm. Nếu mã điều khiển thay đổi, cần xác nhận lại mốc 320 ms trước khi diễn giải kết quả mới.

~~~powershell
$py = '.\.cache\reading-research\.venv\Scripts\python.exe'
$cache = '.cache/reading-research'
$env:OPENBLAS_NUM_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
& $py -B scripts/test_viread_segment_controls.py -v
& $py -B scripts/viread_noise/replay_boundaries.py --set development --output "$cache/segments-dev-recheck.json"
& $py -B scripts/viread_noise/replay_boundaries.py --set validation --methods original short --interims --output "$cache/segments-test-recheck.json"
$env:PYTHONPATH = Join-Path (Get-Location) '.cache\reading-research\regions\vendor'
& $py -B scripts/benchmark_viread_segment_controls.py --research --output "$cache/segment-controls-recheck.json"
~~~

[Đối chứng bổ sung](../../../scripts/benchmark_viread_segment_controls.py) giữ riêng số đếm từng cặp trong thư mục tạm cục bộ để phục hồi nếu bị ngắt. [Kiểm tra tự động](../../../scripts/test_viread_segment_controls.py) so cách đếm lời lặp với phép duyệt độc lập mọi căn chỉnh tối ưu trên các chuỗi ngắn, kiểm tra hai tập không thiếu đầu vào và chỉ thay đổi khi có điểm buộc cắt. Bảng phân nhóm dùng 10.000 lượt lấy mẫu lại theo tỉnh trong từng miền, giữ cả ba mã người nói và cả hai nhánh cùng nhau. Các phân nhóm để thăm dò, chưa điều chỉnh cho nhiều phép kiểm.
