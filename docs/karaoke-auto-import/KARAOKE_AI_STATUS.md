# Trạng thái AI Karaoke

Đánh giá ngày 04/12/2026 trên checkout local. Cài đặt thực tế trong `backend/.env` không khai báo hai flag processing; default của `backend/app/core/karaoke_processing_config.py` là tắt. Lượt thử phần core đặt rõ cả hai flag bằng false. Database và Supabase cấu hình ứng dụng là non-loopback, trạng thái dịch vụ đích chưa được xác minh.

| Capability | Phân loại | File, dependencies, cấu hình và bằng chứng |
|---|---|---|
| Import MP3, ID3/ảnh/lời nhúng | Đã triển khai, có bằng chứng local | `karaoke_media_service.py`, Mutagen, Pillow. Parser chấp nhận hai MP3 thật, một bản có bìa. `test_karaoke_simple_import.py` có fixture USLT/SYLT. Đây là đọc metadata từ file. |
| Phân loại file từ tín hiệu | Đã triển khai, chưa nghiệm thu độ chính xác | `frontend/lib/karaoke/audio-type-classifier.ts`, Web Audio, màn nhập nhanh. Editor thủ công lưu chính lựa chọn của Admin, tách biệt với dự đoán. |
| Demucs, htdemucs, vocal/instrumental stems | Đã triển khai, đang tắt; chất lượng chưa nghiệm thu | `ai/karaoke_processing/media_engine.py`, `backend/app/providers/karaoke_stem_provider.py`; torch/torchaudio và Demucs trong venv riêng. Cache local có `955717e8-8726e21a.th`. Chưa chạy inference trên nhạc cung cấp. Beat do người dùng cung cấp là bản giảm giọng stereo. |
| Căn lời tiếng Việt bằng CTC | Đã triển khai, đang tắt; chưa đạt nghiệm thu | `ai/karaoke_processing/ctc_engine.py`, `backend/app/providers/karaoke_alignment_provider.py`, transformers/torch. Cache có config, vocabulary và weights của lyric-alignment. Cấu hình cần provider local_ctc, đường dẫn model/engine, pipeline version, quota và worker. Số mốc candidate trong STATUS là lịch sử nghiên cứu; chưa có ground truth cho bài thật này. |
| Nhận diện qua Groq Whisper hoặc transcription local | Có code; vận hành chưa xác minh | `karaoke_simple_import_service.py` và pipeline AI. Tùy chọn/credential của Groq riêng với flag worker. Không gửi bản thu cung cấp ra nhà cung cấp. |
| Job bền vững, worker, heartbeat, retry và recovery | Đã triển khai, worker chưa chạy với model thật | `backend/app/jobs/karaoke_processing_worker.py`, `karaoke_processing_repository.py`, `karaoke_import_recovery.py`. Migration processing và receipt; claim/lease/backoff, quota, fingerprint và revision trước khi áp dụng. Không dùng việc có file model để kết luận worker online. |
| Review kết quả, fingerprint, publish gate | Có bằng chứng nghiệp vụ qua fixture/DB cô lập | `karaoke_processing_review.py`, `karaoke_processing_service.py`, `karaoke_service.py`. Nội dung thay đổi làm mất xác nhận; worker cũ không được áp dụng vào revision đã sửa. Luồng mới còn yêu cầu duyệt riêng cho cặp nguồn. |
| Melody extraction và musical profile | Có code; chưa xác minh độ chính xác trên giọng trẻ | `karaoke_melody_extractor.py`, `karaoke_practice_repository.py`, migration melody profile. Ứng dụng hỗ trợ profile tồn tại và trường hợp thiếu. |
| Luyện tập, pitch/scoring/live recognition | Có code, có fixture; chưa nghiệm thu trên trẻ thật | `use-karaoke-scoring.ts`, `frontend/lib/karaoke/`, `karaoke_practice_service.py`. Player cơ bản dùng nhạc đã duyệt. Mẫu âm thanh/điểm trong suite chỉ kiểm tra thuật toán. |
| Mô hình/provider/training mới | Ngoài phạm vi | P0/P1 dùng lại các implementation đã có. |

## Điều kiện hoạt động thủ công

Thêm bài mặc định mở editor thủ công. Core xác thực role, lưu file, lời và revision trên DB/Storage. Endpoint nhập nhanh dùng thêm bảng receipt để retry an toàn. Lỗi 404/503 riêng của capabilities cho phép mở editor; lỗi auth và lỗi đọc dữ liệu thật vẫn hiển thị. Processing schema dùng chung với core cho reference/review, vì thế vẫn cần đúng phiên bản migration kể cả khi worker tắt.

Chưa có kết quả nghe duyệt hoặc benchmark tiếng Việt mới. Tài liệu pin weights và điều kiện nghiên cứu ở [README của engine](../../ai/karaoke_processing/README.md). Nguồn bằng chứng lịch sử, giới hạn benchmark và các bài có reference ở [STATUS](STATUS.md) và [ELLA calibration](ELLA-CALIBRATION-20261119.md).

## Kiểm tra lại ngày 05/12/2026

Trích giai điệu giữ nguồn cũ cho bài chưa phân loại. Bài hai nguồn chỉ dùng guide khi timeline dùng chung đã được duyệt. Thay audio hoặc lời làm mất dữ liệu phân tích của đúng bản nháp. Nếu nội dung đổi trong lúc DSP chạy, backend trả 409 trước khi lưu kết quả cũ. Các test dùng tín hiệu tổng hợp và PostgreSQL cục bộ. Hai smoke test model thật vẫn cần môi trường opt-in.
