"""Compose a picture from a Vietnamese noun phrase, without network requests.

The reviewed lexicon contains *parts*, never child-supplied prompts or paths.
Keep the subject separate from the requested expression. A child who recalls
"thỏ" has recognised the animal, but has not yet used "thỏ ăn cà rốt".
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, cast

from app.schemas.memory_game import CanonicalColorVi, IllustrationEffect, ThemeKey, WordIllustration

Layer = Literal["sky", "mid", "ground"]

# The cue may describe a category, but must never give away the object itself.
_GROUPS: dict[str, tuple[str, Layer]] = {
    "animals": ("con vật", "ground"),
    "birds": ("loài có lông vũ", "mid"),
    "bugs": ("sinh vật bé nhỏ", "mid"),
    "flowers": ("loài cây có hoa", "ground"),
    "plants": ("chi tiết trong vườn", "ground"),
    "landscape": ("cảnh vật", "ground"),
    "transport": ("chi tiết khi đi đường", "ground"),
    "weather": ("chi tiết ngoài trời", "sky"),
    "fruit": ("loại trái cây", "mid"),
    "vegetables": ("loại rau củ", "mid"),
    "food": ("chi tiết trong bữa ăn", "mid"),
    "home": ("đồ dùng trong nhà", "ground"),
    "clothes": ("món đồ để mặc hoặc mang theo", "mid"),
    "sky": ("chi tiết trên bầu trời", "sky"),
    "party": ("chi tiết trong ngày hội", "mid"),
    "music": ("chi tiết gắn với âm nhạc", "mid"),
    "school": ("đồ vật quen thuộc ở trường", "mid"),
    "play": ("chi tiết trong giờ chơi", "ground"),
    "body": ("bộ phận cơ thể", "mid"),
}

# These are the only intrinsic colours used for scoring. Never guess the fur,
# light, background or one of several equally prominent colours in the artwork.
_COLORS: dict[str, CanonicalColorVi] = {
    "🍎": "đỏ", "🍏": "xanh lá", "🍓": "đỏ", "🍅": "đỏ", "🌶": "đỏ",
    "🥕": "cam", "🍊": "cam", "🍋": "vàng", "🍆": "tím", "⭐": "vàng",
    "🌟": "vàng", "🌙": "vàng", "🌹": "đỏ", "🎈": "đỏ",
}
_ANIMAL_GROUPS = {"animals", "birds", "bugs"}
_NUMBERS = {"một": 1, "hai": 2, "ba": 3, "1": 1, "2": 2, "3": 3}
_FLYERS = "🐦🕊🦅🦉🦜🐝🦋🐞🦇🪰🦟🪁✈🚁"
_SWIMMERS = "🐧🐋🐬🦭🐟🐠🐡🦈🐙🪼🦐🦑🐊🐢🐸🦆🦢🪿🦦"
_SINGERS = "🐦🦜"
_HERD = "🐒🐕🐈🐎🦓🦌🦒🐘🐇🐦🕊🐜🐝🦋🐂🐃🐄🐖🐑🐐🐔🐤🦆🦢🪿🐧🐬🐟🐠"
_FOOD_FOR = {
    "🐇": "🥕🥬", "🐒": "🍌🍎", "🐘": "🍌🍎", "🐈": "🐟", "🐕": "🍗",
    "🐿": "🌰🥜", "🐁": "🧀", "🐎": "🥕🍎", "🐻": "🍯🐟", "🐦": "🪱",
}
_ACTIONS: dict[str, tuple[IllustrationEffect, str, str]] = {
    "hót": ("sing", _SINGERS, "đang hót"),
    "hót líu lo": ("sing", _SINGERS, "đang hót líu lo"),
    "hót ríu rít": ("sing", _SINGERS, "đang hót ríu rít"),
    "bay": ("fly", _FLYERS, "đang bay"),
    "bay lượn": ("fly", _FLYERS, "đang bay lượn"),
    "bơi": ("swim", _SWIMMERS, "đang bơi"),
    "bơi lội": ("swim", _SWIMMERS, "đang bơi lội"),
    "lấp lánh": ("sparkle", "⭐🌙🌕💧❄🌟", "đang lấp lánh"),
    "lung linh": ("sparkle", "⭐🌙🌕💧❄🌟", "đang lung linh"),
}
_RELATIONS: dict[str, IllustrationEffect] = {
    "bên cạnh": "beside", "ở cạnh": "beside", "bên": "beside",
    "phía trên": "above", "ở trên": "above", "phía dưới": "below", "ở dưới": "below",
    "ăn": "eat",
}


@dataclass(frozen=True, slots=True)
class Part:
    symbol: str
    name: str
    aliases: tuple[str, ...]
    theme: ThemeKey
    group: str

    @property
    def category(self) -> str:
        return _GROUPS[self.group][0]

    @property
    def layer(self) -> Layer:
        if self.symbol in "✈🚁🪂🎈🪁🎆":
            return "sky"
        if self.symbol == "🌊":
            return "ground"
        return _GROUPS[self.group][1]


@dataclass(frozen=True, slots=True)
class Composition:
    part: Part
    count: int = 1
    effect: IllustrationEffect = "still"
    companion: Part | None = None
    action: str = ""

    def illustration(self) -> WordIllustration:
        return WordIllustration(
            subject=self.part.symbol,
            companion=self.companion.symbol if self.companion else None,
            effect=self.effect,
        )

    @property
    def color(self) -> CanonicalColorVi | None:
        return _COLORS.get(self.part.symbol) if not self.companion else None


def _load_parts() -> tuple[Part, ...]:
    rows = Path(__file__).with_name("illustration_words.tsv").read_text(encoding="utf-8").splitlines()
    parts = []
    for row in rows:
        if not row or row.startswith("#"):
            continue
        theme, group, symbol, labels = row.split("\t")
        name, *aliases = labels.split("|")
        parts.append(Part(symbol, name, tuple(aliases), cast(ThemeKey, theme), group))
    return tuple(parts)


PARTS = _load_parts()
_BY_NAME = {
    label.casefold(): part
    for part in PARTS
    for label in (part.name, *part.aliases)
}


def phrase_key(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).strip(' ,.?!…“”‘’"').casefold().split())


def _noun(text: str) -> Part | None:
    # Whole compounds win over classifiers, e.g. "cá heo" must not become "heo".
    if part := _BY_NAME.get(text):
        return part
    prefix, _, rest = text.partition(" ")
    part = _BY_NAME.get(rest)
    if not part:
        return None
    if prefix in {"con", "chú", "bé"} and part.group in _ANIMAL_GROUPS:
        return part
    if prefix in {"quả", "trái"} and part.group in {"fruit", "vegetables"}:
        return part
    if prefix == "củ" and part.group == "vegetables":
        return part
    if prefix in {"cái", "chiếc"} and part.group in {"clothes", "home", "school", "transport", "play", "music", "party"}:
        return part
    if prefix in {"bông", "đóa", "đoá"} and part.group == "flowers":
        return part
    if prefix in {"hạt", "giọt"} and rest == "mưa":
        return _BY_NAME["giọt nước"]
    return None


def _single(part: Part, count: int) -> Composition:
    if part.symbol == "🌧":
        return Composition(part, count, "rain", action="đang rơi")
    if part.symbol in {"⭐", "🌟", "✨"}:
        return Composition(part, count, "sparkle", action="đang tỏa sáng")
    return Composition(part, count)


def split_quantity(key: str) -> tuple[int | None, str]:
    first, _, rest = key.partition(" ")
    return (_NUMBERS[first], rest) if first in _NUMBERS else (None, key)


def compose_phrase(text: str) -> Composition | None:
    """Accept a complete, drawable phrase. Partial and ambiguous matches stay verbal."""
    number, key = split_quantity(phrase_key(text))
    count = number or 1
    if part := _noun(key):
        return _single(part, count)
    if key.startswith("đàn ") and number in (None, 1):
        part = _noun(key[4:])
        if part and part.symbol in _HERD:
            if part.symbol in _FLYERS:
                return Composition(part, 3, "fly", action="đang bay thành đàn")
            if part.symbol in _SWIMMERS:
                return Composition(part, 3, "swim", action="đang bơi thành đàn")
            return Composition(part, 3, action="đi thành đàn")
        return None

    # Restrict the grammar to effects and relations that the renderer actually shows.
    for action, (effect, supported, description) in _ACTIONS.items():
        if key.endswith(" " + action):
            part = _noun(key[: -len(action) - 1].removesuffix(" đang"))
            if part and part.symbol in supported:
                return Composition(part, count, effect, action=description)
    for ending in (" đang ngủ", " ngủ"):
        if key.endswith(ending):
            part = _noun(key.removesuffix(ending))
            if part and part.group in _ANIMAL_GROUPS and part.symbol not in "🐾🕸🪶":
                return Composition(part, count, "sleep", action="đang ngủ")

    # A relation is one card with two different parts. Do not repeat the second
    # noun next to every copy of a plural subject.
    if count != 1:
        return None
    for relation, effect in _RELATIONS.items():
        left, sep, right = key.partition(f" {relation} ")
        if not sep:
            continue
        part, companion = _noun(left.removesuffix(" đang")), _noun(right)
        if not part or not companion or part == companion:
            continue
        if effect == "eat" and companion.symbol not in _FOOD_FOR.get(part.symbol, ""):
            continue
        return Composition(part, 1, effect, companion, f"{relation} {right}")
    return None
