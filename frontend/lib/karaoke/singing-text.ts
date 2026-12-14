import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";

const countingWords: Readonly<Record<string, string>> = {
  "0": "không",
  "1": "một",
  "2": "hai",
  "3": "ba",
  "4": "bốn",
  "5": "năm",
  "6": "sáu",
  "7": "bảy",
  "8": "tám",
  "9": "chín",
  "10": "mười",
};

const singingTokens = /[+-]?\d+(?:[.,:/]\d+)+|[+-]\d+|[\p{L}\p{M}\p{N}]+/gu;

/** Tách văn bản hiển thị theo cùng quy tắc với bộ chấm để ID của từng tiếng luôn khớp nhau. */
export function splitSingingText(text: string): string[] {
  return text
    .normalize("NFC")
    .split(new RegExp(`(${singingTokens.source})`, "gu"));
}

/**
 * Chuẩn hóa Unicode NFC và tiếng Việt, giữ dấu thanh khi so lời hát.
 * Đổi riêng số đếm độc lập 0–10 thành chữ vì ASR có thể trả chữ số; giữ nguyên số ghép và số có dấu.
 * @param text Lời chuẩn hoặc văn bản do bộ nhận diện trả về.
 * @returns Các tiếng đã chuẩn hóa theo cùng quy tắc để đối chiếu.
 */
export function tokenizeSingingText(text: string): string[] {
  const tokens = text.normalize("NFC").match(singingTokens) ?? [];
  return tokens
    .map((token) => {
      // Giữ nguyên số có dấu để tránh hiểu nhầm thành tiếng đếm. Mỗi tiếng còn lại đi qua cùng
      // phép chuẩn hóa với lời chuẩn.
      if (/^[+-]\d/.test(token)) return token;
      const normalized = normalizeVietnameseWord(token);
      return countingWords[normalized] ?? normalized;
    })
    .filter(Boolean);
}
