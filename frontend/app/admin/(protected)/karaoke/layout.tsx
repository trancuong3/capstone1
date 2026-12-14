import type { ReactNode } from "react";
import { KaraokeServicesProvider } from "@/components/karaoke/karaoke-services-provider";

/** Cấp adapter quản trị karaoke cho các trang tạo, sửa và xuất bản bài. */
export default function KaraokeLayout({ children }: { children: ReactNode }) {
  // Đổi từ danh sách sang tạo hoặc sửa vẫn dùng cùng dịch vụ quản trị. Phiên xử lý và hàng đợi
  // lưu thuộc từng bài.
  return <KaraokeServicesProvider>{children}</KaraokeServicesProvider>;
}
