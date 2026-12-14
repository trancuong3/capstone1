import type { ReactNode } from "react";
import { ParentKaraokeServicesProvider } from "@/components/karaoke/karaoke-services-provider";

/** Cấp adapter thư viện/phát nhạc cho các trang karaoke của phụ huynh và trẻ. */
export default function KaraokeLayout({ children }: { children: ReactNode }) {
  // Các trang danh sách và hát dùng chung dịch vụ của phụ huynh. Mỗi màn hình vẫn chờ xác minh
  // hồ sơ bé trước khi lấy dữ liệu.
  return (
    <ParentKaraokeServicesProvider>{children}</ParentKaraokeServicesProvider>
  );
}
