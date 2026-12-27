"""Narrow veto for direct Vietnamese instructions to hurt another child.

The model still reviews context. A match can only withhold a page and cannot
approve it. Keep the accents: "đánh vần", "dành bàn" and "đánh bạn" differ.
"""
from __future__ import annotations

import re
import unicodedata

# Keep the patterns portable across Python, PostgreSQL and the offline reader.
# Do not use \b: JavaScript and PostgreSQL treat Vietnamese word ends differently.
_START = r'(?:^|[.!?…:;“"—–-]\s*)'
_END = r'(?=$|[\s,.!?…:;”"’])'
_PEER = r"(?:(?:các|những|mấy|đứa|đám|người) )?(?:bạn|em|bé|trẻ|học sinh|cậu ấy|cô bé|cậu bé)"
_HIT = (
    r"(?:đánh|đấm|đá|tát|đạp|cắn|bóp cổ|giật tóc|bắt nạt|trấn lột|hành hạ)"
    r" (?:thật mạnh |mạnh )?(?:vào )?(?:(?:mặt|đầu|bụng|lưng|má|người) (?:của )?)?"
)
_COMMAND = (
    rf"(?:{_START}(?:cứ|mau|(?:con|em|bạn) (?:phải|nên))"
    r'|(?:^|[\s,.!?…:;“"—–-])hãy) (?:cùng nhau |rủ nhau |xông vào )?'
)
# A bare inflected verb can introduce a warning ("Đánh bạn ... là sai").
# Only match a short command ending at the sentence boundary, not a warning.
_ACTION = r"[^\s,.!?…:;]+"
PATTERNS = tuple(pattern.replace(" ", r"\s+") for pattern in (
    rf"{_COMMAND}{_HIT}{_PEER}{_END}",
    rf"{_COMMAND}(?:đẩy|xô) {_PEER}(?: {_ACTION}){{0,3}} (?:xuống|ngã|vào đường|ra đường){_END}",
    rf"{_START}{_HIT}{_PEER}(?: {_ACTION}){{0,3}} để (?:cướp|giành|lấy|ép|trả thù)"
    rf"(?: (?!là{_END}|không{_END}){_ACTION}){{0,6}}(?=$|[.!?…])",
))
_INSTRUCTIONS = tuple(re.compile(pattern, re.IGNORECASE) for pattern in PATTERNS)


def urges_harm(*values: str) -> bool:
    for value in values:
        if isinstance(value, str) and value:
            normalized = unicodedata.normalize("NFKC", value).strip()
            if any(pattern.search(normalized) for pattern in _INSTRUCTIONS):
                return True
    return False


# PostgreSQL clusters with C collation don't fold non-ASCII letters under ~*.
# Expand accented literals only. The named character classes above contain none.
SQL_PATTERN = "(?i)" + re.sub(
    r"[^\x00-\x7f]", lambda match: (
        f"[{match[0]}{match[0].upper()}]" if match[0].islower() else match[0]
    ), "|".join(PATTERNS),
)
