import type { Metadata } from "next";

import { KaraokeLibraryScreen } from "@/components/karaoke/karaoke-library-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { viMessages } from "@/messages/vi";

/** Tạo metadata trang theo ngôn ngữ hiện tại, dùng từ điển dự phòng khi thiếu bản dịch. */
export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(
      messages,
      viMessages,
      locale,
      "entertainment.karaoke.title",
    ),
    description: translateMessage(
      messages,
      viMessages,
      locale,
      "entertainment.karaoke.subtitle",
    ),
  };
}

interface KaraokePageProps {
  readonly searchParams?: Promise<{
    autoplay?: string | string[];
    mode?: string | string[];
    focus?: string | string[];
    autopilot?: string | string[];
  }>;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Chuyển lựa chọn URL sang thư viện karaoke; quyền parent đã được layout cha kiểm tra. */
export default async function Page(props: KaraokePageProps) {
  const query = await props?.searchParams;
  // Liên kết từ khu vui chơi có thể mở ngay phần đọc vè. Việc tự phát còn phụ thuộc tùy chọn
  // của gia đình trong thư viện.
  const initialMode =
    firstValue(query?.mode) === "magic-chant" ? "magic-chant" : undefined;
  const autoPlay = firstValue(query?.autoplay) === "1";
  return <KaraokeLibraryScreen autoPlay={autoPlay} initialMode={initialMode} />;
}
