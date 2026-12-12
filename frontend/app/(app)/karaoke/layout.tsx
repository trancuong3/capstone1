import type { ReactNode } from "react";
import { ParentKaraokeServicesProvider } from "@/components/karaoke/karaoke-services-provider";

/** Cấp adapter thư viện/phát nhạc cho các trang karaoke của phụ huynh và trẻ. */
export default function KaraokeLayout({ children }: { children: ReactNode }) {
  return (
    <ParentKaraokeServicesProvider>{children}</ParentKaraokeServicesProvider>
  );
}
