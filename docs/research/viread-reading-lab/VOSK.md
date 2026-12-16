# Vosk nhỏ tiếng Việt có phù hợp để hỗ trợ bé đọc thành tiếng?

**Chưa nên dùng Vosk nhỏ 0.4 để nhận xét một tiếng bé vừa đọc.** Trong phép thử hẹp với “thức” và “thực”, bộ nhận dạng trả chữ cả 16 lượt nhưng không có lượt nào khớp trọn tiếng cần đọc. Nếu ứng dụng coi mọi bản chép khác đáp án là lỗi của bé, bé có thể phải lặp lại dù đã đọc đúng. Khi chưa chắc, ViRead nên giữ nguyên vị trí, cho nghe mẫu, thử lại hoặc đọc tiếp. Không trừ điểm dựa trên một lần chép.

Đây là phép thử thăm dò bổ sung ngày 16/12/2026. Không dùng micro, không lấy mẫu từ tài khoản người học và không thay bộ nhận dạng trong ứng dụng. Có thể xem [số liệu Vosk](vosk-option.json), [mốc Zipformer](noise-comparison.json), [mã chạy thử](../../../scripts/benchmark_viread_vosk.py) và [phép đối chứng của ViRead](DOI_CHUNG_AM_THANH.md).

## Khi bé chỉ đọc một tiếng

| Đầu vào và phép đếm | Zipformer hiện tại | Vosk nhỏ 0.4 |
| --- | ---: | ---: |
| “thức” hoặc “thực” khớp toàn bộ | 16/16 | 0/16 |
| Tổng số tiếng máy trả ra trong 16 lượt trên | 16 | 22 |
| Đoạn có chữ khi chỉ đưa âm nền vào bộ chép | 17/20 | 20/20 |
| Tổng số tiếng chép được từ 20 đoạn nền | 18 | 40 |
| Lỗi thêm, bỏ hoặc thay trên 16 mẫu giọng giáo viên | 7/272 | 191/272 |
| Trong đó, số lỗi thay chỉ khác dấu thanh | 3 | 28 |

Có hai tệp tiếng lẻ, mỗi tệp được phát ở hai mức âm lượng. Mỗi mức có một lượt không thêm nền và ba lượt trộn với tiếng ở quán ăn, ven sông và trong bếp ở 0 dB. Hai bản thu lặp lại nhiều lần không đủ đại diện cho trẻ em hay hệ thống thanh điệu tiếng Việt.

Mỗi đoạn nền dài hai giây. Có thể có giọng người khác trong bản ghi. Cả hai bộ đều bị yêu cầu chép đến cuối, bỏ qua bước kiểm tra có người đang đọc hay không. Vì vậy 20/20 chỉ là số lần máy trả chữ. Để đo số lần bé bị nhắc oan phải kiểm tra thêm bước phát hiện lời nói, căn vị trí trong bài và quyết định phản hồi. Các [mẫu đối chứng](../../../scripts/viread_noise/check_negatives.py) được dùng lại nguyên vẹn.

Mười sáu mẫu giáo viên là giọng tổng hợp đọc hai câu gần như giống nhau. Các số đếm này đến từ cùng đường xử lý cuối câu. Phép đo [giọng giáo viên trước đây](speech-benchmark.json) dùng cấu hình giải mã khác nên không lấy số của phép đo đó làm mốc.

## Kết quả trên 60 câu và 360 bản phối

Vosk có **5.650 lỗi trên 8.112 lượt tiếng (69,65%)**, so với **450 lỗi (5,55%)** ở Zipformer. Chênh lệch là +64,1026 điểm phần trăm. Khoảng tin cậy 95% ghép cặp theo câu từ +60,1682 đến +67,8504 điểm phần trăm. Vosk có nhiều lỗi hơn trong 356 bản phối và hòa trong 4 bản. Khi gộp sáu điều kiện theo từng câu, cả 60 câu đều có tổng lỗi cao hơn.

| Điều kiện | Lượt tiếng chuẩn | Lỗi Zipformer | Lỗi Vosk |
| --- | ---: | ---: | ---: |
| Không thêm nền | 1.352 | 59 | 614 |
| Có nền, 10 dB | 3.372 | 153 | 2.124 |
| Có nền, 0 dB | 3.388 | 238 | 2.912 |
| **Tổng** | **8.112** | **450** | **5.650** |

Ngay cả khi không thêm nền, Vosk có 614 lỗi trên 1.352 tiếng (45,41%). Vì vậy, chỉ tăng cường lọc ồn khó giải quyết được vấn đề trong cấu hình đã thử.

| Loại lỗi trên toàn bộ 360 bản | Zipformer | Vosk |
| --- | ---: | ---: |
| Thay tiếng | 299 | 3.626 |
| Bỏ tiếng | 121 | 1.871 |
| Thêm tiếng | 30 | 153 |
| Trong các lần thay, chỉ khác dấu thanh | 24 | 90 |

Số lần mất tiếng đặc biệt quan trọng với bài đọc ngắt quãng. Nếu máy bỏ sót một tiếng, ViRead cần giữ mốc đọc gần nhất đã xác nhận và cho trẻ chủ động đi tiếp. Không coi khoảng trống trong bản chép là bằng chứng trẻ đã bỏ từ. Kết quả trên là lý do để dừng phương án thay trực tiếp bằng Vosk ở cấu hình này. Việc chọn một bộ nhận dạng để phát hành còn phụ thuộc vào [quyền sử dụng](QUYEN_SU_DUNG_MO_HINH.md) và phép thử với người đọc mục tiêu.

## Vì sao chênh lệch lớn?

Chưa xác định được nguyên nhân đầy đủ. Sau khi có kết quả, nhóm kiểm tra thêm ba khả năng theo [hướng dẫn của Alpha Cephei](https://alphacephei.com/vosk/accuracy). Phép kiểm tra bổ sung chạy riêng bằng `--audit-input`, chỉ in số đếm ra màn hình và không tham gia tính khoảng tin cậy.

| Khả năng cần kiểm tra | Điều quan sát được |
| --- | --- |
| Đổi sai dữ liệu âm thanh | Trong 412 đoạn, phần xử lý của ViRead không trả đoạn rỗng. Không có mẫu nào trong 53.009.604 mẫu bị cắt biên khi đổi sang PCM 16 bit. Trên 20 đoạn đối chứng trước và sau xử lý, cả 2.537.024 mẫu khớp cách đổi độc lập từng giá trị. |
| Phần xử lý của ViRead làm mất tín hiệu | Khi đưa thẳng âm gốc 16 kHz vào Vosk, bốn lượt tiếng lẻ không thêm nền vẫn đúng 0/4. Với 16 mẫu giáo viên, Vosk mắc 197/272 lỗi khi bỏ qua phần xử lý, so với 191/272 khi dùng phần xử lý. Chưa thử bỏ phần xử lý trên cả 360 bản phối. |
| Thiếu tiếng trong bảng từ | Sau khi giải mã xong, dùng [hàm tra từ của Vosk](https://github.com/alphacep/vosk-api/blob/master/src/vosk_api.h) để kiểm tra. Có đủ “thức”, “thực” và cả 18 tiếng khác nhau trong hai câu giáo viên. Trên 60 câu FLEURS, 16 trong 607 dạng tiếng không có mục khớp, chiếm 16/1.352 lượt tiếng. Tra được một tiếng không bảo đảm máy nhận ra tiếng ấy trong câu. |

Ba phép kiểm tra này chưa loại trừ khác biệt giữa dữ liệu huấn luyện và giọng đọc, cách giải mã hoặc thư viện chạy mô hình. Không dùng việc ép máy chọn từ trong đề để làm đẹp kết quả. Với bài luyện đọc, cách đó còn có thể che mất tiếng bé thực sự đọc khác đi.

## Cách so sánh các câu dài

Lấy 60 câu khác nhau từ phần kiểm tra của [Google FLEURS, tiếng Việt](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/vi_vn). Mỗi câu có một bản không thêm nền và năm bản trộn [DEMAND của Thiemann, Ito và Vincent](https://zenodo.org/records/1227121). Cả sáu bản đều dùng cùng bản thu lời nói. Có 1.352 tiếng tham chiếu, tương ứng 8.112 lượt tiếng sau khi lặp theo điều kiện.

- [Quy tắc chọn câu](../../../scripts/viread_noise/corpus.py) giữ một bản thu cho mỗi câu, dài từ 2 đến 10,5 giây, không có chữ số. [Cách trộn](../../../scripts/compare_viread_denoisers.py) dùng cùng vị trí nền và cùng tỉ lệ tín hiệu trên nhiễu như phép đo gốc, luân phiên 0 hoặc 10 dB. Ở 0 dB, mức hiệu dụng của tiếng nói và nền bằng nhau trên toàn đoạn.
- Cả hai bộ nhận tín hiệu đơn kênh 16 kHz qua [phần xử lý trong ViRead](../../../frontend/public/workers/sherpa-stt-worker.js) ở lượt cuối câu, gồm cả phần đệm. [Cầu nối](../../../scripts/viread_noise/worker-audio.mjs) lấy tín hiệu ngay trước bước nhận dạng. Không truyền đề bài, danh sách từ hay thời lượng nói giả định vào máy chép.
- Zipformer dùng Sherpa ONNX 2.0.2, tìm kiếm chùm với bốn đường ứng viên và một luồng. Dùng lại 360 bản ghi số đếm đã kiểm tra cấu hình, mã băm phần xử lý, mã câu, độ dài và mức trộn. Chạy lại 52 mẫu đối chứng, trong đó số đếm của 36 lượt tiếng lẻ và âm nền được đối chiếu với [báo cáo gốc](speech-negatives.json).
- [Vosk 0.3.45](https://pypi.org/project/vosk/0.3.45/) nhận PCM có dấu 16 bit, thứ tự byte nhỏ trước. Mỗi đoạn có một bộ giải mã mới. Gửi từng khối tối đa 4.000 mẫu như [ví dụ của tác giả](https://github.com/alphacep/vosk-api/blob/master/python/example/test_simple.py). Ghép toàn bộ đoạn đã kết thúc và phần còn lại khi đóng luồng, bỏ bản đoán tạm thời.
- [Chuẩn hóa](../../../scripts/benchmark_viread_speech.py) về Unicode NFC, chữ thường, tách theo cụm ký tự `\w+` và giữ dấu. Tỉ lệ lỗi bằng số lần thêm, bỏ, thay chia cho số tiếng chuẩn. Một từ tiếng Việt có thể gồm nhiều tiếng. Lỗi chỉ khác thanh là một phần của số lần thay. Số lỗi có thể lớn hơn số tiếng chuẩn khi máy chèn thêm tiếng.
- [Cách tính khoảng tin cậy](../../../scripts/analyze_viread_denoisers.py) lấy mẫu lại 10.000 lần trên 60 cụm câu, giữ sáu bản phối của cùng một câu đi cùng nhau và ghép cặp hai bộ nhận dạng. Mỗi lần chia tổng chênh lệch số lỗi cho tổng số lượt tiếng chuẩn. Dùng hai phân vị 2,5% và 97,5%, hạt giống `20261216`. Khoảng này mô tả biến thiên giữa câu trên bộ thử, chưa xét cụm người đọc hay trường học.

## Gói mô hình và phạm vi áp dụng

[Alpha Cephei](https://alphacephei.com/vosk/models) ghi Apache 2.0 cho `vosk-model-small-vn-0.4` và công bố kết quả trên VIVOS. Tập kiểm tra và cách chuẩn hóa khác nhau nên không dùng số VIVOS để đối chiếu trực tiếp. [Danh mục tải về](https://alphacephei.com/vosk/models/model-list.json) ghi 33.656.337 byte, MD5 `b31b474a1ef75488c5fa575f8e2a1269`. Tệp đã tải khớp cả hai thông tin. Mã SHA-256 ViRead tính và ghim là `efe5c8494212110471a79befc48c79da679e5b1fc52a4ffb500222ff86d622e5`.

Gói nén có 14 tệp dữ liệu với tổng dung lượng sau giải nén là 53.290.365 byte. Dung lượng tệp không cho biết bộ nhớ khi chạy. Bài thử dùng thư viện máy tính Windows, giới hạn một lõi và hạ ưu tiên. Chưa đo tốc độ trên điện thoại hoặc trong trình duyệt. Nếu thử một bộ nhận dạng khác, cần đo riêng thời gian tải lần đầu, thời gian sau khi đã lưu máy, thời gian từ lúc bé dừng đọc đến phản hồi và mức bộ nhớ cao nhất trên cùng thiết bị.

Chưa xác minh được Vosk đã dùng dữ liệu nào để huấn luyện. Tác giả Zipformer hiện tại liệt kê FLEURS nhưng chưa rõ phần nào. Chưa thể loại trừ trùng dữ liệu. Xem [hồ sơ nguồn và quyền sử dụng](QUYEN_SU_DUNG_MO_HINH.md) trước khi quyết định triển khai. Kết quả này không cho phép xếp hạng độ chính xác với trẻ khó đọc.

## Tái lập trên Windows

Dùng PowerShell từ gốc dự án, có Node.js và `uv`. Thư mục làm việc riêng nằm trong `.cache`. Bỏ qua bước tạo môi trường nếu đã có đủ thư viện.

```powershell
$dir = '.cache/reading-research/noise/vosk-vn'
$python = "$dir/venv/Scripts/python.exe"
uv venv --python 3.12 "$dir/venv"
uv pip install --python $python vosk==0.3.45 numpy==1.26.4 scipy==1.17.1 sherpa-onnx==2.0.2 soundfile==0.14.0 rapidfuzz==3.14.7
```

**Chỉ kiểm tra số liệu.** Lệnh dưới đây đối chiếu số đếm theo môi trường, số mẫu đối chứng và tính lại khoảng tin cậy từ 60 cặp số trong báo cáo. Không cần tải mô hình hay dữ liệu giọng nói. Lệnh này không thay thế việc chép lại từng đoạn.

```powershell
& $python -B scripts/benchmark_viread_vosk.py --check-report docs/research/viread-reading-lab/vosk-option.json
```

**Chạy lại toàn bộ.** Lần đầu tải bộ mẫu, bốn tệp Zipformer và gói Vosk. Không tải các bộ lọc ồn. Có thể bỏ qua bước chuẩn bị này nếu đã có đủ tệp đã xác minh.

```powershell
& $python -B scripts/viread_noise/corpus.py --prepare
& $python -B -c "import sys; sys.path.insert(0,'scripts'); from benchmark_viread_speech import DIGESTS, ROOT, model_file; [model_file(n, ROOT/'.cache/reading-research', True) for n in DIGESTS if n != 'dpdfnet2.onnx']"
& $python -B scripts/benchmark_viread_vosk.py --prepare
```

Các bước sau chạy ngoại tuyến. Nếu có sẵn `.cache/reading-research/noise/fleurs-v1/test-base.jsonl` đúng cấu hình, có thể bỏ qua lệnh đầu. Nếu mã băm phần xử lý thay đổi, cần tái lập đồng thời mốc đối chứng và kế hoạch đo. Không bỏ kiểm tra mã băm.

```powershell
& $python -B scripts/compare_viread_denoisers.py --engine base --split test
& $python -B scripts/benchmark_viread_vosk.py --output "$dir/result.json"
& $python -B scripts/benchmark_viread_vosk.py --audit-input
```

Trọng số ở trong bộ nhớ đệm, chỉ giải nén vào thư mục tạm theo danh sách cố định, giới hạn từng tệp và kiểm tra mã băm trước khi nạp. Chỉ chia sẻ báo cáo số đếm. Không đưa bản thu, bản phối hay câu chép vào báo cáo.
