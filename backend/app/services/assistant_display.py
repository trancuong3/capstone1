"""Keep routes in the navigation contract, never in user-facing copy."""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from app.schemas.assistant import AssistantChatResponse, AssistantQuickAction, AssistantRoleScope
from app.services.assistant_kb import PAGE_CONTEXT_SPECS

# Resolve dynamic child pages through their nearest known parent without
# reflecting any user, child, book or session identifiers.
_TITLES = {
    spec.prefix: (spec.title_vi, spec.title_en, spec.scopes)
    for spec in PAGE_CONTEXT_SPECS
}
_TITLES.update({
    "/achievements": ("Thành tích", "Achievements", frozenset({"parent"})),
    "/": ("Trang chủ", "Home", frozenset({"public"})),
})
_ROOT_NAMES = {path.split("/")[1] for path in _TITLES if path != "/"}
_KNOWN_ROOTS = "|".join(sorted(_ROOT_NAMES))
_BARE_SLUGS = "|".join(sorted(name for name in _ROOT_NAMES if "-" in name))
# Keep ordinary separators such as "ảnh/PDF", "1/2" and "Micro / Camera".
_SPACE = rf"(?:[ \t]+(?!wi-fi\b)(?=(?:{_KNOWN_ROOTS})(?:\b|/)|[a-z0-9]+-[a-z]))?"
_SLUG = r"[\w%~-]+(?:\.[\w%~-]+)*"
_SEGMENT = rf"(?:{_SLUG}|:[\w-]+|\[[^\]\s]+\]|\{{[^}}\s]+\}}|<[\w-]+>|\*)"
_PATH = rf"/{_SPACE}{_SLUG}(?:/{_SEGMENT})*/?(?:[?#][^\s\x60<>()*，。]*)?"
_ADDRESS = r"(?:https?://|www\.|//|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?/)"
_URL = rf"{_ADDRESS}[^\s\x60<>()*，。]+"
_MARKDOWN_LINK = re.compile(rf"!?\[([^\]\n]+)\]\(\s*(?:/|{_ADDRESS})[^)\n]*\)", re.I)
_ANNOTATION = re.compile(rf"(?<=[\w*”])[\t ]*\([\t ]*\x60?(?:{_URL}|{_PATH}|/)\x60?[\t ]*\)", re.I)
_DESTINATION = re.compile(
    rf"(?<![\w/])\x60?(?P<target>{_URL}|{_PATH}|(?P<bare>{_BARE_SLUGS})(?![\w-]))\x60?", re.I
)
_ROOT = re.compile(r"\x60/\x60|(?<!\S)/(?=$|[.,!?)]|\s*$|\s+(?:để|rồi|sau đó|to|then)(?=\s|$))", re.I)


def display_text(text: str, role: AssistantRoleScope, locale: str) -> str:
    if "/" not in text and "-" not in text and "www." not in text.lower():
        return text
    vi = locale.lower().startswith("vi")
    fallback = "ViRead"

    def friendly_name(match: re.Match[str]) -> str:
        target = match["target"]
        clean = target.rstrip(".,:;!?")
        punctuation = target[len(clean):]
        if match["bare"]:
            clean = "/" + clean.lower()
        elif not clean.startswith("/") and "://" not in clean:
            clean = "https://" + clean
        try:
            path = urlsplit(clean.replace(" ", "").replace("\t", "")).path.rstrip("/")
        except ValueError:
            return fallback + punctuation
        while path:
            title = _TITLES.get(path)
            if title and role in title[2]:
                return title[0 if vi else 1] + punctuation
            path = path.rpartition("/")[0]
        return fallback + punctuation

    text = _MARKDOWN_LINK.sub(r"\1", text)
    text = _ANNOTATION.sub("", text)
    text = _DESTINATION.sub(friendly_name, text)
    return _ROOT.sub("Trang chủ" if vi else "Home", text)


def display_actions(
    actions: list[AssistantQuickAction], role: AssistantRoleScope, locale: str
) -> list[AssistantQuickAction]:
    return [
        action.model_copy(update={"label": display_text(action.label, role, locale)[:80]})
        for action in actions
    ]


def display_response(response: AssistantChatResponse, locale: str) -> AssistantChatResponse:
    role = response.role_scope
    offer = response.navigation_offer
    if offer:
        offer = offer.model_copy(update={
            "label": display_text(offer.label, role, locale)[:80],
            "reason": display_text(offer.reason, role, locale)[:160] if offer.reason else None,
        })
    return response.model_copy(update={
        "reply": display_text(response.reply, role, locale),
        "suggested_prompts": list(dict.fromkeys(
            display_text(prompt, role, locale) for prompt in response.suggested_prompts
        )),
        "quick_actions": display_actions(response.quick_actions, role, locale),
        "navigation_offer": offer,
    })
