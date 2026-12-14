# file: backend/app/models/profile.py
from sqlalchemy import Column, String, SmallInteger, ForeignKey, DateTime, text
from sqlalchemy.dialects.postgresql import UUID, JSONB
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
from app.database.session import Base


# Hồ sơ ứng dụng gắn với tài khoản Supabase Auth qua cùng ID.
# Role xác định khu vực parent/admin; Active quyết định hồ sơ còn được truy cập hay không.
class Profile(Base):
    __tablename__ = "profiles"

    Id = Column("id", UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    # ID hồ sơ trùng ID tài khoản đã xác thực. Quyền trong ứng dụng dựa vào vai trò và trạng
    # thái ở đây, độc lập với tên hiển thị lúc đăng ký.
    Role = Column("role", String, nullable=False)
    DisplayName = Column("displayname", String)
    ContactPhone = Column("contact_phone", String, nullable=True)
    AvatarPath = Column("avatar_path", String, nullable=True)
    CreatedAt = Column("createdat", DateTime(timezone=True), server_default=func.now(), nullable=False)
    Active = Column("active", SmallInteger, nullable=False, server_default=text("1"))

    children = relationship("ChildProfile", back_populates="parent", cascade="all, delete-orphan")


# Hồ sơ học tập của trẻ thuộc một phụ huynh qua ParentId.
# Các API học và karaoke kiểm tra quan hệ sở hữu này trước khi trả hoặc ghi dữ liệu.
class ChildProfile(Base):
    __tablename__ = "childprofiles"

    Id = Column("id", UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    # Mỗi bé có mã riêng để lưu lượt học. Truy vấn theo hồ sơ bé còn phải đối chiếu mã phụ huynh
    # từ phiên hiện tại.
    ParentId = Column("parentid", UUID(as_uuid=True), ForeignKey("profiles.id", ondelete="CASCADE"), nullable=False)
    Alias = Column("alias", String, nullable=False)
    Grade = Column("grade", SmallInteger, nullable=False)
    Settings = Column("settings", JSONB, server_default=text("'{}'::jsonb"), nullable=False)
    AvatarPath = Column("avatar_path", String, nullable=True)
    CreatedAt = Column("createdat", DateTime(timezone=True), server_default=func.now(), nullable=False)

    parent = relationship("Profile", back_populates="children")
