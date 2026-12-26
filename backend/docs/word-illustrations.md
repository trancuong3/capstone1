# Tranh minh họa từ khó trong bài đọc

Trong **Giải trí → Ôn từ nhanh**, bé có thể nghe từ và chọn đáp án ngay. Tranh có sẵn từ kho minh họa được ưu tiên ở cả giao diện và máy chủ. Khi thiếu tranh, giao diện chỉ yêu cầu ảnh cho câu hỏi đang mở. Tranh đến muộn không được đổi câu hỏi, hiện đáp án hoặc tự ghi nhận rằng bé đã đọc đúng.

Sau khi lưu một phiên đọc trực tuyến, máy chủ chuẩn bị trước tối đa một tranh còn thiếu. Chỉ xét trang đã hoàn thành của chính hồ sơ đó trong phiên vừa kết thúc, tối đa 10 phút trước. Không tạo từ bản ghi chưa chốt, đề xuất trên URL hoặc bản chép lời của bé. Nếu phiên có hơn 50 báo cáo, bỏ bước chuẩn bị và chỉ xử lý khi cần. Chuẩn bị và mở trò chơi sử dụng chung bản ghi để tránh vẽ trùng.

Khi bé kể chuyện trong **Nhớ tranh** hoặc **Kể chuyện qua tranh**, một hình gợi ý có thể thay ngôi sao cạnh từ còn thiếu đầu tiên trong nhóm từ luyện đọc. Không thêm nút mới, không gửi bài kể của bé đi vẽ và không can thiệp vào tranh quan sát hay các câu chấm trí nhớ.

## Hợp đồng ứng dụng

Gửi `POST /games/word-illustrations` với phiên đăng nhập phụ huynh. Body chỉ gồm `child_id` (UUID) và `word` (1–6 tiếng, tối đa 80 ký tự). Máy chủ chuẩn hóa Unicode NFC và từ chối trường lạ. Không nhận câu nguồn, hướng dẫn cho AI, tên tệp hoặc đường dẫn kho từ trình duyệt.

| Trạng thái | Cách xử lý |
| --- | --- |
| `pending` | Đã có tác vụ. Hẹn kiểm tra sau ít nhất 5 giây. |
| `ready` | Trả trực tiếp WebP đã duyệt dạng `data:image/webp;base64,…`, tối đa 96 KiB sau giải mã. |
| `unavailable` | Tiếp tục với chữ và giọng đọc. Không đưa tranh đoán hoặc ảnh đang chờ duyệt cho bé. |

Phản hồi có `Cache-Control: private, no-store`. Giao diện tăng dần khoảng cách giữa các lần kiểm tra, tối đa 14 yêu cầu mỗi lượt, tạm dừng lúc ẩn trang và bỏ ảnh cũ khi chuyển câu hay đổi bé. Yêu cầu này không làm mất bộ đệm sách, danh sách từ và tiến độ. Không bật camera hay micrô để lấy tranh.

## Bằng chứng và kiểm duyệt

1. Đối chiếu phụ huynh đang hoạt động, quyền sở hữu hồ sơ, sự kiện đọc hoặc báo cáo lần đọc đầu của đúng phiên, trang và phiên bản trong 90 ngày. Kiểm tra tối đa 250 báo cáo phù hợp. Vị trí mơ hồ, lần đọc lại đã thành công hoặc nguồn đã thay đổi đều không đủ điều kiện.
2. Áp dụng điều kiện đọc của sách chung hoặc sách riêng và các bằng chứng kiểm duyệt trang hiện hành. Kiểm tra lại ảnh gốc, văn bản, tiêu đề, tác giả và thứ tự các từ. Trích cả câu hoàn chỉnh chứa đúng vị trí đọc vấp. Từ chối các câu có dấu hiệu chứa thông tin liên hệ hoặc lệnh điều khiển.
3. Mô hình ngôn ngữ nhận câu dưới dạng dữ liệu và dấu đánh vị trí chính xác. Danh sách cụm tiếng Việt hợp lệ được tạo từ chính câu ấy. Hai lần xuất hiện của “đá” trong “Bé đá hòn đá ra sân.” có vị trí và các tiếng liền kề khác nhau. Bộ vẽ chỉ nhận mô tả tiếng Anh ngắn đã qua kiểm tra định dạng. Bộ đối chiếu nghĩa xét câu gốc độc lập, không nhận mô tả của bộ vẽ.
4. Dùng bộ định tuyến AI và bộ xếp lịch sẵn có. Yêu cầu tranh 384 × 384, không lưu ảnh thô vào bộ đệm của trình vẽ. Chuyển ảnh tĩnh sang WebP tối đa 512 × 512, bỏ siêu dữ liệu. Kiểm duyệt trên đúng tệp sẽ lưu. Kiểm tra an toàn thị giác, mã quét, chữ qua hai bộ đọc và đối chiếu nghĩa từ với cả câu. Chỉ chấp nhận kết luận rõ ràng `SAFE`, `NONE` và `MATCH`. Lỗi, kết quả thiếu hoặc ý nghĩa mơ hồ đều dừng trước khi ghi ảnh.
5. Kiểm tra lại quyền và phiên bản trước và sau khi tải lên. Mỗi tệp có tên ngẫu nhiên riêng dưới `word-art/{parent}/{child}/{context_hash}/{record}/{uuid}.webp` trong bucket riêng. Không lưu URL công khai hay URL ký sẵn. Khóa tra cứu gắn với gia đình, hồ sơ, sách, trang, phiên bản, dấu vân tay ảnh và chữ, câu, vị trí xuất hiện, chính sách và bộ đọc. Khi dùng lại, kiểm tra biên nhận, đường dẫn, SHA-256 và kiểm tra quyền thêm lần nữa sau khi tải tệp.
6. Khi xóa hồ sơ, sách riêng hay trang riêng, hàng liên quan được tách khỏi cơ sở dữ liệu. Tệp đã tách được xóa theo lô sau khi giao dịch hoàn tất. Nếu Storage gặp sự cố, thao tác xóa tệp có thể cần xử lý lại. Quyền truy cập bị chặn độc lập với việc xóa tệp.

## Cấu hình khi triển khai

- Áp dụng `supabase/migrations/20261221121434_word_illustrations.sql` **trước** khi cập nhật API. Bảng bật RLS, thu hồi quyền của `public`, `anon`, `authenticated` và chỉ cấp quyền ứng dụng cho `service_role`. Không cấp quyền ghi biên nhận cho trình duyệt.
- Kiểm tra `SUPABASE_PRIVATE_BOOKS_BUCKET` mặc định `viread-private-books` là bucket riêng, chấp nhận `image/webp` và chặn đọc trực tiếp từ trình duyệt. API cần kết nối PostgreSQL cùng quyền ghi, đọc và xóa tệp phía máy chủ.
- Bộ vẽ dùng `SMART_AI_IMAGE_GEN_ENABLED` và cấu hình của Smart Book Studio. Với máy cục bộ, chạy trình vẽ độc lập `scripts/local_image_gen_worker.py` và đặt `LOCAL_IMAGE_GEN_URL` cho API cùng máy. Cấu hình Cloudflare dùng `CLOUDFLARE_ACCOUNT_ID` và `CLOUDFLARE_API_TOKEN` nếu hệ thống đã cho phép. Không đưa các khóa này vào biến `NEXT_PUBLIC_*`.
- Kiểm tra chính sách cho sách riêng. Đặt `PRIVATE_BOOK_ALLOW_CLOUD_AI=false` để giới hạn xử lý trong máy. Khi đó cần cả trình vẽ cục bộ và trình kiểm duyệt cục bộ. Với Ollama, kiểm tra `LOCAL_OCR_ENABLED`, `LOCAL_OCR_BASE_URL`, `LOCAL_PAGE_REVIEW_MODEL`, `TESSDATA_PREFIX` và thư viện kiểm tra mã quét của dự án. Máy thiếu bộ nhớ đồ họa có thể chọn trước `LOCAL_PAGE_REVIEW_DEVICE=cpu`. Không đổi mô hình để tìm kết quả duyệt thuận lợi.
- Nếu chưa cấu hình trình vẽ, không trừ lượt tạo mới. Ảnh hợp lệ đã duyệt vẫn dùng được. Hạn mức mỗi gia đình là 2 tác vụ đồng thời và tối đa 24 lượt tính trên các bản ghi cập nhật trong 24 giờ qua. Tối đa 3 lần cho mỗi ngữ cảnh. Tác vụ nền có phiên DB riêng và thời hạn giữ chỗ 6 phút. Bước tạo và duyệt có giới hạn 300 giây, trong đó trình vẽ cục bộ có tối đa 120 giây để nạp mô hình và vẽ. Thời gian chờ từng nhà cung cấp đám mây không thay đổi. Tác vụ lỗi tạm thời được thử lại trong lần truy cập sau, sớm nhất sau 10 phút. Trình duyệt không cần giữ màn hình mở để máy chủ hoàn tất.
- Đây là tác vụ nền trong tiến trình API. Nếu tiến trình bị dừng, lượt truy cập sau có thể nhận lại tác vụ khi hết thời hạn. Trạng thái đang chờ dùng một truy vấn có chỉ mục, không đọc lại toàn bộ báo cáo. Mọi lần giao ảnh vẫn đối chiếu nguồn đầy đủ.

Khi mô hình từ chối cảnh, chưa chắc về nghĩa, phát hiện chữ hoặc nội dung không an toàn, hệ thống dừng tạo tranh cho ngữ cảnh đó. Mở lại trò chơi không tạo lượt vẽ mới để tìm kết quả duyệt khác. Lỗi kỹ thuật như mất kết nối với mô hình hoặc hết thời gian chờ mới được thử lại có giới hạn. Trong cả hai trường hợp, bé vẫn có thể ôn bằng chữ và giọng đọc.

## Kiểm tra trước khi mở tính năng

Từ thư mục `backend`, dùng môi trường thử rồi chạy `python -m pytest -q test_word_illustrations.py test_word_illustrations_postgres.py`. Bộ PostgreSQL yêu cầu `WORD_ART_TEST_DATABASE_URL` trỏ tới cơ sở dữ liệu thử cục bộ `viread_wordart_qa` có các vai trò Supabase. Mỗi bài tự tạo và dọn một schema riêng. Không dùng cơ sở dữ liệu gia đình thật.

Từ `frontend`, chạy `npm test -- --run test/word-illustrations.test.tsx` và bộ Playwright `tests/e2e/entertainment-autopilot-and-karaoke.spec.ts`. Ảnh trong `tests/e2e/fixtures` chỉ được dùng cho trình duyệt thử nghiệm. Cần kiểm tra riêng với trình vẽ và bucket đã cấu hình ở môi trường triển khai trước khi tuyên bố luồng thật đã hoạt động.
