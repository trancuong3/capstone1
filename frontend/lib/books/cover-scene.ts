// Run scripts/export_book_cover_catalog.py to sync with the image worker.
import catalog from "./cover-catalog.json";

// Match complete Vietnamese words. Only use folded aliases for unaccented
// input, otherwise e.g. “thơ” and “thỏ”, “ông” and “ong” become identical.
function words(text: string) {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function fold(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");
}

// Named tales and combinations precede broad themes. Each "&" requires
// another clue, in either order, such as both a tortoise and a rabbit.
const rules = catalog.rules.map(({ scene, aliases }) => {
  const clues = aliases.split("|").map((alias) => alias.split("&").map(words));
  return {
    scene: scene as CoverScene,
    clues,
    ascii: clues
      .filter(
        (parts) => parts.length > 1 || !catalog.ambiguous.includes(parts[0]),
      )
      .map((parts) => parts.map(fold)),
  };
});

export type CoverScene = keyof typeof catalog.palettes;

export function coverPalette(scene: CoverScene) {
  const name = catalog.palettes[scene] as keyof typeof catalog.colors;
  const [paper, ink, accent] = catalog.colors[name];
  return { name, paper, ink, accent };
}

export function selectCoverScene(title: string): CoverScene {
  const clean = words(title);
  const text = ` ${clean} `;
  const unaccented =
    /^[a-z0-9 ]+$/.test(clean) && !catalog.ambiguous.includes(clean);
  const matches = (parts: string[]) =>
    parts.every((part) => text.includes(` ${part} `));
  for (const rule of rules) {
    if ((unaccented ? rule.ascii : rule.clues).some(matches)) {
      return rule.scene;
    }
  }
  // A draft and a saved copy must look identical, even with different IDs.
  let hash = 0;
  for (const char of clean)
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0;
  return catalog.defaults[hash % catalog.defaults.length] as CoverScene;
}
