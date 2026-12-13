import type {
  AssistantHistoryTurn,
  AssistantMessage,
  BandwidthProfile,
} from "@/types/assistant";

function foldAscii(input: string): string {
  return input
    .normalize("NFC")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const VIETNAMESE_SHORTHAND_MAP: Readonly<Record<string, string>> = {
  mk: "mat khau",
  ko: "khong",
  k: "khong",
  dc: "duoc",
  tk: "tai khoan",
  hs: "ho so",
  qr: "ma qr",
  dt: "dien thoai",
  gd: "gia dinh",
  bn: "bao nhieu",
  ntn: "nhu the nao",
};

function expandVietnameseShorthand(folded: string): string {
  if (!folded) return "";
  const tokens = folded.split(" ");
  const expanded: string[] = [];
  for (const token of tokens) {
    if (!token) continue;
    if (token === "qr" && expanded[expanded.length - 1] === "ma") {
      expanded.push("qr");
      continue;
    }
    const replacement = Object.hasOwn(VIETNAMESE_SHORTHAND_MAP, token)
      ? VIETNAMESE_SHORTHAND_MAP[token]
      : undefined;
    if (replacement) {
      expanded.push(...replacement.split(" "));
    } else {
      expanded.push(token);
    }
  }
  return expanded.join(" ");
}

export function normalizeQuery(input: string): string {
  return expandVietnameseShorthand(foldAscii(input));
}

export type AssistantFollowUp = "navigate" | "brief" | "steps";

// Match the entire question. "Mở ở đâu?" is a follow-up, while
// "Mở báo cáo ở đâu?" names a new subject and must be matched independently.
const NAVIGATE =
  /^(?:(?:(?:vay|the) )?(?:(?:mo|vao|xem|bam|tim|chon)(?: no| muc nay| cai nay)? )?(?:o dau|cho nao|trang nao|muc nao)|(?:mo|vao)(?: no| trang do| muc do)?(?: giup| cho)(?: minh| toi)|mo di|mo ngay|where (?:is (?:it|that)|do i (?:go|click|find it)|can i (?:find|open) it)|open (?:it|that))$/;
const BRIEF =
  /^(?:(?:(?:noi|viet|tra loi|giai thich) )?(?:ngan gon|ngan hon|gon hon|tom tat|tom tat lai|tom gon)|(?:make it |can you )?(?:shorter|summari[sz]e(?: it)?|in brief|briefly))$/;
const STEPS =
  /^(?:(?:(?:huong dan|chi|noi|giai thich|chi minh|chi toi) )?(?:tung buoc|chi tiet|chi tiet hon|cu the hon|ro hon|ky hon|tiep theo)|(?:lam|dung) (?:nhu the nao|sao)|cac buoc|roi sao nua|sau do thi sao|(?:show me |explain |walk me through it )?(?:step by step|more details|in detail)|how (?:do i do (?:it|that)|does it work)|tell me more|what next)$/;

export function assistantFollowUp(message: string): AssistantFollowUp | null {
  const folded = normalizeQuery(message);
  const text = folded
    .replace(/^(?:ban oi |ban |please )/, "")
    .replace(
      /(?: (?:giup minh|giup toi|cho minh|cho toi|nhe|voi|a|vay|thoi|di|please))+$/,
      "",
    );
  if (NAVIGATE.test(text) || NAVIGATE.test(folded)) return "navigate";
  if (BRIEF.test(text)) return "brief";
  if (STEPS.test(text)) return "steps";
  return null;
}

export function latestUserTopic(history: readonly AssistantHistoryTurn[]) {
  return history.findLastIndex(
    (turn) => turn.role === "user" && !assistantFollowUp(turn.content),
  );
}

const HISTORY_LIMIT = { low: 2, medium: 4, high: 6 } as const;

export function buildAssistantHistory(
  messages: readonly AssistantMessage[],
  prompt: string,
  bandwidth: BandwidthProfile,
  retryMessageId?: string,
): AssistantHistoryTurn[] {
  // A retry must not see the failed answer or any later conversation.
  const retryIndex = retryMessageId
    ? messages.findIndex((m) => m.id === retryMessageId)
    : messages.length;
  const thread = messages.slice(0, Math.max(0, retryIndex));
  if (retryMessageId) {
    const original = thread.findLastIndex(
      (m) => m.role === "user" && m.content === prompt,
    );
    if (original < 0) return [];
    thread.length = original;
  }

  const boundary = thread.findLastIndex(
    (m) =>
      m.providerId === "viread_scope_guard" ||
      m.providerId === "viread_domain_guard",
  );
  // Keep private, time-sensitive results out of later model requests.
  const safe = thread.slice(boundary + 1).filter((m) => !m.liveGrounded);
  const limit = HISTORY_LIMIT[bandwidth];
  const recent = safe.slice(-limit);
  if (assistantFollowUp(prompt) && latestUserTopic(recent) === -1) {
    const anchor = latestUserTopic(safe);
    if (anchor >= 0) recent.splice(0, 1, safe[anchor]);
  }
  return recent.map(({ role, content }) => ({
    role,
    content: content.slice(0, 950),
  }));
}
