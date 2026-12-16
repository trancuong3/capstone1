# RNNoise trên trình duyệt và Windows

**Kết luận ngày 16/12/2026.** Bản WebAssembly của Shiguredo đáng dùng để thử chéo với DLL của ViRead. Trên hai đoạn giọng tổng hợp và một biến thể có tiếng quạt mô phỏng, hai bản cho tín hiệu gần nhau và khớp thời điểm sau khi bù trễ. Chưa thể suy ra máy chép lời trẻ chính xác hơn. Chưa đưa bộ lọc này vào ứng dụng.

## Chọn bản nào

- [Mã dựng Shiguredo 2025.1.5](https://github.com/shiguredo/rnnoise-wasm/blob/318dfdecdc2ddf3b33fe01a89ed8273ba0374ddc/build-rnnoise.sh) ghim [Xiph RNNoise 70f1d256](https://github.com/xiph/rnnoise/tree/70f1d256acd4b34a572f999a05c87bf00b67730d), dùng Emscripten 4.0.8 và nhúng WebAssembly cùng trọng số vào một mô-đun. [Mã phiên bản mô hình Xiph](https://github.com/xiph/rnnoise/blob/70f1d256acd4b34a572f999a05c87bf00b67730d/model_version) bắt đầu bằng `0a8755f8`.
- [Kho pyrnnoise tại thời điểm phát hành](https://github.com/pengzhendong/pyrnnoise/tree/5cf16fc3e43e7d6c8abac32e7d70b4fdacb1b0a9) trỏ tới cùng mã Xiph. [Quy trình phát hành](https://github.com/pengzhendong/pyrnnoise/blob/5cf16fc3e43e7d6c8abac32e7d70b4fdacb1b0a9/.github/workflows/release.yml) ghi phiên bản do người phát hành nhập. [CMake](https://github.com/pengzhendong/pyrnnoise/blob/5cf16fc3e43e7d6c8abac32e7d70b4fdacb1b0a9/CMakeLists.txt) lấy mô hình qua kho trung gian. Đây là đối chiếu mã nguồn. Tệp dùng đo là DLL được kiểm tra riêng từ [gói Windows 0.4.6 trên PyPI](https://pypi.org/project/pyrnnoise/0.4.6/).
- [Jitsi](https://github.com/jitsi/rnnoise-wasm) phân biệt bản bất đồng bộ dùng RNNoise 0.1 với bản đồng bộ dùng 0.2. [Sapphi-red 0.4.2](https://github.com/sapphi-red/web-noise-suppressor/blob/v0.4.2/package.json) tham chiếu nhánh Shiguredo 2022.2.0. Chọn Shiguredo 2025.1.5 vì có thể đối chiếu trực tiếp mã Xiph. Chưa xếp hạng chất lượng âm thanh giữa các gói này.

## Chạy lại ở thư mục gốc

~~~powershell
node scripts/viread_noise/rnnoise-web.mjs --prepare
node scripts/viread_noise/rnnoise-web.mjs --check
$env:OPENBLAS_NUM_THREADS = "1"
$env:OMP_NUM_THREADS = "1"
& .\.cache\reading-research\.venv\Scripts\python.exe -B scripts/viread_noise/check_rnnoise_web.py
~~~

Bước đầu tải [gói npm đã ghim](https://registry.npmjs.org/@shiguredo/rnnoise-wasm/-/rnnoise-wasm-2025.1.5.tgz) và [thông báo BSD 3 điều khoản của Xiph](https://github.com/xiph/rnnoise/blob/70f1d256acd4b34a572f999a05c87bf00b67730d/COPYING), giữ cả [giấy phép Apache 2.0 của Shiguredo](https://github.com/shiguredo/rnnoise-wasm/blob/318dfdecdc2ddf3b33fe01a89ed8273ba0374ddc/LICENSE). Tài nguyên nằm trong `.cache/reading-research/noise/rnnoise-web/`. Các bước sau chạy tại máy, cần môi trường đo và DLL mà [bộ so sánh hiện có](engines.py) đã chuẩn bị, cùng Playwright và Chromium của frontend. Không dùng micro hoặc tài khoản.

| Thành phần | Kích thước | SHA-256 |
| --- | ---: | --- |
| Tệp nén npm | 3.182.251 byte | `8e0690aee3f83fd80f45fbe69a5a243808f7a5bd42e0e28501f34dbe14700bb1` |
| Mô-đun JavaScript chứa WASM | 4.827.304 byte | `e6958293a0118bf9860cb2753332f7562531cc987c914552c426cd7d7180a63e` |
| WASM bên trong mô-đun | 3.600.944 byte | `b3b67c9eae8f0791aad468c708659e0850bb37b0fb9c8a8666f2d7b0b6869bc4` |
| DLL trong pyrnnoise 0.4.6 | 14.825.472 byte | `2ed431c1e2924d7f8c0e2b785d8f3a55a84b9cdda649b0e7a82392636244ec1d` |

## Kết quả trên máy thử

[Bài đo](check_rnnoise_web.py) chạy trên Windows x86-64, Node 24.19.0 và Chromium 153.0.8010.12. Hai lượt dùng lại ba đoạn, mỗi đoạn 96.039 mẫu ở 48 kHz, khoảng 2 giây. Đo thêm đoạn rỗng và lặp đoạn đầu sau khi đổi giọng để kiểm tra việc xóa trạng thái. Lượt xác nhận có xung băng rộng riêng để đo độ trễ. Không cộng các đoạn lặp vào cỡ mẫu.

| Phép đo | Khoảng quan sát trên ba đoạn trong hai lượt |
| --- | ---: |
| Tương quan tín hiệu Chromium với DLL đã bù trễ | 0,999968–0,999980 |
| Sai khác tuyệt đối lớn nhất giữa Node và Chromium | 0 |
| Thời gian thực thi trong Web Worker cho một đoạn | 444,1–569,6 ms |
| Phân vị 95 mỗi đoạn cho khung 480 mẫu trong Web Worker | 3,1–3,7 ms |
| Khung vượt 10 ms trong Web Worker | 0/1.218, tối đa 7,6 ms |
| Thời gian CPU trong tiến trình Node cho một đoạn | 390–626 ms |
| Thời gian CPU trong tiến trình Python gọi DLL cho một đoạn | 390,6–500 ms |

Thời gian Web Worker là thời gian trôi qua bên trong tiến trình xử lý, gồm tạo và hủy trạng thái. Chưa tính mở trình duyệt, nạp mô-đun, chuyển dữ liệu giữa tiến trình, đổi tần số và chép lời. Phép đo từng khung tính thời gian chuẩn bị và xử lý, không gồm chép ngược sang mảng kết quả. Không dùng số CPU của Node để mô tả CPU của Chromium. Tải máy khi đo có thể thay đổi.

## Giao thức và hướng thử

[Bộ nối](rnnoise-web.mjs) nhận liên tiếp từng đoạn qua stdin. Mỗi đoạn có 4 byte số nguyên không dấu little-endian ghi số **byte**, theo sau là float32 little-endian một kênh đã chuẩn hóa ở 48 kHz. Tối đa 120 giây mỗi đoạn. stdout trả đúng cấu trúc và độ dài đó. `--stats` ghi số đo ra stderr. Mặc định Node khai báo tạm đối tượng `window` trong khi nạp gói dành cho web. Với `--chromium`, [trình duyệt thử](rnnoise-web-chromium.mjs) nạp gói nguyên bản trong Web Worker khi ngoại tuyến.

[Phần xử lý chung](rnnoise-web-core.mjs) đổi về thang PCM 16 bit, chạy khung 480 mẫu và đưa thêm hai khung để trả hết âm cuối. [Lõi Xiph](https://github.com/xiph/rnnoise/blob/70f1d256acd4b34a572f999a05c87bf00b67730d/src/denoise.c#L430-L475) dùng phổ của khung trước khi tổng hợp lại. Xung thử cho đỉnh trễ 960 mẫu trên DLL thô và 0 mẫu trên cả hai bản web sau khi bù, tương ứng mức cắt 20 ms.

Nếu đánh giá nhận dạng cho thấy có lợi, thử nạp sẵn trong Worker khi người dùng chọn luyện giọng. Kiểm tra [tần số thực tế](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/sampleRate) và dùng bộ đệm theo độ dài khối nhận được. [Một khối AudioWorklet thường có 128 mẫu](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorkletProcessor/process), khoảng 2,67 ms ở 48 kHz, ngắn hơn phân vị 95 đã đo cho một lần lọc. Nên chuyển khung sang Worker riêng, giữ trạng thái xuyên suốt một lượt đọc, chỉ bù trễ một lần và bỏ qua nhánh lọc khi hàng chờ tăng. Bản hiện tại đo theo đoạn hoàn chỉnh. Cần đo độ trễ khi chạy đồng thời với nhận dạng, thay đổi số tiếng chấm oan và mức tiêu thụ pin trên điện thoại trước khi bật thực tế.
