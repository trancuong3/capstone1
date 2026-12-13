"""Resolve short support questions using only the user's most recent safe topic."""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Literal, Sequence

from app.schemas.assistant import AssistantHistoryTurn, AssistantRoleScope
from app.services.assistant_kb import (
    _GREETING_ONLY_PHRASES,
    _expand_vietnamese_shorthand,
    detect_disallowed_scope_request,
    detect_off_topic_request,
    fold_vietnamese,
)
from app.services.assistant_live_context import LiveContextIntent, detect_live_context_intent

FollowUp = Literal["navigate", "brief", "steps"]

# Use a closed vocabulary for elliptical questions. A new question with a
# named subject ("mở báo cáo ở đâu?") always gets its own retrieval.
_NAVIGATE = re.compile(
    r"(?:(?:vay|the) )?(?:(?:mo|vao|xem|bam|tim|chon)(?: no| muc nay| cai nay)? )?"
    r"(?:o dau|cho nao|trang nao|muc nao)|"
    r"(?:mo|vao)(?: no| trang do| muc do)?(?: giup| cho)(?: minh| toi)|"
    r"mo di|mo ngay|where (?:is (?:it|that)|do i (?:go|click|find it)|can i (?:find|open) it)|open (?:it|that)"
)
_BRIEF = re.compile(
    r"(?:(?:noi|viet|tra loi|giai thich) )?(?:ngan gon|ngan hon|gon hon|tom tat|tom tat lai|tom gon)|"
    r"(?:make it |can you )?(?:shorter|summari[sz]e(?: it)?|in brief|briefly)"
)
_STEPS = re.compile(
    r"(?:(?:huong dan|chi|noi|giai thich|chi minh|chi toi) )?"
    r"(?:tung buoc|chi tiet|chi tiet hon|cu the hon|ro hon|ky hon|tiep theo)|"
    r"(?:lam|dung) (?:nhu the nao|sao)|cac buoc|roi sao nua|sau do thi sao|"
    r"(?:show me |explain |walk me through it )?(?:step by step|step-by-step|more details|in detail)|"
    r"how (?:do i do (?:it|that)|does it work)|tell me more|what next"
)
_PAGE_HELP = {"trang nay", "trang nay lam gi", "trang nay dung de lam gi",
              "trang nay dung the nao", "huong dan trang nay", "what can i do here",
              "help with this page", "what is this page"}
_THANKS = {"cam on", "cam on ban", "cam on nhe", "cam on tro ly", "thanks", "thank you"}

# A follow-up about personal data can open its official page or explain the
# feature. It must never quote an old, client-supplied statistic as verified.
LIVE_GUIDE_TOPICS: dict[LiveContextIntent, str] = {
    "child_weak_words": "Từ cần luyện",
    "child_progress": "Báo cáo tiến bộ",
    "my_children": "Hồ sơ bé",
    "my_private_books": "Sách của tôi",
    "admin_ops_summary": "Admin Tasks",
}


def _follow_up(folded: str) -> FollowUp | None:
    text = re.sub(r"^(?:ban oi |ban |please )", "", folded)
    text = re.sub(r"(?: (?:giup minh|giup toi|cho minh|cho toi|nhe|voi|a|vay|thoi|di|please))+$", "", text)
    if _NAVIGATE.fullmatch(text) or _NAVIGATE.fullmatch(folded):
        return "navigate"
    if _BRIEF.fullmatch(text):
        return "brief"
    if _STEPS.fullmatch(text):
        return "steps"
    return None


@dataclass(frozen=True)
class ConversationTopic:
    query: str
    mode: FollowUp | Literal["page", "thanks", "clarify"] | None = None


def resolve_conversation_topic(
    message: str, history: Sequence[AssistantHistoryTurn], role_scope: AssistantRoleScope
) -> ConversationTopic:
    folded = _expand_vietnamese_shorthand(fold_vietnamese(message))
    if folded in _THANKS:
        return ConversationTopic(message, "thanks")
    if folded in _GREETING_ONLY_PHRASES or folded in _PAGE_HELP:
        return ConversationTopic(message, "page")
    mode = _follow_up(folded)
    if not mode:
        return ConversationTopic(message)

    for turn in reversed(history):
        if turn.role != "user":
            continue
        previous = _expand_vietnamese_shorthand(fold_vietnamese(turn.content))
        if _follow_up(previous):
            continue
        # Stop at the first unrelated or disallowed topic. Never look past it
        # to "recover" a previously valid navigation action.
        if (previous in _GREETING_ONLY_PHRASES or previous in _PAGE_HELP or previous in _THANKS
                or detect_disallowed_scope_request(turn.content, role_scope=role_scope)
                or detect_off_topic_request(turn.content, role_scope=role_scope)):
            break
        live = detect_live_context_intent(turn.content, role_scope)
        return ConversationTopic(LIVE_GUIDE_TOPICS[live] if live else turn.content, mode)
    return ConversationTopic(message, "clarify")
