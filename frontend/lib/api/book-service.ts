import type {
  BookCatalogQuery,
  BookDetailDTO,
  BookListItemDTO,
  BookPagePreviewDTO,
} from "@/types/book";
import { z } from "zod";

import { apiQuery, requestApi } from "@/lib/api/api-client";

// Keep the catalog, detail and verified page range warm for one short trip
// through the reader. The shared GET cache scopes by actor and locale and
// evicts /books on mutations. No signed URLs are written to persistent storage.
const BOOK_READ_TTL_MS = 60_000;

export interface BookService {
  list(query?: BookCatalogQuery): Promise<BookListItemDTO[]>;
  get(bookId: string): Promise<BookDetailDTO>;
  listPages(bookId: string): Promise<BookPagePreviewDTO[]>;
}

// Kiểm dữ liệu hiển thị của sách, gồm thông tin lớp, phạm vi truy cập và ảnh bìa tùy chọn.
export const bookDtoSchema = z.object({
  // PostgreSQL/Pydantic UUIDs do not require RFC version/variant bits.
  // Keep the canonical hex format and the stored ID without rewriting it.
  id: z.guid(),
  title: z.string(),
  author: z.string().nullable(),
  min_grade: z.number().int().min(1).max(5),
  max_grade: z.number().int().min(1).max(5),
  lifecycle_status: z.enum(["ACTIVE", "RETIRED"]),
  visibility_scope: z.enum(["CATALOG", "PARENT_PRIVATE"]).optional(),
  cover_url: z.string().nullable().optional(),
  cover_source_type: z
    .enum(["USER_UPLOAD", "AI_GENERATED", "METADATA_RENDER"])
    .nullable()
    .optional(),
});

const parentBookSchema = bookDtoSchema.refine(
  (book) =>
    book.lifecycle_status === "ACTIVE" && book.min_grade <= book.max_grade,
);
const previewSchema = z.object({
  page_id: z.guid(),
  page_number: z.number().int().positive(),
  lifecycle_status: z.literal("ACTIVE"),
  current_verified_revision_id: z.guid(),
  preview_url: z.url().refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }),
});

// Đóng gói tìm kiếm, lấy chi tiết và tải trang xem trước qua API thư viện.
export function createBookService(): BookService {
  return {
    list: (query) =>
      requestApi(
        `/books/catalog${apiQuery({
          search: query?.search || undefined,
          author: query?.author,
          grade: query?.grade,
          include_private: query?.include_private ? "true" : undefined,
        })}`,
        z.array(parentBookSchema),
        undefined,
        { cacheTtlMs: BOOK_READ_TTL_MS },
      ),
    get: (bookId) =>
      requestApi(
        `/books/catalog/${encodeURIComponent(bookId)}`,
        parentBookSchema,
        undefined,
        {
          cacheTtlMs: BOOK_READ_TTL_MS,
          cachedListItem: {
            path: "/books/catalog?include_private=true",
            id: bookId,
          },
        },
      ),
    listPages: (bookId) =>
      requestApi(
        `/books/catalog/${encodeURIComponent(bookId)}/preview`,
        z.array(previewSchema),
        undefined,
        { cacheTtlMs: BOOK_READ_TTL_MS },
      ),
  };
}
