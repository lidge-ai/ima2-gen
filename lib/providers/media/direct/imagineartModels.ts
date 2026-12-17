import type { MediaModelSpec } from "../contract.js";

// Inputs and price read from the public ImagineArt API docs and GET /models
// on 2026-12-17. imagineart-2.0 takes a prompt and an optional aspect ratio.
export const IMAGINEART_MODELS: readonly MediaModelSpec[] = [
  {
    id: "imagineart/imagineart-2.0",
    upstreamId: "imagineart-2.0",
    vendor: "imagineart",
    label: "ImagineArt 2.0",
    kind: "image",
    tasks: ["text-to-image"],
    params: {
      aspectRatios: ["1:1", "9:16", "16:9", "4:3", "3:4", "2:3", "3:2", "21:9", "4:5", "5:4"],
    },
    pricing: [{ unit: "image", usd: 0.045, source: "https://platform.imagine.art/docs", checkedAt: "2026-12-17" }],
    docsUrl: "https://platform.imagine.art/docs",
  },
];
