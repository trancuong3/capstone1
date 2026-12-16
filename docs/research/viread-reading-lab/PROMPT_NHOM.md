# Nhiệm vụ cộng tác viên ViRead

Bạn phụ trách riêng **nghiên cứu thực địa và nhu cầu trường học** cho ViRead, ứng dụng hỗ trợ trẻ khó đọc tiếng Việt, đặc biệt trẻ vùng núi và trẻ học trong lớp ồn. Nhóm sản phẩm đang giữ phần mã, OCR, âm thanh và giao diện. Không làm lại các thử nghiệm kỹ thuật của nhóm.

1. Kiểm tra `git status`, giữ nguyên mọi thay đổi chưa lưu. Khi thư mục làm việc đã sẵn sàng, chạy `git switch main`, `git pull --ff-only origin main`, rồi `git switch -c research/field-pilot`.
2. Đọc `AGENTS.md`, [tổng quan ViRead](README.md), [phiếu thí điểm](thi-diem/Phieu-thi-diem-ViRead.pdf) và xem [bản thử đã chốt](thi-diem/Doc-thu-AB.html). Chỉ thêm tệp trong `docs/research/field-pilot/`. Không sửa mã, cấu hình, dữ liệu hay quy trình A/B hiện tại.
3. Chuẩn bị bốn đầu ra bằng tiếng Việt để nhóm có thể dùng khi làm việc với trường.

| Tệp | Nội dung cần bàn giao |
| --- | --- |
| `01-phong-van.md` | Kịch bản hỏi giáo viên và phụ huynh về một buổi đọc gần nhất. Tránh câu hỏi gợi ý câu trả lời. Phân biệt lúc em đang ghép vần, chưa hiểu nghĩa hoặc đang đợi máy. |
| `02-dieu-kien-truong.md` | Phiếu ghi thiết bị, khả năng tải bài trước, mạng, tiếng ồn, số em dùng chung máy và điều kiện hỗ trợ tiếng Việt tại từng điểm trường. |
| `03-danh-gia.md` | Đề xuất bổ sung cho vòng thử mới. Xác định cách đo hiểu bài, chạm lại lúc máy bận, nhắc đọc lại oan, bỏ sót và số lượt máy chưa đủ bằng chứng. Nêu mẫu số, cách hai người chấm độc lập xử lý bất đồng và điều kiện dừng. Không thay bản A/B đã chốt. |
| `04-nhu-cau-va-chi-phi.md` | Lập bảng người dùng, người ra quyết định, bên có thể trả tiền, thời gian soạn bài và chi phí hỗ trợ mỗi lớp. Nêu điều kiện bác bỏ từng giả thuyết và gợi ý năm quyết định cần nhóm sản phẩm chốt. |

4. Tách rõ giả thuyết, nguồn công khai và dữ liệu đã xác minh. Ghi liên kết gốc cùng ngày tra cứu. Khi chưa có số liệu thực địa, để trống ô kết quả. Không suy đoán năng lực theo vùng miền. Không tự liên hệ trường, quay hình, ghi âm, thu thông tin nhận dạng trẻ hoặc dùng tài khoản thật.
5. Kiểm tra đường dẫn, chỉ đưa bốn tệp mới vào commit. Đẩy nhánh `research/field-pilot`, mở PR vào `main` và gửi lại liên kết kèm năm quyết định ưu tiên. Không tự hợp nhất.
