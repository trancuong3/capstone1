"""Business rules and Admin authorization for book metadata mutations."""
from __future__ import annotations

from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError, InterfaceError, OperationalError, SQLAlchemyError

from app.repositories.admin_book_repository import AdminBookRepository
from app.schemas.admin_book import AdminBookSoftDeleteResponse, AdminBookWriteRequest
from app.schemas.book import AdminBookMetadataResponse
from app.services.tts_audio_cache_service import invalidate_tts_cache_best_effort


# Thực thi quyền quản trị và quy tắc thay đổi metadata, trạng thái phát hành và xóa mềm sách thư
# viện.
class AdminBookService:
    def __init__(self, repository: AdminBookRepository):
        self.repository = repository

    async def require_admin(self, actor_id: UUID) -> None:
        if await self.repository.role(actor_id) != "admin":
            raise HTTPException(status_code=403, detail="Admin access required")

    @staticmethod
    def validate_required_name(payload: AdminBookWriteRequest) -> None:
        if not isinstance(payload.name, str) or not payload.name.strip():
            raise HTTPException(status_code=422, detail="Vui lòng nhập tên sách.")

    # Xác minh quyền và tên sách trước khi lưu để phản hồi lỗi dữ liệu đúng với form tạo sách.
    async def create(
        self, actor_id: UUID, payload: AdminBookWriteRequest
    ) -> AdminBookMetadataResponse:
        await self.require_admin(actor_id)
        self.validate_required_name(payload)
        try:
            book = await self.repository.create(
                actor_id=actor_id,
                values=payload.model_dump(),
            )
            return AdminBookMetadataResponse.model_validate(book)
        except IntegrityError:
            raise HTTPException(
                status_code=409,
                detail="Could not create book with the current database constraints",
            ) from None
        except (OperationalError, InterfaceError):
            raise
        except SQLAlchemyError:
            raise HTTPException(
                status_code=500,
                detail="Không thể tạo sách lúc này. Vui lòng thử lại.",
            ) from None

    # Cập nhật metadata trên bản ghi hiện có, giữ định danh để nội dung và lịch sử tiếp tục tham
    # chiếu cùng cuốn sách.
    async def update(
        self, actor_id: UUID, book_id: UUID, payload: AdminBookWriteRequest
    ) -> AdminBookMetadataResponse:
        await self.require_admin(actor_id)
        self.validate_required_name(payload)
        try:
            book = await self.repository.get(book_id)
            if book is None:
                raise HTTPException(status_code=404, detail="Resource not found")
            updated = await self.repository.update_metadata(
                book,
                values=payload.model_dump(),
            )
            return AdminBookMetadataResponse.model_validate(updated)
        except HTTPException:
            raise
        except (OperationalError, InterfaceError):
            raise
        except SQLAlchemyError:
            raise HTTPException(
                status_code=500,
                detail="Không thể cập nhật sách lúc này. Vui lòng thử lại.",
            ) from None

    # Chỉ kích hoạt sách đủ metadata và có bằng chứng duyệt toàn bộ trang hiện tại. Khi ngừng phát
    # hành, làm mất hiệu lực cache giọng đọc liên quan.
    async def update_lifecycle(
        self, actor_id: UUID, book_id: UUID, status: str
    ) -> AdminBookMetadataResponse:
        await self.require_admin(actor_id)
        try:
            book = await self.repository.get(book_id)
            if book is None:
                raise HTTPException(status_code=404, detail="Resource not found")

            if status == "ACTIVE":
                name = book.Name.strip() if isinstance(getattr(book, "Name", None), str) else ""
                title = book.Title.strip() if isinstance(book.Title, str) else ""
                min_grade = book.MinGrade
                max_grade = book.MaxGrade
                if (
                    not name
                    or not title
                    or not isinstance(min_grade, int)
                    or not isinstance(max_grade, int)
                    or min_grade < 1
                    or min_grade > 5
                    or max_grade < 1
                    or max_grade > 5
                    or min_grade > max_grade
                ):
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "code": "INVALID_BOOK_METADATA",
                            "message": "Hãy sửa tên sách, tiêu đề và khoảng lớp hợp lệ trước khi kích hoạt sách.",
                        },
                    )
                if not await self.repository.is_ready_for_children(book_id):
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "BOOK_BLOCKED_BY_CHILD_SAFETY",
                            "message": (
                                "Sách chưa thể vào thư viện trẻ em. Tất cả trang phải có OCR VERIFIED "
                                "và Child Safety đã xác nhận trên đúng nội dung hiện tại."
                            ),
                        },
                    )

            updated = await self.repository.set_lifecycle(book, status)
            response = AdminBookMetadataResponse.model_validate(updated)
            if status == "RETIRED":
                await invalidate_tts_cache_best_effort(
                    getattr(self.repository, "db", None),
                    book_id=book_id,
                    commit=True,
                )
            return response
        except HTTPException:
            raise
        except (OperationalError, InterfaceError):
            raise
        except SQLAlchemyError:
            raise HTTPException(
                status_code=500,
                detail="Không thể cập nhật trạng thái sách lúc này. Vui lòng thử lại.",
            ) from None

    # Ủy quyền xóa mềm cho repository rồi vô hiệu hóa cache giọng đọc theo cuốn đã gỡ.
    async def soft_delete(
        self, actor_id: UUID, book_id: UUID
    ) -> AdminBookSoftDeleteResponse:
        await self.require_admin(actor_id)
        try:
            deleted = await self.repository.soft_delete(book_id, actor_id=actor_id)
            if not deleted:
                raise HTTPException(status_code=404, detail="Resource not found")
            await invalidate_tts_cache_best_effort(
                getattr(self.repository, "db", None),
                book_id=book_id,
                commit=True,
            )
            return AdminBookSoftDeleteResponse(book_id=book_id, is_deleted=True)
        except HTTPException:
            raise
        except (OperationalError, InterfaceError):
            raise
        except SQLAlchemyError:
            raise HTTPException(
                status_code=500,
                detail="Không thể xóa sách lúc này. Vui lòng thử lại.",
            ) from None
