"""Resume an admin's upload by intent, using the current draft and short fenced transactions."""
from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from app.models.karaoke import utcnow
from app.schemas.karaoke import Lyrics
from app.schemas.karaoke_processing import ProcessingStart
from app.schemas.karaoke_simple_import import FlaggedLyricLine, SimpleImportResult
from app.services.karaoke_service import content_issues


class ImportAlreadyExists(Exception):
    """Another request committed this intent while this request was storing its own objects."""


# Lưu/khôi phục kết quả nhập theo receipt của admin để request lặp không tạo lại bài hoặc phiên âm lại tùy tiện.
class KaraokeImportRecovery:
    def __init__(self, service):
        self.service = service
        self.repo = service.repository

    async def existing(self, actor, key, request_hash):
        state = await self.repo.creation_state(actor, key)
        if state and state.song.creation_request_fingerprint != request_hash:
            raise HTTPException(409, "Karaoke upload intent changed")
        return state is not None

    async def _receipt(self, actor, key, *, lock=False):
        await self.service.karaoke._actor(actor, "admin")
        state = await self.repo.creation_state(actor, key)
        if state is None:
            raise HTTPException(404, "Upload not found")
        if lock:
            state = await self.repo.state(state.song.id, lock=True)
        receipt = await self.repo.import_receipt(state.song.id, lock=lock)
        if receipt is None:
            raise HTTPException(404, "Upload not found")
        return state, receipt

    async def read(self, actor, key):
        async with self.repo.read():
            state, receipt = await self._receipt(actor, key)
            snapshot = state.snapshot()
            data = dict(receipt.data)
            version_id = receipt.draft_version_id
            current = (snapshot.draft and snapshot.draft.id == version_id
                       and snapshot.song.revision == receipt.base_revision)
            action = receipt.pending if current else None
        status = await self.service.get_simple_processing_status(actor, snapshot.song.id)
        detail = status.song
        version = next((v for v in (detail.draft, detail.published) if v and v.id == version_id), None)
        if version is None or not version.duration_ms:
            raise HTTPException(409, "The uploaded version has changed")
        is_published = bool(detail.published and detail.published.id == version_id)
        running = status.job_status in {"RUNNING", "QUEUED"}
        active = bool(action or running)
        count = len(version.lyrics.lines)
        lines_by_id = {line.id: (i, line) for i, line in enumerate(version.lyrics.lines)}
        flags = []
        for flag in data["flags"] if current and status.job_status != "APPLIED" else []:
            source = FlaggedLyricLine.model_validate(flag)
            if source.line_id in lines_by_id:
                flags.append(source)
        for flag in status.quality_flags:
            if flag.line_id in lines_by_id and not any(f.line_id == flag.line_id for f in flags):
                index, line = lines_by_id[flag.line_id]
                flags.append(FlaggedLyricLine(line_id=line.id, line_index=index, text=line.text,
                    flag="NEEDS_REVIEW", reason="Nghe lại lời và mốc thời gian của câu này."))
        source = data["lyrics_source"]
        if source == "NONE" and status.job_status == "APPLIED" and count:
            source = "LOCAL_TRANSCRIPTION"
        checks = [issue.code for issue in content_issues(snapshot.draft)] if snapshot.draft else []
        if active:
            checks.append("PROCESSING_IN_PROGRESS")
        if flags or (status.review_required and not status.reviewed):
            checks.append("LYRICS_REVIEW_REQUIRED")
        if not data["rights"]:
            checks.append("RIGHTS_CONFIRMATION_REQUIRED")
        if not data["child_safe"]:
            checks.append("CHILD_SAFE_CONFIRMATION_REQUIRED")
        lifecycle = status.lifecycle_state
        if action and action != "PUBLISH" and not status.job_id:
            lifecycle = "QUEUED" if action == "WORKER" else "TRANSCRIBING_LYRICS"
        elif flags and not active:
            lifecycle = "NEEDS_REVIEW"
        return SimpleImportResult(
            song_id=detail.song_id, version_id=version.id, revision=detail.revision,
            title=version.title, author=version.author, duration_ms=version.duration_ms,
            has_cover=version.has_cover, audio_type=data["audio_type"], bpm=status.bpm or data["bpm"],
            lyrics_source=source, lyrics_line_count=count, flagged_lines=flags,
            requires_lyrics_input=not count and not active,
            guidance_vi=status.guidance_vi if status.job_id else data["guidance"],
            ready_to_publish=not is_published and not checks, published=is_published,
            missing_checks=list(dict.fromkeys(checks)), lifecycle_state=lifecycle,
            worker_online=status.worker_online, processing_queued=running,
            processing_job_id=status.job_id, pending_analysis=bool(action), song=detail,
            browser_transcription_allowed=bool(
                data.get("auto_transcribe") and data["audio_type"] != "INSTRUMENTAL_ONLY"
                and current and detail.revision == snapshot.song.revision and not active
                and not is_published and not status.can_apply and not status.review_required
                and all(line.start_ms is None and line.end_ms is None for line in version.lyrics.lines)
            ),
            rights_confirmed=data["rights"], child_safe_confirmed=data["child_safe"],
        )

    # Tiếp tục phần nhập còn dở từ receipt đang kiểm soát, cập nhật trạng thái để có thể phục hồi sau gián đoạn.
    async def finish(self, actor, key):
        async with self.repo.write():
            state, receipt = await self._receipt(actor, key, lock=True)
            if (not receipt.pending or (receipt.lease_until and receipt.lease_until > utcnow())):
                return
            if (state.song.revision != receipt.base_revision or not state.draft
                    or state.draft.id != receipt.draft_version_id):
                receipt.pending = receipt.lease_token = receipt.lease_until = None
                return
            token = receipt.lease_token = uuid4()
            receipt.lease_until = utcnow() + timedelta(minutes=3)
            snapshot = state.snapshot()
            action, data = receipt.pending, dict(receipt.data)
        song, draft = snapshot.song, snapshot.draft
        new_lyrics = None
        if action == "PUBLISH":
            # Receipt từ phiên bản cũ có thể còn PUBLISH. Để admin duyệt nháp hiện hành.
            data["guidance"] = "Đã lưu bản nháp. Hãy nghe duyệt và chọn xuất bản."
        elif action == "WORKER":
            proc = self.service._processing_service()
            try:
                if proc is None:
                    raise HTTPException(503)
                await proc.start(actor, song.id, ProcessingStart(
                    expected_revision=song.revision, draft_version_id=draft.id, idempotency_key=key,
                    mode="VOCAL_TRACK", source_kind="DRAFT_AUDIO",
                ), auto_apply=True)
            except (HTTPException, SQLAlchemyError):
                data["guidance"] = "Đã lưu bản nháp. Có thể thử xử lý lại từ bản nháp này."
        else:
            audio = await run_in_threadpool(self.service.storage.download, draft.audio_path, song.id,
                                            draft.audio_size_bytes)
            if sha256(audio).hexdigest() != draft.audio_sha256:
                raise HTTPException(503, "Uploaded recording changed")
            heard = await self.service.transcriber(audio, "karaoke.mp3", draft.duration_ms)
            if action == "TRANSCRIBE":
                if heard and heard[0].get("lines"):
                    draft_text = Lyrics.model_validate(heard[0])
                    weak = {f.line_id for f in heard[1] if f.flag == "NEEDS_REVIEW"}
                    if not data["background"] or any(line.id not in weak for line in draft_text.lines):
                        new_lyrics = draft_text.model_dump(mode="json")
                        if data["background"]:
                            from app.services.karaoke_simple_import_service import _ensure_v2_lyrics_for_processing
                            new_lyrics = _ensure_v2_lyrics_for_processing(new_lyrics, draft.duration_ms)
                        if new_lyrics:
                            data.update(lyrics_source="GROQ_WHISPER", flags=[f.model_dump(mode="json") for f in heard[1]],
                                        guidance=f"Đã nhận diện {len(new_lyrics['lines'])} câu từ bản thu.")
                else:
                    data["guidance"] = "Chưa nghe đủ rõ lời. Bạn có thể dùng bản có giọng hát hoặc thêm LRC."
            else:
                from app.services.karaoke_simple_import_service import review_supplied_lyrics
                new_lyrics, flags = review_supplied_lyrics(draft.lyrics, heard, draft.duration_ms)
                if new_lyrics:
                    data.update(flags=[], guidance="Đã giữ nguyên lời và tự căn thời gian theo giọng hát.")
                flagged = {str(f["line_id"]): f for f in data["flags"]}
                flagged.update({str(f.line_id): f.model_dump(mode="json") for f in flags})
                data["flags"] = list(flagged.values())
        async with self.repo.write():
            state, receipt = await self._receipt(actor, key, lock=True)
            # Có thể mất quyền xử lý hoặc bản nháp đã đổi trong
            # lúc gọi dịch vụ âm thanh. Kiểm tra lại trước khi ghi
            # lời để không đè lên chỉnh sửa mới của quản trị viên.
            if receipt.lease_token != token:
                return
            receipt.pending = receipt.lease_token = receipt.lease_until = None
            if state.song.revision != song.revision or not state.draft or state.draft.id != draft.id:
                return
            if new_lyrics is not None:
                state.draft.lyrics = new_lyrics
                issues = content_issues(state.draft, require_binding=False)
                state.draft.timed_audio_sha256 = None if any(i.field in {"audio", "lyrics"} for i in issues) else draft.audio_sha256
                state.draft.updated_at = utcnow()
                await self.repo.bump(state.song, song.revision)
            continue_on_vocals = action == "TRANSCRIBE" and data["background"]
            if continue_on_vocals:
                receipt.pending = "WORKER"
            receipt.base_revision = state.song.revision
            receipt.data = data
        if continue_on_vocals:
            await self.finish(actor, key)
