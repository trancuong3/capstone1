"""Karaoke business rules, authorization and media/transaction coordination."""
import asyncio
from copy import deepcopy
from datetime import timedelta
import inspect
import logging
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.models.karaoke import utcnow
from app.repositories.karaoke_repository import KaraokeRepository
from app.schemas.karaoke import (
    AdminDetail, AdminList, AdminSongSummary, DraftPreview, Lyrics, MelodyExtractResponse,
    MelodyProfileRead, Playback, SongCard, SongList,
    ValidationIssue, ValidationRead, VersionRead, MAX_AUDIO_BYTES, MAX_COVER_BYTES,
)
from app.services.karaoke_media_service import AudioMetadata, extract_mp3_metadata, inspect_audio, normalize_cover, read_upload
from app.services.karaoke_storage_service import KaraokeStorage, URL_TTL
from app.services.karaoke_lyrics import clear_timings, timing_issues
from app.services.difficult_words_service import (
    normalize_vietnamese_practice_word,
    tokenize_vietnamese_practice_text,
)
from app.services.karaoke_processing_review import (
    clear_review, content_fingerprint, fingerprint, quality_flags, reviewed_current,
)
from app.schemas.karaoke_processing_types import ProcessingReviewRead, ProcessingSummary

logger = logging.getLogger(__name__)
RECOMMENDATION_WINDOW = 200
COVER_SIGNING_CONCURRENCY = 4
META = ("title", "author", "min_grade", "max_grade", "source_note", "usage_note")
ASSETS = ("audio_path", "cover_path", "audio_sha256", "timed_audio_sha256",
          "audio_size_bytes", "duration_ms", "lyrics", "reference_audio_path",
          "reference_audio_sha256", "reference_audio_size_bytes", "reference_duration_ms",
          "requires_processing_review", "origin_job_id")


# Kiểm tra điều kiện nội dung trước khi xuất bản: audio, thông tin nguồn, lời và mốc thời gian.
# Lời phải gắn với SHA-256 của đúng audio đã căn để tránh dùng timing của một tệp khác.
def content_issues(version, *, require_binding=True):
    issues = []
    def issue(code, field, line_id=None):
        issues.append(ValidationIssue(code=code, field=field, line_id=line_id))
    for field, code in (("title", "TITLE_REQUIRED"), ("source_note", "SOURCE_REQUIRED"),
                        ("usage_note", "USAGE_REQUIRED")):
        if not getattr(version, field).strip():
            issue(code, field)
    if not version.audio_path or not version.audio_sha256 or not version.duration_ms:
        issue("AUDIO_REQUIRED", "audio")
    try:
        lyrics = Lyrics.model_validate(version.lyrics)
    except ValidationError:
        issue("CONTENT_INVALID", "lyrics")
        return issues
    if not lyrics.lines:
        issue("LYRICS_REQUIRED", "lyrics")
    issues.extend(timing_issues(lyrics, version.duration_ms))
    # Timing chỉ có giá trị với đúng tệp audio đã được căn.
    if require_binding and version.audio_sha256 != version.timed_audio_sha256:
        issue("TIMING_AUDIO_MISMATCH", "lyrics")
    return issues


def guide_content_issues(version, primary_issues):
    if getattr(version, "audio_layout", None) != "PAIR":
        return []
    if not (version.reference_audio_path and version.reference_audio_sha256
            and version.reference_audio_size_bytes and version.reference_duration_ms):
        return [ValidationIssue(code="GUIDE_MEDIA_UNAVAILABLE", field="media")]
    if version.audio_sha256 == version.reference_audio_sha256:
        return [ValidationIssue(code="KARAOKE_DUPLICATE_AUDIO_SOURCES", field="audio")]
    if any(issue.code == "CONTENT_INVALID" for issue in primary_issues):
        return []
    lyrics = Lyrics.model_validate(version.lyrics)
    # Chỉ hiển thị những mốc vượt giới hạn riêng của bản vocal.
    primary = {(issue.code, issue.line_id, issue.syllable_id) for issue in primary_issues}
    return [
        ValidationIssue(code="GUIDE_TIMING_INVALID", field="lyrics",
                        line_id=issue.line_id, syllable_id=issue.syllable_id)
        for issue in timing_issues(lyrics, version.reference_duration_ms)
        if issue.code == "TIMING_OUT_OF_RANGE"
        and (issue.code, issue.line_id, issue.syllable_id) not in primary
    ]


def _extract_lyrics_search_text(lyrics) -> str:
    """Read-only lyric text extraction for matching difficult words without altering lyrics."""
    if not isinstance(lyrics, dict):
        return ""
    lines = lyrics.get("lines")
    if not isinstance(lines, list):
        return ""
    parts: list[str] = []
    for line in lines:
        if not isinstance(line, dict):
            continue
        line_text = line.get("text")
        if isinstance(line_text, str) and line_text.strip():
            parts.append(line_text)
            continue
        tokens = line.get("tokens")
        if isinstance(tokens, list):
            token_texts = [
                str(tok.get("text")).strip()
                for tok in tokens
                if isinstance(tok, dict)
                and isinstance(tok.get("text"), str)
                and str(tok.get("text")).strip()
            ]
            if token_texts:
                parts.append(" ".join(token_texts))
    return " ".join(parts)


def _match_song_difficult_words(lyrics, difficult_words: list[str]) -> list[str]:
    if not difficult_words:
        return []
    raw_text = _extract_lyrics_search_text(lyrics)
    if not raw_text:
        return []
    tokens = [
        normalize_vietnamese_practice_word(token)
        for token in tokenize_vietnamese_practice_text(raw_text)
    ]
    cleaned_tokens = [token for token in tokens if token]
    if not cleaned_tokens:
        return []
    token_set = set(cleaned_tokens)
    padded = f" {' '.join(cleaned_tokens)} "

    matched: list[str] = []
    seen: set[str] = set()
    for word in difficult_words:
        norm = normalize_vietnamese_practice_word(word)
        if not norm or norm in seen:
            continue
        hit = norm in token_set if " " not in norm else f" {norm} " in padded
        if hit:
            seen.add(norm)
            matched.append(word)
    return matched


# Tầng nghiệp vụ karaoke: phân quyền, quản lý bản nháp/xuất bản và phối hợp database với Storage.
# Router không tự quyết định quyền hoặc trạng thái bài; các quy tắc tập trung tại service.
class KaraokeService:
    def __init__(self, repository: KaraokeRepository, storage=None):
        self.repository = repository
        self.storage = storage or KaraokeStorage()
        # Existing pure service doubles remain usable for manual-content tests.
        # Production always supplies the SQL repository on the shared session.
        from app.repositories.karaoke_processing_repository import KaraokeProcessingRepository
        self.processing = (KaraokeProcessingRepository(repository.db)
                           if hasattr(repository, "db") else None)

    # Chỉ chấp nhận hồ sơ đang hoạt động và có đúng vai trò được yêu cầu.
    async def _actor(self, actor_id, role):
        actor = await self.repository.actor(actor_id)
        if actor != (role, 1):
            raise HTTPException(403, "Karaoke access denied")

    # Xác nhận quyền parent rồi tìm lớp của trẻ thuộc parent đó.
    # Không tìm thấy hoặc không sở hữu trả 404 để không tiết lộ hồ sơ trẻ khác.
    async def _grade(self, actor_id, child_id):
        await self._actor(actor_id, "parent")
        grade = await self.repository.child_grade(actor_id, child_id)
        if grade is None:
            raise HTTPException(404, "Karaoke child profile not found")
        return grade

    # Đọc trạng thái bài và đối chiếu revision/bản nháp của client trước khi sửa.
    # Trả 409 khi dữ liệu đã đổi để tránh ghi đè thay đổi của một phiên khác.
    async def _state(self, song_id, request=None, *, lock=False, published_only=False, allow_legacy_layout=False):
        state = await self.repository.state(
            song_id, lock=lock, published_only=published_only, allow_legacy_layout=allow_legacy_layout,
        )
        if state is None:
            raise HTTPException(404, "Karaoke song not found")
        if request is not None:
            if state.song.revision != request.expected_revision:
                raise HTTPException(409, "Karaoke revision changed")
            if hasattr(request, "draft_version_id") and (
                state.draft is None or state.draft.id != request.draft_version_id
            ):
                raise HTTPException(409, "Karaoke draft changed")
        return state

    @staticmethod
    def _version(version):
        if version is None:
            return None
        return VersionRead(
            **{key: getattr(version, key) for key in META},
            id=version.id, version_no=version.version_no, state=version.state,
            has_audio=bool(version.audio_path), has_cover=bool(version.cover_path),
            audio_sha256=version.audio_sha256,
            audio_layout=getattr(version, "audio_layout", None),
            has_reference_audio=bool(getattr(version, "reference_audio_path", None)),
            reference_audio_sha256=getattr(version, "reference_audio_sha256", None),
            duration_ms=version.duration_ms, audio_size_bytes=version.audio_size_bytes,
            lyrics=version.lyrics, created_at=version.created_at,
            updated_at=version.updated_at, published_at=version.published_at,
        )

    async def _detail(self, state):
        summary = None
        review = ProcessingReviewRead()
        if self.processing:
            latest = (await self.processing.latest_summaries([state.song.id])).get(state.song.id)
            summary = self._processing_summary(latest)
        if state.draft:
            draft = state.draft
            origin = (await self.processing.get(draft.origin_job_id, state.song.id)
                      if self.processing and draft.origin_job_id else None)
            review = ProcessingReviewRead(
                required=bool(draft.requires_processing_review),
                current_content_fingerprint=content_fingerprint(draft),
                reviewed=reviewed_current(draft), reviewed_at=draft.reviewed_at,
                quality_flags=quality_flags(origin),
            )
        return AdminDetail(
            song_id=state.song.id, status=state.song.status, revision=state.song.revision,
            draft=self._version(state.draft), published=self._version(state.published),
            created_at=state.song.created_at, updated_at=state.song.updated_at,
            processing_summary=summary, processing_review=review,
        )

    @staticmethod
    def _processing_summary(job):
        if job is None:
            return None
        return ProcessingSummary(
            job_id=job.id, **{key: getattr(job, key) for key in (
                "draft_version_id", "status", "stage", "safe_error_code",
                "retry_policy", "updated_at",
            )},
        )

    async def _invalidate(self, state):
        clear_review(state.draft)
        if self.processing:
            active = await self.processing.outstanding(state.draft.id, lock=True)
            if active:
                self.processing.stale(active)

    async def _publication_issues(self, state):
        issues = []
        if self.processing and await self.processing.outstanding(state.draft.id):
            issues.append(ValidationIssue(code="PROCESSING_IN_PROGRESS", field="processing"))
        if state.draft.requires_processing_review and not reviewed_current(state.draft):
            issues.append(ValidationIssue(code="PROCESSING_REVIEW_REQUIRED", field="processing"))
        return issues

    @staticmethod
    def _summary(state):
        version = state.draft or state.published
        title = version.title or (state.published.title if state.published else "")
        return AdminSongSummary(
            song_id=state.song.id, status=state.song.status, revision=state.song.revision,
            title=title, author=version.author, min_grade=version.min_grade,
            max_grade=version.max_grade, duration_ms=version.duration_ms,
            draft_version_id=state.draft.id if state.draft else None,
            published_version_id=state.song.published_version_id,
            has_audio=bool(version.audio_path), has_cover=bool(version.cover_path),
            created_at=state.song.created_at, updated_at=state.song.updated_at,
        )

    # Tạo bài và phiên bản nháp trong giao dịch ghi, có xử lý khóa yêu cầu tạo để tránh lặp bài.
    async def create(self, actor_id, payload):
        self.creation_replayed = False
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            key = payload.creation_request_id
            values = {field: getattr(payload, field) for field in META}
            request_hash = fingerprint(values)
            if key is not None:
                await self.repository.creation_lock()
                previous = await self.repository.creation_state(actor_id, key)
                if previous:
                    if previous.song.creation_request_fingerprint != request_hash:
                        raise HTTPException(409, "Karaoke create intent changed")
                    self.creation_replayed = True
                    return await self._detail(previous)
            state = await self.repository.create(actor_id, {
                **values, "lyrics": Lyrics().model_dump(mode="json"),
            })
            if key is not None:
                state.song.creation_request_id = key
                state.song.creation_request_fingerprint = request_hash
            result = await self._detail(state)
        return result

    async def detail(self, actor_id, song_id):
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            return await self._detail(await self._state(song_id, allow_legacy_layout=True))

    async def admin_list(self, actor_id, *, search="", status=None, limit=12, offset=0):
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            states, total = await self.repository.list_states(
                search=search, status=status, grade=None, limit=limit, offset=offset,
            )
            summaries = (await self.processing.latest_summaries([s.song.id for s in states])
                         if self.processing else {})
            items = []
            for state in states:
                item = self._summary(state)
                item.processing_summary = self._processing_summary(summaries.get(state.song.id))
                items.append(item)
        cover_signing_slots = asyncio.Semaphore(COVER_SIGNING_CONCURRENCY)

        async def sign_cover(state, item):
            version = state.draft or state.published
            if version.cover_path:
                async with cover_signing_slots:
                    item.cover_url = await self._cover_url(item.song_id, version.cover_path)

        await asyncio.gather(*(sign_cover(state, item) for state, item in zip(states, items)))
        return AdminList(items=items, total=total, limit=limit, offset=offset)

    # Tạo hoặc lấy bản nháp chỉnh sửa, giữ phiên bản đã xuất bản cho người dùng đang hát.
    async def draft(self, actor_id, song_id, payload):
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, payload, lock=True)
            if state.draft is None:
                if state.published is None:
                    raise HTTPException(409, "Karaoke published version is missing")
                values = {key: deepcopy(getattr(state.published, key)) for key in (*META, *ASSETS)}
                layout = getattr(state.published, "audio_layout", None)
                values["audio_layout"] = "PAIR" if layout == "PAIR_REVIEWED" else layout
                values["requires_processing_review"] = bool(values["requires_processing_review"])
                state.draft = await self.repository.add_draft(
                    song_id, actor_id, await self.repository.next_version(song_id), values,
                )
                clear_review(state.draft)
                await self.repository.bump(state.song, payload.expected_revision)
            result = await self._detail(state)
        return result

    # Lưu metadata và lời theo revision; thay nội dung làm mất hiệu lực phần xử lý/duyệt liên quan.
    async def save(self, actor_id, song_id, payload):
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, payload, lock=True)
            new_lyrics = payload.lyrics.model_dump(mode="json")
            if (all(getattr(state.draft, key) == getattr(payload, key) for key in META)
                    and state.draft.lyrics == new_lyrics):
                return await self._detail(state)
            await self._invalidate(state)
            for key in META:
                setattr(state.draft, key, getattr(payload, key))
            state.draft.lyrics = new_lyrics
            # Missing metadata need not prevent binding complete timing to audio.
            timing_errors = [issue for issue in content_issues(state.draft, require_binding=False)
                             if issue.field in {"audio", "lyrics"}]
            state.draft.timed_audio_sha256 = None if timing_errors else state.draft.audio_sha256
            state.draft.updated_at = utcnow()
            await self.repository.bump(state.song, payload.expected_revision)
            result = await self._detail(state)
        return result

    # Chụp dữ liệu scalar của ORM và kết thúc giao dịch đọc trước khi gọi dịch vụ media bên ngoài.
    async def _admin_snapshot(self, actor_id, song_id, payload=None):
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, payload)
            return state.snapshot()

    async def _media_available(self, song_id, version, *, check_cover=True):
        await run_in_threadpool(self.storage.verify, version.audio_path, song_id, version.audio_size_bytes)
        if check_cover and version.cover_path:
            await run_in_threadpool(self.storage.verify, version.cover_path, song_id)

    async def _verify_guide(self, song_id, version):
        await run_in_threadpool(self.storage.verify, version.reference_audio_path, song_id,
                                version.reference_audio_size_bytes)

    async def _cover_url(self, song_id, path, *, verify=False):
        if not path:
            return None
        try:
            if verify:
                await run_in_threadpool(self.storage.verify, path, song_id)
            return await run_in_threadpool(self.storage.sign, path, song_id)
        except HTTPException as exc:
            if exc.status_code != 503:
                raise
            logger.warning("karaoke_cover_unavailable")
            return None

    # Tổng hợp lỗi nội dung cùng khả năng truy cập media để admin biết mục cần sửa trước khi xuất bản.
    async def validation(self, actor_id, song_id):
        state = await self._admin_snapshot(actor_id, song_id)
        if state.draft is None:
            raise HTTPException(409, "Karaoke draft is missing")
        issues = content_issues(state.draft)
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            current = await self._state(song_id)
            if current.song.revision != state.song.revision:
                raise HTTPException(409, "Karaoke revision changed")
            issues.extend(await self._publication_issues(current))
        if state.draft.audio_path:
            try:
                await self._media_available(song_id, state.draft)
            except HTTPException:
                issues.append(ValidationIssue(code="MEDIA_UNAVAILABLE", field="media"))
        guide_issues = guide_content_issues(state.draft, issues)
        if getattr(state.draft, "audio_layout", None) == "PAIR" and not any(
            issue.code == "GUIDE_MEDIA_UNAVAILABLE" for issue in guide_issues
        ):
            try:
                await self._verify_guide(song_id, state.draft)
            except HTTPException:
                guide_issues.append(ValidationIssue(code="GUIDE_MEDIA_UNAVAILABLE", field="media"))
        issues.extend(guide_issues)
        return ValidationRead(valid=not issues, revision=state.song.revision,
                              draft_version_id=state.draft.id, issues=issues)

    # Khóa và kiểm tra bản nháp, timing cùng nội dung đã duyệt rồi chuyển sang phiên bản xuất bản.
    # Thao tác đổi trạng thái và tăng revision nằm trong giao dịch để tránh xuất bản dở dang.
    async def publish(self, actor_id, song_id, payload):
        initial = await self._admin_snapshot(actor_id, song_id, payload)
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            current = await self._state(song_id, payload)
            if await self._publication_issues(current):
                raise HTTPException(422, "Karaoke processing review is required")
            # Wizard cũ đã ghi xác nhận gắn với fingerprint. Các bản nháp khác phải xác nhận ở lần xuất bản.
            if not getattr(payload, "confirmed_listened", False) and not reviewed_current(current.draft):
                raise HTTPException(422, "Karaoke listening review is required")
        # Bản có cả nhạc nền và giọng mẫu dùng chung mốc lời. Chỉ nhận xác nhận đã đối chiếu hai
        # nguồn khi nháp thực sự có đủ cặp.
        layout = getattr(initial.draft, "audio_layout", None)
        shared = getattr(payload, "confirmed_shared_timing", False)
        if layout == "PAIR" and not shared:
            raise HTTPException(422, "Both recordings require shared timing review")
        if shared and layout != "PAIR":
            raise HTTPException(422, "Karaoke guide timing is invalid")
        issues = content_issues(initial.draft)
        if issues:
            raise HTTPException(422, "Karaoke draft is not ready to publish")
        if shared:
            guide_issues = guide_content_issues(initial.draft, issues)
            if guide_issues:
                raise HTTPException(422, {"code": guide_issues[0].code})
            await self._verify_guide(song_id, initial.draft)
        await self._media_available(song_id, initial.draft)
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            # Việc kiểm tra các tệp có thể kéo dài. Khóa và đọc lại bản nháp ở lần ghi cuối
            # để ngăn xuất bản nhầm một chỉnh sửa vừa phát sinh.
            state = await self._state(song_id, payload, lock=True)
            if content_issues(state.draft) or await self._publication_issues(state):
                raise HTTPException(422, "Karaoke draft is not ready to publish")
            # Chuyển bản cũ sang SUPERSEDED và trỏ thư viện sang phiên bản mới trong cùng lần
            # ghi. Các lượt hát trước vẫn giữ mã phiên bản cũ.
            if state.published:
                state.published.state = "SUPERSEDED"
            if shared:
                state.draft.audio_layout = "PAIR_REVIEWED"
            state.draft.state = "PUBLISHED"
            state.draft.published_at = state.draft.updated_at = utcnow()
            state.song.status = "PUBLISHED"
            state.song.published_version_id = state.draft.id
            state.published, state.draft = state.draft, None
            await self.repository.bump(state.song, payload.expected_revision)
            result = await self._detail(state)
        return result

    async def visibility(self, actor_id, song_id, payload):
        initial = await self._admin_snapshot(actor_id, song_id, payload)
        if initial.published is None:
            raise HTTPException(409, "Karaoke published version is missing")
        if payload.visible:
            if content_issues(initial.published):
                raise HTTPException(422, "Karaoke published content is invalid")
            await self._media_available(song_id, initial.published)
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, payload, lock=True)
            state.song.status = "PUBLISHED" if payload.visible else "HIDDEN"
            await self.repository.bump(state.song, payload.expected_revision)
            result = await self._detail(state)
        return result

    async def _cleanup(self, path, song_id):
        try:
            async with self.repository.read():
                referenced = await self.repository.referenced(path)
            if not referenced:
                await run_in_threadpool(self.storage.remove, path, song_id)
        except BaseException:
            # A commit/network failure is ambiguous: retain the object if the DB
            # cannot prove it unreferenced. Never delete somebody's published audio.
            logger.warning("karaoke_orphan_reference_check_failed")

    @staticmethod
    def _fill_audio_tags(draft, tags, audio):
        # ID3 chỉ gợi ý vào trường trống. Lời USLT chưa có mốc cần được admin tự căn.
        draft.title = draft.title or tags["title"]
        draft.author = draft.author or tags["author"]
        if draft.lyrics.get("lines"):
            return
        if tags["synced_lyrics"]:
            draft.lyrics = tags["synced_lyrics"]
            if not timing_issues(Lyrics.model_validate(draft.lyrics), draft.duration_ms):
                draft.timed_audio_sha256 = audio.sha256
        elif tags["unsynced_lyrics"]:
            lines = [{"id": uuid4(), "text": line.strip()} for line in tags["unsynced_lyrics"].splitlines() if line.strip()]
            try:
                draft.lyrics = Lyrics.model_validate({"lines": lines}).model_dump(mode="json")
            except ValidationError:
                # Bỏ gợi ý ID3 quá giới hạn; audio hợp lệ vẫn có thể lưu để admin nhập lời.
                logger.info("karaoke_embedded_lyrics_out_of_bounds")

    # Kiểm tra quyền/revision trước, kiểm tra tệp và upload ngoài giao dịch ghi dài.
    # Khi gắn tệp thất bại sẽ dọn object mới; thay audio xóa timing cũ vì không còn cùng bản thu.
    async def upload(self, actor_id, song_id, payload, file, *, cover=False, reference=False,
                     audio_role=None, keep_existing_as_guide=False):
        try:
            initial = await self._admin_snapshot(actor_id, song_id, payload)
            initial_layout = initial.draft.audio_layout
            if keep_existing_as_guide and (
                audio_role != "INSTRUMENTAL" or not initial.draft.audio_path or initial_layout is not None
            ):
                raise HTTPException(422, "Only existing unclassified recordings can be kept as a guide")
            if not (cover or reference or audio_role) and initial_layout:
                raise HTTPException(422, "Karaoke audio role is required for this draft")
            data = await read_upload(file, MAX_COVER_BYTES if cover else MAX_AUDIO_BYTES)
        finally:
            await file.close()
        tags = None
        if cover:
            data = await run_in_threadpool(normalize_cover, data)
            suffix, kind, content_type = "webp", "covers", "image/webp"
            audio = None
        else:
            if audio_role:
                if audio_role not in ("VOCAL_GUIDE", "INSTRUMENTAL"):
                    raise HTTPException(422, "Invalid karaoke audio role")
                tags = await run_in_threadpool(extract_mp3_metadata, data, file.filename or "")
                audio = AudioMetadata(tags["duration_ms"], tags["size_bytes"], tags["sha256"])
            else:
                audio = await run_in_threadpool(inspect_audio, data)
            suffix, kind, content_type = "mp3", "audio", "audio/mpeg"
        # Nhận dạng theo bytes để không dùng cùng một bản thu ở cả hai chế độ.
        keep_primary_as_guide = audio_role == "INSTRUMENTAL" and (
            initial_layout == "VOCAL_GUIDE" or keep_existing_as_guide
        )
        if keep_primary_as_guide or (audio_role == "VOCAL_GUIDE" and initial_layout in ("INSTRUMENTAL", "PAIR")):
            other_audio_hash = initial.draft.audio_sha256
        elif audio_role == "INSTRUMENTAL" and initial_layout == "PAIR":
            other_audio_hash = initial.draft.reference_audio_sha256
        else:
            other_audio_hash = None
        if other_audio_hash and audio.sha256 == other_audio_hash:
            raise HTTPException(422, {"code": "KARAOKE_DUPLICATE_AUDIO_SOURCES"})

        path = f"songs/{song_id}/versions/{payload.draft_version_id}/{kind}/{uuid4()}.{suffix}"
        # Ảnh ID3 đã qua normalize_cover; giữ nguyên ảnh admin đã chọn. Dọn cả hai object nếu lỗi.
        embedded_cover = tags["cover_bytes"] if tags and not initial.draft.cover_path else None
        cover_path = (f"songs/{song_id}/versions/{payload.draft_version_id}/covers/{uuid4()}.webp"
                      if embedded_cover else None)
        try:
            await run_in_threadpool(self.storage.upload, path, song_id, data, content_type)
            if cover_path:
                await run_in_threadpool(self.storage.upload, cover_path, song_id, embedded_cover, "image/webp")
            async with self.repository.write():
                await self._actor(actor_id, "admin")
                state = await self._state(song_id, payload, lock=True)
                await self._invalidate(state)
                if cover_path:
                    state.draft.cover_path = cover_path
                if cover:
                    state.draft.cover_path = path
                elif reference or (audio_role == "VOCAL_GUIDE" and
                                   getattr(state.draft, "audio_layout", None) in ("INSTRUMENTAL", "PAIR")):
                    # Nhạc nền là trục timing chính. Thay giọng mẫu không xóa timing của nền.
                    if audio_role:
                        state.draft.audio_layout = "PAIR"
                    elif getattr(state.draft, "audio_layout", None) == "PAIR":
                        state.draft.audio_layout = "INSTRUMENTAL"
                    state.draft.reference_audio_path = path
                    state.draft.reference_audio_sha256 = audio.sha256
                    state.draft.reference_audio_size_bytes = audio.size_bytes
                    state.draft.reference_duration_ms = audio.duration_ms
                else:
                    draft = state.draft
                    layout = getattr(draft, "audio_layout", None)
                    if keep_primary_as_guide:
                        # Thêm nền sau giọng mẫu: giữ bản mẫu và bắt đầu căn lại trên nền.
                        draft.reference_audio_path = draft.audio_path
                        draft.reference_audio_sha256 = draft.audio_sha256
                        draft.reference_audio_size_bytes = draft.audio_size_bytes
                        draft.reference_duration_ms = draft.duration_ms
                    draft.audio_layout = ("PAIR" if keep_primary_as_guide or
                                          (audio_role == "INSTRUMENTAL" and layout == "PAIR") else audio_role)
                    first_audio = not draft.audio_path
                    state.draft.audio_path = path
                    state.draft.audio_sha256 = audio.sha256
                    state.draft.audio_size_bytes = audio.size_bytes
                    state.draft.duration_ms = audio.duration_ms
                    state.draft.timed_audio_sha256 = None
                    state.draft.lyrics = clear_timings(state.draft.lyrics)
                    if tags and first_audio:
                        self._fill_audio_tags(draft, tags, audio)
                state.draft.updated_at = utcnow()
                await self.repository.bump(state.song, payload.expected_revision)
                result = await self._detail(state)
            return result
        except BaseException:
            await self._cleanup(path, song_id)
            if cover_path:
                await self._cleanup(cover_path, song_id)
            raise

    async def delete_reference(self, actor_id, song_id, payload):
        async with self.repository.write():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, payload, lock=True)
            if state.draft.reference_audio_path:
                await self._invalidate(state)
                if getattr(state.draft, "audio_layout", None) == "PAIR":
                    state.draft.audio_layout = "INSTRUMENTAL"
                for field in ("reference_audio_path", "reference_audio_sha256",
                              "reference_audio_size_bytes", "reference_duration_ms"):
                    setattr(state.draft, field, None)
                state.draft.updated_at = utcnow()
                await self.repository.bump(state.song, payload.expected_revision)
            result = await self._detail(state)
        return result

    async def _resolve_melody_profile(self, version):
        raw = getattr(version, "melody_profile", None)
        if not isinstance(raw, dict) and hasattr(self.repository, "db"):
            from app.repositories.karaoke_practice_repository import KaraokePracticeRepository

            practice_repo = KaraokePracticeRepository(self.repository.db)
            stored = await practice_repo.get_musical_profile(version.id)
            if stored is not None and isinstance(stored.ProfileJson, dict):
                candidate = stored.ProfileJson.get("melody_profile")
                if isinstance(candidate, dict):
                    raw = candidate
            if not isinstance(raw, dict):
                raw = await practice_repo.get_version_melody_profile(version.id)
        if not isinstance(raw, dict):
            return None
        try:
            return MelodyProfileRead.model_validate(raw)
        except ValidationError:
            return None

    # Tạo URL ký có thời hạn tại lúc cần phát, database chỉ giữ đường dẫn object.
    # Trả kèm hạn URL để client biết khi nào cần xin nguồn phát mới.
    async def _media_dto(self, song_id, version, *, melody_profile=None, processed_backing=False):
        await self._media_available(song_id, version, check_cover=False)
        # Expiry is conservative: start the clock before asking Storage to sign.
        expires = utcnow() + timedelta(seconds=URL_TTL)
        audio_url = await run_in_threadpool(self.storage.sign, version.audio_path, song_id)
        cover_url = await self._cover_url(song_id, version.cover_path, verify=True)
        layout = getattr(version, "audio_layout", None)
        # Các cặp cũ có hai bản giống nhau chỉ được dùng như bản hát mẫu.
        if (layout in ("PAIR", "PAIR_REVIEWED")
                and version.audio_sha256 == version.reference_audio_sha256):
            layout = "VOCAL_GUIDE"
        role = "INSTRUMENTAL" if processed_backing or layout in ("PAIR", "PAIR_REVIEWED") else layout
        guide_url = None
        guide_unavailable = False
        # Chỉ cấp URL giọng mẫu phụ cho admin đang duyệt hoặc cho trẻ khi cả hai bản đã khớp lời.
        if layout == "PAIR_REVIEWED" or (layout == "PAIR" and version.state == "DRAFT"):
            try:
                await self._verify_guide(song_id, version)
                guide_url = await run_in_threadpool(self.storage.sign, version.reference_audio_path, song_id)
            except HTTPException as exc:
                # Một object phụ lỗi vẫn cho phép nghe và căn trên nguồn chính đã xác thực.
                if exc.status_code != 503:
                    raise
                guide_unavailable = True
                logger.warning("karaoke_guide_unavailable")
        return dict(audio_role=role, guide_url=guide_url, guide_unavailable=guide_unavailable,
                    guide_duration_ms=version.reference_duration_ms if guide_url else None,
                    song_id=song_id, version_id=version.id, title=version.title,
                    author=version.author, duration_ms=version.duration_ms,
                    audio_url=audio_url, audio_url_expires_at=expires,
                    cover_url=cover_url, lyrics=version.lyrics,
                    melody_profile=melody_profile)

    async def preview(self, actor_id, song_id):
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id, allow_legacy_layout=True)
            if state.draft is None:
                raise HTTPException(409, "Karaoke draft is missing")
            if not state.draft.audio_path:
                raise HTTPException(422, "Karaoke audio is required")
            melody = await self._resolve_melody_profile(state.draft)
            snapshot = state.snapshot()
        # Timing editor must hear audio before all lyric timings are completed.
        return DraftPreview(revision=snapshot.song.revision,
                            **await self._media_dto(song_id, snapshot.draft, melody_profile=melody))

    async def _load_child_difficult_words(self, actor_id, child_id, *, limit: int = 12) -> list[str]:
        custom_fn = getattr(self.repository, "difficult_words", None)
        if custom_fn is not None:
            try:
                maybe_words = custom_fn(child_id, actor_id, limit=limit)
                if inspect.isawaitable(maybe_words):
                    maybe_words = await maybe_words
                if isinstance(maybe_words, (list, tuple)):
                    return [str(word) for word in maybe_words if str(word).strip()]
            except Exception:
                return []
        db = getattr(self.repository, "db", None)
        if db is None:
            return []
        try:
            from app.services.child_difficult_word_feed import ChildDifficultWordFeed

            return await ChildDifficultWordFeed(db).list_words(child_id, actor_id, limit=limit)
        except Exception:
            return []

    # Lọc bài đã xuất bản theo lớp và quyền sở hữu trẻ; có thể ưu tiên bài chứa từ trẻ cần luyện.
    async def catalog(self, actor_id, child_id, *, search="", limit=12, offset=0):
        async with self.repository.read():
            grade = await self._grade(actor_id, child_id)
            difficult_words = await self._load_child_difficult_words(actor_id, child_id)
            # Chỉ ưu tiên các bài chứa từ cần ôn trong vùng đầu danh sách. Xếp hạng trước khi
            # cắt trang để kết quả không xáo trộn khi bé bấm xem thêm.
            rank_window = bool(difficult_words) and offset < RECOMMENDATION_WINDOW
            states, total = await self.repository.list_states(
                search=search, status=None, grade=grade,
                limit=max(RECOMMENDATION_WINDOW, offset + limit) if rank_window else limit,
                offset=0 if rank_window else offset,
            )
        sliced = [(state, _match_song_difficult_words(state.published.lyrics, difficult_words))
                  for state in states]
        if rank_window:
            # Rank a fixed prefix so a song just beyond it cannot displace one already seen.
            sliced[:RECOMMENDATION_WINDOW] = sorted(sliced[:RECOMMENDATION_WINDOW], key=lambda pair: -len(pair[1]))
            sliced = sliced[offset:offset + limit]
        # Sign the visible covers in one HTTP request after releasing the DB session.
        batch = getattr(self.storage, "sign_covers", None)
        if callable(batch):
            pairs = [(state.published.cover_path, state.song.id) for state, _ in sliced]
            urls = await run_in_threadpool(batch, pairs)
        else:
            # Alternate storage adapters may only implement per-object signing.
            slots = asyncio.Semaphore(COVER_SIGNING_CONCURRENCY)

            async def sign_cover(state):
                async with slots:
                    return await self._cover_url(state.song.id, state.published.cover_path)

            urls = await asyncio.gather(*(sign_cover(state) for state, _ in sliced))
        items = []
        for (state, matched_words), cover_url in zip(sliced, urls):
            version = state.published
            items.append(SongCard(song_id=state.song.id, version_id=version.id,
                                  title=version.title, author=version.author,
                                  min_grade=version.min_grade, max_grade=version.max_grade,
                                  duration_ms=version.duration_ms, cover_url=cover_url,
                                  matched_difficult_words=matched_words))
        return SongList(items=items, total=total, limit=limit, offset=offset)

    async def list_songs(self, actor_id, child_id, *, search="", limit=12, offset=0):
        return await self.catalog(
            actor_id,
            child_id,
            search=search,
            limit=limit,
            offset=offset,
        )

    # Xác nhận trẻ, trạng thái bài và phiên bản được yêu cầu trước khi cấp lời cùng URL phát.
    # Phiên bản thay đổi được báo rõ để client tải lại thay vì hát với lời/audio lệch nhau.
    async def playback(self, actor_id, song_id, child_id, expected_version_id=None):
        async with self.repository.read():
            grade = await self._grade(actor_id, child_id)
            state = await self._state(song_id, published_only=True)
            version = state.published
            if (state.song.status != "PUBLISHED" or version is None
                    or version.state != "PUBLISHED" or not version.min_grade <= grade <= version.max_grade):
                raise HTTPException(404, "Karaoke song not found")
            if expected_version_id is not None and version.id != expected_version_id:
                raise HTTPException(409, "Karaoke published version changed")
            melody = await self._resolve_melody_profile(version)
            processed_backing = False
            # Bài đã tách giọng trước đây có thể chưa lưu loại nguồn. Chỉ dùng kết quả
            # đã áp dụng và khớp đúng tệp của phiên bản hiện tại, kể cả sau khi sửa bài.
            if self.processing and not version.audio_layout and version.origin_job_id:
                origin = await self.processing.get(version.origin_job_id, song_id)
                processed_backing = (
                    origin is not None and origin.status == "APPLIED" and origin.mode == "VOCAL_TRACK"
                    and (origin.result_audio_path, origin.result_audio_sha256,
                         origin.result_audio_size_bytes, origin.result_duration_ms)
                    == (version.audio_path, version.audio_sha256,
                        version.audio_size_bytes, version.duration_ms)
                )
            snapshot = state.snapshot()
        if content_issues(snapshot.published):
            raise HTTPException(503, "Karaoke content is unavailable")
        return Playback(**await self._media_dto(
            song_id, snapshot.published, melody_profile=melody, processed_backing=processed_backing,
        ))

    async def extract_melody(self, actor_id, song_id):
        """Admin backfill/re-extract reference `melody_profile` from reference or song audio."""
        async with self.repository.read():
            await self._actor(actor_id, "admin")
            state = await self._state(song_id)
            target_version = state.published or state.draft
            if target_version is None:
                raise HTTPException(404, "Karaoke song version not found")
            version_id = target_version.id
            revision = state.song.revision
            # Chỉ chấm theo guide đã được đối chiếu với timeline; giữ hợp đồng cho dữ liệu cũ.
            reference_allowed = getattr(target_version, "audio_layout", None) in (None, "PAIR_REVIEWED")
            ref_path = getattr(target_version, "reference_audio_path", None)
            ref_size = getattr(target_version, "reference_audio_size_bytes", None)
            audio_path = getattr(target_version, "audio_path", None)
            audio_size = getattr(target_version, "audio_size_bytes", None)
            duration_ms = getattr(target_version, "duration_ms", None)
            lyrics_json = deepcopy(target_version.lyrics)
            origin_job_id = getattr(target_version, "origin_job_id", None)
            if not reference_allowed:
                ref_path = None
            if reference_allowed and not ref_path and origin_job_id and hasattr(self.repository, "db"):
                from sqlalchemy import select
                from app.models.karaoke_processing import KaraokeProcessingJob

                origin = await self.repository.db.scalar(
                    select(KaraokeProcessingJob).where(
                        KaraokeProcessingJob.id == origin_job_id,
                        KaraokeProcessingJob.song_id == song_id,
                    )
                )
                if (
                    origin is not None
                    and origin.mode == "VOCAL_TRACK"
                    and origin.status == "APPLIED"
                    and origin.input_audio_path
                ):
                    ref_path = origin.input_audio_path
                    ref_size = origin.input_audio_size_bytes

        if ref_path:
            source_kind = "reference_audio"
            download_path, download_size = ref_path, ref_size
        elif audio_path:
            source_kind = "audio"
            download_path, download_size = audio_path, audio_size
        else:
            raise HTTPException(422, "Karaoke audio is required for melody extraction")

        try:
            from app.services.karaoke_melody_extractor import (
                build_musical_profile_payload,
                extract_melody_profile,
            )
        except ModuleNotFoundError as exc:
            if exc.name not in {"scipy", "numpy"}:
                raise
            raise HTTPException(503, "Melody analysis is unavailable") from None

        audio_bytes = await run_in_threadpool(
            self.storage.download, download_path, song_id, download_size
        )
        raw_profile = await run_in_threadpool(
            extract_melody_profile,
            audio_bytes,
            lyrics=lyrics_json if isinstance(lyrics_json, dict) else None,
            duration_ms=duration_ms,
        )
        validated = None
        if raw_profile is not None:
            try:
                validated = MelodyProfileRead.model_validate(raw_profile)
            except ValidationError:
                raw_profile = None
                validated = None

        persisted = False
        storage_ready = True
        if raw_profile is not None:
            async with self.repository.write():
                await self._actor(actor_id, "admin")
                state = await self._state(song_id, lock=True)
                target = state.published or state.draft
                if state.song.revision != revision or target is None or target.id != version_id:
                    raise HTTPException(409, "Karaoke version changed during melody extraction")
                if hasattr(self.repository, "db"):
                    from app.repositories.karaoke_practice_repository import KaraokePracticeRepository

                    practice_repo = KaraokePracticeRepository(self.repository.db)
                    storage_ready = await practice_repo.is_storage_ready()
                    payload_json = build_musical_profile_payload(
                        raw_profile, lyrics_json if isinstance(lyrics_json, dict) else None
                    )
                    if storage_ready:
                        persisted = await practice_repo.upsert_musical_profile(
                            version_id,
                            bpm=payload_json.get("bpm"),
                            audio_type="DUAL_TRACK" if source_kind == "reference_audio" else "VOCAL_FULL",
                            has_pitch_contour=bool(payload_json.get("pitch_contour")),
                            has_beat_grid=bool(payload_json.get("beat_grid_ms")),
                            source_method="AUDIO_DSP",
                            profile_json=payload_json,
                        )
                    col_saved = await practice_repo.save_version_melody_profile(version_id, raw_profile)
                    persisted = persisted or col_saved
                else:
                    target.melody_profile = raw_profile
                    persisted = True

        return MelodyExtractResponse(
            song_id=song_id,
            version_id=version_id,
            source_audio=source_kind,
            melody_profile=validated,
            persisted=persisted,
            storage_ready=storage_ready,
        )
