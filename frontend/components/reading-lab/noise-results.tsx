"use client";

import { useState } from "react";
import {
  ACTIVITY_ROWS,
  REGIONAL_TRIALS,
  AGREEMENT,
  NOISE_GROUPS,
  NOISE_TRIALS,
} from "@/lib/reading-lab/noise-results";

function difference(value: number) {
  if (!value) return "Bằng nhau";
  return (value > 0 ? "Thêm " : "Bớt ") + Math.abs(value) + " lỗi";
}

export function NoiseResults() {
  const [index, setIndex] = useState(0);
  const [, place, units] = NOISE_GROUPS[index];
  const errors = NOISE_TRIALS[0].errors[index];
  const differenceCount = NOISE_TRIALS[1].errors[index] - errors;
  return (
    <section
      aria-labelledby="filter-study"
      className="mt-7 border-t border-[#d4e2d6] pt-6"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <p className="text-sm font-extrabold text-primary">
            Thử nghiệm nhận dạng tiếng Việt
          </p>
          <h3
            id="filter-study"
            className="mt-1 text-2xl font-black tracking-tight"
          >
            Bộ lọc có giúp máy nghe đúng?
          </h3>
        </div>
        <label className="grid min-w-0 gap-1 text-sm font-bold">
          Môi trường âm thanh
          <select
            className="min-h-12 w-full min-w-0 rounded-xl border border-border bg-canvas px-3 text-base"
            value={index}
            onChange={(event) => setIndex(Number(event.target.value))}
          >
            {NOISE_GROUPS.map(([id, name], i) => (
              <option key={id} value={i}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="mt-3 leading-relaxed text-muted">
        Cùng 60 câu tiếng Việt, mỗi câu thử trong sáu điều kiện. Chọn một môi
        trường để xem số lần máy thêm, bớt hoặc thay một tiếng.
      </p>
      <div
        role="status"
        className="my-4 rounded-2xl bg-[#edf5e9] px-4 py-3 text-sm font-bold leading-relaxed text-primary-hover"
      >
        {place} · DPDFNet2 có {NOISE_TRIALS[1].errors[index]} lỗi trên{" "}
        {units.toLocaleString("vi-VN")} tiếng. {difference(differenceCount)} so
        với âm gốc.
      </div>
      <table className="w-full table-fixed text-left text-sm tabular-nums">
        <caption className="sr-only">
          Số lỗi nhận dạng trong điều kiện {place}, trên {units} tiếng
        </caption>
        <thead className="text-muted">
          <tr>
            <th className="w-[46%] pb-2 font-bold">Cấu hình</th>
            <th className="w-[18%] pb-2 text-end font-bold">Số lỗi</th>
            <th className="pb-2 text-end font-bold">So với gốc</th>
          </tr>
        </thead>
        <tbody>
          {NOISE_TRIALS.map((row, i) => {
            const diff = row.errors[index] - errors;
            return (
              <tr key={row.id} className="border-t border-[#dce5da]">
                <th
                  scope="row"
                  className="break-words py-2 pe-1 font-extrabold"
                >
                  {row.name}
                  <span className="block text-xs font-medium text-muted">
                    {row.config}
                  </span>
                </th>
                <td className="text-end font-black">{row.errors[index]}</td>
                <td
                  className={
                    "text-end font-bold " +
                    (diff > 0
                      ? "text-[#905113]"
                      : diff < 0
                        ? "text-primary-hover"
                        : "text-muted")
                  }
                >
                  {i === 0 ? "Mốc" : difference(diff)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        DPDFNet2 được chọn trước trên 24 câu khác. Trong 360 lượt kiểm tra, 30
        lượt ít lỗi hơn, 21 lượt nhiều lỗi hơn và 309 lượt giữ nguyên. Chênh
        lệch chung chưa đủ chắc để bật tự động.
      </p>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Nguồn giọng đọc từ FLEURS, tiếng nền từ DEMAND. Mô hình nhận dạng từng
        học từ FLEURS. Chưa có kiểm chứng riêng trên trẻ vùng núi. Wiener, hai
        bản FastEnhancer và GigaEdge là thử nghiệm bổ sung trên cùng bộ câu.
      </p>
      <section
        aria-labelledby="regional-results"
        className="mt-7 border-t border-[#d4e2d6] pt-6"
      >
        <h3
          id="regional-results"
          className="text-2xl font-black tracking-tight"
        >
          Giọng vùng miền có được nghe rõ hơn?
        </h3>
        <p className="mt-2 leading-relaxed text-muted">
          So cùng đoạn phỏng vấn trước và sau lọc DPDFNet2. Mẫu ViMD có ba đoạn
          ở mỗi tỉnh, thành theo 63 địa phương năm 2024. Nhóm 14 tỉnh phía Bắc
          nằm trong mẫu chung.
        </p>
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {REGIONAL_TRIALS.map((row) => (
            <li key={row.id} className="rounded-2xl bg-[#f6f7ef] p-4">
              <h4 className="font-black">{row.label}</h4>
              <p className="mt-1 text-sm text-muted">
                {row.clips} đoạn · {row.units.toLocaleString("vi-VN")} tiếng
              </p>
              <p className="mt-3 text-lg font-black tabular-nums">
                Từ {row.original} xuống {row.filtered} lỗi
              </p>
              <p className="mt-1 text-sm leading-relaxed text-muted">
                Khoảng tin cậy 95% cho mức thay đổi từ{" "}
                {row.interval[0].toLocaleString("vi-VN", {
                  maximumFractionDigits: 4,
                })}{" "}
                đến +
                {row.interval[1].toLocaleString("vi-VN", {
                  maximumFractionDigits: 4,
                })}{" "}
                điểm phần trăm.
              </p>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-sm leading-relaxed text-muted">
          Cả hai khoảng đều chứa 0. Chưa thể khẳng định bộ lọc giúp giảm lỗi.
          Đây là lời phỏng vấn, chưa xác minh độ tuổi. Nơi ghi âm không cho biết
          tiếng mẹ đẻ của người nói.
        </p>
        <div className="mt-4 rounded-2xl bg-[#fff7e5] p-4 text-[#63411c]">
          <h4 className="text-lg font-black">
            Hai lần máy chép giống nhau thì có tin được không?
          </h4>
          <p className="mt-1 text-sm leading-relaxed">
            Cùng một mô hình, hai cách giải mã. Trong{" "}
            {AGREEMENT.identical_clips} đoạn có bản chép trùng nhau,{" "}
            {AGREEMENT.identical_with_errors} đoạn vẫn có lỗi. Trong{" "}
            {AGREEMENT.flagged_emitted} tiếng bị đánh dấu vì hai bản khác nhau,{" "}
            {AGREEMENT.flagged_correct} tiếng của bản chính vốn đã đúng.
          </p>
          <p className="mt-2 text-sm font-bold">
            ViRead không bắt bé đọc lại chỉ vì hai bản chép khác nhau.
          </p>
        </div>
      </section>
      <h3 className="mt-7 border-t border-[#d4e2d6] pt-6 text-2xl font-black tracking-tight">
        Khi nào nên bắt đầu nghe?
      </h3>
      <p className="mt-2 leading-relaxed text-muted">
        Máy có thể nhầm tiếng nền là lúc bắt đầu nói. Trong 200 đoạn nền, Silero
        ở ngưỡng 0,5 báo có hoạt động ở 9 đoạn. Earshot báo ở 69 đoạn, còn bộ đo
        năng lượng của ViRead báo ở 182 đoạn.
      </p>
      <table className="mt-4 w-full table-fixed text-sm tabular-nums">
        <caption className="mb-2 text-left text-sm text-muted">
          Số đoạn có ít nhất 90 ms hoạt động. Cột nền càng thấp càng tốt. Hai
          cột còn lại càng cao càng tốt.
        </caption>
        <thead>
          <tr>
            <th className="w-[36%] pb-2 text-left">Bộ dò</th>
            <th className="pb-2 text-end">
              Nền
              <br />
              /200
            </th>
            <th className="pb-2 text-end">
              Câu
              <br />
              /360
            </th>
            <th className="pb-2 text-end">
              Tiếng lẻ
              <br />
              /16
            </th>
          </tr>
        </thead>
        <tbody>
          {ACTIVITY_ROWS.map(([id, label, ambient, speech, short]) => (
            <tr key={id} className="border-t border-[#dce5da]">
              <th className="py-2 text-left font-bold" scope="row">
                {label}
              </th>
              <td className="text-end">{ambient}</td>
              <td className="text-end">{speech}</td>
              <td className="text-end">{short}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        Nền lấy từ năm môi trường, có thể lẫn tiếng người. 16 lượt tiếng lẻ chỉ
        dùng hai mẫu “thức” và “thực”. Khi phát riêng giọng người khác, cả sáu
        cấu hình đều báo có lời nói ở 16/16 lượt. Bộ dò không xác định ai đang
        đọc.
      </p>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Trong 139 cặp phát lại, dùng Earshot để giảm lượt chép tạm giúp bớt 47
        trong 2.519 lượt. Nhưng ở 13 trong 72 câu thử có giọng đọc từ FLEURS,
        chữ đầu xuất hiện muộn hơn, có lần tới 1,5 giây theo mốc âm thanh.
        ViRead giữ nhịp chép cũ khi bé đọc. Bạn có thể thử riêng bộ dò ở mục
        “Máy nghe gì?”.
      </p>
    </section>
  );
}
