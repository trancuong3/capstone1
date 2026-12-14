# Lịch nhắc đọc, cảnh báo trong phiên và thư cho phụ huynh

[Mục lục](README.md) · [Mục tiêu và báo cáo theo kỳ](tien-bo-chi-tiet.md) · [Lịch sử phiên](lich-su-va-dong-bo.md)

Nếu phụ huynh hỏi “sao hôm nay không nhận được thông báo”, trước hết cần biết **họ chờ thông báo nào**. Ba luồng có điều kiện, thời điểm và nơi lưu khác nhau. Một lịch hằng tuần có thể bật trên Android nhưng tắt gửi email.

| Điều đang chờ | Mở từ đâu | Mã dùng để tra |
| --- | --- | --- |
| Đến giờ đọc theo lịch | [Quản lý đọc](../../frontend/components/reading-management/reading-management-screen.tsx) → [Nhắc đọc](../../frontend/components/reading-management/reading-reminders-section.tsx) | Bé, `reminder_id`, ngày địa phương và mã lượt đến hạn |
| Không còn thấy người đọc trong phiên | [Theo dõi khi đọc](../../frontend/hooks/use-reading-presence.ts) → [API cảnh báo](../../frontend/lib/api/reading-presence-service.ts) | `session_id`, `episode_id` của lần vắng và mã cảnh báo do máy chủ trả |
| Tổng kết tuần, thành tích, nhắc quay lại hoặc thư thử | [Cài đặt email](../../frontend/components/settings/parent-email-preferences-card.tsx) → [API thông báo](../../frontend/lib/api/parent-notification-service.ts) | Phụ huynh, loại thư, mã lần gửi, trạng thái và mã lỗi nếu có |

## 1. Đặt lịch, đổi lịch và xác nhận đã xem

```mermaid
flowchart TD
    A["Phụ huynh chọn bé, giờ, ngày và múi giờ"] --> B{"Lịch bật có trùng lịch khác của bé?"}
    B -->|Có| C["Báo trùng để sửa lịch"]
    B -->|Không| D["Lưu lịch nhắc"]
    D --> E["Đồng bộ lịch còn bật sang Android nếu có"]
    D --> F["Tính giờ đến hạn theo ngày địa phương"]
    F --> G["Một lượt cho mỗi cặp lịch và ngày"]
    G --> H["Danh sách đến hạn trong ứng dụng"]
    G --> I{"Bật gửi email cho lịch này?"}
    I -->|Không| J["Không yêu cầu thư"]
    I -->|Có| K["Nhận lượt đủ điều kiện và gửi"]
    K --> L["Đã gửi, hẹn thử lại hoặc thất bại"]
    H --> M["Phụ huynh xác nhận đã xem"]
    M --> N["Dừng yêu cầu thư còn chờ hoặc đang hẹn lại"]
```

1. Trong [submitReminder](../../frontend/components/reading-management/reading-management-screen.tsx), màn hình yêu cầu đã chọn bé và ít nhất một ngày. Dữ liệu gồm giờ, danh sách ngày đã sắp xếp, múi giờ và `email_enabled`. Tạo lịch mới gửi thêm `child_id` và bật lịch. Có mã đang sửa thì cập nhật lịch đó. Xem [biểu mẫu](../../frontend/components/reading-management/reading-management-forms.tsx), [dịch vụ trình duyệt](../../frontend/lib/api/reading-management-service.ts) và [tuyến quản lý đọc](../../backend/app/api/routes/reading_management.py).
2. `POST /reading-management/reminders` tạo lịch. `PATCH /reading-management/reminders/{id}` sửa hoặc bật tắt. [Dịch vụ quản lý đọc](../../backend/app/services/reading_management_service.py) kiểm tra phụ huynh và quyền với hồ sơ. Hai lịch đang bật cho **cùng bé** bị coi là trùng nếu cùng múi giờ, cùng phút và có ngày giao nhau. Đang sửa thì bỏ qua chính lịch đó. Ví dụ lịch thứ hai và thứ tư lúc 19 giờ sẽ trùng với lịch thứ tư và thứ sáu lúc 19 giờ trong cùng múi giờ.
3. `DELETE /reading-management/reminders/{id}` đánh dấu ngừng hoạt động và lưu thời gian xóa. Sửa hoặc xóa đều yêu cầu tính lại các lượt chưa gửi. [Kho dữ liệu](../../backend/app/repositories/reading_management_repository.py) xét `NOT_REQUESTED`, `PENDING` và `RETRY`. Thư đã gửi không bị đổi thành thư mới chỉ vì phụ huynh sửa giờ.
4. Khi mở `GET /reading-management/reminders/due?child_id=…` hoặc khi [tác vụ nền](../../backend/app/jobs/reading_reminder_worker.py) chạy, hệ thống có thể tạo lượt đến hạn cho ngày địa phương hiện tại. [Hàm quy đổi thời gian](../../backend/app/services/reading_reminder_schedule.py) đổi sang UTC rồi đổi ngược để kiểm tra. Ở nơi có đổi giờ theo mùa, giờ không tồn tại được bỏ qua, giờ lặp lấy lần đầu. Khóa `reminderid + scheduledlocaldate` ngăn tạo hai lượt cho cùng ngày.
5. Danh sách lịch và lượt đến hạn có phân trang riêng. Mỗi lượt có `status` cho việc phụ huynh đã xem và `email_status` cho giao thư. `POST /reading-management/reminders/occurrences/{id}/acknowledge` chuyển sang `ACKNOWLEDGED`, ghi thời gian xác nhận. Nếu thư còn `PENDING` hoặc `RETRY` thì chuyển thành `NOT_REQUESTED` và xóa hẹn thử. Nếu đã gửi, thao tác này không thu hồi thư.
6. Tác vụ gửi chuyển lượt đủ điều kiện sang `SENDING`, tra địa chỉ đã xác minh và ghi kết quả theo đúng mã lượt. Thành công là `SENT`. Thiếu địa chỉ hợp lệ hoặc thiếu cấu hình gửi có thể kết thúc ở `FAILED`. Lỗi tra cứu tạm thời hoặc gửi không thành công có thể sang `RETRY` khi vẫn còn lượt. Khoảng đợi tăng theo lũy thừa của hai tính bằng phút, tối đa 60 phút.

**Android.** Sau khi tải xong đúng dữ liệu đang được chọn, giao diện chuyển danh sách qua [cầu nối trên web](../../frontend/lib/reading/native-reminder-bridge.ts). Chỉ lịch còn bật và chưa xóa được gửi đi. Phản hồi phải khớp `requestId`. Trạng thái `SYNCED_PERMISSION_NEEDED` làm giao diện yêu cầu quyền gửi thông báo. [Cầu nối Android](../../android/app/src/main/java/vn/viread/android/ViReadNativeReminderBridge.java) kiểm tra nguồn, hủy báo thức cũ rồi đặt lại từ danh sách hợp lệ. [Bộ nhận thông báo](../../android/app/src/main/java/vn/viread/android/ReadingReminderReceiver.java) kiểm tra quyền khi tới giờ, lên lịch lần sau và khôi phục báo thức sau khi khởi động lại máy. Cần kiểm tra quyền thông báo của Android nếu đã thấy lượt đến hạn trong ứng dụng nhưng máy không báo.

## 2. Khi phiên đọc đang mở và không còn thấy người đọc

Có hai quyết định tách biệt. Thiết bị phát hiện tình huống để tạm dừng. Máy chủ xét thêm thời hạn, lần xác nhận gần nhất và lựa chọn của phụ huynh trước khi gửi thư. Mốc **45 giây** là ngưỡng mặc định để tạm dừng trên máy, không phải cam kết email sẽ đến sau 45 giây.

```mermaid
sequenceDiagram
    participant M as Màn đọc
    participant T as Bộ theo dõi trên máy
    participant A as API cảnh báo
    participant W as Tác vụ gửi thư
    M->>A: Đọc lựa chọn nhận cảnh báo
    M->>T: Bắt đầu nếu đã bật và có quyền camera
    T->>T: Xác nhận có người rồi tính thời gian vắng liên tục
    T-->>M: Tạm dừng và hiển thị thông báo
    M->>A: Tạo cảnh báo theo phiên và lần vắng
    A-->>M: Mã cảnh báo đang chờ
    alt Bé trở lại, tắt theo dõi hoặc rời phiên
        M->>A: Hủy cảnh báo còn chờ
    else Vẫn quan sát được tình trạng vắng
        M->>A: Xác nhận định kỳ
        W->>A: Nhận lượt đã đến hạn và còn xác nhận mới
        W->>W: Kiểm tra lại phiên, lựa chọn và người nhận
    end
```

### Trên thiết bị

- [useReadingPresence](../../frontend/hooks/use-reading-presence.ts) đọc `GET /reading-presence/settings` và theo dõi [thay đổi ngay trong thẻ](../../frontend/lib/reading/presence-opt-in.ts). Khi không bật thì không khởi tạo theo dõi. [Nguồn camera](../../frontend/lib/reading/presence-camera.ts) trong lần mở tự động chỉ dùng quyền đã cấp, yêu cầu video và tắt âm thanh. Khung hình được phân tích tại chỗ.
- [Bộ phân loại khung hình](../../frontend/lib/reading/presence-frame.ts) đánh dấu ảnh tối, bị che hoặc không có bộ phát hiện khuôn mặt. [PresenceMonitor](../../frontend/lib/reading/presence-monitor.ts) coi các trường hợp này là chưa chắc chắn. Có khuôn mặt thì coi là có người. Không thấy mặt nhưng vẫn có chuyển động đáng kể cũng chưa đủ để tính là vắng. Việc này không xác định danh tính người trước camera.
- Khi đang đọc, mặc định phải thấy người liên tục 3 giây, sau đó vắng liên tục 45 giây mới tạo cảnh báo. Mẫu không chắc chắn ở giai đoạn tính thời gian vắng sẽ đặt lại đồng hồ. Khi đạt ngưỡng, ứng dụng tạm dừng, hiện nhắc nhở và tạo mã cho lần vắng đó.
- Khi đã có cảnh báo, chỉ gửi xác nhận mỗi 10 giây nếu vẫn có căn cứ vắng. Nếu thấy người trở lại liên tục 2 giây thì hủy. Bé vẫn cần bấm **Tiếp tục**. Đưa ứng dụng xuống nền, kết thúc phiên, tắt theo dõi, mất quyền camera hoặc chuyển sang trạng thái tạm dừng khác đều có đường dừng theo dõi hoặc hủy cảnh báo.
- Nếu tín hiệu hủy tới trước phản hồi tạo cảnh báo, hook đợi đúng yêu cầu tạo theo `episode_id` để biết mã cần hủy. Nếu tạo thất bại thì không tự dựng mã. Khi rời màn hình, ứng dụng gỡ bộ lắng nghe và dừng nguồn camera.

### Trên máy chủ

1. [Tuyến cảnh báo](../../backend/app/api/routes/reading_presence.py) yêu cầu phụ huynh đã xác thực. `PUT /reading-presence/settings` thay đổi lựa chọn. Khi tắt, dịch vụ hủy các cảnh báo còn chờ của phụ huynh. `POST /reading-presence/alerts` chỉ nhận hai mã trong [dữ liệu tạo cảnh báo](../../backend/app/schemas/reading_presence.py). Ảnh, bản ghi âm và email người nhận không thuộc yêu cầu đó.
2. [Dịch vụ](../../backend/app/services/reading_presence_service.py) kiểm tra quyền với phiên, phiên còn hoạt động và đã bật nhận thư. Cùng phiên và lần vắng được dùng lại. Với lần mới, kiểm tra thời gian chờ giữa hai lần và hạn mức phụ huynh trong 24 giờ. Phiên ngoài quyền có thể trả 404. Xung đột trạng thái như `SESSION_NOT_ACTIVE`, `PRESENCE_ALERT_DISABLED`, `SESSION_COOLDOWN` hoặc `DAILY_LIMIT` trả 409.
3. Tạo dòng `PENDING` với `DueAt` sau khoảng chờ cấu hình và `ExpiresAt` sau thời hạn cho phép. Các đường `/alerts/{id}/confirm` và `/alerts/{id}/cancel` đều nằm dưới `/reading-presence`. Khi xác nhận một cảnh báo còn chờ đã đến hạn, API có thể yêu cầu [tác vụ xử lý](../../backend/app/jobs/reading_presence_alert_worker.py) quét ngay.
4. [Truy vấn nhận lượt](../../backend/app/repositories/reading_presence_repository.py) cần đủ bốn điều kiện là còn chờ, đã đến hạn, chưa hết hạn và lần xác nhận còn mới. Dòng đang bị tác vụ khác khóa được bỏ qua. Sau khi chuyển sang `SENDING`, dịch vụ đọc lại lựa chọn nhận thư và trạng thái phiên, rồi mới tìm email đã xác minh. Tùy kết quả, cảnh báo có thể được gửi, hủy, hết hạn, chờ thử lại hoặc thất bại.

## 3. Email tổng kết và nhắc quay lại

[Thẻ cài đặt](../../frontend/components/settings/parent-email-preferences-card.tsx) tải tùy chọn từ `/parent-notifications/preferences` và năm lượt gần nhất từ `/parent-notifications/history?limit=5`. Gửi thử qua `POST /parent-notifications/test-email` rồi tải lại lịch sử. Lỗi làm mới danh sách sau khi gửi thử khác với lỗi giao thư. Đối chiếu phản hồi của từng yêu cầu.

[Tác vụ điều phối](../../backend/app/jobs/parent_email_dispatcher_worker.py) có các bước riêng cho cảnh báo trong phiên, lịch nhắc đọc và thư theo hoạt động. [Dịch vụ thư theo hoạt động](../../backend/app/services/parent_email_notification_service.py) dọn các lần gửi bị kẹt và loại yêu cầu thử lại đã lỗi thời trước khi xét giới hạn gửi và giờ yên tĩnh. Múi giờ đã được [kiểm tra theo tên IANA](../../backend/app/schemas/parent_email_notification.py). Dịch vụ xét tổng kết tuần, thành tích và nhắc quay lại. Nhắc quay lại còn xét ngày gửi tổng kết và thư đã gửi trong đợt. Nếu bé đã hoạt động trở lại, [kho dữ liệu](../../backend/app/repositories/parent_email_notification_repository.py) có thể chuyển lần thử cũ sang `SKIPPED` với lý do `CHILD_ACTIVITY_RESUMED`.

Muốn kiểm tra bé **đã đọc chưa**, xem [lịch sử phiên và đồng bộ](lich-su-va-dong-bo.md). Muốn biết một lần nhắc theo lịch **đã gửi chưa**, xem `email_status` trên lượt đến hạn. Với cảnh báo vắng trong phiên, xem trạng thái cảnh báo theo mã phiên và lần vắng. Danh sách năm email ở cài đặt không thay thế các nguồn này.

## 4. Kiểm tra bằng dữ liệu giả

| Ca cần tái hiện | Bài kiểm thử liên quan |
| --- | --- |
| Trùng giờ, đổi ngày, xác nhận một lượt, thử lại khi thư lỗi | [Màn quản lý](../../frontend/test/reading-management-ui.test.tsx) · [Quy tắc lịch](../../backend/test_reading_management.py) · [Tác vụ gửi](../../backend/test_reading_reminder_worker.py) |
| Camera tối, người quay lại, phản hồi tạo cảnh báo đến chậm | [Bộ theo dõi](../../frontend/tests/reading/presence-monitor.test.ts) · [Vòng đời màn hình](../../frontend/tests/reading/use-reading-presence.test.tsx) · [Cảnh báo](../../backend/test_reading_presence.py) |
| Hai tác vụ cùng nhận lượt, bé hoạt động lại khi còn thư chờ | [Cảnh báo trên PostgreSQL](../../backend/test_reading_presence_postgres_integration.py) · [Thư cho phụ huynh](../../backend/test_parent_email_notifications.py) · [Thiết lập gửi](../../frontend/tests/settings/parent-email-preferences-card.test.tsx) |

Khi thử gửi, dùng cấu hình kiểm thử và [thư mục nhận thư tại chỗ](../../backend/app/providers/reading_presence_email_provider.py). Trong ghi chú lỗi chỉ cần mã giả của phiên, lần vắng, trạng thái và thời gian tương đối. Không đính kèm hình camera, email gia đình hay giọng đọc của bé.
