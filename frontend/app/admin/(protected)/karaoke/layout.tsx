import type { ReactNode } from "react";
import { KaraokeServicesProvider } from "@/components/karaoke/karaoke-services-provider";

/** Cấp adapter quản trị karaoke cho các trang tạo, sửa và xuất bản bài. */
export default function KaraokeLayout({ children }: { children: ReactNode }) {
  return <KaraokeServicesProvider>{children}</KaraokeServicesProvider>;
}
