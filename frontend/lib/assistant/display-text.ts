import { inferAssistantRoleScope } from "@/lib/assistant/route-helpers";
import type { AssistantRoleScope } from "@/types/assistant";

interface PageName {
  readonly prefix: string;
  readonly titleVi: string;
  readonly titleEn: string;
}

const OTHER_PAGES: readonly PageName[] = [
  {
    prefix: "/children/new",
    titleVi: "Tạo hồ sơ bé",
    titleEn: "Create Child Profile",
  },
  { prefix: "/achievements", titleVi: "Thành tích", titleEn: "Achievements" },
  { prefix: "/admin/books/new", titleVi: "Tạo sách mới", titleEn: "New Book" },
  {
    prefix: "/admin/karaoke/new",
    titleVi: "Thêm bài hát",
    titleEn: "New Song",
  },
];

// Build once from the existing page guides. This is presentation only — no
// link is created from a string, and hrefs still go through the route allowlists.
export function createAssistantDisplayText(guides: readonly PageName[]) {
  const names = new Map(
    [...guides, ...OTHER_PAGES].map((page) => [page.prefix, page]),
  );
  const rootNames = [
    ...new Set([...names.keys()].map((path) => path.split("/")[1])),
  ];
  const roots = rootNames.join("|");
  // Some providers omit the leading slash. Only recognize known slugs,
  // never ordinary words such as "books" or "reading" in English text.
  const bareSlugs = rootNames.filter((name) => name.includes("-")).join("|");
  // Keep common separators ("Micro / Camera", "JPG/PNG", "1/2") intact.
  const gap = String.raw`[ \t]+(?!wi-fi\b)(?=(?:${roots})(?:\b|/)|[a-z0-9]+-[a-z])`;
  const slug = String.raw`[\p{L}\p{N}_%~-]+(?:\.[\p{L}\p{N}_%~-]+)*`;
  const segment = String.raw`(?:${slug}|:[\w-]+|\[[^\]\s]+\]|\{[^}\s]+\}|<[\w-]+>|\*)`;
  const path = String.raw`/(?:${gap})?${slug}(?:/${segment})*/?(?:[?#][^\s\x60<>()*，。]*)?`;
  const address = String.raw`(?:https?://|www\.|//|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?/)`;
  const url = String.raw`${address}[^\s\x60<>()*，。]+`;
  const markdownLink = new RegExp(
    String.raw`!?\[([^\]\n]+)\]\(\s*(?:/|${address})[^)\n]*\)`,
    "giu",
  );
  const annotation = new RegExp(
    String.raw`([\p{L}\p{N}_*”])[ \t]*\([ \t]*\x60?(?:${url}|${path}|/)\x60?[ \t]*\)`,
    "giu",
  );
  const destination = new RegExp(
    String.raw`(^|[^\p{L}\p{N}_/])\x60?(${url}|${path}|(${bareSlugs})(?![\p{L}\p{N}_-]))\x60?`,
    "giu",
  );

  return function displayText(
    text: string,
    locale: string,
    role: AssistantRoleScope,
  ): string {
    if (
      !text.includes("/") &&
      !text.includes("-") &&
      !text.toLowerCase().includes("www.")
    )
      return text;
    const vi = locale.toLowerCase().startsWith("vi");
    return text
      .replace(markdownLink, "$1")
      .replace(annotation, "$1")
      .replace(
        destination,
        (_, before: string, target: string, bare?: string) => {
          const clean = target.replace(/[.,:;!?]+$/, "");
          const punctuation = target.slice(clean.length);
          let pagePath = bare
            ? "/" + bare.toLowerCase()
            : clean
                .replace(/[ \t]/g, "")
                .replace(/^(?:https?:\/\/|\/\/)?[^/]+/i, "")
                .split(/[?#]/, 1)[0]
                .replace(/\/$/, "");
          while (pagePath) {
            const page = names.get(pagePath);
            if (page && inferAssistantRoleScope(page.prefix) === role) {
              return before + (vi ? page.titleVi : page.titleEn) + punctuation;
            }
            pagePath = pagePath.slice(
              0,
              Math.max(0, pagePath.lastIndexOf("/")),
            );
          }
          return before + "ViRead" + punctuation;
        },
      )
      .replace(
        /\x60\/\x60|(^|\s)\/(?=$|[.,!?)]|\s*$|\s+(?:để|rồi|sau đó|to|then)(?=\s|$))/gi,
        vi ? "$1Trang chủ" : "$1Home",
      );
  };
}
