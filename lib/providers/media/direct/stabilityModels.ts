import type { MediaModelSpec, MediaPrice, MediaTask } from "../contract.js";

const SOURCE = "https://docs.stability.ai/pricing.md";
interface Entry { id: string; upstreamId: string; label: string; tasks: MediaTask[]; params: MediaModelSpec["params"]; pricing: MediaPrice[] }
// Audio: the pricing page and both text-to-audio endpoint references say 8 credits ($0.08) per generation;
// only platform.stability.ai/llms.txt says 20/26. The two primary pages agree, so 8 credits is used.
const audioPrice: MediaPrice[] = [{ unit: "request", usd: 0.08, source: SOURCE, checkedAt: "2026-12-26" }];
const entries: Entry[] = [
  { id: "stable-audio-2.5", upstreamId: "stable-audio-2.5", label: "Stable Audio 2.5", tasks: ["text-to-audio"], params: { seed: true, durationsSec: Array.from({ length: 190 }, (_, i) => i + 1) }, pricing: audioPrice },
  { id: "stable-audio-3", upstreamId: "stable-audio-3", label: "Stable Audio 3", tasks: ["text-to-audio"], params: { seed: true, durationsSec: Array.from({ length: 380 }, (_, i) => i + 1) }, pricing: audioPrice },
];
export const STABILITY_MODELS: MediaModelSpec[] = entries.map((entry) => ({
  ...entry, id: `stability/${entry.id}`, vendor: "stability", kind: "audio",
  docsUrl: "https://docs.stability.ai/api-reference/index.md",
}));
