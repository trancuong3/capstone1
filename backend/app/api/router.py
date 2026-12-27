from fastapi import APIRouter

from app.api.routes import (
    admin_ocr,
    book,
    book_content_quality,
    comprehension,
    parent_notifications,
    parent_private_book,
    profile,
    reading,
    reading_management,
    reading_presence,
    system,
    support,
    voice,
)
from app.api.routes import (
    adaptive_learning,
    child_progress,
    memory_game,
    picture_description,
    sentence_shooter,
    tutor_question,
    voice_studio,
)
from app.api.routes import admin_viread_training
from app.api.routes import assistant
from app.api.routes import book_assets
from app.api.routes import co_reading
from app.api.routes import family_pedagogy
from app.api.routes import fluency_prosody
from app.api.routes import global_tasks
from app.api.routes import internal_cron
from app.api.routes import internal_ocr
from app.api.routes import karaoke
from app.api.routes import karaoke_practice
from app.api.routes import karaoke_processing
from app.api.routes import karaoke_simple_import
from app.api.routes import ocr_extraction
from app.api.routes import offline_reading_pack
from app.api.routes import regional_phonetics
from app.api.routes import vocabulary_notebook
from app.api.routes import word_illustration

api_router = APIRouter()
# Các nhóm karaoke tách nhập nhanh, luyện tập, quản lý và job nền.
# Mỗi router/service kiểm tra xác thực và vai trò theo nghiệp vụ trước khi truy cập dữ liệu.
api_router.include_router(karaoke_simple_import.router, prefix="/karaoke", tags=["Karaoke Simple Import"])
api_router.include_router(karaoke_practice.router, prefix="/karaoke", tags=["Karaoke Practice"])
api_router.include_router(karaoke.router, prefix="/karaoke", tags=["Karaoke"])
api_router.include_router(karaoke_processing.router, prefix="/karaoke", tags=["Karaoke processing"])
# Các bài vè, trò luyện từ và báo cáo kỹ năng dùng chung nhóm học thích ứng. Việc lưu một lượt
# hát theo bài vẫn đi qua nhóm karaoke.
api_router.include_router(adaptive_learning.router, prefix="/learning", tags=["Adaptive Learning"])

# Nhóm hồ sơ gồm dữ liệu chủ tài khoản, trẻ sở hữu và các thao tác riêng cho admin.
api_router.include_router(profile.router, prefix="/profiles", tags=["Profiles"])
# Thiết lập mã PIN, hộ chiếu đọc và lời động viên nằm cùng tiền tố với hồ sơ. Mỗi thao tác kiểm
# tra quyền của phụ huynh ở route tương ứng.
api_router.include_router(family_pedagogy.router, prefix="/profiles", tags=["Profiles"])
api_router.include_router(parent_private_book.router, prefix="/books", tags=["Parent Private Books"])
api_router.include_router(book.router, prefix="/books", tags=["Books"])
api_router.include_router(admin_ocr.router, prefix="/books", tags=["Admin OCR"])
api_router.include_router(admin_viread_training.router, prefix="/books", tags=["Admin ViOCR Training"])
api_router.include_router(internal_cron.router, prefix="/internal/cron", tags=["Internal Cron"])
api_router.include_router(internal_ocr.router, prefix="/internal/ocr-jobs", tags=["Internal OCR Worker"])
api_router.include_router(reading.router, prefix="/reading", tags=["Reading"])
api_router.include_router(reading_management.router, prefix="/reading-management", tags=["Reading Management"])
api_router.include_router(
    reading_presence.router,
    prefix="/reading-presence",
    tags=["Reading Presence"],
)
api_router.include_router(
    parent_notifications.router,
    prefix="/parent-notifications",
    tags=["Parent Notifications"],
)
api_router.include_router(
    sentence_shooter.router,
    prefix="/games/sentence-shooter",
    tags=["Sentence Shooter"],
)
api_router.include_router(
    picture_description.router,
    prefix="/games/picture-description",
    tags=["Picture Description"],
)
api_router.include_router(
    memory_game.router,
    prefix="/games/memory",
    tags=["Memory Game"],
)
api_router.include_router(comprehension.router, prefix="/comprehension", tags=["Comprehension"])
api_router.include_router(system.router, prefix="/system", tags=["System"])
api_router.include_router(support.router, prefix="/support", tags=["Support"])
api_router.include_router(assistant.router, prefix="/assistant", tags=["Assistant"])
api_router.include_router(voice.router, prefix="/voice", tags=["Voice"])

api_router.include_router(
    book_content_quality.router,
    prefix="/books",
    tags=["Book Content Quality"],
)

api_router.include_router(tutor_question.router, prefix="/tutor", tags=["AI Tutor"])
api_router.include_router(voice_studio.router, prefix="/voice", tags=["Voice"])
api_router.include_router(child_progress.router, prefix="/tutor", tags=["AI Tutor"])
api_router.include_router(ocr_extraction.router, prefix="/studio/ocr", tags=["Smart Book Studio OCR"])
api_router.include_router(ocr_extraction.studio_router, prefix="/studio", tags=["Smart Book Studio OCR"])
api_router.include_router(book_assets.router, prefix="/studio", tags=["Smart Book Studio Assets"])
api_router.include_router(global_tasks.router, prefix="/studio", tags=["Smart Book Studio Tasks"])
api_router.include_router(
    vocabulary_notebook.router,
    prefix="/vocabulary",
    tags=["Vocabulary Notebook"],
)
api_router.include_router(
    word_illustration.router,
    prefix="/games/word-illustrations",
    tags=["Word Illustrations"],
)
api_router.include_router(
    offline_reading_pack.router,
    prefix="/offline",
    tags=["Offline Reading Pack"],
)
api_router.include_router(
    fluency_prosody.router,
    prefix="/fluency",
    tags=["Fluency Prosody Coach"],
)
api_router.include_router(
    regional_phonetics.router,
    prefix="/dialect",
    tags=["Regional Phonetics"],
)
api_router.include_router(
    co_reading.router,
    prefix="/co-reading",
    tags=["Co-Reading & Parent Narration"],
)
