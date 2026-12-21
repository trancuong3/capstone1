"use client";

import { PHONE_ORIENTATION as photo } from "@/lib/reading-lab/noise-results";
import { NoiseResults } from "./noise-results";
import { EvidenceComparison } from "./evidence-comparison";
import { OcrExamples } from "./ocr-examples";

const measurements = [
  {
    name: "Phản hồi câu hỏi",
    unit: "mili giây",
    before: 2034,
    after: 169.5,
    digits: 1,
    scope:
      "Trung vị 6 lượt trên trình duyệt, ba lượt máy tính và ba lượt điện thoại mô phỏng. Dịch vụ chấm trả lời sau 100 ms. Đo đến khi có kết quả trong giao diện.",
  },
  {
    name: "Ảnh điện thoại bị xoay hoặc lật",
    unit: "lỗi ký tự",
    before: photo.before_errors,
    after: photo.after_errors,
    digits: 0,
    scope: `Thử thách có chủ đích với 4 trang tự soạn × 8 hướng ảnh, tổng cộng ${photo.chars.toLocaleString("vi-VN")} ký tự. Bộ nhận dạng chính giữ nguyên. Sửa cách mở ảnh giúp đặt đúng góc ${photo.after_correct}/${photo.count} ảnh kiểm tra hình học, trước đó là ${photo.before_correct}/${photo.count}. Ảnh vốn đúng chiều giữ nguyên kết quả.`,
  },
  {
    name: "Nhận chữ dự phòng",
    unit: "lỗi ký tự",
    before: 96,
    after: 75,
    digits: 0,
    scope:
      "Tesseract tiếng Việt trên 63 ảnh tổng hợp, tổng cộng 5.752 ký tự tham chiếu. Bộ đọc chính dùng ba công cụ cho kết quả tương đương trước và sau sửa.",
  },
  {
    name: "Nhận chữ khi ảnh nhiễu · lần thử trước",
    unit: "lỗi ký tự",
    before: 389,
    after: 158,
    digits: 0,
    scope:
      "Tesseract trên 48 ảnh đã thêm nhiễu bằng chương trình. Số trang không trả được chữ giảm từ 3 xuống 0.",
  },
];
export function LabResults() {
  return (
    <section
      aria-labelledby="measure-heading"
      className="rounded-[26px] border border-[#d4e2d6] bg-white p-5 sm:p-8"
    >
      <p className="mb-1 font-extrabold text-primary">Thử nghiệm kỹ thuật</p>
      <h2
        id="measure-heading"
        className="text-[28px] leading-tight font-black tracking-tight"
      >
        Trước và sau khi chỉnh ViRead
      </h2>
      <p className="mt-2 max-w-3xl leading-relaxed text-muted">
        Các phép thử này đo cách hệ thống xử lý hình và tiếng. Chưa có kết luận
        về tiến bộ của trẻ.
      </p>
      <EvidenceComparison />
      <h3 className="text-xl font-black">Các mốc thử trước đây</h3>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Mỗi hàng dùng bộ mẫu và thang đo riêng. Giá trị thấp hơn là tốt hơn.
      </p>
      <ul className="mt-6 grid gap-4">
        {measurements.map((m) => (
          <li
            key={m.name}
            className="grid gap-5 rounded-[20px] bg-[#f6f7ef] px-5 py-5 md:grid-cols-[1fr_1fr] md:items-center"
          >
            <div>
              <h3 className="text-lg font-black">{m.name}</h3>
              <p className="mt-1 text-sm leading-relaxed text-muted">
                {m.scope}
              </p>
            </div>
            <div className="space-y-2">
              {[m.before, m.after].map((v, i) => (
                <div
                  key={i}
                  className="grid grid-cols-[3rem_1fr_minmax(6rem,auto)] items-center gap-2 text-sm"
                >
                  <span>{i ? "Sau" : "Trước"}</span>
                  <div className="rounded-full bg-[#e0e7da]">
                    <div
                      className={`h-3 rounded-full ${i ? "bg-primary" : "bg-[#7f947f]"}`}
                      style={{ width: (v / m.before) * 100 + "%" }}
                    />
                  </div>
                  <strong className="text-end tabular-nums">
                    {v.toLocaleString("vi-VN", {
                      maximumFractionDigits: m.digits,
                    })}{" "}
                    {m.unit}
                  </strong>
                </div>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <OcrExamples />
      <NoiseResults />
      <p className="mt-5 rounded-2xl border border-[#eddfbb] bg-[#fff9e9] p-4 text-sm leading-relaxed text-[#664b19]">
        <strong>Câu hỏi nghiên cứu tiếp theo</strong> · Khi được bỏ qua một
        tiếng máy nghe chưa rõ và quay lại sau, trẻ có cần đọc lại ít lần hơn mà
        vẫn hiểu câu chuyện không?
      </p>
    </section>
  );
}
