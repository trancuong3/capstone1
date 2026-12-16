# Đối chiếu DeepFilterNet3 trên CPU Windows

[Bộ nối thử nghiệm](deepfilter.py) dùng [bản Rust 0.5.6 do tác giả phát hành](https://github.com/Rikorose/DeepFilterNet/releases/tag/v0.5.6) cho Windows x86-64. Chỉ định rõ [gói DeepFilterNet3 ONNX](https://github.com/Rikorose/DeepFilterNet/blob/978576aa8400552a4ce9730838c635aa30db5e61/models/DeepFilterNet3_onnx.tar.gz) để tránh phụ thuộc vào mô hình mặc định. Không yêu cầu PyTorch, CUDA hay dịch vụ xử lý âm thanh bên ngoài. Đây là công cụ đo riêng, chưa gắn vào ứng dụng.

## Chuẩn bị và chạy lại

Chạy từ thư mục gốc của ViRead. Nếu môi trường đo đã có NumPy, SciPy và SoundFile, chỉ cần ba lệnh cuối. Khi dựng máy đo mới, dùng môi trường riêng như ví dụ dưới đây. Phiên bản đã thử là Python 3.12.10.

~~~powershell
py -3.12 -m venv .cache/reading-research/deepfilter-env
$python = ".\.cache\reading-research\deepfilter-env\Scripts\python.exe"
& $python -m pip install numpy==1.26.4 scipy==1.17.1 soundfile==0.14.0
& $python -B scripts/viread_noise/deepfilter.py --prepare
& $python -B scripts/viread_noise/deepfilter.py --check
& $python -B scripts/viread_noise/deepfilter.py --check --smoke
~~~

Chỉ `--prepare` tải các tệp công khai của DeepFilterNet. Tệp có sẵn và đúng mã kiểm tra được dùng lại. Khi chạy đo, kiểm tra thiếu tệp hoặc sai mã sẽ dừng tại máy. Mặc định tài nguyên nằm trong `.cache/reading-research/deepfilter/`, có thể thay đổi qua `--cache`. Hai tệp chính được ghim như sau.

| Tệp | Byte | SHA-256 |
| --- | ---: | --- |
| deep-filter.exe | 26.912.256 | `75e11fa16445f560cb6b021521ddb89e89270d13b83089705d98776f58fd7915` |
| DeepFilterNet3_onnx.tar.gz | 7.983.136 | `c94d91f70911001c946e0fabb4aa9adc37045f45a03b56008cb0c8244cb63616` |

Các mã SHA-256 trên được tính từ tệp đã tải của tác giả. Đối chiếu thêm mã đối tượng Git của gói mô hình là `1c4f4ffe1015fbb4541433cf291234ca32338871`. Không coi mã tự tính là chữ ký của tác giả. Kho mã công bố [lựa chọn MIT hoặc Apache 2.0](https://github.com/Rikorose/DeepFilterNet/blob/v0.5.6/LICENSE). [Bài báo của nhóm tác giả](https://www.isca-archive.org/interspeech_2023/schroter23b_interspeech.html) mô tả cả khung phần mềm và trọng số đã công bố theo giấy phép nguồn mở. Gói đo giữ ba tệp thông báo giấy phép của kho. Trước khi phân phối lại bản nhị phân hay mô hình, cần rà soát cả điều kiện và thông báo của từng thành phần đi kèm.

## Dùng trong phép so sánh

~~~python
from pathlib import Path
from scripts.viread_noise.deepfilter import DeepFilter

engine = DeepFilter(Path(".cache/reading-research"))
filtered = engine(samples)  # NumPy float32, một kênh, 16.000 mẫu/giây
~~~

Mặc định bộ lọc không giới hạn mức giảm, tương ứng tham số 100 dB của tác giả, tắt bước lọc bổ sung. Có thể đối chiếu riêng `attenuation_db=12`. Tránh gộp các cấu hình thành một kết quả. Khi mức giảm bằng 0, bộ nối trả một bản sao tín hiệu gốc.

1. Đổi 16 kHz lên 48 kHz bằng `resample_poly`, thêm vừa đủ để hoàn tất khung 480 mẫu. Mọi lượt gọi bắt đầu với trạng thái mới. [Mã CLI](https://github.com/Rikorose/DeepFilterNet/blob/v0.5.6/libDF/src/bin/enhance_wav.rs) dùng chung bộ nhớ mô hình cho nhiều tệp liên tiếp trong cùng tiến trình. Bản đo mở từng tiến trình để tránh trộn trạng thái giữa người đọc.
2. [Mã xử lý tín hiệu](https://github.com/Rikorose/DeepFilterNet/blob/v0.5.6/libDF/src/tract.rs) trả số 0 mà không cập nhật trạng thái với khung có trung bình bình phương nhỏ hơn `1e-7`. Bộ nối tạm bỏ các khung ấy khi bù trễ, rồi đặt số 0 trở lại đúng vị trí. Tiếng rất nhỏ có thể bị mất theo ngưỡng của mô hình. Đây là điểm cần kiểm tra riêng với giọng trẻ.
3. Độ trễ theo cấu hình gốc là `960 − 480 + 2 × 480 = 1.440` mẫu ở 48 kHz, tương đương 30 ms. Cờ `--compensate-delay` bỏ phần đầu trễ nhưng không tự đẩy hết đuôi tín hiệu. Đệm toàn số 0 cũng khiến mô hình ngừng cập nhật. Bộ nối nối thêm đúng ba khung luân phiên `±0,0004` ở 24 kHz vào sau tín hiệu để bộ lọc chạy hết. Phần đệm nằm ngoài băng thông đầu vào và không kéo dài kết quả. Đây là lựa chọn riêng của bộ nối, có thể ảnh hưởng cách mô hình xử lý ba khung cuối.
4. CLI đọc WAV float32 và [ghi WAV PCM 16 bit](https://github.com/Rikorose/DeepFilterNet/blob/v0.5.6/libDF/src/wav_utils.rs). Bộ nối đổi về float32, lấy mẫu lại ở 16 kHz và cắt đúng số mẫu đầu vào. Lượng tử hóa, khả năng cắt đỉnh và hai lần đổi tần số lấy mẫu là các khác biệt cần ghi rõ nếu đối chiếu với bộ lọc khác chạy trực tiếp trên float32. Các WAV tạm nằm trong thư mục riêng của mỗi lần chạy và được xóa khi thoát bình thường hoặc có ngoại lệ. Sự cố tắt máy đột ngột có thể để lại tệp tạm. Chỉ dùng mẫu thử được phép.

## Điều đã kiểm tra

Thử ba tệp giọng tổng hợp có sẵn của ViRead. Cả ba có đỉnh tương quan ở độ lệch 0 mẫu và đúng độ dài đầu vào. Chạy lại tệp A sau hai tệp B và C cho kết quả trùng từng mẫu. Phép thử cắt giữa một âm trên tệp đầu, dùng 30 ms cuối, cho tương quan khoảng 0,355 khi chỉ đệm số 0 và 0,999 sau khi xử lý phần đuôi. Thử thêm hai lần lặp ngăn cách bởi một giây im lặng, hai cấu hình giảm 100 và 12 dB, cùng các độ dài sát biên khung. Đây là kiểm tra tính toàn vẹn tín hiệu. Không chuyển các hệ số tương quan thành điểm nhận dạng giọng nói.

Đo thời gian toàn bộ lệnh gọi cần tính cả khởi động, tải mô hình, đọc ghi tệp, bù trễ và đổi tần số. **30 ms là độ trễ thuật toán cần bù**, không phải thời gian chờ sau khi bé nói. Nếu đánh giá xử lý trực tiếp trong lớp, cần đo thêm một triển khai nạp mô hình một lần, chạy trong bộ nhớ và khởi tạo lại đầy đủ trạng thái mỗi lượt. So số lỗi chép lời và số tiếng đúng bị báo sai trên dữ liệu được phép trước khi quyết định tích hợp.
