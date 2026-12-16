# Khi bé đọc nhỏ, có nên chép lại âm thanh mà ViRead định bỏ?

**Giữ quyền quyết định cho bé.** Trong 27 lượt có tiếng đích mà bộ dò chưa ghi nhận được lời, chép lại giúp lấy đúng 9 lượt và cho lời khác ở 18 lượt. Nếu chỉ có giọng giáo viên rất nhỏ, cả 32 lượt vốn bị bỏ đều sinh chữ khi chép lại. Không dùng cơ chế này để chấm đúng, báo sai, chuyển từ, tự bật lại mic hoặc tải âm thanh lên dịch vụ khác.

Đây là phép thử kỹ thuật trên hai từ mẫu, giọng tổng hợp và nền thu sẵn. Chưa có trẻ tham gia. Không thể diễn giải các con số dưới đây thành xác suất một trẻ sẽ bị nhắc oan.

## Câu hỏi và mốc so sánh

Trong [lượt đọc lại một tiếng](../../../frontend/components/reading/reading-screen.tsx), nếu hết ba giây mà chưa nghe được lời, nhánh `scheduleRetryCaptureStop` hủy lượt thu. Đường xử lý khi đã có lời hoặc nhận sự kiện từ trình duyệt nằm ngoài phép thử. Nhánh đọc cả đoạn còn dùng bộ dò khác, nên kết quả ở đây chỉ dành cho lượt luyện một tiếng.

Cùng một đoạn được đối chiếu theo ba quyết định. Đáp án luôn ở ngoài bộ nhận dạng.

1. **Bỏ lượt** khi chưa có dấu hiệu bắt đầu. Không phát sinh lần chép hay chữ nào từ phần bị bỏ.
2. **Chỉ thử âm nhỏ** khi hết hạn với `LOW_VOLUME`, chưa tích lũy thời gian nói, không còn nói, không vỡ tiếng và không bị chặn bởi kiểm tra chất lượng. Chỉ gọi bộ nhận dạng nếu khâu chuẩn bị giữ lại được tín hiệu.
3. **Thử rộng hơn** với mọi lượt hết hạn qua được kiểm tra chất lượng của chế độ luyện từ, kể cả `BACKGROUND_NOISE`. Đây là đối chứng nhằm phát hiện rủi ro.

Nếu cả hai phương án cùng chọn một lượt thì dùng chung kết quả chép. Không thể lấy số lần chép của hai cột cộng với nhau. “Đã ghi nhận” chỉ nói bộ dò từng phản ứng trước hạn. Không kiểm tra bản chép hay điểm của các lượt đó.

## Kết quả khi chỉ thử âm nhỏ

| Tín hiệu | Tổng | Đã ghi nhận | Bị bỏ lúc hết hạn | Đủ điều kiện âm nhỏ | Gọi bộ chép | Có chữ | Khớp tiếng của người đọc |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Một tiếng, không thêm nền | 20 | 18 | 2 | 2 | 2 | 2 | 2 |
| Một tiếng có nền môi trường | 40 | 31 | 9 | 9 | 9 | 9 | 7 |
| Một tiếng trộn giọng giáo viên | 32 | 16 | 16 | 16 | 16 | 16 | 0 |
| Chỉ nền môi trường | 200 | 85 | 115 | 109 | 34 | 32 | — |
| Chỉ giọng giáo viên | 64 | 32 | 32 | 32 | 32 | 32 | — |
| Chỉ tiếng ù 50 hoặc 60 Hz | 8 | 0 | 8 | 6 | 0 | 0 | — |
| Chỉ tiếng lách cách | 4 | 0 | 4 | 0 | 0 | 0 | — |
| Im lặng kỹ thuật số | 1 | 0 | 1 | 0 | 0 | 0 | — |
| Chỉ loa phát từ mẫu, mô phỏng bổ sung | 20 | 8 | 12 | 12 | 12 | 12 | — |

- **Đúng tiếng nhỏ.** Hai bản sạch bị bỏ đều ở mức hiệu dụng 0,0008 trước khi đệm. Bộ chép trả đúng cả “thức” và “thực”. Khi có nền, chín lượt bị bỏ gồm hai lượt ở 0 dB và bảy lượt ở 10 dB. Số khớp lần lượt là một và sáu. Các mẫu lọt tới bước này đã qua lựa chọn theo âm lượng, nên không suy ra tác động riêng của tỷ lệ tín hiệu trên nhiễu.
- **Giọng khác lấn át.** Khi ghép lời giáo viên với tiếng đích cùng mức hiệu dụng trong khoảng tệp từ mẫu, toàn bộ 16 lượt được thử lại đều sinh nhiều tiếng và trượt yêu cầu khớp đúng một tiếng. Cả 32 bản chỉ có giọng giáo viên được chép lại cũng cho nhiều tiếng. Không hiển thị những câu đó cho trẻ như lời của trẻ.
- **Nền tạo ra một tiếng.** Trong 32 bản chỉ có nền mà vẫn cho ra chữ, 15 bản trả đúng một tiếng. Không bản nào trùng hai từ của thử nghiệm. Một số nền có thể chứa tiếng người thực. Như vậy, đếm đúng một tiếng chưa xác định được giọng của ai.
- **Mở rộng điều kiện.** Thử thêm âm nền cho ra chữ ở 38 thay vì 32 lượt chỉ có nền, trong đó 19 thay vì 15 lượt cho đúng một tiếng. Không lấy lại thêm tiếng đích nào. Lượt im, ù và tiếng lách cách không tạo ra chữ ở cả hai phương án tại nhịp chính 60 khung/giây.

### Khi máy bên cạnh phát chính từ cần đọc

**Không có người đọc, 9 lượt vẫn khớp đáp án.** Sau 369 lượt chính, nhóm bổ sung 20 lượt mô phỏng loa bên cạnh phát một trong hai từ mẫu. Tám lượt đã kích hoạt bộ dò nên không được chép lại. Trong 12 lượt còn lại, mọi bản chép đều có đúng một tiếng. Sáu trong sáu lượt không thêm nhiễu và ba trong sáu lượt có nhiễu khớp hẳn từ loa phát. Hai mươi lượt này đưa tổng lên 389. Kết quả của 369 lượt ban đầu giữ nguyên.

Phép thử biến đổi phổ bằng bộ lọc thông dải Butterworth bậc thiết kế 2, hai tần số biên 180 và 4.200 Hz. Cộng âm trực tiếp với hai phản xạ trễ 7 và 19 ms có hệ số 0,25 và 0,1. Dùng năm mức hiệu dụng 0,0004, 0,0006, 0,0008, 0,001 và 0,0015. Mỗi mức có một bản không thêm nhiễu và một bản có nhiễu trắng với tỷ lệ tín hiệu trên nhiễu 10 dB. Dùng cùng dãy nhiễu với hạt giống 20261216.

Đây là phản ví dụ được dựng thêm sau khi thấy giọng giáo viên thường tạo nhiều tiếng. Nó chỉ ra rằng ngay cả khi câu trả lời là đúng một tiếng khớp đề, một nguồn khác cũng có thể tạo ra kết quả ấy. Không có loa vật lý, bản đo đáp ứng phòng hay thao tác phát thử trước trẻ. Không cộng kết quả này với chín lượt lấy lại đúng tiếng của người đọc để tính tỷ lệ hiệu quả.

## Thêm bộ dò giọng có cứu được tiếng đọc nhỏ không?

**Phản biện.** Ở [bộ thử các câu dài](DOI_CHUNG_AM_THANH.md), Silero ngưỡng 0,5 chấp nhận cả 360 lượt có giọng. Có thể dùng nó để lọc riêng những lượt rất nhỏ từng bị bỏ hay không? Nhóm đã chạy lại đủ 389 đầu vào với mã chép WebAssembly của ViRead. Số đếm của từng nhóm khi không thêm bước dò trùng báo cáo trước. Dưới đây là phần giao giữa những lượt đã đủ điều kiện thử âm nhỏ với những lượt qua bước dò bổ sung.

| Bộ dò ở bước bổ sung | Gửi chép trong 27 lượt có tiếng đích | Khớp tiếng đích trên 27 lượt | Có chữ trong 109 lượt chỉ nền đủ điều kiện | Có chữ trong 32 lượt chỉ có giọng giáo viên | Khớp tiếng phát từ loa trong 12 lượt không có người đọc |
| --- | ---: | ---: | ---: | ---: | ---: |
| Không thêm bộ dò | 27 | 9 | 32 | 32 | 9 |
| **Silero 0,5** | 21 | 5 | 0 | 32 | 4 |
| Silero 0,2 | 26 | 9 | 5 | 32 | 9 |
| Earshot 0,5 | 26 | 9 | 4 | 32 | 8 |
| WebRTC chế độ 2 | 27 | 9 | 9 | 32 | 9 |
| WebRTC chế độ 3 | 0 | 0 | 0 | 0 | 0 |

[Số liệu đầy đủ](speech-quiet-vad.json) giữ bộ đếm trước và sau bước dò, cả lượt đủ điều kiện nhưng không còn tín hiệu để chép. Khi **không thêm bộ dò**, ViRead vẫn dùng cách thử âm nhỏ đang được nghiên cứu trong bài này. Luồng đang sử dụng trong sản phẩm hủy lượt không phát hiện tiếng. Vì vậy, các hàng trên đều mô tả kịch bản thử.

- **Đổi ít nhiễu lấy mất tiếng nhỏ.** Silero ngưỡng 0,5 chỉ để lại 1/109 lượt nền đủ điều kiện. Bước chuẩn bị âm không giữ được tín hiệu đó nên không phát sinh lần chép nào. Đổi lại, trong hai bản sạch từng khớp chỉ còn một và trong bảy bản có nền từng khớp chỉ còn bốn. Cả 16 bản có tiếng đích lẫn giọng giáo viên vẫn cho lời khác.
- **Có tiếng nói chưa cho biết ai nói.** Ở ngưỡng 0,5, bảy trong 12 lượt loa phát được chép, bốn trùng hẳn tiếng mẫu. Chuyển xuống 0,2 giữ được cả chín lần khớp tiếng đích, đồng thời giữ cả chín lần khớp loa phát. Earshot ở 0,5 cũng cho tám lần khớp loa phát. Không dùng các ngưỡng này để mở lại micro, cộng điểm hoặc ép bé đọc lại.
- **Không kích hoạt chưa chắc là thành công.** WebRTC chế độ 3 loại toàn bộ 27 lượt có tiếng đích đã lọt tới bước bổ sung. Chỉ nhìn cột nền sẽ chọn nhầm phương án này.

[Mã đối chứng](../../../scripts/benchmark_viread_quiet_vad.py) chạy một lượt dò rồi phát lại cùng đầu vào cho bộ chép. Kiểm tra khớp từng tín hiệu trong bộ nhớ trước khi ghép kết quả, không lưu dấu vân tay từng lượt. Giữ quy tắc 90 ms hoạt động, xóa bộ đếm sau 320 ms liên tiếp không đạt, đặt lại trạng thái giữa hai lượt. Chỉ Silero 0,5 là ứng viên chính chọn theo kết quả câu dài, các cấu hình còn lại dùng để kiểm tra độ nhạy. Không đo thời gian chạy bộ dò trong giao diện hoặc thử trên trẻ. Phép thử cho thấy vì sao cần đo riêng tiếng ngắn, giọng khác và âm loa trước khi đầu tư tải thêm mô hình.

## Quyết định sản phẩm

- Nếu tín hiệu nhỏ sau một lượt chủ động, giữ nguyên từ và vị trí. Có thể dùng lời nhắc “Máy nghe hơi nhỏ. Con muốn nghe mẫu hay đọc lại?” kèm lựa chọn bỏ qua. Không tăng số lần đọc sai vì chất lượng thu.
- Nếu thử tính năng nghe lại, cho bé hoặc người hỗ trợ chủ động chọn, giải thích rõ âm thanh nào được giữ, xử lý ở đâu và xóa lúc nào. Tránh tự phát loa trong lớp. Không kéo dài lượt, mở lại mic hay tải mô hình mới để cứu một từ. Không dùng mẫu giọng để nhận dạng danh tính.
- Ưu tiên thử mic tai nghe gần người đọc, giữ nguyên khoảng cách tới màn hình. [Hướng dẫn thu âm của Google](https://docs.cloud.google.com/speech-to-text/docs/best-practices) gợi ý giảm nhiễu từ vị trí mic. Hiệu quả trên ViRead cần đo riêng. Đối chiếu cài đặt thực tế qua [MediaStreamTrack.getSettings](https://www.w3.org/TR/mediacapture-streams/#dom-constrainablepattern-getsettings) vì thiết bị có thể đã tự cân âm lượng và lọc nền. Không ghi mã thiết bị.
- Trước khi cân nhắc chấm tự động, kiểm trên điện thoại thật với người tham gia đã đồng ý, nhiều tiếng có phụ âm và thanh khác nhau, người bên cạnh đọc đúng và khác đề, và lượt bé ngập ngừng hoặc tự sửa. Đo riêng bỏ sót, nhắc oan, chuyển từ oan, thời gian đến phản hồi ở phân vị 95 và lượng tải thêm. Cần người chấm độc lập xác nhận ai đang đọc.

## Thiết kế có thể chạy lại

[Chương trình tạo mẫu và đối chiếu](../../../scripts/benchmark_viread_quiet_retry.py) cấp cho [phép thử JavaScript](../../../scripts/viread_noise/quiet-retry.mjs) đúng hai dãy mẫu của một lượt qua đường ống cục bộ. Một dãy là PCM đơn kênh 16 kHz, dãy kia được lấy mẫu lại ở 48 kHz để mô phỏng cửa sổ đo. Không truyền nhãn, từ đích, tên tệp, nhóm thử hoặc danh tính vào bộ chép. Không có yêu cầu quyền thiết bị, tài khoản hay dịch vụ nhận dạng bên ngoài.

- [Bộ đo chất lượng](../../../frontend/lib/reading/audio-quality.ts) dùng chế độ `short-word`, mỗi lần nhận 2.048 mẫu gần nhất theo [cách đọc dạng sóng](https://developer.mozilla.org/en-US/docs/Web/API/AnalyserNode/getFloatTimeDomainData) của [mã thu âm ViRead](../../../frontend/hooks/use-speech-recorder.ts). Mốc chính là 60 khung/giây, kiểm tra [điều kiện bắt đầu](../../../frontend/lib/reading/word-practice-engine.ts) mỗi 60 ms đến đúng 3.000 ms. Nếu hai đồng hồ trùng mốc thì cập nhật khung trước. Dừng mô phỏng nhánh chính ở lần đầu phát hiện hoạt động.
- Luồng đối chứng thay phần giải mã của `OfflineAudioContext` bằng PCM đã biết. Chạy [chuẩn bị tín hiệu thật](../../../frontend/lib/reading/short-word-audio.ts), [worker của ViRead](../../../frontend/public/workers/sherpa-stt-worker.js) và thư viện Sherpa WASM đi kèm ứng dụng trong Node. Dùng lượt cuối, bốn đường tìm kiếm và thời lượng giọng do bộ đo cung cấp. Bốn tệp mô hình được đọc từ máy và kiểm tra SHA-256. Phép thử dừng nếu không khởi tạo được cấu hình tìm kiếm dự kiến.
- Bộ chép chỉ nhận mẫu âm, tần số lấy mẫu, thời lượng giọng cùng thông tin điều khiển. Bên chấm so đúng một tiếng sau chuẩn hóa Unicode NFC và chữ thường, giữ nguyên dấu tiếng Việt. Mã băm của tiếng đơn chỉ đi qua đường ống cục bộ để đối chiếu. Không coi mã băm tiếng đơn là dữ liệu đã ẩn danh. Báo cáo chỉ lưu số gộp, cấu hình và mã kiểm tra của tệp nguồn. Không lưu từng bản chép, âm thanh, mã băm từng đáp án hay mã người dùng.
- Hai tệp [thức](../../../frontend/public/audio/word-samples/thuc-sac.wav) và [thực](../../../frontend/public/audio/word-samples/thuc-nang.wav) được đặt ở mốc 600 ms trong khung ba giây. Mười mức hiệu dụng từ 0,0008 đến 0,005 tính trên cả tệp từ trước khi đệm. Mức số này không quy đổi được thành độ lớn âm thanh tại tai.
- Nền [DEMAND](https://zenodo.org/records/1227121) dùng kênh 01 của năm bản ghi. Từ giây 180 đến trước giây 210 có mười đoạn ba giây không chồng lấn mỗi bản ghi. Phát mỗi đoạn ở bốn mức 0,0004, 0,0008, 0,0015 và 0,012. Cột 200 lượt chỉ gồm 50 đoạn gốc từ năm nguồn. Các bản có từ đích dùng cùng một cửa sổ từ giây 210 đến trước giây 213 cho cả 0 và 10 dB, tính năng lượng trong khoảng tệp từ. Hai mức từ là 0,0008 và 0,0015.
- Dùng ba giây đầu mỗi tệp trong 16 [giọng mẫu tổng hợp của ViRead](../../../frontend/public/audio/voice-previews) ở cùng bốn mức với nền. Khi có từ đích, đặt tiếng đích ở mức 0,0008 và trộn giọng mẫu ở 0 dB. Không có phòng học thật hay dữ liệu trẻ em trong bộ này.
- [Dữ liệu gộp](speech-quiet-retry.json) tách theo tình huống, mức, môi trường và tỷ lệ tín hiệu trên nhiễu. Các phân nhóm có thể trùng nhau. Khóa đếm vắng mặt có giá trị 0. So quyết định có từng phát hiện hoạt động với 30 và 120 khung/giây để xem độ nhạy với lịch cập nhật. So với 60 khung/giây, có 14/389 quyết định khác ở 30 khung/giây và 15/389 ở 120 khung/giây. Chỉ so quyết định của bộ dò ở hai nhịp phụ. Không đo tốc độ thực của điện thoại. Không mô phỏng độ trễ sự kiện, bộ mã hóa MediaRecorder, thuật toán mic, dịch vụ nhận dạng hệ điều hành hoặc bộ đối chiếu điểm của phiên đọc.

### Cách kiểm lại

Chạy tại thư mục dự án với Node 24 và môi trường Python của [phòng thử âm thanh](GIONG_DOC_VA_TIENG_ON.md). Phiên bản đã dùng và mã băm nguồn nằm trong báo cáo. [Ghi chú quyền sử dụng mô hình](QUYEN_SU_DUNG_MO_HINH.md) cần được xem trước khi cân nhắc triển khai.

```powershell
$python = ".\.cache\reading-research\.venv\Scripts\python.exe"
& $python -B -m unittest discover -s scripts -p "test_viread_quiet_retry.py" -v
# Chỉ cần khi thiếu tệp công khai, bước này có truy cập mạng.
& $python -B scripts/benchmark_viread_quiet_retry.py --prepare
# Phát lại ngoại tuyến. Chỉ ghi báo cáo tổng hợp vào bộ nhớ đệm nghiên cứu.
& $python -B scripts/benchmark_viread_quiet_retry.py --output .cache/reading-research/quiet-retry-recheck.json
Get-FileHash docs/research/viread-reading-lab/speech-quiet-retry.json, .cache/reading-research/quiet-retry-recheck.json
# Chạy sau khi đã chuẩn bị mô hình Silero và Earshot theo hướng dẫn âm thanh.
& $python -B scripts/test_viread_quiet_vad.py -v
& $python -B scripts/benchmark_viread_quiet_vad.py --output .cache/reading-research/quiet-vad-recheck.json
```

[Bài kiểm tự động](../../../scripts/test_viread_quiet_retry.py) kiểm số lượt, năng lượng và mốc trộn, điều kiện giữ hoặc bỏ, phân biệt sai thanh, đối chứng loa, giới hạn dữ liệu trao đổi và xử lý trường hợp dữ liệu thiếu. Chỉ so từng byte khi cùng phiên bản, cùng mã nguồn và quy ước xuống dòng.
