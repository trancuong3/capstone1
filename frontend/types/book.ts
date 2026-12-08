import type { UUID } from "@/types/profile";

export type BookLifecycleStatus = "ACTIVE" | "RETIRED";

export type BookVisibilityScope = "CATALOG" | "PARENT_PRIVATE";

// Dữ liệu rút gọn của cuốn sách dùng trong thư viện và các kết quả tìm kiếm.
export interface BookListItemDTO {
  readonly id: UUID;
  readonly name?: string | null;
  readonly title: string;
  readonly author: string | null;
  readonly min_grade: number;
  readonly max_grade: number;
  readonly lifecycle_status: BookLifecycleStatus;
  readonly visibility_scope?: BookVisibilityScope;
  readonly cover_url?: string | null;
  readonly cover_source_type?: string | null;
}

// Parent-facing preview metadata is delivered through BookPagePreviewDTO.
// This keeps mutable Admin/OCR fields out of the detail contract.
export type BookDetailDTO = BookListItemDTO;

export interface BookPagePreviewDTO {
  readonly page_id: UUID;
  readonly page_number: number;
  readonly lifecycle_status: BookLifecycleStatus;
  readonly current_verified_revision_id: UUID;
  readonly preview_url: string;
}

// Các trường truy vấn mà màn thư viện có thể gửi cho bộ lọc phía API.
export interface BookCatalogQuery {
  readonly search?: string;
  readonly author?: string;
  readonly grade?: number;
  readonly include_private?: boolean;
}
