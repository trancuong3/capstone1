import type { Metadata } from "next";

import { BookLibraryScreen } from "@/components/books/book-library-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { viMessages } from "@/messages/vi";

export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(
      messages,
      viMessages,
      locale,
      "books.catalog.title",
    ),
  };
}

// Mở thư viện để phụ huynh tìm sách và chọn cuốn phù hợp với hồ sơ bé đang dùng.
export default function BooksPage() {
  return <BookLibraryScreen />;
}
