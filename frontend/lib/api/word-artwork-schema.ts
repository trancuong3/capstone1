import { z } from "zod";

const symbol = z.string().refine((text) => Array.from(text).length === 1);

export const wordArtworkSchema = z.object({
  sprite_key: z.string(),
  count: z.number().int().min(1).max(3),
  color_hex: z.string(),
  color_stroke_hex: z.string(),
  color_light_hex: z.string(),
  illustration: z
    .object({
      subject: symbol,
      companion: symbol.nullish(),
      effect: z.enum([
        "still",
        "fly",
        "sing",
        "swim",
        "sleep",
        "sparkle",
        "eat",
        "beside",
        "above",
        "below",
        "rain",
      ]),
    })
    .nullish(),
});
