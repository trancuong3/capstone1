import type {
  BookCatalogQuery,
  BookDetailDTO,
  BookListItemDTO,
  BookPagePreviewDTO,
} from "@/types/book";
import { z } from "zod";

import { apiQuery, requestApi } from "@/lib/api/api-client";

export interface BookService {
  list(
    query?: BookCatalogQuery,
    signal?: AbortSignal,
  ): Promise<BookListItemDTO[]>;
  get(bookId: string, signal?: AbortSignal): Promise<BookDetailDTO>;
  listPages(
    bookId: string,
    signal?: AbortSignal,
  ): Promise<BookPagePreviewDTO[]>;
}

// Kiểm dữ liệu hiển thị của sách, gồm thông tin lớp, phạm vi truy cập và ảnh bìa tùy chọn.
export const bookDtoSchema = z.object({
  // PostgreSQL/Pydantic UUIDs do not require RFC version/variant bits.
  // Keep the canonical hex format and the stored ID without rewriting it.
  id: z.guid(),
  title: z.string(),
  name: z.string().nullable().optional(),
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
  page_id: z.uuid(),
  page_number: z.number().int().positive(),
  lifecycle_status: z.literal("ACTIVE"),
  current_verified_revision_id: z.uuid(),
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
    list: (query, signal) =>
      requestApi(
        `/books/catalog${apiQuery({
          search: query?.search,
          author: query?.author,
          grade: query?.grade,
          include_private: query?.include_private ? "true" : undefined,
        })}`,
        z.array(parentBookSchema),
        signal,
      ),
    get: (bookId, signal) =>
      requestApi(
        `/books/catalog/${encodeURIComponent(bookId)}`,
        parentBookSchema,
        signal,
      ),
    listPages: (bookId, signal) =>
      requestApi(
        `/books/catalog/${encodeURIComponent(bookId)}/preview`,
        z.array(previewSchema),
        signal,
      ),
  };
}
