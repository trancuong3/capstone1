export type VoiceGender = "female" | "male";

export interface TeacherPersona {
  gender: VoiceGender;
  title: "Cô giáo AI" | "Thầy giáo AI";
  shortTitle: "Cô giáo" | "Thầy giáo";
  pronoun: "cô" | "thầy";
  capitalizedPronoun: "Cô" | "Thầy";
  companionListening: string;
  companionComforting: string;
  companionTeaching: string;
  companionCelebrating: string;
}

const KNOWN_MALE_VOICE_IDS = new Set([
  "local_north_thien_minh",
  "local_central_quang_son",
  "local_south_thai_son",
  "local_south_thien_minh",
  "google_vi_vn_neural2_d",
  "google_vi_vn_wavenet_b",
  "google_standard_b",
  "google_wavenet_b",
  "google_neural2_d",
]);

const KNOWN_FEMALE_VOICE_IDS = new Set([
  "local_north_truc_ly",
  "local_north_ngoc_linh",
  "local_central_ngoc_tran",
  "local_south_thuc_doan",
  "local_south_my_duyen",
  "google_vi_vn_neural2_a",
  "google_vi_vn_wavenet_c",
]);

const FEMALE_PERSONA: TeacherPersona = {
  gender: "female",
  title: "Cô giáo AI",
  shortTitle: "Cô giáo",
  pronoun: "cô",
  capitalizedPronoun: "Cô",
  companionListening: "Cô giáo AI đồng hành",
  companionComforting: "Cô giáo AI dịu dàng",
  companionTeaching: "Cô giáo AI hướng dẫn",
  companionCelebrating: "Cô giáo AI khen bé",
};

const MALE_PERSONA: TeacherPersona = {
  gender: "male",
  title: "Thầy giáo AI",
  shortTitle: "Thầy giáo",
  pronoun: "thầy",
  capitalizedPronoun: "Thầy",
  companionListening: "Thầy giáo AI đồng hành",
  companionComforting: "Thầy giáo AI dịu dàng",
  companionTeaching: "Thầy giáo AI hướng dẫn",
  companionCelebrating: "Thầy giáo AI khen bé",
};

export function normalizeVoiceGender(
  value?: string | null,
): VoiceGender | null {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "male" || normalized === "nam") return "male";
  if (normalized === "female" || normalized === "nữ" || normalized === "nu") {
    return "female";
  }
  return null;
}

export function resolveVoiceGender(
  voiceId?: string | null,
  explicitGender?: string | null,
): VoiceGender {
  const fromExplicit = normalizeVoiceGender(explicitGender);
  if (fromExplicit) return fromExplicit;

  const trimmed = (voiceId ?? "").trim();
  if (KNOWN_MALE_VOICE_IDS.has(trimmed)) return "male";
  if (KNOWN_FEMALE_VOICE_IDS.has(trimmed)) return "female";

  const lower = trimmed.toLowerCase();
  if (
    lower.includes("thien_minh") ||
    lower.includes("quang_son") ||
    lower.includes("thai_son") ||
    lower.includes("neural2_d") ||
    lower.includes("wavenet_b") ||
    lower.includes("standard_b") ||
    lower.includes("_male")
  ) {
    return "male";
  }
  return "female";
}

export function getTeacherPersona(gender: VoiceGender): TeacherPersona {
  return gender === "male" ? MALE_PERSONA : FEMALE_PERSONA;
}

export function getTeacherPersonaForVoice(
  voiceId?: string | null,
  explicitGender?: string | null,
): TeacherPersona {
  return getTeacherPersona(resolveVoiceGender(voiceId, explicitGender));
}

/**
 * Compounds where "cô" / "Cô" is a character, family noun, or non-tutor role
 * and must NEVER be converted into "thầy" / "Thầy" (preserving original casing).
 */
const PROTECTED_NOUN_RE =
  /(^|[^\p{L}])(cô\s+giáo|cô\s+Tấm|cô\s+bé|cô\s+tiên|cô\s+chú|cô\s+bác|cô\s+dì|cô\s+gái|cô\s+dâu|cô\s+đơn|cô\s+lập)(?=$|[^\p{L}])/giu;

const TUTOR_CO_GIAO_RE =
  /(^|[^\p{L}])Cô\s+giáo(?=$|\s+(?:AI|khen|dịu\s+dàng|hướng\s+dẫn|đồng\s+hành|lắng\s+nghe|nhắc|chấm|gợi\s+ý|chưa|ơi)(?=$|[^\p{L}]))/gu;

/**
 * Safely converts Vietnamese teacher self-reference ("cô" / "Cô" / tutor "Cô giáo" / "Máy chưa nghe rõ")
 * to match the active voice persona ("Thầy" vs "Cô"), while NEVER corrupting character/family nouns
 * ("cô giáo", "cô Tấm", "cô bé", "cô tiên", "cô chú", "cô bác", "cô dì") or quoted book excerpts.
 *
 * Accepts either a `VoiceGender` ("male" | "female") or a `voiceId` string / null.
 */
export function adaptTextToTeacherPersona(
  text: string,
  genderOrVoiceId?: VoiceGender | string | null,
): string {
  if (!text) return text;
  const gender: VoiceGender =
    genderOrVoiceId === "male" || genderOrVoiceId === "female"
      ? genderOrVoiceId
      : resolveVoiceGender(genderOrVoiceId);

  const replaceOutsideQuotes = (segment: string): string => {
    let s = segment;

    // Map robotic "Máy chưa nghe rõ" -> "Thầy chưa nghe rõ" / "Cô chưa nghe rõ"
    s = s
      .replace(
        /(^|[^\p{L}])Máy\s+chưa\s+nghe\s+rõ(?=$|[^\p{L}])/gu,
        `$1${gender === "male" ? "Thầy" : "Cô"} chưa nghe rõ`,
      )
      .replace(
        /(^|[^\p{L}])máy\s+chưa\s+nghe\s+rõ(?=$|[^\p{L}])/gu,
        `$1${gender === "male" ? "thầy" : "cô"} chưa nghe rõ`,
      );

    if (gender !== "male") {
      return s;
    }

    // 1) Convert explicit capitalized tutor title ("Cô giáo AI", "Cô giáo khen...", "Cô giáo dịu dàng", standalone "Cô giáo")
    s = s.replace(TUTOR_CO_GIAO_RE, "$1Thầy giáo");

    // 2) Protect character/family compound nouns (including remaining "cô giáo" / "Cô giáo" in scenes!)
    const protectedSpans: string[] = [];
    s = s.replace(
      PROTECTED_NOUN_RE,
      (_full, prefix: string, noun: string) => {
        const idx = protectedSpans.length;
        protectedSpans.push(noun);
        return `${prefix}\uFFF0P${idx}\uFFF0`;
      },
    );

    // 3) Replace standalone tutor pronouns ("Cô" -> "Thầy", "cô" -> "thầy")
    s = s
      .replace(/(^|[^\p{L}])Cô(?=$|[^\p{L}])/gu, "$1Thầy")
      .replace(/(^|[^\p{L}])cô(?=$|[^\p{L}])/gu, "$1thầy");

    // 4) Restore protected compound nouns with exact original casing
    s = s.replace(/\uFFF0P(\d+)\uFFF0/gu, (_m, rawIdx: string) => {
      return protectedSpans[Number(rawIdx)] ?? _m;
    });

    return s;
  };

  // Preserve quoted story/book excerpts verbatim (“Cô Tấm gặp cô tiên” / "Cô tiên")
  return text
    .split(/(\u201c[^\u201d]*\u201d|"[^"]*")/gu)
    .map((part) => {
      if (
        (part.startsWith("\u201c") && part.endsWith("\u201d")) ||
        (part.startsWith('"') && part.endsWith('"'))
      ) {
        return part;
      }
      return replaceOutsideQuotes(part);
    })
    .join("");
}

/** Get the teacher pronoun ("Thầy" | "Cô") for a given voiceId. */
export function getCurrentTeacherPronoun(
  voiceId?: string | null,
): "Thầy" | "Cô" {
  return resolveVoiceGender(voiceId) === "male" ? "Thầy" : "Cô";
}
