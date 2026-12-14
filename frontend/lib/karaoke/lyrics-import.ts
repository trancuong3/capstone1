import {
  lyricsSchema,
  type KaraokeLyrics,
  type KaraokeLine,
} from "@/types/karaoke";

export const MAX_LYRICS_BYTES = 256 * 1024;
export const MAX_LYRICS_JSON_BYTES = 2 * 1024 * 1024;
export const LYRICS_IMPORT_FORMATS = [
  "txt",
  "lrc",
  "json",
  "csv",
  "tsv",
] as const;
export type LyricsImportFormat = (typeof LYRICS_IMPORT_FORMATS)[number];

const timingColumns = ["loi", "bat_dau_ms", "ket_thuc_ms"] as const;
const clean = (s: string) =>
  s
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC");
const line = (
  text: string,
  start_ms: number | null = null,
  end_ms: number | null = null,
): KaraokeLine => ({
  id: crypto.randomUUID(),
  text: text.trim(),
  start_ms,
  end_ms,
});

/** Excel copies cells as TSV. Pasted CSV uses the same named columns. */
export function detectPastedLyricsFormat(input: string): "csv" | "tsv" | "txt" {
  const header = input.trimStart().split(/\r\n?|\n/, 1)[0];
  for (const [format, delimiter] of [
    ["tsv", "\t"],
    ["csv", ","],
  ] as const) {
    const cells = header
      .split(delimiter)
      .map((cell) => cell.trim().replace(/^"|"$/g, "").toLowerCase());
    if (
      cells.length > 1 &&
      timingColumns.slice(1).some((key) => cells.includes(key))
    )
      return format;
  }
  return "txt";
}

function* timingTableRows(text: string, format: "csv" | "tsv") {
  const delimiter = format === "csv" ? "," : "\t";
  // A quoted cell can contain a delimiter and uses doubled quotes for literal quotes.
  const cellPattern =
    format === "csv"
      ? /"((?:[^"]|"")*)"|([^",\n]*)/y
      : /"((?:[^"]|"")*)"|([^"\t\n]*)/y;
  let offset = 0;
  let rowNumber = 1;
  let cells: string[] = [];
  while (true) {
    cellPattern.lastIndex = offset;
    const match = cellPattern.exec(text);
    const next = text[cellPattern.lastIndex];
    if (!match || (next !== delimiter && next !== "\n" && next !== undefined))
      throw new Error(
        `Hàng ${rowNumber}: dấu ngoặc kép trong bảng không hợp lệ.`,
      );

    cells.push((match[1]?.replaceAll('""', '"') ?? match[2]).trim());
    offset = cellPattern.lastIndex + 1;
    if (next === delimiter) continue;
    if (cells.some(Boolean)) yield { cells, rowNumber };
    if (next === undefined) return;

    cells = [];
    rowNumber++;
  }
}

function readTimingCell(value: string, column: string, row: number) {
  if (!value) return null;
  const ms = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(ms) || ms > 300000)
    throw new Error(
      `Hàng ${row}: ${column} cần số nguyên từ 0 đến 300.000 ms hoặc để trống.`,
    );
  return ms;
}

function readTimingTable(text: string, format: "csv" | "tsv") {
  const rows = timingTableRows(text, format);
  const first = rows.next();
  const header = first.done
    ? []
    : first.value.cells.map((cell) => cell.toLowerCase());
  const [lyricIndex, startIndex, endIndex] = timingColumns.map((name) =>
    header.indexOf(name),
  );
  if (
    [lyricIndex, startIndex, endIndex].includes(-1) ||
    new Set(header).size !== header.length
  )
    throw new Error(
      "Bảng cần một hàng tiêu đề có các cột loi, bat_dau_ms và ket_thuc_ms, mỗi cột một lần.",
    );

  const lines: KaraokeLine[] = [];
  for (const { cells, rowNumber } of rows) {
    if (cells.length !== header.length)
      throw new Error(`Hàng ${rowNumber}: số ô cần khớp với hàng tiêu đề.`);
    if (!cells[lyricIndex])
      throw new Error(`Hàng ${rowNumber}: thiếu lời ở cột loi.`);
    lines.push(
      line(
        cells[lyricIndex],
        readTimingCell(cells[startIndex], "bat_dau_ms", rowNumber),
        readTimingCell(cells[endIndex], "ket_thuc_ms", rowNumber),
      ),
    );
  }
  return lines;
}

/**
 * Đọc lời từ tệp hoặc bảng dán rồi kiểm tra bằng schema chung.
 * Mốc kết thúc suy từ câu kế tiếp/thời lượng chỉ là gợi ý; nhập lời không thay thế bước nghe duyệt.
 */
export function importLyrics(
  input: string,
  format: LyricsImportFormat,
  duration: number | null,
): { lyrics: KaraokeLyrics; suggestedEnds: boolean } {
  if (
    new TextEncoder().encode(input).byteLength >
    (format === "json" ? MAX_LYRICS_JSON_BYTES : MAX_LYRICS_BYTES)
  )
    throw new Error(
      "File lời vượt giới hạn: TXT/LRC/CSV/TSV 256 KiB, JSON 2 MiB.",
    );
  const text = clean(input);
  let lines: KaraokeLine[];
  // JSON đã có cấu trúc nên kiểm tra toàn bộ câu và mốc theo lược đồ. Với lời văn bản, chỉ
  // suy ra thời gian khi định dạng nguồn thực sự cung cấp mốc.
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("JSON không hợp lệ.");
    }
    const result = lyricsSchema.strict().safeParse(parsed);
    if (!result.success)
      throw new Error(
        "JSON cần format_version: 1 hoặc 2 và danh sách lines hợp lệ, ID UUID không trùng, thời gian nguyên hoặc null.",
      );
    if (!result.data.lines.length) throw new Error("Cần ít nhất một dòng lời.");
    return { lyrics: result.data, suggestedEnds: false };
  } else if (format === "csv" || format === "tsv") {
    lines = readTimingTable(text, format);
  } else if (format === "txt") {
    lines = text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => line(s));
  } else {
    const entries = text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    let offset = 0;
    for (const entry of entries) {
      const match = /^\[offset:([+-]?\d+)\]$/i.exec(entry);
      if (match) offset = Number(match[1]);
    }
    lines = [];
    for (const entry of entries) {
      if (
        /^\[(ar|al|ti|au|by|re|ve|length):[^\]]*\]$/i.test(entry) ||
        /^\[offset:[+-]?\d+\]$/i.test(entry)
      )
        continue;
      if (/<\d+:\d+/.test(entry))
        throw new Error("Chưa hỗ trợ LRC căn thời gian từng từ.");
      const stamps = [
        ...entry.matchAll(/\[(\d{1,3}):([0-5]\d)(?:\.(\d{2,3}))?\]/g),
      ];
      const lyric = entry
        .replace(/^(?:\[\d{1,3}:[0-5]\d(?:\.\d{2,3})?\])+/, "")
        .trim();
      if (
        !stamps.length ||
        !lyric ||
        lyric.includes("[") ||
        lyric.includes("]")
      )
        throw new Error("LRC cần [phút:giây.xx] rồi đến lời trên mỗi dòng.");
      for (const stamp of stamps) {
        const ms =
          Number(stamp[1]) * 60000 +
          Number(stamp[2]) * 1000 +
          Number((stamp[3] ?? "0").padEnd(3, "0")) +
          offset;
        if (!Number.isSafeInteger(ms) || ms < 0 || ms > 300000)
          throw new Error("Mốc LRC sau offset phải nằm trong 0–300.000 ms.");
        lines.push(line(lyric, ms));
      }
    }
    lines.sort((a, b) => a.start_ms! - b.start_ms!);
    if (new Set(lines.map((l) => l.start_ms)).size !== lines.length)
      throw new Error("LRC có mốc bắt đầu trùng; hãy sửa trước khi nhập.");
    lines = lines.map((item, i) => ({
      ...item,
      end_ms: lines[i + 1]?.start_ms ?? duration,
    }));
  }
  if (lines.some((l) => /\p{Cc}/u.test(l.text)))
    throw new Error("Lời chứa ký tự điều khiển không hợp lệ.");
  const result = lyricsSchema.safeParse({ format_version: 1, lines });
  if (!result.success || !lines.length)
    throw new Error(
      "Cần 1–300 dòng, tối đa 300 ký tự mỗi dòng và 50.000 ký tự tổng cộng.",
    );
  return { lyrics: result.data, suggestedEnds: format === "lrc" };
}
