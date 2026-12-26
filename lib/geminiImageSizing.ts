// https://aistudio.google.com/docs/image-generation (2026-12-26). Core supports up to 4K.
type SizeMap = Readonly<Record<string, Readonly<Record<string, string>>>>;
const STANDARD: SizeMap = {
  "1:1": { "512": "512x512", "1K": "1024x1024", "2K": "2048x2048", "4K": "4096x4096" },
  "2:3": { "512": "424x632", "1K": "848x1264", "2K": "1696x2528", "4K": "3392x5056" },
  "3:2": { "512": "632x424", "1K": "1264x848", "2K": "2528x1696", "4K": "5056x3392" },
  "3:4": { "512": "448x600", "1K": "896x1200", "2K": "1792x2400", "4K": "3584x4800" },
  "4:3": { "512": "600x448", "1K": "1200x896", "2K": "2400x1792", "4K": "4800x3584" },
  "4:5": { "512": "464x576", "1K": "928x1152", "2K": "1856x2304", "4K": "3712x4608" },
  "5:4": { "512": "576x464", "1K": "1152x928", "2K": "2304x1856", "4K": "4608x3712" },
  "9:16": { "512": "384x688", "1K": "768x1376", "2K": "1536x2752", "4K": "3072x5504" },
  "16:9": { "512": "688x384", "1K": "1376x768", "2K": "2752x1536", "4K": "5504x3072" },
  "21:9": { "512": "792x168", "1K": "1584x672", "2K": "3168x1344", "4K": "6336x2688" },
};

/** Nano Banana 3 has a separate, pixel-area-based dimension table. */
const BANANA_3: SizeMap = {
  "1:1": { "1K": "1024x1024", "2K": "2048x2048", "4K": "4096x4096" },
  "1:4": { "1K": "512x2048", "2K": "1024x4096", "4K": "2048x8192" },
  "1:8": { "1K": "352x2816", "2K": "704x5632", "4K": "1408x11264" },
  "2:3": { "1K": "832x1248", "2K": "1664x2496", "4K": "3328x4992" },
  "3:2": { "1K": "1248x832", "2K": "2496x1664", "4K": "4992x3328" },
  "3:4": { "1K": "864x1152", "2K": "1752x2336", "4K": "3504x4672" },
  "4:1": { "1K": "2048x512", "2K": "4096x1024", "4K": "8192x2048" },
  "4:3": { "1K": "1152x864", "2K": "2336x1752", "4K": "4672x3504" },
  "4:5": { "1K": "895x1120", "2K": "1817x2272", "4K": "3634x4544" },
  "5:4": { "1K": "1120x895", "2K": "2272x1817", "4K": "4544x3634" },
  "8:1": { "1K": "2816x352", "2K": "5632x704", "4K": "11264x1408" },
  "9:16": { "1K": "756x1344", "2K": "1530x2720", "4K": "3060x5440" },
  "16:9": { "1K": "1344x756", "2K": "2720x1530", "4K": "5440x3060" },
  "21:9": { "1K": "1493x640", "2K": "3061x1312", "4K": "6122x2624" },
};

const ratios = [...Object.keys(STANDARD), "1:8", "8:1", "1:4", "4:1"];

export function geminiSizes(model?: string | null): SizeMap {
  return model === "nano-banana-3" || model === "gemini-nano-banana-3" ? BANANA_3 : STANDARD;
}

function lookup(table: SizeMap, size: string) {
  for (const [ratio, sizes] of Object.entries(table)) {
    for (const [res, pixels] of Object.entries(sizes)) {
      if (pixels === size) return { ratio, res };
    }
  }
  return null;
}

export function geminiPreset(size: string, model?: string | null) {
  const table = geminiSizes(model);
  const preset = lookup(table, size);
  if (preset || table !== BANANA_3) return preset;
  // Banana 3 selections saved before the model-specific picker used the Flash dimensions.
  const saved = lookup(STANDARD, size);
  return saved?.res === "512" ? null : saved;
}

/** Only custom sizes use nearest aspect and the original longest-edge thresholds. */
export function geminiParams(size: string, model?: string | null) {
  const preset = geminiPreset(size, model);
  if (preset) return preset;
  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) return { ratio: "1:1", res: "1K" };
  const w = Number(match[1]), h = Number(match[2]);
  let ratio = "1:1", distance = Infinity;
  for (const label of ratios) {
    const [rw, rh] = label.split(":").map(Number);
    const delta = Math.abs(w / h - rw! / rh!);
    if (delta < distance) { ratio = label; distance = delta; }
  }
  const max = Math.max(w, h);
  return { ratio, res: max <= 512 ? "512" : max <= 1024 ? "1K" : max <= 2048 ? "2K" : "4K" };
}
