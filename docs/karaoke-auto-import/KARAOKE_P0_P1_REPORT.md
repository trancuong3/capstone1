# Karaoke P0/P1 · hồ sơ kỹ thuật

## Review độc lập ngày 05/12/2026

**Sự cố 503.** Khi bỏ bảng receipt trong PostgreSQL loopback đã đánh dấu, cùng một MP3 trả 424 với SQLSTATE `42P01`, rồi trả 201 sau khi khôi phục bảng. Gửi lại cùng khóa tạo vẫn giữ hai object. Chạy lại gói backend lấy trực tiếp từ Git tại base, cùng điều kiện thiếu bảng trả 503 và giữ 0 object. Khôi phục bảng cho 201 và retry vẫn giữ 2 object. Một lỗi riêng ở adapter Storage cũng được xác minh bằng request của SDK thật với khóa giả. SDK gắn Bearer cho cả khóa opaque, trong khi cấu hình ban đầu dùng loại khóa này. Adapter Karaoke hiện gửi `apikey` cho khóa opaque và bổ sung Bearer cho JWT cũ. Thiếu log cùng request ID của lần lỗi ban đầu, nên chưa thể quy sự cố đó cho DB hoặc Storage. [Quy tắc API key của Supabase](https://supabase.com/docs/guides/getting-started/api-keys)

**Migration, Auth và RLS.** Hai policy lịch sử trên musical profile cùng tồn tại khiến authenticated gặp `42501` khi đọc một bản đã phát hành. Policy cũ truy vấn trực tiếp bảng version đã bị thu hồi SELECT. Policy lịch sử luyện cũng chỉ so chủ của bản ghi, bỏ sót trạng thái tài khoản và trường hợp hồ sơ bé đổi chủ. Migration `20261204030000_karaoke_profile_integrity.sql` dùng hàm kiểm publication hiện có, kiểm hồ sơ active và đối chiếu chủ hiện tại bằng hàm nội bộ ràng buộc với `auth.uid()`. Quyền SELECT trên bảng nội bộ vẫn bị thu hồi. API đọc musical profile kiểm role hiện hành trong DB. Khi ghi lượt luyện, giao dịch giữ khóa đọc trên hồ sơ và bài đến lúc ghi xong để tránh nhận điểm cho quyền hoặc publication vừa thay đổi.

**Xuất bản, lời và retry.** API nhập nhanh và API xuất bản chính cùng kiểm việc nghe duyệt. Wizard có thể dùng xác nhận đã lưu đúng fingerprint. Client xuất bản thủ công phải gửi `confirmed_listened: true` ở revision hiện tại. Thiếu xác nhận trả 422. Khi response tạo nháp bị mất, editor gửi lại payload gốc cùng UUID rồi lưu phần Admin vừa sửa theo revision. Bấm lại mốc câu giữ định dạng v2, ID và các mốc tiếng còn trong câu. Tiếng vượt mốc mới chờ Admin căn lại. Lỗi mạng và lỗi máy chủ ở capabilities cho phép quay về editor thủ công.

**Audio và dữ liệu dẫn xuất.** Nháp đã phân loại yêu cầu chọn vai trò khi thay audio chính. Trích giai điệu dùng nền chính cho cặp chưa duyệt và kiểm lại revision dưới khóa trước khi ghi. Khi audio hoặc lời thực sự thay đổi, trigger xóa giai điệu và musical profile cũ của đúng version. Kết quả phân tích về muộn cũng phải qua kiểm tra revision. Khâu đọc bìa chỉ khởi tạo bộ giải mã JPEG, PNG và WebP, kể cả với bìa nhúng ID3.

**Lịch sử từ khó.** Trước sửa, Karaoke dùng danh sách từ và nội dung câu từ client để ghi kết quả học từ vựng của trẻ. Service hiện chỉ lấy từ trong danh sách của chính bé, đối chiếu câu theo phiên bản bài đã phát hành, vị trí và ID nếu có. Ca hồi quy kiểm cả ghi nhận hợp lệ lẫn loại bỏ từ không có căn cứ.

**Ảnh hưởng module khác và comment.** Nhánh feature được tạo tại `2c2bdb61`, mọi sửa P0/P1 còn ở working tree. So với tham chiếu `origin/main` tại checkout (`8bec0bf6`), hai commit thừa kế có 190 file. Đối chiếu AST Python, bản in TypeScript/TSX bỏ comment và token SQL/Java/CSS cho thấy các thay đổi này chỉ liên quan comment và định dạng. Hai migration mới chỉ thay đổi dữ liệu hoặc quyền của Karaoke và hàm hỗ trợ nội bộ. Phần sửa không thay manifest chung. Comment tiếng Việt đã được rà lại ở các nhánh retry, quyền đọc, xử lý ảnh, duyệt và căn lời. Kết quả từng gate và các advisory dùng chung nằm trong [báo cáo kiểm thử](KARAOKE_TEST_REPORT.md).

## Issue register trước khi sửa

Mốc dòng bên dưới thuộc base `2c2bdb615d9d1c041af3740d3c310a363b417afd`. Nhánh `feature/karaoke-p0-p1-improvement`. Trước khi sửa, index và working tree tracked sạch; thư mục nhạc untracked là `karaoke-test-asset/` (số ít). Cả tên thực tế và tên trong brief đã vào local exclude.

| ID, module, mức độ, độ tin cậy | Loại, vị trí tại base | Bằng chứng, cách tái hiện và ảnh hưởng | Sửa dự kiến, hồi quy, trạng thái ban đầu |
|---|---|---|---|
| K01 · nhập nhanh · High · cao cho DB cô lập | Environment limitation · backend/app/api/routes/karaoke_simple_import.py:43, backend/app/services/karaoke_simple_import_service.py:1272 | Chọn MP3 tự POST có creation_request_id. Trong DB test thiếu bảng receipt, cùng MP3 thật cho 503, rollback và dọn object. Có bảng thì 201, retry giữ số object. Người quản trị chỉ thấy status503. Chưa có log của sự cố gốc. | Chẩn đoán schema an toàn theo SQLSTATE, chỉ dẫn retry; đường thủ công qua API nháp. Giữ idempotency, role và rollback. Xem kết quả xác minh bên dưới. |
| K02 · workspace · Medium · cao | Confirmed bug · frontend/components/admin/karaoke/karaoke-workspace-screen.tsx:118 | 503 từ capabilities trong Promise.all chặn editor dù detail tải được. 401/403 là lỗi quyền cần giữ. | Test riêng 503 và auth, tách luồng thủ công. Xem kết quả xác minh bên dưới. |
| K03 · audio · High · cao | Improvement · backend/app/services/karaoke_service.py:499 | Có hai object nhưng DTO bé chỉ có audio_url. Nguồn phụ chưa được xác nhận là Vocal Guide, chưa có bằng chứng hai bản cùng timing. | Lưu lựa chọn theo version, chỉ phát nguồn được duyệt. Test cả hai thứ tự upload và bài cũ. Xem kết quả xác minh bên dưới. |
| K04 · quản trị · High · cao | Confirmed bug nghiệp vụ · frontend/components/admin/karaoke/karaoke-editor-screen.tsx:544, karaoke-simple-upload-screen.tsx:909 | Bắt đầu phát đặt reviewed=true; quyền sử dụng và nội dung an toàn có thể yêu cầu tự publish trong luồng nhanh. Chưa ghi nhận admin đã duyệt theo nghiệp vụ mới. | Luồng thủ công cần xác nhận tường minh gắn revision. Tách bước lưu và xuất bản ở UI. Xem kết quả xác minh bên dưới. |
| K05 · nhập liệu · Medium · cao | Confirmed bug nghiệp vụ · backend/app/services/karaoke_simple_import_service.py:131, frontend/components/admin/karaoke/karaoke-editor-screen.tsx:261 | Nhập nhanh có thuật toán phân bổ thời gian; editor tạo draft thiếu khóa chống lặp khi response bị mất. | TXT thủ công giữ null, ID3/LRC lấy mốc thực. Khóa tạo theo intent. Test retry. Xem kết quả xác minh bên dưới. |
| K06 · nghiệm thu · Informational · cao | Environment limitation · backend/.env (chỉ kiểm loại đích) | DB/Storage cấu hình non-loopback; không có API/app nghe tại 8000/3000 lúc khảo sát. Thanh nhạc, khớp đoạn lặp, âm lượng beat cần con người. | Kiểm thử DB cô lập với storage test double, browser local và duyệt tay. NEEDS_REVIEW. |
| K07 · lịch sử luyện · High · cao | Confirmed bug toàn vẹn · backend/app/services/karaoke_practice_service.py:256 | Service nhận song_version_id của request khi ghi lịch sử, chưa đối chiếu bản đang phát hành và lớp bé. Có thể gắn lượt luyện sai phiên bản. | Kiểm tra trạng thái/lớp, trả 409 khi revision bài đã đổi; test bảo đảm chưa ghi session/evidence. Xem kết quả xác minh bên dưới. |
| K08 · musical profile · Medium · cao theo source | Authorization · backend/app/api/routes/karaoke_practice.py:73 (get_song_musical_profile) | Endpoint kiểm token và publication nhưng chưa yêu cầu profile còn active. DTO chứa dữ liệu âm nhạc của bài, không chứa bản ghi giọng bé. | Dùng dependency kiểm active sẵn có cho endpoint này. Xác minh qua dependency/route tests. |

## Trạng thái sau sửa

| Issue | Trạng thái | Chứng cứ |
|---|---|---|
| K01 | Đã xác minh lỗi ánh xạ và bản sửa trên local. Sự cố gốc BLOCKED | PostgreSQL cô lập với MP3 thật, hồi quy 42P01/42703/08006; cần trace từ nơi sự cố xảy ra để xác định nguyên nhân tại đó. |
| K02 | Đã xác minh trên component | Detail tải thành công cùng lúc capabilities lỗi 503 vẫn mở editor. Test phân biệt lỗi auth. |
| K03 | Đã xác minh trên PG và player fixture | Kiểm tra hai thứ tự thêm nguồn, giữ/tái căn theo audio chính, publication chưa duyệt chỉ có nền và publication đã duyệt mới có URL guide. |
| K04 | Đã xác minh ở luồng tạo nháp và publish | Upload/recovery không tự publish, UI yêu cầu nghe và xác nhận, validate revision. Client cũ dùng API publish tường minh cho version legacy vẫn tương thích. |
| K05 | Đã xác minh với TXT thật và các fixture | TXT không tạo timestamp. Upload thử lại trên cùng một nháp khi lỗi, không tăng số bài trong kịch bản kiểm thử. |
| K06 | MANUAL REVIEW REQUIRED | Hai file đã phát được trong Chromium. Chưa xác nhận ca khúc và quyền sử dụng bằng người duyệt. |
| K07 | Đã xác minh tại API | Practice test chặn publication cũ, bài ẩn và lớp khác trước khi ghi session/evidence. |
| K08 | Đã xác minh ở router | Hồi quy chạy dependency active thật, thay kết quả tra role để kiểm hồ sơ khóa trả 403. Thiếu xác thực trả 401. |

## Checkpoint

- GOAL — P0/P1 Karaoke thủ công, bảo toàn các tính năng AI đang có.
- BASE — `2c2bdb615d9d1c041af3740d3c310a363b417afd`. Toàn bộ thay đổi ở working tree trên nhánh feature.
- ROOT — Có bằng chứng K01 trên DB test và K02 trong editor. Cần request ID/lịch sử migration của môi trường gốc để đối chiếu.
- VERIFIED — Migration, quyền, retry/rollback, hai nguồn thật và các fixture của Admin/player. Số liệu và điều kiện từng gate nằm trong báo cáo test.
- NEXT — Admin nghe bài thật; đội triển khai đối chiếu migration và Auth/Storage trên staging được phép.
- DO_NOT_REPEAT — Giữ nguyên tài sản local; dùng database dùng một lần và fixture riêng nếu chạy lại kiểm thử.

## Các bước thực hiện

- [x] Khảo sát workspace, nhánh/base, quy định repo, tài liệu, giới hạn máy và tài nguyên âm thanh.
- [x] Lấy baseline, tái hiện có kiểm soát, đối chiếu phản hồi HTTP, transaction và số object.
- [x] Audit AI/worker và tách điều kiện dùng các tính năng tùy chọn khỏi thao tác thủ công.
- [x] Cập nhật editor ba bước, nhập lời, review, API, migration và lựa chọn nguồn ở player.
- [x] Rà quyền, tính toàn vẹn, isolation, cleanup và tương thích bài cũ.
- [x] Test audio thật local, unit, PostgreSQL, browser và build frontend.
- [x] Kiểm diff, Git local exclude, liên kết của bốn tài liệu, quality gate mới và bàn giao.
- [ ] Duyệt bằng tai và nghiệm thu trên staging được phép. Người phụ trách và điều kiện kiểm tra được ghi trong hướng dẫn.

## Điều tra lỗi sau khi chọn file

Frontend tại base dùng `karaoke-simple-upload-screen.tsx:763` để kiểm tra tên/kích thước, chạy phân loại Web Audio có timeout rồi gọi `handleAutoCreate` ngay khi chọn file. Client gửi multipart có UUID chống lặp đến `POST /karaoke/admin/songs/simple-import`. URL API cấu hình của frontend là loopback cổng 8000. Router kiểm tra `require_admin_id`, service kiểm tra lại admin active. Parser Mutagen xác thực MP3 và Pillow chuẩn hóa ảnh nhúng. Backend tạo object path từ UUID, upload vào bucket private, rồi ghi metadata, version và receipt trong giao dịch. Chỉ tác vụ phân tích tùy chọn chạy sau đó; receipt dùng để khôi phục thao tác sau khi mất phản hồi.

Tại base, `backend/app/api/routes/karaoke_simple_import.py:43` cùng ánh xạ SQLAlchemyError, ValidationError, ValueError sang 503. `frontend/lib/api/admin-karaoke-service.ts:374` chọn `admin.karaoke.errors.status503`; nguyên văn nằm tại `frontend/messages/vi/admin.json:2671`. Một chuỗi dịch vì thế không đủ phân biệt schema, storage hoặc dependency. Trên hệ thống gốc chưa có trace cùng thời điểm lỗi, không có dịch vụ local đang nghe lúc khảo sát và không kiểm tra database từ xa.

Trên PostgreSQL 17 dành riêng cho lượt thử, tạm đổi tên đúng bảng receipt, gửi cùng MP3 và UUID rồi khôi phục bảng trước khi thử lại. Tại base lần đầu trả 503 và không còn object thử; có bảng thì 201 và hai object, gồm audio và ảnh. Gửi lại cùng UUID vẫn chỉ có hai object. Sau sửa, cùng điều kiện cho 424 và log có `stage=database, pgcode=42P01`; các lỗi DB khác vẫn có thể trả 503. Cả hai lượt đều tắt AI; dữ liệu nhạc, thời lượng và danh tính giả lập ở biên Auth không thay đổi. Storage là test double. Sự cố riêng của capabilities được tái hiện bằng component test đỏ trước sửa rồi xanh sau sửa.

### Đối chiếu sự cố trên môi trường sử dụng

1. Trong Network của trình duyệt, ghi lại giờ, hostname API, đường dẫn, status và header phản hồi `x-request-id` của lần nhập lỗi nếu có. Giữ header xác thực, nội dung file và signed URL ở máy của người kiểm tra.
2. Đối chiếu request ID với backend diagnostic. `stage=database` và `42P01`/ `42703` chỉ ra thiếu bảng/cột. Người vận hành có thể kiểm tra schema bằng hai truy vấn chỉ đọc bên dưới và so sánh lịch sử migration của đúng ứng dụng.
3. Khi hai truy vấn cho kết quả mong đợi, kiểm tiếp lỗi kết nối DB hoặc lỗi provider Storage theo stage của request đó. Nếu request ảnh hưởng riêng capabilities, mở editor thủ công. Nếu bị từ chối quyền, kiểm phiên và role của tài khoản.
4. API nhập nhanh trả `KARAOKE_IMPORT_SCHEMA_REQUIRED` cùng `required_migrations` khi thiếu schema. Kiểm tra bằng `python scripts/check_karaoke_processing_readiness.py --check-schema` với kết nối của môi trường cần nghiệm thu. Lệnh chỉ đọc metadata.
5. Trên đúng project Supabase, dùng `supabase db push --dry-run --linked` để đối chiếu danh sách gồm `20261203010000_karaoke_import_receipts.sql` và `20261204020000_karaoke_manual_audio_layout.sql`. Khi danh sách đúng phạm vi thay đổi, `supabase db push --linked` chạy các migration và ghi lịch sử. Kiểm lại thư viện admin, nghe thử bản nháp và gửi lại cùng yêu cầu nhập để xác nhận chỉ tạo một bài.

```sql
SELECT to_regclass('public.karaoke_import_receipts');
SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'karaoke_song_versions'
      AND column_name = 'audio_layout'
);
```

## Dữ liệu và nghiệp vụ sau thay đổi

| Trạng thái phiên bản | Audio chính để căn giờ | Nguồn trẻ có thể mở sau khi xuất bản |
|---|---|---|
| NULL, dữ liệu cũ | audio_path hiện có | Player cũ |
| VOCAL_GUIDE | Bản hát mẫu đầy đủ | Nghe hát mẫu |
| INSTRUMENTAL | Nhạc nền đã duyệt | Bé tự hát |
| PAIR | Nhạc nền, giọng mẫu ở reference_audio_path | Bé tự hát |
| PAIR_REVIEWED | Nhạc nền, cùng một timeline đã đối chiếu với giọng mẫu | Bé tự hát và Nghe hát mẫu |

Migration mới `supabase/migrations/20261204020000_karaoke_manual_audio_layout.sql` thêm một cột nullable trên bảng version và CHECK. Không backfill/suy đoán loại file cũ. Role ở form là tùy chọn cho upload cũ; client và server có thể đọc publication cũ. Client mới kiểm tra server đã lưu đúng loại nguồn. Trước rollout code mới, người quản trị DB cần áp dụng migration qua quy trình nhóm. Rollback ứng dụng về base có thể giữ nguyên cột nullable; bản cũ vẫn phát audio_path chính. Hai nguồn không dùng timeline riêng ở phiên bản này. Khi chúng không khớp, nguồn phụ không được cung cấp cho bé.

Editor thủ công dùng API core và khóa tạo theo thao tác, lưu được bản nháp cả khi thiếu lời/mốc. ID3 chỉ điền trường trống. Ràng buộc publish kiểm tra lời đúng hash, thời lượng từng nguồn sử dụng, revision và quyền hiện hành. Thay nhạc chính xóa mốc cũ; lưu nháp từ bản PAIR_REVIEWED yêu cầu xác nhận lại. Thao tác đổi nguồn trong player hủy player cũ. Các đối tượng Storage được kiểm tra trước khi dọn, gồm người tham chiếu từ bản đã phát hành. Lỗi lưu không ghi đè version của Admin khác.

## Review bảo mật

Đối chiếu kiểm soát truy cập, xử lý file, xử lý exception, không ghi secrets, quyền DB tối thiểu và phân tách người dùng theo [OWASP ASVS](https://asvs.owasp.org/) và [OWASP Top 10](https://owasp.org/www-project-top-ten/). Đây là targeted review Karaoke.

- Admin upload/edit/publish dựa vào xác thực backend, role active và revision. Catalog/playback dựa vào parent active, child thuộc parent, lớp phù hợp và đúng publication. Ghi lượt luyện kiểm thêm trạng thái bài, phạm vi lớp và phiên bản. Nhận xét ở K07 liên quan toàn vẹn lịch sử, chưa có bằng chứng lộ dữ liệu trẻ khác.
- Backend dùng tên object ngẫu nhiên, parser MP3 trên bytes, hash, giới hạn 20 MiB/5 phút; ảnh được decode và encode lại. Server chỉ ký đường dẫn hợp lệ trong namespace bài. Private bucket và policy restrictive có test trên PG cô lập, không kiểm chứng policy của deployment thật.
- Chuỗi metadata/lời đi qua schema và text node của React. Nhánh ghi mới dùng ORM; review thủ công không nhận object path từ client. Log chẩn đoán ghi loại lỗi, stage, SQLSTATE và correlation ID khi có. Báo cáo không chứa signed URL, token hoặc thông tin tài khoản thật.
- Musical profile là metadata của bản phát hành đọc theo tài khoản active. Endpoint phát media và ghi lịch sử mới kiểm thêm hồ sơ bé. Điểm luyện do client báo về, server kiểm schema, chủ sở hữu và version; phiên này chưa đánh giá độ chính xác của điểm trên trẻ thật.
- Khi logout/đổi bé, boundary hủy player theo user/child; signed URL đã cấp vẫn còn giá trị tới khi hết TTL (hiện 3600 giây). Bằng chứng kiểm thử quyền nằm trong báo cáo test. Chất lượng ASR, điểm giọng và dữ liệu trẻ thật nằm ngoài nghiệm thu lượt này.

## Phạm vi file

- Backend route/schema/model: `backend/app/api/routes/{karaoke,karaoke_simple_import,karaoke_practice}.py`, `app/schemas/karaoke.py`, `app/models/karaoke.py`. Service thay đổi ở `karaoke_service.py`, `karaoke_media_service.py`, `karaoke_simple_import_service.py`, `karaoke_import_recovery.py`, `karaoke_processing_service.py`, `karaoke_practice_service.py`.
- Frontend: route `app/admin/(protected)/karaoke/new/page.tsx`, `components/admin/karaoke/{karaoke-editor-screen,karaoke-workspace-screen,karaoke-simple-upload-screen,lyric-timing-editor,song-media-upload}.tsx`, `components/karaoke/karaoke-player-screen.tsx`, `types/karaoke.ts`, `lib/api/admin-karaoke-service.ts` và `messages/vi/admin.json`.
- Kiểm thử: `backend/test_karaoke*.py` liên quan core, PostgreSQL, practice, nhập nhanh, cùng fixture Karaoke trong `test_entertainment_weak_words_and_catalog.py`. Frontend cập nhật admin, simple-admin, wizard, parent và ba Playwright spec admin/wizard/entertainment-v4. Danh sách file chính xác có trong `git diff --name-only`; bốn báo cáo và hai migration là file mới.
- Các comment tiếng Việt mới giải thích chọn/đổi nguồn, binding timing, xác nhận theo phiên bản, giữ file khi retry, thu hồi blob URL, optional heartbeat và chặn ghi điểm sai phiên bản. Đối với logic phân bổ mốc đã thay, comment đã được cập nhật cùng code.

## Quality gate của lượt triển khai ngày 04/12/2026

Vitest toàn frontend đạt 3.939 ca, một ca SKIP. PostgreSQL/HTTP và hồi quy Karaoke phát hiện 205 ca, 203 đạt và hai smoke AI thật SKIP. Build production tạo 36/36 trang tĩnh. Lint, typecheck, format và kiểm tra key dịch đạt. Chạy lại cả chín ca browser từng thất bại trong nhóm 16 ca desktop/mobile thành công. Tám ca bổ sung cho nhập nhanh và wizard cũ đạt trên cả hai viewport. Tài liệu test ghi riêng test fixture, test trên PostgreSQL thật và việc phát hai MP3 thật.

Venv backend lệch bộ pin, thiếu SciPy và có lỗi dependency của PyMuPDF. Bộ test DSP chạy được khi dùng bộ NumPy/SciPy đã có ở venv DSP cho tiến trình test. Kết quả advisory npm còn bị chặn bởi xét duyệt truy cập registry. Việc vận hành với Auth/Storage thật, nguyên nhân của sự cố gốc và chất lượng bản thu vẫn cần xác minh. PostgreSQL dùng một lần đã dừng sau khi hoàn tất các ca liên quan.

Kết quả chi tiết và blocker của môi trường nằm trong [báo cáo kiểm thử](KARAOKE_TEST_REPORT.md). Quy trình nghiệm thu âm thanh nằm trong [hướng dẫn sử dụng](KARAOKE_USER_GUIDE.md).
