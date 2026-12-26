import type {
  AdminBookCreateDTO,
  AdminBookDTO,
  AdminBookListItemUI,
  AdminBookQueryUI,
  AdminBookUpdateDTO,
  StatusPatchDTO,
} from "@/types/admin";
import { z } from "zod";
import { apiQuery, requestApi } from "@/lib/api/api-client";
const adminBookDtoSchema = z.object({
  id: z.guid(),
  name: z.string().nullable(),
  title: z.string(),
  author: z.string().nullable(),
  min_grade: z.number().int(),
  max_grade: z.number().int(),
  lifecycle_status: z.enum(["ACTIVE", "RETIRED"]),
  cover_url: z.string().nullable().optional(),
  cover_source_type: z.string().nullable().optional(),
});
const adminBookSoftDeleteSchema = z.object({
  book_id: z.guid(),
  is_deleted: z.literal(true),
});

export interface AdminBookService {
  list(query?: AdminBookQueryUI): Promise<readonly AdminBookListItemUI[]>;
  get(bookId: string, signal?: AbortSignal): Promise<AdminBookDTO>;
  create(request: AdminBookCreateDTO): Promise<AdminBookDTO>;
  update(bookId: string, request: AdminBookUpdateDTO): Promise<AdminBookDTO>;
  updateStatus(bookId: string, request: StatusPatchDTO): Promise<AdminBookDTO>;
  delete(bookId: string): Promise<{ book_id: string; is_deleted: true }>;
}

// Giữ các truy vấn và thao tác ghi kho sách sau một hợp đồng API đã kiểm tra dữ liệu phản hồi.
export function createAdminBookService(): AdminBookService {
  return {
    list: (query) =>
      requestApi(
        `/books/admin/catalog${apiQuery({ search: query?.search, lifecycle_status: query?.lifecycle_status, verification_status: query?.verification_status })}`,
        z.array(
          z.object({
            book: adminBookDtoSchema,
            page_count: z.number().int().nonnegative(),
            processing_count: z.number().int().nonnegative(),
            needs_review_count: z.number().int().nonnegative(),
            verified_count: z.number().int().nonnegative(),
            parent_catalog_eligible: z.boolean(),
          }),
        ),
        undefined,
        // The current admin grant and catalog state must be checked again.
        { bypassCache: true },
      ),
    get: (bookId, signal) =>
      requestApi(
        `/books/admin/catalog/${encodeURIComponent(bookId)}`,
        adminBookDtoSchema
          .extend({ next_page_number: z.number().int().positive().optional() })
          .refine((book) => book.id === bookId),
        signal,
        { bypassCache: true },
      ),
    create: (request) =>
      requestApi("/books/admin/catalog", adminBookDtoSchema, undefined, {
        method: "POST",
        body: {
          name: request.name.trim(),
          title: request.title.trim(),
          author: request.author?.trim() || null,
          min_grade: request.min_grade,
          max_grade: request.max_grade,
        },
      }),
    update: (bookId, request) =>
      requestApi(
        `/books/admin/catalog/${encodeURIComponent(bookId)}`,
        adminBookDtoSchema.refine((book) => book.id === bookId),
        undefined,
        {
          method: "PUT",
          body: {
            name: request.name.trim(),
            title: request.title.trim(),
            author: request.author?.trim() || null,
            min_grade: request.min_grade,
            max_grade: request.max_grade,
          },
        },
      ),
    // Đổi vòng đời bằng endpoint riêng để giữ nguyên metadata và nội dung sách.
    updateStatus: (bookId, request) =>
      requestApi(
        `/books/admin/catalog/${encodeURIComponent(bookId)}/status`,
        adminBookDtoSchema.refine((book) => book.id === bookId),
        undefined,
        { method: "PATCH", body: { status: request.status } },
      ),
    delete: (bookId) =>
      requestApi(
        `/books/admin/catalog/${encodeURIComponent(bookId)}`,
        adminBookSoftDeleteSchema.refine((result) => result.book_id === bookId),
        undefined,
        { method: "DELETE" },
      ),
  };
}
