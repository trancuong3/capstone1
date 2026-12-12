# Kiểm thử Karaoke P0/P1

Ngày 04/12/2026, Windows, một worker. Nhánh `feature/karaoke-p0-p1-improvement`, base `2c2bdb615d9d1c041af3740d3c310a363b417afd`. Các mục từ “Môi trường và tài nguyên thật” trở xuống ghi lượt triển khai ngày 04/12. Các lượt focused và lượt rộng có test trùng nhau.

## Review độc lập ngày 05/12/2026

### Kết quả cuối của sáu ca Playwright

**6/6 đạt trong một lượt Chromium, 0 retry, 0 skip** với Next 16.4.6 theo lockfile. Một worker chạy trong 7 phút 41 giây, gồm thời gian khởi động Next dev. Timeout của từng ca là 90 giây và của assertion là 15 giây. Cấu hình review dành tối đa 600 giây cho riêng bước khởi động server. Kết quả từng ca nằm trong tệp local `.cache/karaoke-independent-review/karaoke-six.json`. 50 ca còn lại đã đạt ở các lượt trước.

| Luồng | Nguyên nhân và kết quả xác minh |
|---|---|
| Giữ hồ sơ khi tải lại, mở tab mới trên desktop và mobile | Hai ca trước gặp HTTP 500 ở `/dashboard` khi Next dev đọc manifest rỗng lúc Webpack đang ghi. Sau sửa, cả hai đạt. Test mở tab thứ hai dùng chung cookie và xác nhận tab đó yêu cầu chọn hồ sơ, URL chứa `child_id` khác không làm phát sinh yêu cầu phát bài cho hồ sơ đó, tab đầu vẫn mở đúng bài. |
| Nhập LRC và mở lại tác vụ READY trên mobile | Trước đây giao diện dừng ở bước tải khả năng xử lý. Sau khi loại các tệp kết quả khỏi danh sách theo dõi của Webpack, cùng mã quản trị nhập và lưu được LRC. Mở lại READY chỉ đọc dữ liệu đến khi bấm “Dùng kết quả”, rồi gửi đúng một yêu cầu áp dụng. |
| Dashboard → thư viện → trình phát trên desktop và mobile | Lượt cũ ghi nhận trình duyệt còn tải dashboard hoặc thư viện trong lúc Webpack biên dịch lại. Cả hai ca đã vào đúng trình phát. Test tiếp tục phát nhạc trước khi rời trang và xác nhận các phần tử audio đã dừng, đã gỡ nguồn phát. |

Trace trước sửa ghi nhận 32 lần Webpack biên dịch lại do Playwright ghi vào `test-results`, mỗi lần 14,4–28,9 giây. Ở lượt gần nhất trước sửa, một lần biên dịch kéo dài 22,9 giây ngay khi mobile mở trình phát. Cấu hình Webpack cho fixture hiện bỏ qua ảnh, trace và báo cáo của Playwright. Trace sau sửa ghi nhận 0 lần biên dịch lại do các tệp này, và log có 0 phản hồi 500 ở `/dashboard`.

**Còn cần staging cho sáu ca.** Dùng phiên admin thật để nhập/lưu LRC và mở lại READY. Dùng phiên phụ huynh thật để kiểm tra hồ sơ giữa hai tab, phát audio qua URL Storage đã ký và xác nhận âm thanh dừng khi rời bài trên thiết bị. Sáu ca local dùng Auth, API và media mô phỏng.

### Phạm vi và môi trường

Các test dùng PostgreSQL 17 loopback, API thật đến ranh giới Auth/Storage và dữ liệu tổng hợp hoặc MP3 local. Bài Cháu yêu bà có bốn dòng TXT chưa căn. Hai nguồn preview dài 221.280 và 221.256 ms, và xuất bản nháp chưa duyệt trả 422. Cùng một yêu cầu nhập nhanh cho 424 khi thiếu receipt, 201 sau phục hồi và 201 khi gửi lại. Số object tương ứng là 0, 2 và 2. Chạy lại backend tại base trên cùng database thử nghiệm cho 503, 201, 201 với cùng số object. Database riêng chứa một bài đã phát hành từ trước khi thêm audio_layout vẫn giữ con trỏ version, đường dẫn audio, JSON lời và musical profile sau nâng cấp. Header upload, kiểm object và cấp URL ký được kiểm bằng storage3 2.31.0 thật với HTTP transport giả cho hai loại khóa.

### Dependencies và audit

- Venv làm việc dùng Python 3.13.3, NumPy 2.5.4 và thiếu SciPy. Khi chạy ba file pytest trên venv này, hai file lỗi collection. `pip check` báo PyMuPDF 2.0 thiếu networkx, onnxruntime, psutil, pymupdf-layout, pymupdf4llm và tabulate. Bản CPython 3.12.10 riêng cài nguyên `requirements-web.txt`, thêm SciPy 1.12.0 theo pin DSP cùng pytest. Runtime này đạt `pip check`. Venv làm việc giữ nguyên.
- `node_modules` của workspace có Next 16.3.4 và Vitest 5.0.0, còn lockfile khóa 16.4.6 và 5.1.1. Đã dựng dependency bằng `npm ci --ignore-scripts --no-audit` trong thư mục riêng và sao chép 1.275 file frontend để chạy gate theo lockfile.
- Sandbox chặn `npm audit`. Bộ xét duyệt tự động từ chối gửi inventory dependency tới registry. Đã tải bản xuất OSV công khai cho cả npm và PyPI rồi so khớp trên máy với npm lockfile, các pin Python và gói đã cài. Với npm, hai advisory khớp `cross-spawn@7.0.6`, một devDependency gián tiếp trên Windows. Bản sửa trên nhánh 7 là 7.1.0. [OSV CRITICAL](https://osv.dev/vulnerability/GHSA-ghv9-86vm-4v8m) · [OSV HIGH](https://osv.dev/vulnerability/GHSA-m6qr-m48x-3xhh)
- Các bản pin đang dùng ở upload như Pillow 12.0.0 và python-multipart 0.0.20 cũng khớp advisory. Giới hạn bộ giải mã bìa làm giảm bề mặt xử lý ảnh. Việc cập nhật các dependency dùng chung cần kiểm thử cả luồng ngoài Karaoke. Kết quả so phiên bản không xác định khả năng khai thác từng endpoint. [Pillow](https://osv.dev/vulnerability/GHSA-8g5g-8vmr-9782) · [python-multipart](https://osv.dev/vulnerability/GHSA-pp6c-gr5w-3c5g) · [Nguồn dữ liệu OSV](https://google.github.io/osv.dev/data/#per-ecosystem-downloads)

### Kết quả backend đã xác minh

| Kiểm tra | Kết quả của lượt review |
|---|---|
| API, PostgreSQL, RLS, rollback và quyền xuất bản | Bộ backend Karaoke trên Python 3.12 chạy 209 ca, 207 đạt, hai smoke test model thật bỏ qua theo opt-in. |
| Melody, practice và hồi quy ảnh hưởng đến lịch sử từ khó | 34/34 ca đạt với NumPy 1.26.4 và SciPy 1.12.0. |
| Hồi quy Auth, CORS và phân quyền dùng chung | 50/50 ca đạt. |
| Môi trường web trên Python 3.12 | Import FastAPI và `pip check` đạt. |
| Header SDK Storage | Một test qua cả ba thao tác upload, info, ký URL với hai họ khóa giả đạt. |

### Checkpoint dừng an toàn ngày 05/12/2026

- **Frontend verify đạt** với Next 16.4.6 và Vitest 5.1.1 theo lockfile. i18n, Prettier, ESLint và TypeScript đạt. ESLint ghi 10 cảnh báo ngoài Karaoke. Vitest có 304/304 file đạt, 3.946 ca đạt và một ca skip trong 55 phút 24 giây.
- **Build production đạt**, webpack tạo 36/36 trang tĩnh bằng một worker.
- **Playwright đang dở**. Danh sách có 56 ca desktop/mobile trong bốn file. Phiên đã dừng theo yêu cầu lúc khởi động server, log chưa ghi nhận ca đạt hoặc lỗi. Có thể tiếp tục riêng Playwright với snapshot `.cache/karaoke-independent-review/node-ci`, cấu hình `playwright.real-data.config.ts`, một worker và bộ lọc `karaoke-admin\.pw|karaoke\.pw|karaoke-wizard\.pw|Flow 5:`. Đặt `KARAOKE_TEST_ASSET_DIR` tới thư mục MP3 local như hướng dẫn phía dưới. Các gate đã đạt ở trên còn hiệu lực cho snapshot này.
- PostgreSQL và server Next thử nghiệm đã dừng. Đã kiểm hai cổng loopback 55447, 3196 đều đóng. Bản sửa còn ở working tree. **NOT READY FOR MERGE** trong khi còn Playwright, advisory dùng chung và đối chiếu staging.

### Checkpoint Playwright sau lượt tiếp tục ngày 05/12/2026

Đã dừng theo yêu cầu. Trong 56 ca, **19 đạt, 11 lỗi và 26 chưa có kết quả**. Hai cổng loopback 3196 và 55447 đều đã đóng. Một số ca desktop dừng ở màn hình tải, một số ca gặp HTTP 500 ở /dashboard với lỗi JSON trên Next dev. Chưa xác định nguyên nhân gốc của lỗi này.

Danh sách từng ca nằm trong `.cache/karaoke-independent-review/browser-checkpoint.txt`. Để tiếp tục trên snapshot hiện tại, dùng Playwright với `--test-list ../browser-remaining.txt` từ `.cache/karaoke-independent-review/node-ci`, config `playwright.review.config.ts` và cùng cấu hình fixture. Danh sách gồm 37 ca lỗi hoặc chưa hoàn tất. Config tạm tăng thời gian chờ khởi động Next lên 600 giây. Quality gate khác đã đạt ở checkpoint trước.

### Kết quả Playwright khi đã chạy đủ 56 ca

Đã tiếp tục đúng 37 ca lỗi hoặc còn thiếu, giữ kết quả của 19 ca đã đạt. Nhóm quản trị đạt 16/19 và nhóm trình phát đạt 11/18. Cộng theo từng ca và từng viewport, tổng là **46 đạt, 10 lỗi**, đủ 56 ca. Các lượt dùng Chromium, một worker, phiên bản frontend theo lockfile và Auth/API/Storage mô phỏng trên máy.

Ba ca quản trị mobile chưa xác nhận được thao tác căn tiếng, nhập LRC và mở lại kết quả READY. Bảy ca phía trẻ gặp lỗi khi chuyển trang, chọn hồ sơ hoặc mở trình phát. Trong đó, log có HTTP 500 tại `/dashboard` với lỗi manifest rỗng hoặc JSON chưa hoàn chỉnh từ Next dev. Đây là một lỗi khác với HTTP 503 của API nhập nhạc. Lượt kiểm tra lại riêng 10 ca ban đầu bị ngắt ở bước khởi động trang do `ECONNRESET`, trước khi chạy assertion.

### Lịch sử lượt kiểm tra 10 ca trước khi sửa cấu hình Webpack

Lượt cuối chạy đủ 10 ca, 4 đạt và 6 lỗi. Bốn ca đạt gồm căn tiếng trên mobile, tô tiếng theo nhạc, phân biệt lỗi danh mục với danh mục rỗng và chấm tiếng hát sai trên desktop. Tính theo kết quả gần nhất của từng ca, Playwright có **50/56 đạt, 6 lỗi, 0 ca chưa chạy**. Các gate frontend verify và build đã đạt ở trên. Server thử nghiệm đã dừng.

| Phân loại | Số ca | Bằng chứng và việc cần kiểm thủ công |
|---|---:|---|
| Môi trường Next dev | 2 | Ca giữ hồ sơ khi tải lại và yêu cầu chọn hồ sơ khi mở tab mới ở cả desktop lẫn mobile gặp HTTP 500 ở `/dashboard`. Log ghi `Manifest file is empty`. Cần xác nhận hành vi hồ sơ trên staging. |
| Luồng nghiệp vụ bị chặn, chưa xác định nguyên nhân | 2 | Trên mobile, hai ca nhập LRC và mở lại READY đều dừng ở “Đang kiểm tra khả năng tạo karaoke…”. Test chưa tới bước chọn file hoặc áp dụng kết quả. |
| Luồng nghiệp vụ bị chặn, chưa xác định nguyên nhân | 2 | Ca từ dashboard vào bài rồi rời trình phát dừng khi dashboard desktop còn tải hồ sơ. Trên mobile, thư viện đã hiện nhưng bấm vào bài chưa thấy vùng “Hát cùng bé” trong 15 giây. Cần kiểm cả mở bài và dừng âm thanh khi rời trang. |
| Bảo mật | 0 lỗi được xác minh từ 10 ca | Hai ca liên quan hồ sơ bị chặn trước khi kiểm được quyền chọn hồ sơ. Các advisory dependency ghi phía trên vẫn cần xử lý riêng. |

Đánh giá tại thời điểm đó là **NOT READY FOR MERGE**. Các mục nghiệm thu gồm xác nhận sáu ca trên staging, đối chiếu sự cố 503 với log của môi trường gốc, nghiệm thu Auth/Storage và có quyết định xử lý các advisory đã ghi nhận.

### Nghiệm thu còn thiếu

Sự cố 503 ban đầu cần log cùng request ID và lịch sử migration của đúng môi trường. Auth gateway, Storage thật, giải mã URL ký trên staging và nghe đối chiếu trọn bài bằng tai còn chờ nghiệm thu. Bộ OCR và model AI thật nằm ngoài lượt review.

## Môi trường và tài nguyên thật

- PostgreSQL 17 chạy trên loopback, database dùng một lần. Bộ migration được chạy trên schema fixture có mô phỏng Auth và Storage của Supabase. Các test service đọc/ghi PostgreSQL thật. Object và URL do storage test double quản lý. Browser dùng Chromium, server Next cục bộ và API fixture.
- Xác minh file tại `karaoke-test-asset/chau-yeu-ba/`. `vocal.mp3` có ID3v2.3, MPEG Layer III, 3.606.125 byte, stereo 48 kHz, 221.256 ms, có tên, nghệ sĩ và ảnh. `beat.mp3` có ID3v2.4, MPEG Layer III, 4.426.178 byte, mono 48 kHz, 221.280 ms, có tên và encoder. MIME audio/mpeg tương thích với kết quả parser. Chênh 24 ms về tổng thời lượng chưa xác minh được vị trí câu.
- `lyrics.txt` có 156 byte UTF-8, bốn dòng nội dung, dấu tiếng Việt NFC. Admin cần kiểm tra đoạn lặp, thứ tự câu, lệch intro và giọng còn sót trong beat. Trạng thái nghiệm thu ca khúc là **NEEDS_REVIEW**.
- Dùng service thật để lưu vocal rồi beat và TXT vào nháp trên DB cô lập. Đọc lại đủ bốn dòng chưa có mốc, lấy được descriptor preview của cả hai nguồn, backend trả 422 khi yêu cầu xuất bản nháp chưa đủ điều kiện. Trên desktop và mobile, Chromium đã đọc, phát, tạm dừng, tua tới giây 12 và đổi tốc độ 0,75 cho từng MP3 qua preview local của editor.
- Lượt trên kiểm tra được giải mã và trạng thái media. Độ sạch của beat, chất lượng âm thanh và độ đồng bộ bằng tai cần người nghe. Music assets chỉ có trong local exclude. Không dùng dữ liệu thật của trẻ.

## Kết quả theo nghiệp vụ

| Ca kiểm thử | Trạng thái | Bằng chứng và giới hạn |
|---|---|---|
| Lỗi nhập nhanh với cùng MP3 thật | PASS local | Thiếu bảng receipt ở base trả 503. Sau sửa trả 424, chẩn đoán có SQLSTATE 42P01. Schema đủ trả 201, retry cùng khóa vẫn chỉ có hai object audio/bìa. Trường hợp DB lỗi kết nối vẫn trả 503. |
| Nguyên nhân riêng của lần lỗi trên môi trường người dùng | BLOCKED | Không có request ID/log của lần lỗi, DB/Storage cấu hình sẵn là đích ngoài loopback. |
| Vocal đơn, nền đơn, đủ hai nguồn và thay file | PASS | Test upload cả hai thứ tự, giữ nền làm trục chính, xóa mốc khi thay nền, giữ mốc nền khi thêm guide, duyệt cặp trước khi ký guide cho bé. |
| Thiếu audio, duration, MIME, chữ ký, ảnh, metadata | PASS trong fixture | Parser chặn rỗng, MP3 hỏng/sai định dạng, vượt giới hạn và ảnh không giải mã được. ID3/USLT/SYLT, bìa nhúng, tên fallback, giới hạn và chuẩn hóa văn bản có test riêng. |
| Form, nháp, xác nhận, retry, hai Admin cùng sửa | PASS | Editor giữ file khi upload lỗi. Khóa tạo chống trùng. PG hai connection chứng minh chỉ một writer thắng. Publish lỗi rollback, thay bản phát hành vẫn giữ ranh giới với nháp. |
| Nhập lời tay/TXT/LRC, LRC lỗi, JSON v1/v2 | PASS | Unit/editor và E2E dùng fixture. LRC có mốc thật của dòng, TXT chưa có mốc. Import lỗi giữ lời đang chỉnh. Test kiểm UUID, Unicode, số dòng/tiếng và round trip. |
| Timing dòng/tiếng, overlap, khoảng nghỉ, vượt duration | PASS trên fixture | Kiểm schema, hash nguồn và publish gate. Preview theo currentTime, seek, pause và buffering. Mốc Cháu yêu bà chờ Admin nghe. |
| Worker/capabilities tắt hoặc lỗi | PASS trong môi trường cô lập | Ngắt khả năng xử lý tùy chọn vẫn mở được editor khi detail tốt. 401/403 và lỗi core vẫn trả lỗi. Không chạy inference thật. |
| Bé nghe mẫu, tự hát, luyện câu, loop, tốc độ, highlight, đổi nguồn | PASS trong unit/component | Dùng clock media fixture. Đổi nguồn, đổi bé hoặc logout dọn phần tử audio và event cũ. Có kiểm stale promise, chặn autoplay, signed URL hết hạn, thay publication và tải lại. |
| Anonymous, Parent gọi Admin, quyền theo lớp/profile | PASS local | Test HTTP multipart, quyền quản trị, chủ sở hữu, grade, active profile, catalog và phiên bản bài khi ghi session. Identity provider được thay ở biên test. |
| Bucket private, RLS, object path, URL và lỗi provider | PASS local | Test PG policy với role test và policy legacy. Service từ chối sai namespace/object, redact ngoại lệ, rollback và xử lý sự cố upload/sign. |
| Trình bày desktop/mobile, tiêu đề dài, reduced motion và bàn phím | Có kiểm tự động một phần | Hai viewport Chromium 1440×1000 và 390×844, test nút, focus, điểm seek, reduced motion. Tablet thật, trình đọc màn hình và đánh giá độ tương phản bằng người dùng là MANUAL REVIEW REQUIRED. |
| Supabase Auth/Storage và sự cố triển khai thật | NOT RUN | Cần môi trường staging được phép cùng log correlation. Chưa có kết quả kiểm chính sách đang triển khai hoặc thao tác phát qua URL do Supabase thật ký. |

## Lệnh và quality gate

Chạy từ thư mục tương ứng, tuần tự. Khi chạy test DB, chỉ đặt `DATABASE_URL` và `KARAOKE_TEST_DATABASE_URL` trỏ đến database test loopback dùng một lần. Test PG tạo lại các bảng/schema fixture. Dùng cấu hình Supabase giả cục bộ, tắt processing, worker và Groq cho tài nguyên thật. Các lệnh bên dưới không kèm credential.

| Thư mục, lệnh hoặc nhóm lệnh | Kết quả |
|---|---|
| backend · `.venv/Scripts/python -m unittest discover -p "test_karaoke*.py"` | PASS, 205 ca được phát hiện, 203 đạt và 2 smoke model thật SKIP theo opt-in. Có test PG migration, RLS, rollback, version và pipeline dùng fixture. |
| backend · focused core, simple import, PostgreSQL | PASS, 82/82. Regression bổ sung `python -m unittest -k missing_schema test_karaoke_simple_import` PASS 1/1. |
| backend · nhóm dependency/Auth liên quan | PASS, 44/44. |
| backend · `python -m pytest -q test_karaoke_practice.py` | PASS 20/20 ở lần cuối, gồm chặn sai lớp và sai published version. Musical profile đi qua guard thật, trả 401 khi thiếu đăng nhập và 403 khi lookup không có role active. |
| backend · `python -m pytest -q tests/test_karaoke_melody_extraction.py test_entertainment_weak_words_and_catalog.py test_karaoke_practice.py` | FAIL khi collect trên venv backend thiếu SciPy. Dùng riêng cặp NumPy 2.2.6 và SciPy 1.16.3 đã có trong venv DSP của dự án cho tiến trình kiểm thử, cùng ba file đạt 33/33. |
| backend · import FastAPI app | PASS. |
| backend · `python -m pip check` | FAIL, PyMuPDF cài sẵn thiếu sáu dependency. Python của venv thực tế là 3.13. Chưa xác minh toàn bộ môi trường theo bộ pin chuẩn. |
| frontend · `npm run lint`, `npm run typecheck`, `npm run i18n:check` | PASS. ESLint có 10 cảnh báo sẵn có trong locale và modal báo cáo ngoài Karaoke. i18n kiểm 6.655 key trên 11 locale. |
| frontend · `npm run format:check` | PASS sau khi định dạng lại component upload. |
| frontend · `npm run build -- --webpack` | PASS, Next.js 16.3.4, kiểm TypeScript và tạo 36/36 trang tĩnh với một worker. Dùng API/Supabase loopback giả trong lượt build. |
| frontend · Playwright Chromium, admin và player trên hai viewport | 33/42 đạt lượt đầu. Sau khi cập nhật fixture theo bước nghe duyệt mới và warm các route liên quan, lượt chạy lại 16/16 đạt, bao phủ cả chín ca từng thất bại. Hai lượt có ca trùng nhau. |
| frontend · Playwright nhập nhanh và wizard cũ | PASS 8/8. Desktop/mobile đều kiểm tra luồng nhập nhanh, duyệt thủ công, proposal có thể hoàn tác, wizard dùng fixture và retry sau khi file bị từ chối. |
| frontend · `npm test -- --maxWorkers=1` | PASS, 304/304 file, 3.939 ca đạt và 1 ca SKIP trong 3.940 ca. Thời gian 49 phút 18 giây. |
| frontend · Vitest focused, 7 file admin, simple-admin, wizard, parent, player, lyrics và services | PASS 146/146. |
| frontend · `npm audit` | BLOCKED. Sandbox hạn chế mạng. Bộ xét duyệt tự động từ chối yêu cầu gửi cây dependency tới npm registry. Chưa có kết luận về advisory hiện hành. |
| Backend · kiểm advisory Python | NOT RUN. Venv backend không có pip-audit. `pip check` ở trên chỉ kiểm quan hệ dependency. |
| Toàn bộ backend ngoài phạm vi Karaoke, OCR và worker thật | NOT RUN. |
| Đánh giá AI/ASR, chấm giọng, separation thật | SKIP trong smoke opt-in. Chưa có ground truth hoặc bộ nghiệm thu trẻ thật. |

Với Playwright, đặt `KARAOKE_TEST_ASSET_DIR` bằng đường dẫn tuyệt đối tới thư mục chứa hai MP3. Chạy `npx --no-install playwright test --config=playwright.real-data.config.ts --workers=1 --reporter=list karaoke-admin.pw.ts karaoke.pw.ts` từ frontend. Bộ hồi quy bổ sung dùng cùng config với `karaoke-wizard.pw.ts entertainment-v4.pw.ts --grep "repeat proposal|wizard upload|replacement after rejection|Flow 5:"`. Server fixture chỉ chạy cục bộ. Dùng hai viewport ở trên. Các ca publish tự động sử dụng dữ liệu fixture đã biết mốc.

## Nghiệm thu còn cần Admin

1. Nghe trọn vocal và beat, so sánh intro, tempo, câu lặp, câu cuối và âm lượng giọng còn lại. Đối chiếu với TXT, chỉnh đủ lời thực tế.
2. Căn đầu/cuối từng câu trên audio chính, nghe lại đoạn nghỉ/tiếng ngân. Nếu cần highlight từng tiếng, căn thêm trong editor. Chỉ xác nhận nguồn phụ sau khi so sánh cả bài.
3. Kiểm tra tên, tác giả, quyền sử dụng và lớp. Giữ bài thật ở nháp đến khi người duyệt có đủ căn cứ.
4. Trên staging được nhóm cho phép, kiểm tra migration, private bucket, hai tài khoản khác nhau và thu hồi quyền truy cập. Đối chiếu request ID và SQLSTATE khi điều tra sự cố gốc. Dùng media có quyền sử dụng trên môi trường đó.
