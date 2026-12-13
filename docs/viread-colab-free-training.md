# Chạy VietOCR V2 trên Colab Free

Mỗi lần chạy [notebook worker](../ai/vietocr_v2/viread_vietocr_v2_colab_worker.ipynb), Colab nhận tối đa một job đang chờ của Luồng 1 hoặc Luồng 2. Hãy kiểm tra đúng job trong **Admin → Huấn luyện OCR** trước khi chạy. Backend không tự mở phiên Colab Free.

## Kiểm tra trước khi xếp hàng

- Triển khai backend cùng phiên bản mã với nhánh `main` mà notebook sẽ tải. Áp dụng các migration ViRead tương ứng. Kiểm tra Admin đọc được dữ liệu và đã có model hoạt động, ban đầu là VietOCR Original.
- Kiểm tra kết nối database, Supabase Storage, dung lượng còn trống và Drive chủ trong Admin. Dùng **Kiểm tra kết nối** với Apps Script Bridge trên Render. Notebook sử dụng kho phục hồi qua backend ở cả hai luồng. Không cần mount Drive của tài khoản Colab.
- Dùng chế độ `VIREAD_COLAB_EXECUTION_MODE=manual`, giữ `VIREAD_LOCAL_TRAINING_ENABLED=false` trên Render. Cấu hình bí mật `VIREAD_TRAINING_WORKER_TOKEN` dài ít nhất 32 ký tự ở backend. Không đưa token vào mã, log hoặc ảnh chụp.
- Cấu hình Render trong repo tắt worker nặng. Hãy chủ động xếp job theo hướng dẫn từng luồng. Cron bảo trì hàng đợi không tự tạo lượt huấn luyện mới. Xử lý job còn chờ, bị chặn hoặc candidate đang chờ quyết định trước khi tạo job khác.

| Điều kiện | Luồng 1 | Luồng 2 |
| --- | --- | --- |
| Profile | `FLOW1_EXTERNAL_TRDG` | `FLOW2_ADMIN_VERIFIED` |
| Dữ liệu | 500–1.000 ảnh thật đã duyệt và 20.000–50.000 ảnh TRDG trong cùng phiên bản | Dòng chữ được Admin xác minh, đạt kiểm tra chất lượng và đã đồng bộ |
| Chia tập | Cả hai nguồn đều có train và validation. Ngưỡng số lượng tính cả holdout | Cần cả train và validation từ các nhóm độc lập |
| Locked Test | Có thể train khi chưa có, candidate sẽ chờ đánh giá | Bắt buộc trước khi train. Cần ít nhất 200 cặp thuộc 30 nhóm độc lập, chưa dùng |
| Mặc định của hàng đợi | 5.000 bước, batch 8, cấu hình đóng băng VGG 5 epoch | 5.000 bước, batch 16, cấu hình đóng băng VGG 3 epoch |

Việc phân chia dựa trên nhóm nguồn. Nhiều dòng cùng trang có thể chỉ tạo một nhóm. Holdout và Locked Test không tham gia tối ưu trọng số. Trainer giới hạn số bước đóng băng để luôn còn giai đoạn mở toàn bộ model.

Nếu ghi đè các giá trị mặc định trên backend, đặt `VIETOCR_TRAINING_STEPS` từ 2 trở lên, `VIETOCR_TRAINING_BATCH_SIZE` và `VIETOCR_TRAINING_FREEZE_EPOCHS` từ 1 trở lên. `VIETOCR_TRAINING_SEED` phải là số nguyên từ 0 đến 4.294.967.295. Để trống các biến này nếu muốn dùng mặc định. Giá trị sai sẽ chặn việc tạo job.

## Luồng 1 · Kiểm tra, đăng ký và xếp hàng

Tab Luồng 1 trong Admin dùng để nhập và quản lý model huấn luyện bên ngoài. Để chạy bằng hàng đợi, chuẩn bị dữ liệu theo [hướng dẫn DBNet và TRDG](../ai/vietocr_v2/README.md#flow-1). Từ thư mục gốc repo, dùng Python trong môi trường chuẩn bị dữ liệu riêng. Ví dụ PowerShell sau giả sử đã có ba tệp đầu vào.

```powershell
$inputs = @(
  '--external-manifest', 'work/flow1/flow1_external.jsonl',
  '--trdg-manifest', 'work/flow1/flow1_trdg.jsonl',
  '--trdg-provenance', 'work/flow1/flow1_trdg_provenance.json'
)
python -m ai.vietocr_v2.flow1_register @inputs --check-only
```

Lệnh trên chỉ đọc tệp cục bộ, không dùng token. Kiểm tra số mẫu từng nguồn, từng tập và xử lý các lỗi về nhãn, ảnh, mã băm hoặc nhóm trùng. Mỗi nhãn huấn luyện phải là văn bản có nội dung, tối đa 1.022 ký tự sau chuẩn hóa. Nếu nhãn dài hơn, hãy rà soát và tách lại ảnh theo dòng, giữ nguyên nhóm nguồn và xác minh lại từng nhãn.

Nếu có tệp Locked Test độc lập, thêm `--locked-test-manifest data/locked_test_source.json` khi kiểm tra và đăng ký. Trường `meets_minimum_size` chỉ cho biết số lượng, backend vẫn phải kiểm tra tính độc lập và tình trạng sử dụng.

Đặt biến môi trường `VIREAD_ADMIN_BEARER` bằng phiên đăng nhập Admin còn hiệu lực trong terminal riêng. Dùng địa chỉ backend gốc, bỏ hậu tố `/api/v1`. Lệnh đăng ký sau sẽ tải dữ liệu lên hệ thống đã chọn.

```powershell
$env:VIREAD_API_BASE = 'https://capstone1-ssd8.onrender.com'
python -m ai.vietocr_v2.flow1_register @inputs --upload-state "$env:TEMP\viread-flow1.sqlite"
```

Nếu mạng gián đoạn hoặc phiên Admin hết hạn, làm mới thông tin đăng nhập rồi chạy lại cùng lệnh và cùng tệp SQLite. Tệp lưu mã băm và tham chiếu đối tượng đã được máy chủ xác nhận. Backend kiểm tra lại từng ảnh. Nếu đối tượng trên server đã bị xóa, dùng tệp trạng thái mới. Không chia sẻ tệp trạng thái.

Lấy `dataset_version.id` của **FLOW2_EXTERNAL_TRDG** trong kết quả đăng ký. Đây là tên nguồn nội bộ của Luồng 1. Thay giá trị minh họa bằng UUID thật.

```powershell
python -m ai.vietocr_v2.flow1_register --queue-version '<dataset_version.id>'
```

Kết quả mong đợi là `scheduled=1`, `reason=JOB_ENQUEUED` và `status=WAITING_FOR_COLAB_WORKER` khi máy chủ tắt train cục bộ. Đăng ký riêng từng nguồn không tạo phiên bản kết hợp.

## Luồng 2 · Tạo đợt từ trang đã xác minh

1. Sửa nhãn và khung chữ, xác minh thủ công trong Admin. Chờ hàng đợi đồng bộ xử lý đúng bản `VERIFIED`. Kiểm tra mẫu lỗi, chờ xác minh hoặc bị loại nếu số mẫu chưa tăng.
2. Kiểm tra số mẫu train, validation và mục Locked Test. `READY` nghĩa là đã có bộ kiểm định phù hợp. `READY_TO_CREATE` nghĩa là có thể niêm phong bộ mới từ holdout đủ điều kiện khi xếp job. Mẫu sách riêng của gia đình không dùng làm Locked Test.
3. Chọn **Tạo đợt dữ liệu & Xếp hàng huấn luyện**. Kiểm tra thông báo và trạng thái job. Nếu thấy `LOCKED_TEST_REQUIRED_BEFORE_TRAINING`, bổ sung trang đủ điều kiện cho đến khi đạt cả hai ngưỡng. Không đưa cùng ảnh hoặc trang vào cả train và kiểm định.

## Chạy và kiểm tra kết quả

1. Mở [notebook trên main](https://github.com/trancuong3/capstone1/blob/main/ai/vietocr_v2/viread_vietocr_v2_colab_worker.ipynb) bằng Colab. Chọn **Runtime → Change runtime type → T4 GPU**. Mặc định worker yêu cầu CUDA, ít nhất 6 GiB VRAM trống, 4 GiB RAM khả dụng và 8 GiB đĩa trống. Bộ dữ liệu lớn có thể cần nhiều hơn.
2. Nhập `VIREAD_TRAINING_WORKER_TOKEN` trong Colab Secrets hoặc ô nhập ẩn. Token phải khớp backend. `VIREAD_API_BASE` mặc định là `https://capstone1-ssd8.onrender.com`. Notebook luôn đồng bộ `main` và bỏ qua `VIREAD_REPOSITORY_REF` khác.
3. Chọn **Runtime → Run all**. Notebook kiểm tra thư viện và tài nguyên, nhận một job, tải dữ liệu và model gốc, xác minh SHA-256, train rồi tải candidate lên. Nếu đã gắn Locked Test, worker tiếp tục đánh giá.
4. Trong Admin, đối chiếu job, run, số bước, SHA-256 của checkpoint và báo cáo. `CANDIDATE` có thể đang chờ đánh giá. `QUALITY_GATE_REJECTED` cho biết chưa đạt tiêu chí chất lượng. Chỉ sau khi đạt `V2_WIN` và được Admin phê duyệt, model mới có thể thay model đang hoạt động.

## Xử lý khi bị gián đoạn

- Nếu thiếu GPU, RAM hoặc đĩa, dùng runtime đủ tài nguyên. Colab Free không bảo đảm cấp GPU hoặc thời lượng phiên.
- Nếu báo không có job, kiểm tra lại đúng backend, trạng thái hàng đợi và job có đang do worker khác giữ hay không. Không tạo bản trùng. Khi phiên mất kết nối, chờ quyền xử lý job hết hạn rồi kiểm tra lại Admin.
- `WORKER_CODE_OR_DEPENDENCY_LOCK_MISMATCH` nghĩa là mã train hoặc tệp phiên bản thư viện khác với lúc xếp job. Kiểm tra phiên bản backend và `main`. Job cũ vẫn giữ mã băm cũ khi thử lại. Không sửa tay hash hoặc trạng thái trong DB.
- Trạng thái cục bộ được lưu vào `latest.pt` sau đánh giá ban đầu, mỗi 100 bước, khi validation và cuối lượt. Chỉ phục hồi khi cùng dữ liệu, cấu hình, profile và model cha. Giữ thư mục làm việc nếu phiên còn sống.
- Mặc định `VIREAD_REMOTE_RESUME_SYNC_INTERVAL_STEPS=0` tắt đồng bộ giữa lượt lên Drive. Nếu cần, đặt biến môi trường này trong runtime Colab trước khi chạy worker, ví dụ `500`. Giá trị dương có mức tối thiểu 500 bước. Đồng bộ tốn thời gian và dung lượng. Worker cố lưu khi gặp lỗi có thể xử lý. Nếu runtime bị thu hồi đột ngột, chỉ những checkpoint đã lưu và kiểm tra thành công mới có thể phục hồi.
- Khi có lỗi, dùng thao tác thử lại hoặc phục hồi do Admin cung cấp cho đúng job. Giữ nguyên checkpoint của run đã đăng ký. Không bỏ qua kiểm tra toàn vẹn hoặc hạ ngưỡng đánh giá.
