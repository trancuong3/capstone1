# Làm sao để ViRead ít nghe nhầm hơn trong lớp học?

**Quyết định cho phiên đọc hiện tại.** Giữ tín hiệu trình duyệt đưa cho ViRead, chưa chồng thêm mô hình lọc ồn. Khi quyết định có tiếng bắt đầu đọc, giảm ảnh hưởng của tiếng ù trầm. Duy trì nhịp hiện chữ. Bé có thể đọc và chạm vào tiếng khó mà không bật micro. Với lớp đông, cho bé quyền bỏ qua lời nhắc và để người lớn xem lại các tình huống máy nghe chưa chắc.

**Quyết định cho nghiên cứu.** Ưu tiên [Silero VAD 6.3](https://github.com/snakers4/silero-vad/releases/tag/v6.3) để kiểm tra có tiếng nói và [DPDFNet2](https://github.com/ceva-ip/DPDFNet) để thử giảm nhiễu. Hai thư viện giải quyết hai câu hỏi khác nhau. Chưa đủ bằng chứng để tự động bỏ âm thanh, chấm lỗi hoặc thay bộ nhận dạng cho trẻ.

**Hướng đáng thử trước khi tải thêm mô hình.** Một tiếng ở chỗ nối có thể được máy nghe hai lần. Trong [phép thử thay độ dài âm dùng chung ở ranh giới](RANH_GIOI_GIONG_DOC.md), giữ lại 160 ms thay cho 320 ms khi buộc cắt đoạn giảm tổng lỗi từ 1.104 xuống 890 trên 8.394 lượt tiếng. Mốc chốt đầu tiên theo tín hiệu giữ nguyên ở cả 360 bản. Đổi lại, phép thử trên 189 đoạn phỏng vấn ViMD cho thấy máy bỏ nhiều tiếng hơn và giữ được ít cụm lặp hai tiếng hơn. Duy trì 320 ms khi học, tiếp tục nghiên cứu cách ghép những đoạn có thông tin mốc thời gian.

**Lựa chọn riêng cho tiếng ù điện.** Trong buổi đọc có chấm, mở **Đọc dễ hơn** để thử [bộ lọc 50/60 Hz tại máy](LOC_TIENG_U.md). Mặc định tắt. Chỉ lọc bản sao đoạn chốt khi nhận giọng tại máy, không đụng đến bản chép tạm. Gia đình có thể tắt ngay nếu máy nghe kém hơn. Không dùng chế độ này để khử tiếng bạn cùng lớp.

## Thử ngay trên máy

Ở [phòng thử](http://localhost:3000/reading-lab), chọn **Máy nghe gì?**. Chọn một trong ba giọng giáo viên tổng hợp. Đổi tần số tiếng ù, thêm âm bội hoặc tiếng xì. Nghe mẫu gốc, thử lọc rồi nghe lại phần âm gốc pha vào. Chọn **So sánh bản chép** để kiểm tra chữ và dấu. Ở hai biểu đồ dò giọng, vùng vàng tương ứng 0,8 giây đầu chỉ có tiếng nền tổng hợp. Mốc 90 ms là quy tắc đếm tín hiệu trong bản thu, không phải thời gian tải của máy.

Mục **Kết quả thử** cho đổi môi trường và đối chiếu cả kết quả bất lợi. Phòng thử chỉ phục vụ trên máy phát triển, không xin micro. Giọng giáo viên có sẵn giúp minh họa cơ chế. Không dùng độ đúng trên một câu mẫu để mô tả khả năng nhận giọng một em học sinh.

## 1. Chọn thư viện lọc ồn bằng số tiếng máy chép sai

Có thể nghe êm hơn nhưng mất đầu tiếng, âm cuối hoặc dấu thanh. Chỉ số chính là số thao tác thêm, xóa, thay tối thiểu chia cho số tiếng tham chiếu. Đơn vị ở đây là chuỗi phân tách theo khoảng trắng đã chuẩn hóa. Một từ tiếng Việt có thể gồm nhiều tiếng. Phép đo không chấm khả năng đọc hiểu hay phát âm của một đứa trẻ.

[Iwamoto và cộng sự, Interspeech 2022](https://www.isca-archive.org/interspeech_2022/iwamoto22_interspeech.html) tách tác động của nhiễu còn sót và méo âm do xử lý. Trong các thí nghiệm của họ, phần méo âm có thể làm tăng lỗi nhận dạng. Nhóm cũng khảo sát việc pha lại một phần tín hiệu đầu vào. Đây là lý do so cả phương án lọc hoàn toàn và pha lại. Tỷ lệ 25% hay 50% dưới đây thuộc phép thử ViRead, cần kiểm tra lại khi đổi thiết bị hoặc mô hình.

| Cấu hình đối chiếu | Lỗi trên 8.112 lượt tiếng | Tỷ lệ lỗi | Bỏ tiếng | Chỉ khác dấu thanh |
| --- | ---: | ---: | ---: | ---: |
| Âm gốc, xử lý chuẩn của ViRead | 450 | 5,55% | 121 | 24 |
| [DPDFNet2](https://github.com/ceva-ip/DPDFNet), giới hạn giảm 12 dB, pha 25% gốc | 445 | 5,49% | 122 | 25 |
| [Wiener](../../../scripts/viread_noise/alternatives.py), không pha | 453 | 5,58% | 119 | 23 |
| [DeepFilterNet3](https://github.com/Rikorose/DeepFilterNet), pha 50% gốc | 458 | 5,65% | 132 | 21 |
| [RNNoise](https://github.com/xiph/rnnoise), pha 50% gốc | 467 | 5,76% | 114 | 21 |
| [FastEnhancer Tiny](https://github.com/aask1357/fastenhancer), pha 50% gốc | 476 | 5,87% | 129 | 23 |
| FastEnhancer Base, pha 50% gốc | 479 | 5,90% | 137 | 21 |
| [GTCRN](https://github.com/Xiaobin-Rong/gtcrn), pha 50% gốc | 490 | 6,04% | 138 | 25 |
| [GigaEdge quality48](GIGAEDGE.md), khảo sát bổ sung, không pha | 560 | 6,90% | 178 | 22 |

Đã [chốt tiêu chí](noise-selection.json) và chọn DPDFNet2 từ 24 câu hiệu chỉnh trước khi xem kết quả chính. Đối chiếu 60 câu giữ riêng cho chênh lệch **−0,0616 điểm phần trăm**, khoảng tin cậy 95% từ **−0,3490 đến +0,2203**. Có 30 bản phối giảm lỗi, 21 tăng lỗi và 309 hòa. Gộp các điều kiện của cùng một câu thì lần lượt là 19, 12 và 29 câu. Khoảng tin cậy chứa 0. Chưa thể khẳng định bộ lọc giúp giảm lỗi trung bình. Wiener, hai bản FastEnhancer và GigaEdge được bổ sung sau, chỉ dùng để khảo sát. [Bảng số liệu và toàn bộ cách pha](noise-comparison.json) giữ cả những phương án không được chọn. [Bảng riêng của GigaEdge](gigaedge-comparison.json) dùng chung 360 đầu vào. Mẫu này có 8.112 lượt tiếng, tách khỏi 8.394 lượt trong phép thử ghép đoạn.

| Nền ghép vào 60 câu | Âm gốc | DPDFNet2 | Thay đổi số lỗi |
| --- | ---: | ---: | ---: |
| Không ghép nền | 59 | 58 | −1 |
| Căng tin | 114 | 119 | +5 |
| Bếp | 62 | 61 | −1 |
| Hành lang | 62 | 63 | +1 |
| Giao thông | 66 | 66 | 0 |
| Ven sông | 87 | 78 | −9 |

Trong 150 phối trộn có mức tín hiệu và mức nền ngang nhau, số lỗi giảm từ 238 xuống 230. Trong 150 bản có giọng lớn hơn nền 10 dB, số lỗi tăng từ 153 lên 157. Đây là phân tích sau phép đo chính. Chưa xây quy tắc nhận biết nơi chốn từ micro hay chọn bộ lọc theo địa phương.

### Cách bảo đảm phép so sánh có thể kiểm lại

- [FLEURS tiếng Việt](https://huggingface.co/datasets/google/fleurs) được ghim ở phiên bản `70bb2e84b976b7e960aa89f1c648e09c59f894dd`. Chọn một bản cho mỗi câu theo mã băm tên tệp, không lọc theo độ đúng của máy. Có 205,98 giây gốc cho hiệu chỉnh và 518,46 giây cho đánh giá. Các phiên bản phối lại không tạo ra thêm người đọc độc lập.
- Năm bản ghi từ [DEMAND](https://zenodo.org/records/1227121) ở 16 kHz. Vị trí trộn được chọn xác định và tách phần nền giữa hai tập. Tỷ lệ tín hiệu trên nhiễu tính theo năng lượng toàn đoạn. Mỗi câu giữ một bản không thêm nền, cộng năm bản phối. Mỗi môi trường có 30 lượt ở 0 dB và 30 lượt ở 10 dB. Không có ghi âm tại lớp Việt Nam trong thí nghiệm này.
- Trạng thái bộ lọc được đặt lại theo đoạn. Căn trễ trước khi pha. Nếu thử pha, cân mức tín hiệu đã lọc trong giới hạn ba lần rồi cộng 25% hoặc 50% tín hiệu đầu vào. Không dùng âm sạch hay đáp án để pha. Bản RNNoise trên Windows dùng thư viện C của `pyrnnoise 0.4.6`. FastEnhancer là bản chuyển cho web `fastenhancer-web 0.1.1`. Kết quả phụ thuộc cách chuyển, bộ chạy và cấu hình.
- Cùng dùng [khâu chuẩn bị âm thanh thật](../../../frontend/public/workers/sherpa-stt-worker.js) trong Node, rồi giải mã qua Sherpa-ONNX 2.0.2, Zipformer INT8 trên CPU một luồng, tìm kiếm bốn đường. Không gợi ý câu đang đọc. Đây là đối chiếu trên đoạn đã có biên. Phiên đọc trực tiếp còn có micro, cắt câu, lần chép tạm và ghép lời.
- So theo Unicode NFC, chữ thường và giữ thanh. Cột cuối chỉ đếm những phép thay mà sau khi bỏ năm dấu thanh thì hai chuỗi trùng nhau. Vẫn phân biệt ă, â, ê, ô, ơ, ư, đ. Không cộng cột này vào tổng lỗi lần nữa. Lấy mẫu lại theo cụm câu 10.000 lần, giữ sáu bản của một câu cùng nhau, hạt giống 20261216. Khoảng ước lượng chưa kiểm soát mọi phụ thuộc theo người nói hay nguồn nền.
- [Tác giả Zipformer](https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h) liệt kê FLEURS trong dữ liệu huấn luyện. Chưa xác minh mức chồng lấp. “Giữ riêng” chỉ nói về lựa chọn của lần đo ViRead. Không diễn giải chênh lệch giữa hai mô hình thành ưu thế chung trên dữ liệu mới.

## 2. Dò lời nói, tách giọng và nhận chữ

[Đối chứng khi không có bé đọc](DOI_CHUNG_AM_THANH.md) giải thích vì sao cần ba phép đo. Khi buộc máy chép cả một đoạn, 17/20 đoạn môi trường có chữ. Một số đoạn có thể có người nói ở xa. Một bộ dò tốt vẫn có thể nghe giọng bạn bên cạnh. Trong 16 lượt chỉ phát người khác, cả sáu cấu hình ở bảng web đều báo có lời nói.

| Bài toán | Chọn để làm gì | Điều cần tránh |
| --- | --- | --- |
| Tiếng ù 50–60 Hz | Dùng [bộ đo năng lượng qua lọc thông cao](../../../frontend/lib/reading/speech-band-meter.ts) để quyết định bắt đầu. Giữ nguyên âm gốc và 450 ms trước khi bắt đầu. | Cắt cả dải tần đó khỏi âm đưa vào bộ chép, hoặc coi việc không nghe được là lỗi đọc. |
| Nhiễu thay đổi | Silero 0,5 ghi nhận 9/200 đoạn nền, 360/360 câu và 16/16 lượt tiếng lẻ. Ưu tiên thử trên thiết bị trường học. | Dùng một khung im để cắt âm, gán danh tính hoặc kết luận máy đã hiểu đủ câu. |
| Thiết bị yếu | [Earshot 2.0](https://github.com/pykeio/earshot/releases/tag/2.0.0) chỉ 54.294 byte ở bản WebAssembly này. Ngưỡng 0,5 ghi nhận 69/200 đoạn nền. | Đánh đồng tệp nhỏ với phản hồi nhanh hơn. Phép phát lại bên dưới đã bác bỏ cách giãn nhịp chép được thử. |
| Lẫn người khác | Giữ đường đọc không micro. Khi âm thanh mơ hồ, cho trẻ tiếp tục, nghe mẫu hoặc nhờ người lớn. | Thu giọng để lập hồ sơ nhận dạng người nói, tự suy ra dân tộc hay xếp hạng giọng vùng. |

**Phản ví dụ về tốc độ.** Đã phát lại 139 cặp, gồm 40 đoạn nền, 5 khoảng im hoặc ù, 16 lượt tiếng lẻ từ hai tệp, 6 câu mẫu và 72 bản phối từ 12 câu FLEURS. Mỗi bản dùng cùng trình chia đoạn ViRead, khung 20 ms. Lần chép tạm dùng tìm kiếm tham lam, lần cuối giữ bốn đường. Ứng viên giãn nhịp khi Earshot dưới ngưỡng 0,5 liên tiếp 480 ms và chưa có chữ, luôn giữ lượt đầu và điểm ngắt. Hạn 500 ms giữa hai cơ hội gửi yêu cầu không giới hạn được thời gian đến chữ có nghĩa đầu tiên.

Kết quả có 2.519 → 2.472 lượt chép tạm, giảm 1,87%. Trong 72 bản phối có giọng FLEURS, 13 lượt có chữ đầu muộn hơn, 2 lượt sớm hơn và 57 lượt giữ nguyên. Mức trễ thêm cao nhất 1,5 giây tính theo mốc tín hiệu. Ba lượt mất bản chép tạm đều là nền. Cả 266 đoạn chốt giữ nguyên mẫu âm thanh, mốc chốt và bản chép cuối, kể cả sau khi ghép chữ. Đây là phát lại tuần tự, giải mã xong mới đẩy khung tiếp nên chưa mô tả tải đồng thời hoặc tốc độ thiết bị. **Đã gỡ cách giãn nhịp khỏi phiên học.** Xem [kết quả phát lại](speech-preview-replay.json) và [chương trình](../../../scripts/viread_noise/replay_previews.py).

### Giảm việc của máy mà không cắt mất âm đầu

Thay vì chậm lượt nhận dạng kế tiếp, ViRead dùng [vòng đệm âm thanh](../../../frontend/lib/reading/speech-pre-roll.ts) lưu tối đa 450 ms vừa qua và [gom mẫu trong bộ xử lý âm thanh](../../../frontend/lib/reading/speech-capture-worklet.ts). [Phép đếm 60 giây](speech-capture.json) sử dụng tín hiệu xác định và đối chiếu mốc cùng nội dung từng gói qua mã băm. Trong đoạn chờ ở 16 kHz, số lần tạo bộ nhớ cho mảng mẫu giảm từ 5.978 xuống 2, tương đương 175.667.840 xuống 57.600 byte cấp phát cộng dồn. Ở bộ xử lý 48 kHz với mỗi lần 128 mẫu, số mảng giảm từ 25.312 xuống 2.813. Chỉ đếm mảng âm thanh ở hai bước trên. Đây không phải giảm tương ứng RAM đang dùng, thời gian phản hồi hay pin.

### Khi bé nhắc lại ngay sau giọng mẫu

“Âm gốc” trong các bảng là đầu vào chưa qua bộ lọc bổ sung. Khi sử dụng mic thật, [bộ thu](../../../frontend/hooks/use-speech-recorder.ts) yêu cầu trình duyệt khử vọng, giảm ồn và tự cân âm lượng khi có hỗ trợ. [Bộ nhận dạng từng đoạn](../../../frontend/lib/reading/local-segment-speech-recognition.ts) cũng yêu cầu các cài đặt này khi tự mở luồng. Theo [đặc tả W3C](https://www.w3.org/TR/mediacapture-streams/#dom-mediatrackconstraintset-echocancellation), với `echoCancellation: true` trình duyệt quyết định sẽ cố loại những âm nào. Không giả định máy loại được loa của thiết bị bên cạnh. Khi thử ở trường, hỏi cài đặt thực của đường âm bằng [getSettings](https://www.w3.org/TR/mediacapture-streams/#dom-constrainablepattern-getsettings), chỉ ghi ba cờ xử lý nếu có, bỏ mã thiết bị.

[Bộ chặn tiếng vọng](../../../frontend/lib/reading/echo-guard.ts) còn xét thời điểm phát giọng mẫu trong chính ứng dụng. Sau khi phát xong, lời trùng ít nhất 60% số tiếng của bản chép có thể bị bỏ trong 800 ms tính từ lúc bắt đầu nói, hoặc trong 1.500 ms tính từ lúc nhận kết quả khi không biết mốc bắt đầu. Nếu bé nhắc ngay đúng một tiếng vừa nghe, tỷ lệ này là 100%. Cần thử ba tình huống riêng trên máy của trường gồm loa của chính ViRead, loa bên cạnh và bé trả lời nhanh. Tách kết quả chép theo mốc 0–400, 401–800 và trên 800 ms sau mẫu, đồng thời kiểm tra độ trễ khi máy bận. Đây là kiểm tra logic và giả thuyết cần đo. Đừng bắt mọi bé đợi 800 ms hay tự nhận mọi tiếng trùng trong khoảng này là lời của bé.

## 3. Trẻ đọc nhỏ, tiếng Việt là ngôn ngữ thứ hai và giọng vùng miền

[Kiểm tra tiếng nhỏ khi luyện một tiếng](TIENG_NHO.md) cho thấy việc chép lại âm từng bị bỏ có thể lấy đúng 9/27 lần có tiếng đích. Cũng với quy tắc ấy, 32/32 lần chỉ có giọng giáo viên nhỏ bị bỏ trước đó lại sinh chữ. Khi máy chưa nghe rõ, để bé quyết định nghe mẫu, thử lại hoặc đi tiếp. [Kiểm tra câu đề nghị đọc](LOI_DOC_VA_DE_BAI.md) cho thấy 3/30 bản mà lời tham chiếu đã soát khác đề vẫn được máy chép trùng hẳn đề ngay cả khi bộ chép không được xem trước câu. Tách việc tô sáng vị trí khỏi việc kết luận đọc đúng.

**Đối chứng khi thêm bước dò.** Với [cùng 389 lượt luyện từ mô phỏng](speech-quiet-vad.json), dùng thêm Silero 0,5 trước lần chép cứu âm nhỏ giúp giảm 32 → 0 lượt chỉ có nền mà sinh chữ. Tuy nhiên số lượt lấy lại đúng tiếng đích giảm 9 → 5, cả 32 lượt chỉ có giọng giáo viên vẫn sinh chữ và bốn lượt chỉ có loa phát vẫn khớp đáp án. Giữ bộ dò ở phòng thử. Tín hiệu lời nói không đủ xác nhận đó là tiếng của bé.

[Vùng miền](GIONG_VUNG_MIEN.md) kiểm tra theo nguồn ghi ViMD. [VLSP VMD 2023](https://vlsp.org.vn/vlsp2023/eval/vmd) mô tả riêng bộ tiếng trẻ 5–7 tuổi và đánh dấu của người nghe. ViRead chưa dùng bộ trẻ em đó. Đánh giá thí điểm cần phân biệt tiếng đọc hợp lệ, lỗi mà giáo viên muốn hỗ trợ và trường hợp không nghe đủ rõ. Mời giáo viên địa phương tham gia chốt ví dụ trước khi thử. Không đồng nhất một địa phương với một ngôn ngữ hay một chẩn đoán.

[Bài nghiên cứu về hai lượt phát hiện đọc nhầm](https://www.isca-archive.org/interspeech_2024/gothi24_interspeech.html) gợi ý kiểm riêng tỷ lệ báo sai khi hệ thống biết trước câu. Thí nghiệm của họ là tiếng Anh. Ở ViRead cần đo cả trường hợp mô hình đoán đúng lời trên sách dù bé đọc khác, và trường hợp hai bộ giải mã cùng chép sai. Đừng biến tỷ lệ lỗi chép lời thành điểm của bé.

**So trong và ngoài nhóm ưu tiên.** [Thử nghiệm ViMD](GIONG_VUNG_MIEN.md) dùng 189 đoạn phỏng vấn từ 63 tỉnh, thành theo địa giới năm 2024. Lỗi trên 12.249 tiếng giảm 989 → 984. Với 42 đoạn từ 14 tỉnh trung du và miền núi phía Bắc, số lỗi trên 2.656 tiếng là 183 → 170. Cả hai khoảng 95% cho chênh lệch đều chứa 0. Chưa xác minh người nói là trẻ. Không dùng nguồn ghi để gắn nhãn dân tộc hoặc đánh giá khả năng học.

**Có nên nghe hai lần rồi yêu cầu bé sửa khi máy bất đồng?** [Phép thử cùng âm, hai cách giải mã](DONG_THUAN.md) tìm thấy 111 đoạn trùng bản chép nhưng 96 đoạn trong số đó vẫn có lỗi. Nếu đánh dấu 168 tiếng vì hai nhánh không khớp chắc chắn, 131 tiếng trong bản chính vốn đã đúng. Ngay cả khi xét thêm các khoảng có thể thiếu chữ, vẫn bỏ lọt 910 trên 989 lỗi. Không bật cách này trong luồng học.

**Mô hình thay thế.** [VietASR](asr-option.json) có 550 lỗi trên cùng 8.112 lượt tiếng, so với 450 ở mốc hiện tại. [Vosk nhỏ 0.4](VOSK.md) có 5.650 lỗi trong phép đo cùng 360 bản âm thanh. Cần đọc [điều kiện sử dụng mô hình](QUYEN_SU_DUNG_MO_HINH.md). Mô hình đang có kết quả tốt trên mẫu này cần được làm rõ quyền thương mại trước khi bán sản phẩm.

## 4. Tái lập trên Windows x64

Từ thư mục gốc của dự án, dùng Node cùng các gói đã khóa trong `frontend`, Python 3.12 và môi trường tách khỏi máy chủ OCR. Chỉ chạy bước chuẩn bị khi cần tải dữ liệu ngoài và đã xem quyền sử dụng. Các tệp lớn nằm trong `.cache/reading-research`, không đưa vào Git. Thư mục kết quả thô theo phiên bản có hỗ trợ tiếp tục. Khi đổi giao thức, dùng thư mục thí nghiệm mới.

~~~powershell
py -3.12 -m venv .cache/reading-research/.venv
$python = ".\.cache\reading-research\.venv\Scripts\python.exe"
& $python -m pip install numpy==1.26.4 scipy==1.17.1 soundfile==0.14.0 rapidfuzz==3.14.7 sherpa-onnx==2.0.2 onnxruntime==1.24.4 webrtcvad-wheels==2.0.14
$env:OPENBLAS_NUM_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
& $python scripts/compare_viread_denoisers.py --prepare
& $python scripts/viread_noise/compare_activity.py --prepare
& $python scripts/viread_noise/build_earshot.py
& $python scripts/viread_noise/prepare_web.py --prepare
& $python scripts/viread_noise/prepare_web.py --check
~~~

Để tái lập đúng cấu hình đã đo, chạy từng bộ lọc tuần tự. Đánh giá đầy đủ có thể mất nhiều giờ, nhất là trên máy không có GPU. Chỉ cần lệnh chuẩn bị web nếu muốn mở các mẫu nghe thử.

~~~powershell
foreach ($split in @('dev','test')) {
  & $python scripts/compare_viread_denoisers.py --split $split --engine base
  foreach ($engine in @('gtcrn','rnnoise','dpdfnet2','dfnet3','wiener','fast_tiny','fast_base')) {
    & $python scripts/compare_viread_denoisers.py --split $split --engine $engine --blend
    if ($LASTEXITCODE -ne 0) { throw "Incomplete evaluation" }
  }
}
& $python scripts/analyze_viread_denoisers.py --exploratory wiener fast_tiny fast_base --output .cache/reading-research/noise-check.json
& $python scripts/viread_noise/check_negatives.py --output .cache/reading-research/negatives-check.json
& $python scripts/viread_noise/compare_activity.py --output .cache/reading-research/vad-check.json
& $python scripts/viread_noise/compare_earshot.py --output .cache/reading-research/earshot-check.json
& $python scripts/viread_noise/replay_previews.py --output .cache/reading-research/replay-check.json
node frontend/scripts/benchmark-reading-capture.mjs .cache/reading-research/capture-check.json
~~~

Kiểm tra thêm [cách chạy DeepFilterNet3](../../../scripts/viread_noise/DEEPFILTER.md), [độ trễ và đối chiếu RNNoise trên web](../../../scripts/viread_noise/RNNOISE_WEB.md), [số đo so khớp đầu ra trình duyệt](noise-web.json) và [mã kiểm thử](../../../scripts/test_viread_noise.py). Không dùng thời gian khởi tạo máy ảo trên máy lập trình làm cam kết cho điện thoại của trường.

### Kiểm tra nhanh các phép đo đã lưu

Ngày 16/12/2026, bộ kiểm tra trên Windows x64 đã chạy thành công **74 ca riêng biệt**. Lệnh đầu chạy 73 ca và bỏ qua một ca cần SDK. Lệnh thứ hai chạy đủ 5 ca của GigaEdge, gồm 4 ca đã chạy và 1 ca bổ sung. Ca bổ sung kiểm tra độ dài, căn thời gian đầu ra trên ba đoạn phát triển cùng các bản cắt, khoảng im lặng và việc đặt lại trạng thái giữa hai lần xử lý. Đây là kiểm tra công cụ đo. Hai lệnh này không chạy lại toàn bộ bản phối, không mở micro và không đánh giá khả năng đọc của trẻ.

Sau khi chuẩn bị [PyArrow trong thư mục riêng](GIONG_VUNG_MIEN.md) và [SDK cùng ba đoạn phát triển](GIGAEDGE.md), chạy từ gốc kho trong một cửa sổ PowerShell riêng. Nếu thiếu PyArrow, hai ca kiểm tra dữ liệu vùng miền sẽ được bỏ qua.

~~~powershell
$python = '.cache/reading-research/.venv/Scripts/python.exe'
$env:PYTHONPATH = Join-Path (Get-Location) '.cache/reading-research/regions/vendor'
$env:OPENBLAS_NUM_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
& $python -B -m unittest discover -s scripts -p 'test_viread_*.py'
& $python -B scripts/test_viread_gigaedge.py --native
~~~

Khi xem kết quả dò giọng, cần đối chiếu cả [câu dài và nền](DOI_CHUNG_AM_THANH.md) với [tiếng nhỏ và âm phát từ loa](TIENG_NHO.md). Cùng quy tắc tích lũy 90 ms và xóa bộ đếm sau 320 ms liên tục dưới ngưỡng, Silero 0,5 chỉ kích hoạt 9/200 cửa sổ nền nhưng vẫn kích hoạt 16/16 lượt chỉ có người khác nói. Trong thử nghiệm riêng khi đã hết lượt nghe, ngưỡng này chỉ giúp chép đúng 5/27 lượt có tiếng đích so với 9/27 khi bỏ bước dò bổ sung. Máy còn chép trùng tiếng phát từ loa ở 4/12 lượt. Vì vậy ViRead chưa dùng quyết định của bộ dò để cộng điểm, báo lỗi hay mở lại micro.
