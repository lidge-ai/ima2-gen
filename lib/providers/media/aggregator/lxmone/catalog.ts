// Curated lxmone.xyz media catalog (verified against
// https://lxmone.xyz/api/v1/docs/model-catalog?lang=en on 2026-12-30).
// Prioritizes stable per-second video lines and OpenAI-compatible image models.
import type { MediaModelSpec, MediaPrice, MediaTask } from "../../contract.js";
import { withImageForms, type ImageForm } from "../../direct/_l2/imageForm.js";

export const LXMONE_DOCS_URL = "https://lxmone.xyz/docs/";
export const LXMONE_CATALOG_SOURCE = "https://lxmone.xyz/api/v1/docs/model-catalog?lang=en";
const CHECKED = "2026-12-30";

const VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
const WAN_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "auto"] as const;
const BANANA_RATIOS = [
  "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9",
] as const;
const GPT_IMAGE_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function perSecond(rows: ReadonlyArray<readonly [string, number]>): MediaPrice[] {
  return rows.map(([variant, usd]): MediaPrice => ({
    unit: "second",
    usd,
    variant,
    source: LXMONE_CATALOG_SOURCE,
    checkedAt: CHECKED,
  }));
}

function perImage(usd: number): MediaPrice[] {
  return [{ unit: "image", usd, source: LXMONE_CATALOG_SOURCE, checkedAt: CHECKED }];
}

export interface LxmoneModelMeta {
  readonly spec: MediaModelSpec;
  readonly publicHttpsInputsOnly?: boolean;
  readonly supportsFirstLastFrame?: boolean;
  readonly supportsMask?: boolean;
  readonly maxReferenceAudios?: number;
}

interface VideoDef {
  id: string;
  upstreamId: string;
  vendor: string;
  label: string;
  tasks: readonly MediaTask[];
  durationsSec: readonly number[];
  resolutions: readonly string[];
  aspectRatios: readonly string[];
  maxReferenceImages: number;
  maxReferenceVideos?: number;
  maxReferenceAudios?: number;
  nativeAudio?: boolean;
  publicHttpsInputsOnly?: boolean;
  supportsFirstLastFrame?: boolean;
  pricing: readonly MediaPrice[];
}

function videoEntry(def: VideoDef): LxmoneModelMeta {
  return {
    spec: {
      id: def.id,
      upstreamId: def.upstreamId,
      vendor: def.vendor,
      label: def.label,
      kind: "video",
      tasks: def.tasks,
      params: {
        durationsSec: def.durationsSec,
        resolutions: def.resolutions,
        aspectRatios: def.aspectRatios,
        maxReferenceImages: def.maxReferenceImages,
        ...(def.maxReferenceVideos !== undefined ? { maxReferenceVideos: def.maxReferenceVideos } : {}),
        ...(def.nativeAudio ? { nativeAudio: true } : {}),
      },
      pricing: def.pricing,
      docsUrl: LXMONE_DOCS_URL,
    },
    ...(def.publicHttpsInputsOnly ? { publicHttpsInputsOnly: true } : {}),
    ...(def.supportsFirstLastFrame ? { supportsFirstLastFrame: true } : {}),
    ...(def.maxReferenceAudios !== undefined ? { maxReferenceAudios: def.maxReferenceAudios } : {}),
  };
}

const VIDEO_ENTRIES: readonly LxmoneModelMeta[] = [
  videoEntry({
    id: "bytedance/seedance-2.6-flash",
    upstreamId: "seedance-2.6-flash",
    vendor: "bytedance",
    label: "Seedance 2.6 Flash",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    durationsSec: range(4, 30),
    resolutions: ["480p", "720p", "1080p"],
    aspectRatios: VIDEO_RATIOS,
    maxReferenceImages: 10,
    maxReferenceVideos: 5,
    maxReferenceAudios: 5,
    supportsFirstLastFrame: true,
    pricing: perSecond([
      ["480p", 0.0398],
      ["720p", 0.0486],
      ["720p, video references", 0.0552],
      ["1080p", 0.0993],
      ["1080p, video references", 0.1214],
    ]),
  }),
  videoEntry({
    id: "bytedance/seedance-2.6",
    upstreamId: "seedance-2.6",
    vendor: "bytedance",
    label: "Seedance 2.6",
    tasks: ["text-to-video", "reference-to-video"],
    durationsSec: range(4, 30),
    resolutions: ["720p", "1080p", "4K"],
    aspectRatios: VIDEO_RATIOS,
    maxReferenceImages: 30,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    nativeAudio: true,
    publicHttpsInputsOnly: true,
    pricing: perSecond([
      ["720p", 0.0618],
      ["1080p", 0.0838],
      ["4K", 0.1148],
    ]),
  }),
  videoEntry({
    id: "alibaba/wan-3.0",
    upstreamId: "wan3.0-video",
    vendor: "alibaba",
    label: "Wan 3.0",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    durationsSec: range(4, 30),
    resolutions: ["480p", "720p", "1080p"],
    aspectRatios: WAN_RATIOS,
    maxReferenceImages: 10,
    maxReferenceVideos: 5,
    maxReferenceAudios: 5,
    supportsFirstLastFrame: true,
    pricing: perSecond([
      ["480p", 0.0332],
      ["720p", 0.0573],
      ["1080p", 0.0773],
    ]),
  }),
  videoEntry({
    id: "kling/kling-4.5-preview",
    upstreamId: "kling-4.5-preview",
    vendor: "kling",
    label: "Kling 4.5 Preview",
    tasks: ["text-to-video", "image-to-video"],
    durationsSec: range(10, 45),
    resolutions: ["480p", "1080p"],
    aspectRatios: VIDEO_RATIOS,
    maxReferenceImages: 2,
    publicHttpsInputsOnly: true,
    supportsFirstLastFrame: true,
    pricing: perSecond([
      ["480p", 0.0552],
      ["1080p", 0.1214],
    ]),
  }),
  videoEntry({
    id: "pixverse/pixverse-v7",
    upstreamId: "pixverse-v7",
    vendor: "pixverse",
    label: "PixVerse V7",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    durationsSec: range(4, 60),
    resolutions: ["480p", "720p", "1080p", "2K"],
    aspectRatios: VIDEO_RATIOS,
    maxReferenceImages: 30,
    maxReferenceVideos: 7,
    maxReferenceAudios: 5,
    nativeAudio: true,
    publicHttpsInputsOnly: true,
    supportsFirstLastFrame: false,
    pricing: perSecond([
      ["480p", 0.0552],
      ["720p", 0.0773],
      ["1080p", 0.1059],
      ["2K", 0.15],
    ]),
  }),
  videoEntry({
    id: "alibaba/happywan",
    upstreamId: "happywan",
    vendor: "alibaba",
    label: "Happy Wan",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    durationsSec: range(4, 45),
    resolutions: ["480p", "720p", "1080p"],
    aspectRatios: VIDEO_RATIOS,
    maxReferenceImages: 50,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    supportsFirstLastFrame: true,
    pricing: perSecond([
      ["480p", 0.0398],
      ["720p", 0.0552],
      ["1080p", 0.1059],
    ]),
  }),
];

const RAW_IMAGE_SPECS: readonly MediaModelSpec[] = [
  {
    id: "bytedance/seedream-5.5",
    upstreamId: "seedream-5.5",
    vendor: "bytedance",
    label: "Seedream 5.5",
    kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: {
      resolutions: ["1K", "2K"],
      aspectRatios: VIDEO_RATIOS,
      maxReferenceImages: 9,
    },
    pricing: perImage(0.0264),
    docsUrl: LXMONE_DOCS_URL,
  },
  {
    id: "google/nano-banana-3",
    upstreamId: "nano-banana-3",
    vendor: "google",
    label: "Nano Banana 3",
    kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: {
      resolutions: ["1K", "2K", "4K", "8K"],
      aspectRatios: BANANA_RATIOS,
      maxReferenceImages: 14,
    },
    pricing: perImage(0.0441),
    docsUrl: LXMONE_DOCS_URL,
  },
  {
    id: "openai/gpt-image-2.6",
    upstreamId: "gpt-image-2.6",
    vendor: "openai",
    label: "GPT Image 2.6",
    kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: {
      resolutions: ["1K", "2K", "4K", "1024x1024", "1536x1024", "1024x1536"],
      aspectRatios: GPT_IMAGE_RATIOS,
      maxReferenceImages: 9,
    },
    pricing: perImage(0.0044),
    docsUrl: LXMONE_DOCS_URL,
  },
];

const IMAGE_FORMS: Readonly<Record<string, ImageForm>> = {
  "bytedance/seedream-5.5": {
    task: "image-to-image",
    images: 1,
    references: 8,
    accepts: ["prompt", "resolution", "aspectRatio", "count"],
    requires: ["prompt"],
  },
  "google/nano-banana-3": {
    task: "image-to-image",
    images: 1,
    references: 13,
    accepts: ["prompt", "resolution", "aspectRatio", "count"],
    requires: ["prompt"],
  },
  "openai/gpt-image-2.6": {
    task: "image-to-image",
    images: 1,
    references: 8,
    mask: ["vendor"],
    accepts: ["prompt", "resolution", "aspectRatio", "count"],
    requires: ["prompt"],
  },
};

const IMAGE_ENTRIES: readonly LxmoneModelMeta[] = withImageForms(RAW_IMAGE_SPECS, IMAGE_FORMS).map(
  (spec): LxmoneModelMeta => ({
    spec,
    ...(spec.id === "openai/gpt-image-2.6" ? { supportsMask: true } : {}),
  }),
);

export const LXMONE_CATALOG: readonly LxmoneModelMeta[] = [...VIDEO_ENTRIES, ...IMAGE_ENTRIES];
export const LXMONE_SPECS: readonly MediaModelSpec[] = LXMONE_CATALOG.map((entry) => entry.spec);
