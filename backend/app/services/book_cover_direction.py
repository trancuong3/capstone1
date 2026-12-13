"""Translate story clues into bounded visual directions without sending page text to the image worker."""
from __future__ import annotations

import re
import unicodedata
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.schemas.book_assets import StyleBibleContentRead


def phrase_text(value: str) -> str:
    """Space-padded NFC tokens. 'ong' must never match 'trong', nor 'cá' match 'cánh'."""
    words = re.findall(r"[^\W_]+", unicodedata.normalize("NFC", value).casefold())
    return " " + " ".join(words) + " "


def _fold(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", text) if not unicodedata.combining(c)).replace("đ", "d")


# Named stories and pairs precede single objects. Each direction describes one
# action or moment in a scene, so short-context workers see the subject first.
_SCENES = (
    (
        "giong",
        "thánh gióng|phù đổng thiên vương|ngựa sắt",
        "A young Vietnamese folk hero riding a galloping iron horse above rice fields at sunrise, a flowing red scarf and green bamboo",
    ),
    (
        "coconut",
        "sọ dừa|chàng sọ dừa",
        "A smiling coconut-shell boy playing a bamboo flute under a shady tree, two cows grazing in the countryside",
    ),
    (
        "watermelon",
        "mai an tiêm|dưa hấu|watermelon",
        "A Vietnamese farmer holding a slice of red watermelon among vines on a sunny island beach",
    ),
    (
        "cuoi",
        "chú cuội|gốc cây đa&trăng|thằng cuội|cung trăng",
        "A Vietnamese boy seated under a floating banyan tree against an enormous golden moon, with a little white rabbit",
    ),
    (
        "piglets",
        "heo con|lợn con|ba chú heo|ba chú lợn|ba con lợn|three little pigs|piglet",
        "Three pink piglets building a brick cottage by a straw hut under an apple tree",
    ),
    (
        "sheep",
        "chăn cừu|đàn cừu|cừu non|shepherd|sheep",
        "A young shepherd in a straw hat watching his flock of fluffy white sheep among sunlit hills",
    ),
    (
        "forest",
        "môi trường|bảo vệ rừng|trái đất xanh",
        "A young Vietnamese child planting a sapling with woodland animals beside a clean stream",
    ),
    (
        "paris",
        "những người khốn khổ|les misérables",
        "A child and her protector crossing a lantern-lit bridge in old Paris",
    ),
    (
        "cricket",
        "dế mèn|dế trũi|chú dế|con dế|cricket",
        "An adventurous field cricket with a tiny travel pack exploring a towering meadow at grass level",
    ),
    (
        "starfruit",
        "cây khế|ăn khế|quả khế|chim phượng hoàng|starfruit",
        "A great golden bird swooping toward a tree laden with ripe starfruit in a Vietnamese village",
    ),
    (
        "tam-cam",
        "tấm cám|cô tấm|cá bống|bống bống bang bang",
        "A Vietnamese village girl in a traditional brown tunic feeding her little golden fish beside a stone well",
    ),
    (
        "mountain-sea",
        "sơn tinh|thủy tinh&sơn|thuỷ tinh&sơn|núi&nước&hùng vương",
        "Two legendary guardians of the mountains and sea amid misty peaks and curling indigo waves",
    ),
    (
        "red-hood",
        "khăn đỏ|red riding hood",
        "A girl in a red hood carrying a wicker basket through a sunlit woodland path",
    ),
    (
        "turtle",
        "hồ gươm|hoàn kiếm|tháp rùa|rùa vàng|sự tích hồ gươm",
        "A golden turtle surfacing before Turtle Tower in the green waters of Hoan Kiem Lake",
    ),
    (
        "bamboo",
        "cây tre|khắc nhập|trăm đốt|rặng tre|lũy tre|luỹ tre|bamboo|tre trăm đốt",
        "A Vietnamese farmer watching a magical bamboo stalk unfurl high above his village",
    ),
    (
        "race",
        "rùa&thỏ|tortoise&hare|turtle&rabbit",
        "A determined tortoise crossing a meadow finish line just ahead of a surprised white hare",
    ),
    (
        "school-cat",
        "mèo&đi học|mèo&trường|mèo&lớp|mèo mun|mèo đen|cat&school",
        "A small black kitten with a school bag trotting beneath red flamboyant blossoms toward a yellow Vietnamese school",
    ),
    (
        "lantern",
        "trung thu|đèn lồng|đèn ông sao|rước đèn|đêm hội trăng rằm|lantern",
        "A child lifting a glowing five-point star lantern above a moonlit Vietnamese Mid-Autumn festival",
    ),
    (
        "lighthouse",
        "hải đăng|người gác đèn|lighthouse",
        "A lighthouse keeper on a rocky island watching a warm beacon sweep over sailboats at dusk",
    ),
    (
        "dew",
        "giọt sương|hạt sương|sương mai|giọt nước|hoa sen|lá sen|chuồn chuồn|dewdrop|lotus",
        "A single luminous dewdrop reflecting the sunrise on a lotus leaf, a dragonfly hovering close, macro view",
    ),
    (
        "dragon",
        "rồng|lạc long quân|âu cơ|dragon",
        "A friendly golden Vietnamese dragon weaving through layered clouds above a river valley",
    ),
    (
        "tet",
        "tết|bánh chưng|bánh giầy|bánh dày|lì xì|giao thừa|đón xuân|mừng xuân|lunar new year",
        "A Vietnamese family wrapping square sticky rice cakes for Tet beside pink peach blossoms",
    ),
    (
        "dinosaur",
        "khủng long|kỷ jura|dinosaur|dinosaurs",
        "A friendly baby dinosaur discovering a glowing turquoise egg between giant ferns",
    ),
    (
        "space",
        "vũ trụ|phi hành gia|du hành không gian|mặt trăng&bay|thiên hà|hành tinh|thiên văn|sao hỏa|sao hoả|sao kim|tên lửa|ngân hà|hệ mặt trời|space|astronaut|rocket|planet|hoàng tử bé|các vì sao|chòm sao|vì sao trên trời|quả địa cầu",
        "A young astronaut floating above a blue planet, with a tiny rocket and a spiral of luminous stars",
    ),
    (
        "whale",
        "cá voi|cá heo|đại dương|biển sâu|dưới biển|đáy biển|lòng biển|đáy đại dương|whale|ocean|underwater",
        "A gentle blue whale gliding through shafts of light above a tiny coral reef",
    ),
    (
        "lion",
        "sư tử|chúa sơn lâm|lion",
        "A young golden lion shaking its mane in tall savanna grass",
    ),
    (
        "elephant",
        "voi|chú voi|voi con|con voi|đàn voi|elephant",
        "A small elephant spraying a sparkling arc of water with its trunk",
    ),
    (
        "fox",
        "cáo|chùm nho|fox|con cáo|chú cáo",
        "A russet fox stretching toward a cluster of purple grapes",
    ),
    (
        "frog",
        "ếch|ếch ngồi đáy giếng|frog",
        "A bright green frog peering up at a circle of sky from a mossy well",
    ),
    (
        "cat",
        "mèo|mướp|miu|kitten|cat",
        "A curious ginger kitten following a butterfly",
    ),
    (
        "dog",
        "chó|cún|cẩu con|chú chó|con chó|puppy|dog",
        "A playful puppy chasing a fluttering red scarf",
    ),
    (
        "bear",
        "gấu|bear",
        "A little honey-brown bear gathering wild berries in a basket",
    ),
    (
        "duck",
        "vịt|duck|duckling",
        "A fluffy yellow duckling paddling through ripples among water lilies",
    ),
    (
        "hen",
        "gà|chicken|chick|hen|gà con|gà mẹ|gà trống",
        "A mother hen sheltering three golden chicks beneath her wings",
    ),
    (
        "rabbit",
        "thỏ|rabbit|bunny|hare|chú thỏ|thỏ con|thỏ trắng",
        "A little white rabbit leaping over a winding path",
    ),
    (
        "bee",
        "ong|ong mật|ong vàng|ong non|mật ong|bee|honeybee|chú ong|đàn ong|con ong",
        "A striped honeybee dusted with pollen landing on a sunflower",
    ),
    (
        "bird",
        "chim|chim sẻ|chích chòe|sơn ca|họa mi|hoạ mi|chào mào|bird|sparrow",
        "A young songbird spreading its wings for a first flight",
    ),
    (
        "fairy",
        "bà tiên|cô tiên|nàng tiên|ông bụt",
        "A kind fairy coaxing tiny glowing flowers from a forest clearing",
    ),
    (
        "fish",
        "cá|đàn cá|san hô|thủy cung|fish|coral|con cá|chú cá|cá vàng|cá nhỏ",
        "A school of tiny orange fish weaving through sunlit coral",
    ),
    (
        "turtle",
        "rùa|turtle|tortoise",
        "A little green turtle emerging from the water onto a smooth stone",
    ),
    (
        "train",
        "tàu hỏa|tàu hoả|tàu lửa|đoàn tàu|nhà ga|đường sắt|xe lửa|train|chuyến tàu",
        "A red train winding over a viaduct through terraced hills",
    ),
    (
        "traffic",
        "giao thông|đường phố|xe buýt|xe hơi|ô tô|đèn đỏ|xe cộ|bus|traffic",
        "A child and parent waiting safely at a zebra crossing as a red bus passes",
    ),
    (
        "science",
        "khoa học|thí nghiệm|kính hiển vi|sinh học|vật lý|phát minh|nhà bác học|science|nhà máy|công nghệ|vật lí|nhà khoa học|robot|rô bốt|trái đất",
        "A young scientist examining a glowing specimen under a microscope",
    ),
    (
        "math",
        "toán|phép tính|hình học|số học|tập đếm|con số|bàn tính|math|numbers",
        "A child arranging colourful counting beads and wooden geometric blocks",
    ),
    (
        "family",
        "gia đình|cả nhà|bữa cơm|bố&mẹ|cha&mẹ|family|ông bà|gia đình nhỏ",
        "A Vietnamese family sharing a steaming dinner by a warmly lit window",
    ),
    (
        "grandma",
        "bà|bà ngoại|bà nội|grandma|grandmother",
        "A silver-haired Vietnamese grandmother telling a story to her grandchild on the veranda",
    ),
    (
        "mother",
        "mẹ|má yêu|lòng mẹ|mẫu tử|mother|mom",
        "A Vietnamese mother embracing her child beneath a flowering branch",
    ),
    (
        "father",
        "bố|cha|ba ơi|ba yêu|bố con|father|dad",
        "A Vietnamese father helping his child launch a handmade kite",
    ),
    (
        "school",
        "trường|lớp học|học trò|học sinh|cô giáo|thầy giáo|đi học|đến lớp|khai giảng|khai trường|tình bạn|bạn bè|đôi bạn|school|friends|sân trường|mầm non|đến trường|cắp sách|mái trường|ngôi trường",
        "Two Vietnamese pupils greeting their teacher in a sunny courtyard under a red flowering tree",
    ),
    (
        "rain",
        "mưa|cầu vồng|chiếc ô|rain|rainbow",
        "A child in yellow boots splashing through rain puddles under a red umbrella",
    ),
    (
        "dream",
        "giấc mơ|giấc ngủ|trăng|ngủ ngon|vì sao đêm|bầu trời đêm|chúc ngủ|đêm khuya|moon|bedtime|dream",
        "A sleeping child drifting through silvery clouds on a crescent moon",
    ),
    (
        "flowers",
        "bướm|bông hoa|đóa hoa|đoá hoa|hoa hồng|vườn hoa|mùa xuân|butterfly|flowers",
        "A butterfly hovering above dew-covered spring blossoms",
    ),
    (
        "garden",
        "vườn|hạt mầm|mầm cây|hạt giống|gieo hạt|trồng cây|hướng dương|garden|sunflower|trái cây|rau xanh|mầm non trong vườn",
        "A Vietnamese child tending a young sprout in a sunlit garden of tall sunflowers",
    ),
    (
        "forest",
        "rừng|hươu|nai|suối|cây xanh|thú rừng|thiên nhiên|forest|deer",
        "A young deer following fireflies along a stream in a misty green forest",
    ),
    (
        "sail",
        "biển|đảo|cánh buồm|thuyền|tàu thủy|tàu thuỷ|hạ long|sóng|sea|sailing|boat|island",
        "A little sailboat riding turquoise waves between distant limestone islands",
    ),
    (
        "village",
        "quê|làng|ruộng|lúa|cánh đồng|cánh diều|thả diều|trâu|dòng sông|nông thôn|mùa gặt|village|kite",
        "A child flying a kite above Vietnamese rice paddies and tiled roofs",
    ),
    (
        "home",
        "nhà|mái ấm|tổ ấm|bếp lửa|home|house",
        "A cosy red-roofed house with a glowing window behind a flowering garden gate",
    ),
    (
        "balloon",
        "khinh khí cầu|bầu trời|đám mây|ước mơ|bay cao|balloon|sky",
        "A striped hot air balloon sailing above cotton clouds and green hills",
    ),
    (
        "adventure",
        "phiêu lưu|thám hiểm|hành trình|chuyến đi|khám phá|núi|chinh phục|adventure|mountains|cuộc hành trình|thế giới quanh em",
        "Two young explorers on a high ridge looking into a sunlit valley",
    ),
    (
        "poetry",
        "thơ|đồng dao|ca dao|lục bát|lời ru|tiếng sáo|khúc hát|âm nhạc|poem|poetry|bài thơ|tập thơ|thơ ca|vần điệu",
        "A child playing a bamboo flute among lotus flowers, swallows tracing the melody",
    ),
    (
        "fairy",
        "công chúa|hoàng tử|phép thuật|thần tiên|lâu đài|cổ tích|fairy|princess|castle",
        "A golden path winding up to a little enchanted palace among glowing clouds",
    ),
    (
        "reading",
        "đọc sách|tiếng việt|tập đọc|thư viện|chữ cái|đánh vần|học vần|reading|library|chữ viết|chữ và số",
        "Two children sharing a picture book under an old tree",
    ),
    (
        "storybook",
        "kể chuyện|truyện kể|truyện ngắn|truyện thiếu nhi|chuyện kể|truyện ngụ ngôn|storybook|ngụ ngôn|tuyển tập truyện",
        "A tiny paper world unfolding from an open picture book in warm golden light",
    ),
)

# Paper, ink and accent match the library and Studio previews.
COVER_COLORS = {
    "mint": ("#CBF2E6", "#104638", "#227664"),
    "midnight": ("#172961", "#FFF4CF", "#FFD573"),
    "teal": ("#103D45", "#FFF5CF", "#FFD990"),
    "rose": ("#FFE1D9", "#66203A", "#A23949"),
    "honey": ("#FFEDB7", "#553315", "#8C451E"),
    "sky": ("#CCEEFB", "#123D60", "#145784"),
    "coral": ("#FFDAC2", "#642820", "#953E2B"),
}
_PALETTE_GROUPS = {
    scene: palette
    for palette, scenes in {
        "midnight": "space lantern dream fairy home cuoi",
        "teal": "storybook poetry forest grandma",
        "rose": "mother rabbit fox turtle tet mountain-sea",
        "honey": "garden race father bee hen bear starfruit math cat village train piglets",
        "sky": "rain whale balloon bird fish flowers dog school dinosaur duck frog sheep watermelon",
        "coral": "lighthouse sail dragon adventure family lion paris reading red-hood giong",
    }.items()
    for scene in scenes.split()
}


def cover_palette(scene: str) -> str:
    return _PALETTE_GROUPS.get(scene, "mint")


# Some Vietnamese words become ambiguous after removing tone marks.
_AMBIGUOUS = {"cá", "bà", "gà", "thơ", "thỏ", "ong", "cáo", "voi", "má", "bố", "chó", "mẹ", "sóng"}
_RULES = tuple(
    (key, tuple(alias.split("&")), direction)
    for key, aliases, direction in _SCENES
    for alias in aliases.split("|")
)
_ASCII_RULES = tuple(
    (key, tuple(_fold(word) for word in parts), direction)
    for key, parts, direction in _RULES
    if len(parts) > 1 or parts[0] not in _AMBIGUOUS
)


_DEFAULT_SCENES = ("reading", "storybook", "balloon")


def preview_catalog() -> dict[str, object]:
    """The frontend also ships independently. Export only its public fields."""
    return {
        "defaults": list(_DEFAULT_SCENES),
        "ambiguous": sorted(_AMBIGUOUS),
        "rules": [{"scene": key, "aliases": aliases} for key, aliases, _ in _SCENES],
        "palettes": {key: cover_palette(key) for key, _, _ in _SCENES},
        "colors": {key: list(values) for key, values in COVER_COLORS.items()},
    }


def cover_scene(title: str) -> tuple[str, str]:
    """Return an illustration motif and a text-free art direction, independent of book ID."""
    text = phrase_text(title)
    # A standalone “voi” or “ong” is a valid subject. In an unaccented
    # sentence it can just as easily mean “với” or “ông”.
    exact_subject = text.strip() in _AMBIGUOUS
    rules = _ASCII_RULES if text.isascii() and not exact_subject else _RULES
    for key, clues, direction in rules:
        if all(f" {part} " in text for part in clues):
            if key == "cat" and (" vườn " in text or " garden " in text or " vuon " in text):
                direction += " in a sunlit garden"
            return key, direction
    # Match the preview on the client for abstract titles without known subjects.
    seed = 0
    for char in text.strip():
        seed = (31 * seed + ord(char)) & 0xffffffff
    return _DEFAULT_SCENES[seed % len(_DEFAULT_SCENES)], ""


def cover_prompt(title: str, bible: StyleBibleContentRead, safe_hint: str) -> str:
    """Lead with a concrete focal point, then framing and the refined style."""
    _, focus = cover_scene(title)
    settings = getattr(bible, "settings", [])
    characters = getattr(bible, "characters", [])
    if not focus:
        # The style service extracts names and places. Match known traits here
        # instead of transferring original paragraphs or personal names.
        evidence = [item.name for item in characters] + list(settings)
        for clue in evidence:
            _, focus = cover_scene(clue)
            if focus:
                break
    if not focus:
        focus = "An imaginative Vietnamese child discovering a glowing paper world rising from an open picture book"
    detail = f" Scene detail: {safe_hint}." if safe_hint else ""
    style = getattr(bible, "art_style", "")[:180]
    colors = ", ".join(getattr(bible, "color_palette", [])[:4])
    return (
        f"{focus}.{detail} Portrait 3:4 Vietnamese children's book cover illustration. "
        "NO text, NO letters, NO numbers, NO logos, NO watermarks, NO speech bubbles. "
        "One clear focal point in the lower two thirds, quiet open sky or soft light above. "
        "Expressive forms, tactile gouache on paper, layered foreground and distant scenery, "
        "soft directional light. Warm, child-safe, readable at thumbnail size. "
        f"{style}. Palette: {colors}."
    )
