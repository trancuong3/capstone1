import type { ReportDateWindow } from "@/types/reports";

// Đọc hai ngày biên như một cặp để phân biệt kỳ chỉ định, lựa chọn kỳ mặc định và khoảng ngày không
// hợp lệ.
export function parseProgressPeriod(
  start?: string | string[],
  end?: string | string[],
): ReportDateWindow | null | "invalid" {
  if (start === undefined && end === undefined) return null;
  // Đổi ngày qua UTC rồi so lại chuỗi để loại ngày không tồn tại mà trình duyệt có thể tự
  // chuyển sang tháng kế tiếp.
  const validDate = (value: unknown): value is string =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!validDate(start) || !validDate(end) || end < start) return "invalid";
  return {
    period_start: start,
    period_end: end,
    days: Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1,
    timezone: "Asia/Ho_Chi_Minh",
  };
}

// Tạo đường dẫn có mã bé và kỳ đã chọn để người dùng có thể quay lại đúng báo cáo.
export function progressHref(
  childId: string,
  period?: Pick<ReportDateWindow, "period_start" | "period_end">,
): string {
  const query = new URLSearchParams({ childId });
  if (period) {
    query.set("period_start", period.period_start);
    query.set("period_end", period.period_end);
  }
  return `/reports?${query.toString()}`;
}

// Thời lượng lưu bằng mili giây. Hiển thị riêng trường hợp chưa có dữ liệu để phụ huynh
// không hiểu nhầm là bé đọc 0 giây.
export function formatProgressDuration(value: number | null): string {
  if (value === null) return "Chưa có dữ liệu";
  const totalSeconds = Math.max(0, Math.floor(value / 1000));
  if (totalSeconds < 60) return `${totalSeconds} giây`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes} phút` : `${minutes} phút ${seconds} giây`;
}

export function formatProgressGeneratedAt(value: string): string {
  return new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(value));
}
