import { z } from "zod";

import { requestApi } from "@/lib/api/api-client";

const prefix = "data:image/webp;base64,";
const maxBytes = 96 * 1024;

function isBoundedWebp(value: string) {
  if (
    !value.startsWith(prefix) ||
    value.length > prefix.length + 4 * (maxBytes / 3)
  )
    return false;
  const encoded = value.slice(prefix.length);
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    return false;
  try {
    const bytes = atob(encoded);
    return (
      bytes.length >= 20 &&
      bytes.length <= maxBytes &&
      bytes.startsWith("RIFF") &&
      bytes.slice(8, 12) === "WEBP" &&
      ["VP8 ", "VP8L", "VP8X"].includes(bytes.slice(12, 16))
    );
  } catch {
    return false;
  }
}

const empty = z.null().optional();
const responseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    image_data_url: z.string().refine(isBoundedWebp),
    retry_after_seconds: empty,
  }),
  z.object({
    status: z.literal("pending"),
    image_data_url: empty,
    retry_after_seconds: z.number().int().min(1).max(60),
  }),
  z.object({
    status: z.literal("unavailable"),
    image_data_url: empty,
    retry_after_seconds: empty,
  }),
]);

export type WordIllustrationResponseDTO = z.infer<typeof responseSchema>;

export function requestWordIllustration(
  childId: string,
  word: string,
  signal?: AbortSignal,
): Promise<WordIllustrationResponseDTO> {
  return requestApi("/games/word-illustrations", responseSchema, signal, {
    method: "POST",
    body: { child_id: childId, word },
    bypassCache: true,
    timeoutMs: 10_000,
    maxRetries: 0,
  });
}
