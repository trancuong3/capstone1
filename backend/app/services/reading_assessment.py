"""One definition of first-pass and practice metrics for every report view.

No database writes, transcript re-alignment, or inference from UI colors.
Legacy comparisons without a final evidence snapshot are not assessments.
"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
import unicodedata
from uuid import UUID

from app.schemas.reading import InitialWordAssessment, ReadingAssessmentMetrics


# Mỗi từ gốc phải có đúng một kết quả. Kiểm tra mã từ trước khi xếp bằng chứng theo thứ tự
# trang để các từ lặp vẫn tách biệt.
def build_initial_snapshot(
    words: Iterable[tuple[UUID, int, str]], evidence: list[InitialWordAssessment],
) -> list[dict]:
    """Bind each submitted status to the server's word, position and text for this revision."""
    supplied = {row.word_id: row for row in evidence}
    original = list(words)
    if not original or len(supplied) != len(evidence) or set(supplied) != {w[0] for w in original}:
        raise ValueError("Assessment words must match the page revision exactly")
    return [
        {
            "word_id": str(word_id),
            "word_index": index,
            "text": unicodedata.normalize("NFC", str(text)),
            **supplied[word_id].model_dump(include={"status", "self_corrected"}),
            **({"assisted": True} if supplied[word_id].assisted else {}),
            **({"repeated": True} if supplied[word_id].repeated else {}),
            **({"hesitated": True} if supplied[word_id].hesitated else {}),
        }
        for word_id, index, text in original
    ]


def has_word_assessment(summary: object) -> bool:
    """Only reports without either marker may fall back to a raw transcript."""
    return isinstance(summary, dict) and (
        "assessment_version" in summary or "initial_assessment" in summary
    )


def initial_snapshot(summary):
    if not isinstance(summary, dict) or summary.get("assessment_version") != 1:
        return None
    snapshot = summary.get("initial_assessment")
    if not isinstance(snapshot, list) or not snapshot:
        return None
    if any(not isinstance(word, dict) or word.get("status") not in {
            "CORRECT", "MISPRONUNCIATION", "OMISSION", "UNCERTAIN",
        } or not isinstance(word.get("word_id"), str) or not word["word_id"].strip()
        or not isinstance(word.get("text"), str) or not word["text"].strip()
        or type(word.get("word_index")) is not int or word["word_index"] < 0
        or type(word.get("assisted", False)) is not bool
        or (word.get("assisted") and (word["status"] == "CORRECT" or word.get("self_corrected")))
        for word in snapshot):
        return None
    if (len({word["word_id"] for word in snapshot}) != len(snapshot)
            or len({word["word_index"] for word in snapshot}) != len(snapshot)):
        return None
    return snapshot


def assistance_times(session_id, events) -> dict:
    """Earliest word example for this session and exact page revision."""
    assisted_at_by_key = {}
    for event in events:
        if event.SessionId != session_id or event.Type != "READ_EXAMPLE" or event.WordId is None:
            continue
        key = (str(event.PageId), str(event.PageRevisionId), str(event.WordId))
        event_at = getattr(event, "CreatedAt", None)
        if key not in assisted_at_by_key or (
            event_at is not None
            and (assisted_at_by_key[key] is None or event_at < assisted_at_by_key[key])
        ):
            assisted_at_by_key[key] = event_at
    return assisted_at_by_key


# The practice table already distinguishes isolated (1) and contextual (2)
# assessments. Version 3 records a successful repetition after an example.
ASSISTED_PRACTICE_VERSION = 3


def is_assisted_result(metadata) -> bool:
    if not isinstance(metadata, dict):
        return False
    assisted = ("CORRECT_AFTER_HINT", "CORRECT_AFTER_SPELLING", "ASSISTED")
    return (
        bool(metadata.get("assisted") or metadata.get("helped") or metadata.get("after_spelling"))
        or metadata.get("mastery") in assisted
        or metadata.get("resolution_status") in assisted
    )


def is_assisted_retry(event, assisted_at_by_key: dict) -> bool:
    key = (str(event.PageId), str(event.PageRevisionId), str(event.WordId))
    if is_assisted_result(getattr(event, "Metadata", None)):
        return True
    if key not in assisted_at_by_key:
        return False
    helped_at = assisted_at_by_key[key]
    retry_at = getattr(event, "CreatedAt", None)
    if helped_at is not None and retry_at is not None:
        return helped_at <= retry_at
    return True


# Tổng hợp bằng chứng của một phiên để đánh giá tiến trình và kết quả theo trang đã đọc.
def aggregate_assessment(session_id, reports, events) -> dict:
    words = {}
    transcripts = []
    pages = set()
    # Repository order is newest first; the earliest finalized snapshot wins
    # even for historical duplicates. Never repair historical rows in-place.
    for report in reversed(reports):
        if report.SessionId != session_id or not isinstance(report.Summary, dict):
            continue
        if report.Summary.get("assessment_version") != 1:
            continue
        page_key = (str(report.PageId), str(report.PageRevisionId))
        if page_key in pages:
            continue
        snapshot = initial_snapshot(report.Summary)
        if snapshot is None:
            continue
        pages.add(page_key)
        transcripts.append(report.Transcript)
        for word in snapshot:
            words[(*page_key, word["word_id"])] = word
    if not pages:
        return {"assessment": None}

    errors = {key for key, word in words.items()
              if word["status"] in {"MISPRONUNCIATION", "OMISSION"}}
    uncertain = {key for key, word in words.items()
                 if word["status"] == "UNCERTAIN" and not word.get("assisted")}
    assisted_at_by_key = assistance_times(session_id, events)

    corrected = set()
    assisted_keys = {key for key, word in words.items() if word.get("assisted")}
    failed_attempts = defaultdict(set)
    evaluated_attempts = set()
    for event in events:
        if event.SessionId != session_id or event.Type != "WORD_RETRY":
            continue
        key = (str(event.PageId), str(event.PageRevisionId), str(event.WordId))
        if key not in errors or not isinstance(event.Metadata, dict):
            continue
        attempt = event.Metadata.get("retry_attempt", event.Metadata.get("attempt"))
        if type(attempt) is not int or attempt < 1:
            continue
        # Tách kết quả chưa chắc chắn khỏi những lượt được chấm. Cùng một số lần thử chỉ
        # được tính một lần cho mỗi từ.
        if event.Status == "UNCERTAIN":
            uncertain.add(key)
            continue
        if event.Status not in {"CONFIRMED", "FAILED"}:
            continue
        attempt_key = (*key, attempt)
        if attempt_key in evaluated_attempts:
            continue
        evaluated_attempts.add(attempt_key)
        # Theo dõi riêng các từ đọc đúng sau khi nghe mẫu để chỉ số tự sửa phản ánh những
        # lần bé tự đọc lại thành công.
        if event.Status == "CONFIRMED":
            if is_assisted_retry(event, assisted_at_by_key):
                assisted_keys.add(key)
            else:
                corrected.add(key)
        else:
            failed_attempts[key].add(attempt)

    correct_words = [word["text"] for word in words.values() if word["status"] == "CORRECT"]
    incorrect_words = [word["text"] for word in words.values() if word["status"] == "MISPRONUNCIATION"]
    omitted_words = [word["text"] for word in words.values() if word["status"] == "OMISSION"]
    assisted_words = [word["text"] for key, word in words.items() if key in assisted_keys]
    # Mẫu số chỉ gồm các từ đã chấm được ở lần đầu. Khi chưa có từ nào đủ bằng chứng, giữ
    # điểm ở trạng thái chưa xác định.
    assessed = len(correct_words) + len(errors)
    return {
        "assessment": ReadingAssessmentMetrics(
            first_pass_correct=len(correct_words), first_pass_incorrect=len(errors),
            # Lỗi gốc chỉ được gỡ khỏi nhóm chưa tự sửa khi có lượt đúng độc lập. Đọc đúng sau
            # trợ giúp vẫn được liệt kê riêng.
            self_corrected_words=len(corrected), unresolved_words=len(errors - corrected),
            retry_attempts=len(evaluated_attempts),
            skipped_after_retry_limit=sum(len(attempts) >= 3 for attempts in failed_attempts.values()),
            recognition_uncertain=len(uncertain),
        ),
        "correct_words": correct_words, "mispronounced_words": incorrect_words,
        "skipped_words": omitted_words, "assisted_words": assisted_words,
        "transcripts": transcripts,
        "spoken_words": [word for transcript in transcripts for word in transcript.split()],
        "practiced_words": assessed,
        "score": int(len(correct_words) / assessed * 100 + 0.5) if assessed else None,
    }


# Gom các phiên trong cùng kỳ và giữ số phiên đủ bằng chứng để màn tiến độ diễn giải chỉ số.
def aggregate_period_assessment(sessions) -> dict:
    totals = {name: 0 for name in ReadingAssessmentMetrics.model_fields}
    assessed = 0
    for session_id, reports, events in sessions:
        metrics = aggregate_assessment(session_id, reports, events)["assessment"]
        if metrics is not None:
            assessed += 1
            for name, value in metrics.model_dump().items():
                totals[name] += value
    return {
        "assessment": ReadingAssessmentMetrics(**totals) if assessed else None,
        "assessment_coverage": {"assessed_sessions": assessed, "total_sessions": len(sessions)},
    }
