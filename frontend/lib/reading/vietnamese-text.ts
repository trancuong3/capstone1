/** Chuẩn hóa một tiếng về Unicode NFC, chữ thường và loại phần không dùng để đối chiếu; giữ dấu tiếng Việt. */
export function normalizeVietnameseWord(value: string): string {
  return value
    .normalize("NFC")
    .toLocaleLowerCase("vi-VN")
    .trim()
    .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "")
    .trim()
    .normalize("NFC");
}

/** Tách văn bản thành các tiếng theo cùng quy tắc chuẩn hóa để lời mẫu và transcript có thể so sánh. */
export function tokenizeVietnameseText(value: string): string[] {
  return (value.normalize("NFC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .map(normalizeVietnameseWord)
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
}

export function normalizeVietnameseText(value: string): string {
  return tokenizeVietnameseText(value).join(" ");
}
