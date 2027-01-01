"""Pure functions turning stored reading data into progress metrics.

Everything here is deterministic and has no I/O, so the numbers shown to
parents never depend on an AI model.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any
from types import SimpleNamespace
from uuid import UUID
from app.schemas.reading import ReadingAssessmentMetrics
from app.services.child_progress.phonology_profiler import (
    PracticeAttemptEvidenceRow,
    compute_phonological_patterns,
)
from app.services.reading_assessment import aggregate_assessment, has_word_assessment, initial_snapshot

VIETNAM_TZ = timezone(timedelta(hours=7))
FINISHED_STATES = ("COMPLETED", "FINISHED")
MAX_SESSION_MINUTES = 90  # a forgotten open session must not inflate minutes
IDLE_GAP_THRESHOLD_MINUTES = 15  # gaps > 15m indicate an abandoned/paused session
ESTIMATED_CHILD_WPM = 45.0  # conservative primary-school rate for post-gap lead-in
MIN_POST_GAP_LEAD_IN_MINUTES = 1.0
MAX_POST_GAP_LEAD_IN_MINUTES = 3.0
MIN_WORD_LENGTH = 2
QUESTION_TYPES = ("FACTUAL", "CLOZE", "VOCABULARY")


@dataclass(frozen=True)
class SessionRow:
    id: UUID
    book_id: UUID
    state: str
    started_at: datetime
    ended_at: datetime | None


@dataclass(frozen=True)
class ReportRow:
    session_id: UUID
    created_at: datetime
    alignment: Any
    summary: Any
    page_id: UUID | None = None
    page_revision_id: UUID | None = None
    transcript: str = ""


@dataclass(frozen=True)
class RetryEventRow:
    session_id: UUID
    status: str
    created_at: datetime
    page_id: UUID | None = None
    page_revision_id: UUID | None = None
    word_id: UUID | None = None
    metadata: Any = None
    event_type: str = "WORD_RETRY"


@dataclass(frozen=True)
class AnswerRow:
    question_id: UUID
    question_type: str
    is_correct: bool | None
    created_at: datetime


@dataclass
class WindowMetrics:
    reading_assessment: ReadingAssessmentMetrics | None = None
    sessions: int = 0
    active_days: int = 0
    reading_minutes: int = 0
    books: int = 0
    pages_compared: int = 0
    words_read: int = 0
    correct_words: int = 0
    substituted_words: int = 0
    skipped_words: int = 0
    inserted_words: int = 0
    book_words_total: int = 0
    hesitations: int = 0
    repeated_words: int = 0
    compared_session_minutes: float = 0.0
    comprehension_answered: int = 0
    comprehension_first_try_correct: int = 0
    comprehension_by_type: dict[str, list[int]] = field(default_factory=dict)
    retry_confirmed: int = 0
    retry_failed: int = 0
    word_errors: Counter = field(default_factory=Counter)
    heard_as: dict[str, Counter] = field(default_factory=lambda: defaultdict(Counter))
    weekly: list[dict[str, Any]] = field(default_factory=list)
    phonological_patterns: list[dict[str, Any]] = field(default_factory=list)

    @property
    def accuracy_pct(self) -> float | None:
        return _pct(self.correct_words, self.words_read)

    @property
    def coverage_pct(self) -> float | None:
        return _pct(self.words_read, self.book_words_total)

    @property
    def skipped_rate_pct(self) -> float | None:
        return _pct(self.skipped_words, self.words_read)

    @property
    def substitution_rate_pct(self) -> float | None:
        return _pct(self.substituted_words, self.words_read)

    @property
    def hesitations_per_100_words(self) -> float | None:
        if self.words_read <= 0:
            return None
        return round((self.hesitations + self.repeated_words) * 100 / self.words_read, 1)

    @property
    def words_per_minute(self) -> float | None:
        if self.compared_session_minutes < 1 or self.words_read <= 0:
            return None
        return round(min(250.0, self.words_read / self.compared_session_minutes), 1)

    @property
    def comprehension_first_try_pct(self) -> float | None:
        return _pct(self.comprehension_first_try_correct, self.comprehension_answered)


def _pct(part: int | float, whole: int | float) -> float | None:
    if whole <= 0:
        return None
    return round(part * 100 / whole, 1)


def local_date(moment: datetime) -> date:
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(VIETNAM_TZ).date()


def normalize_word(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    import unicodedata

    return unicodedata.normalize("NFC", value).strip().strip(".,;:!?…\"'“”‘’()[]").lower()


def analyze_alignment(alignment: Any) -> dict[str, Any] | None:
    """Count what the child read in one page comparison.

    Words after the last word the child actually attempted were simply not
    reached; they are not held against accuracy (only skips *before* the last
    attempted word count as omissions).
    """

    if not isinstance(alignment, list):
        return None
    entries = [item for item in alignment if isinstance(item, dict)]
    attempted = [
        item.get("book_index")
        for item in entries
        if item.get("status") in ("MATCH", "SUBSTITUTE")
        and isinstance(item.get("book_index"), int)
    ]
    if not attempted:
        return None
    # Trong dữ liệu cũ, những từ bị đánh dấu thiếu sau vị trí cuối bé thực sự đọc tới chưa được
    # tính là bỏ sót.
    last = max(attempted)

    correct = substituted = skipped = inserted = book_total = 0
    errors: Counter = Counter()
    heard: dict[str, Counter] = defaultdict(Counter)
    for item in entries:
        status = item.get("status")
        index = item.get("book_index")
        if status == "INSERT":
            inserted += 1
            continue
        if not isinstance(index, int):
            continue
        book_total += 1
        if index > last:
            continue
        word = normalize_word(item.get("book_word"))
        if status == "MATCH":
            correct += 1
        elif status == "SUBSTITUTE":
            substituted += 1
            if len(word) >= MIN_WORD_LENGTH:
                errors[word] += 1
                spoken = normalize_word(item.get("spoken_word"))
                if spoken and spoken != word:
                    heard[word][spoken] += 1
        elif status == "DELETE":
            skipped += 1
            if len(word) >= MIN_WORD_LENGTH:
                errors[word] += 1
    return {
        "reached": correct + substituted + skipped,
        "correct": correct,
        "substituted": substituted,
        "skipped": skipped,
        "inserted": inserted,
        "book_total": book_total,
        "errors": errors,
        "heard": heard,
    }


def first_pass_fluency_counts(summary: Any) -> tuple[int, int]:
    """Count only markers attached to scored words when a final assessment exists."""
    if has_word_assessment(summary):
        scored = [word for word in initial_snapshot(summary) or [] if word["status"] != "UNCERTAIN"]
        return (
            sum(word.get("hesitated") is True for word in scored),
            sum(word.get("repeated") is True for word in scored),
        )
    if not isinstance(summary, dict):
        return 0, 0
    hesitations = summary.get("hesitations")
    repeated = summary.get("repeated_count")
    return (
        len(hesitations) if isinstance(hesitations, list) else 0,
        repeated if isinstance(repeated, int) and not isinstance(repeated, bool) and repeated >= 0 else 0,
    )


# Ưu tiên kết quả từng từ đã chốt. Với báo cáo cũ chưa lưu lần đọc đầu, dùng phép đối chiếu
# văn bản còn lưu được.
def analyze_first_pass(report: ReportRow) -> dict[str, Any] | None:
    if not has_word_assessment(report.summary):
        return analyze_alignment(report.alignment)
    words = initial_snapshot(report.summary)
    if words is None:
        return None
    counts = Counter(word.get("status") for word in words if isinstance(word, dict))
    errors = Counter(normalize_word(word.get("text")) for word in words if isinstance(word, dict)
                     and word.get("status") in {"MISPRONUNCIATION", "OMISSION"}
                     and len(normalize_word(word.get("text"))) >= MIN_WORD_LENGTH)
    # Insertions have no target word ID, so they cannot live in the per-word
    # snapshot. Preserve their evidence from this same finalized report.
    alignment = analyze_alignment(report.alignment)
    assessed = counts["CORRECT"] + counts["MISPRONUNCIATION"] + counts["OMISSION"]
    # UNCERTAIN words reflect audio/STT ambiguity, not unread text; exclude them
    # from the coverage denominator so noisy audio does not penalize coverage_pct.
    book_total = max(assessed, len(words) - counts["UNCERTAIN"])
    return {"reached": assessed,
            "correct": counts["CORRECT"], "substituted": counts["MISPRONUNCIATION"],
            "skipped": counts["OMISSION"], "inserted": alignment["inserted"] if alignment else 0,
            "book_total": book_total,
            "errors": errors, "heard": {}}


# Chọn bằng chứng lần đọc đầu theo từng trang để các lượt luyện lại không làm lệch chỉ số tiến bộ.
def first_pass_reports(reports: list[ReportRow]) -> list[ReportRow]:
    selected = {}
    legacy_without_identity = []
    for report in sorted(reports, key=lambda row: row.created_at, reverse=True):
        if report.page_id is None or report.page_revision_id is None:
            legacy_without_identity.append(report)
            continue
        key = (report.session_id, report.page_id, report.page_revision_id)
        current = selected.get(key)
        final = isinstance(report.summary, dict) and report.summary.get("assessment_version") == 1
        current_final = current is not None and isinstance(current.summary, dict) and current.summary.get("assessment_version") == 1
        # Ưu tiên bản đã chốt sớm nhất của mỗi phiên, trang và bản nội dung. Nếu chỉ có báo cáo
        # cũ, giữ bản mới nhất.
        if current is None or (final and (not current_final or report.created_at < current.created_at)):
            selected[key] = report
    return [*legacy_without_identity, *selected.values()]


def _as_utc(moment: datetime) -> datetime:
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


# Tính thời lượng phiên bằng các mốc đã lưu và giới hạn ảnh hưởng của phiên mở quá lâu.
def session_minutes(
    session: SessionRow,
    *,
    activity_timestamps: Sequence[datetime] | None = None,
    words_read: int = 0,
    pages_compared: int = 0,
) -> float:
    """Compute active reading minutes for a finished session without idle-gap inflation.

    - Unended sessions contribute 0 minutes.
    - Sessions with wall-clock span <= 15 minutes use exact wall-clock duration.
    - Sessions spanning > 15 minutes WITH recorded intra-session activity (comparison
      reports, word retries, page events) sum contiguous active clusters separated by
      idle gaps <= 15 minutes, plus a bounded 1-3 minute lead-in estimate when reading
      activity resumed after an idle gap.
    - Sessions spanning > 15 minutes with NO recorded activity preserve the legacy
      MAX_SESSION_MINUTES (90m) cap.
    """
    if session.ended_at is None:
        return 0.0
    start = _as_utc(session.started_at)
    end = _as_utc(session.ended_at)
    raw_seconds = (end - start).total_seconds()
    if raw_seconds <= 0:
        return 0.0

    idle_threshold_sec = IDLE_GAP_THRESHOLD_MINUTES * 60.0
    if raw_seconds <= idle_threshold_sec:
        return raw_seconds / 60.0

    pts = sorted(
        ts
        for ts in (_as_utc(moment) for moment in (activity_timestamps or ()))
        if start <= ts <= end
    )
    # Khi không có mốc hoạt động, lấy thời gian mở phiên có giới hạn. Nếu có mốc, loại bớt
    # khoảng nghỉ dài giữa các hoạt động.
    if not pts:
        return min(raw_seconds / 60.0, float(MAX_SESSION_MINUTES))

    timeline = [start, *pts, end]
    dedup = [timeline[0]]
    for ts in timeline[1:]:
        if (ts - dedup[-1]).total_seconds() >= 1.0:
            dedup.append(ts)

    active_seconds = 0.0
    had_idle_gap = False
    for prev_ts, next_ts in zip(dedup, dedup[1:]):
        gap = (next_ts - prev_ts).total_seconds()
        if gap <= idle_threshold_sec:
            active_seconds += gap
        else:
            had_idle_gap = True

    active_minutes = active_seconds / 60.0
    # Khi có khoảng nghỉ dài, cộng một lần ước lượng thời gian đọc trước mốc ghi nhận. Không
    # cộng cho từng khoảng nghỉ.
    if had_idle_gap:
        if pages_compared > 0 or words_read > 0:
            estimated_lead_in = (
                (words_read / ESTIMATED_CHILD_WPM) if words_read > 0 else 1.5
            )
            lead_in = max(
                MIN_POST_GAP_LEAD_IN_MINUTES,
                min(MAX_POST_GAP_LEAD_IN_MINUTES, estimated_lead_in),
            )
            active_minutes += lead_in
        active_minutes = max(MIN_POST_GAP_LEAD_IN_MINUTES, active_minutes)

    return max(0.0, min(active_minutes, float(MAX_SESSION_MINUTES)))


# Gom phiên, kết quả đọc và lượt luyện vào kỳ đang xét để tính thống kê và chuỗi theo tuần.
def compute_window(
    *,
    start: date,
    end: date,
    sessions: list[SessionRow],
    reports: list[ReportRow],
    retries: list[RetryEventRow],
    answers: list[AnswerRow],
    practice_attempts: list[PracticeAttemptEvidenceRow] | None = None,
) -> WindowMetrics:
    """Aggregate everything whose local date falls in [start, end]."""

    def inside(moment: datetime) -> bool:
        return start <= local_date(moment) <= end

    # Xếp phiên vào kỳ theo ngày bắt đầu tại Việt Nam. Chỉ các trạng thái đã kết thúc mới
    # đóng góp vào số phiên hoàn thành.
    window_sessions = [s for s in sessions if inside(s.started_at)]
    session_by_id = {s.id: s for s in window_sessions}
    window_ids = set(session_by_id)
    finished = [s for s in window_sessions if s.state in FINISHED_STATES]

    activity_by_session: dict[UUID, list[datetime]] = defaultdict(list)
    for raw_report in reports:
        if raw_report.session_id in window_ids:
            activity_by_session[raw_report.session_id].append(raw_report.created_at)
    for retry in retries:
        if retry.session_id in window_ids:
            activity_by_session[retry.session_id].append(retry.created_at)

    metrics = WindowMetrics()
    metrics.sessions = len(finished)
    metrics.active_days = len({local_date(s.started_at) for s in finished})
    metrics.books = len({s.book_id for s in finished})

    compared_sessions: set[UUID] = set()
    words_by_session: Counter = Counter()
    pages_by_session: Counter = Counter()
    weekly_words: dict[int, list[int]] = defaultdict(lambda: [0, 0])  # correct, reached
    days = (end - start).days + 1
    bucket_count = max(1, -(-days // 7))

    # Có thể đã chốt được một trang khi cả buổi vẫn đang mở. Điểm từ dùng các phiên trong kỳ,
    # còn số buổi và phút chỉ cộng phiên đã xong.
    reports = first_pass_reports(reports)
    for report in reports:
        if report.session_id not in window_ids:
            continue
        analysis = analyze_first_pass(report)
        if analysis is None:
            continue
        metrics.pages_compared += 1
        metrics.words_read += analysis["reached"]
        metrics.correct_words += analysis["correct"]
        metrics.substituted_words += analysis["substituted"]
        metrics.skipped_words += analysis["skipped"]
        metrics.inserted_words += analysis["inserted"]
        metrics.book_words_total += analysis["book_total"]
        hesitations, repeated = first_pass_fluency_counts(report.summary)
        metrics.hesitations += hesitations
        metrics.repeated_words += repeated
        metrics.word_errors.update(analysis["errors"])
        for word, counter in analysis["heard"].items():
            metrics.heard_as[word].update(counter)
        compared_sessions.add(report.session_id)
        words_by_session[report.session_id] += analysis["reached"]
        pages_by_session[report.session_id] += 1
        owner_session = session_by_id.get(report.session_id)
        bucket_moment = (
            owner_session.started_at if owner_session is not None else report.created_at
        )
        raw_bucket = (local_date(bucket_moment) - start).days // 7
        bucket_index = max(0, min(bucket_count - 1, raw_bucket))
        bucket = weekly_words[bucket_index]
        bucket[0] += analysis["correct"]
        bucket[1] += analysis["reached"]

    minutes_by_session = {
        s.id: session_minutes(
            s,
            activity_timestamps=activity_by_session.get(s.id),
            words_read=words_by_session.get(s.id, 0),
            pages_compared=pages_by_session.get(s.id, 0),
        )
        for s in window_sessions
    }
    metrics.reading_minutes = round(
        sum(minutes_by_session.get(s.id, 0.0) for s in finished)
    )
    metrics.compared_session_minutes = sum(
        minutes_by_session.get(session_id, 0.0) for session_id in compared_sessions
    )

    # Đếm lượt thử theo ngày sự kiện phát sinh. Số từ tự sửa bên dưới còn lọc theo lỗi gốc và
    # bằng chứng trợ giúp.
    for retry in retries:
        if (
            retry.event_type == "WORD_RETRY"
            and retry.session_id in window_ids
            and inside(retry.created_at)
        ):
            if retry.status == "CONFIRMED":
                metrics.retry_confirmed += 1
            elif retry.status == "FAILED":
                metrics.retry_failed += 1

    canonical_totals = Counter()
    canonical_sessions = 0
    for session_id in window_ids:
        evidence_reports = [SimpleNamespace(SessionId=row.session_id, PageId=row.page_id,
            PageRevisionId=row.page_revision_id, Summary=row.summary, Transcript=row.transcript)
            for row in sorted(reports, key=lambda row: row.created_at, reverse=True)
            if row.session_id == session_id and row.page_id is not None and row.page_revision_id is not None]
        evidence_retries = [SimpleNamespace(SessionId=row.session_id, PageId=row.page_id,
            PageRevisionId=row.page_revision_id, WordId=row.word_id, Type=row.event_type,
            Status=row.status, Metadata=row.metadata, CreatedAt=row.created_at)
            for row in retries if row.session_id == session_id]
        assessment = aggregate_assessment(session_id, evidence_reports, evidence_retries)["assessment"]
        if assessment is not None:
            canonical_sessions += 1
            canonical_totals.update(assessment.model_dump())
    if canonical_sessions:
        metrics.reading_assessment = ReadingAssessmentMetrics(**canonical_totals)

    # Comprehension counts the first answer of each question (retries do not
    # make the first attempt any better).
    first_by_question: dict[UUID, AnswerRow] = {}
    # Lấy câu trả lời sớm nhất của mỗi câu hỏi trong kỳ để lần làm lại không làm tăng điểm
    # đọc hiểu ban đầu.
    for answer in sorted(answers, key=lambda item: item.created_at):
        if answer.question_id not in first_by_question and inside(answer.created_at):
            first_by_question[answer.question_id] = answer
    by_type = {name: [0, 0] for name in QUESTION_TYPES}
    for answer in first_by_question.values():
        if answer.is_correct is None:
            continue
        metrics.comprehension_answered += 1
        if answer.is_correct:
            metrics.comprehension_first_try_correct += 1
        if answer.question_type in by_type:
            by_type[answer.question_type][0] += 1
            by_type[answer.question_type][1] += 1 if answer.is_correct else 0
    metrics.comprehension_by_type = {k: v for k, v in by_type.items() if v[0] > 0}

    # Weekly series (7-day buckets starting at `start`).
    # Các nhóm bảy ngày bắt đầu từ ngày đầu của kỳ. Nhóm
    # cuối có thể ngắn hơn nếu kỳ không chia hết cho bảy.
    for index in range(bucket_count):
        week_start = start + timedelta(days=index * 7)
        week_end = min(end, week_start + timedelta(days=6))
        week_sessions = [
            s for s in finished if week_start <= local_date(s.started_at) <= week_end
        ]
        correct, reached = weekly_words.get(index, [0, 0])
        metrics.weekly.append(
            {
                "week_start": week_start,
                "sessions": len(week_sessions),
                "minutes": round(
                    sum(minutes_by_session.get(s.id, 0.0) for s in week_sessions)
                ),
                "accuracy_pct": _pct(correct, reached),
            }
        )

    metrics.phonological_patterns = compute_phonological_patterns(
        start=start,
        end=end,
        session_ids_in_window=window_ids,
        reports=reports,
        retries=retries,
        practice_attempts=practice_attempts,
        local_date_fn=local_date,
    )
    return metrics


def top_difficult_words(metrics: WindowMetrics, limit: int = 8) -> list[dict[str, Any]]:
    ranked = sorted(metrics.word_errors.items(), key=lambda item: (-item[1], item[0]))[:limit]
    result = []
    for word, times in ranked:
        heard = metrics.heard_as.get(word)
        heard_as = heard.most_common(1)[0][0] if heard else None
        result.append({"word": word, "times": times, "heard_as": heard_as})
    return result
