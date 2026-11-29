import type { MediaKind, MediaPrice, MediaTask } from "../contract.js";

export type CustomByokWireMode =
  | "openai-images"
  | "openai-chat-image"
  | "openai-audio"
  | "openai-videos";

export type CustomByokAuthHeader = "bearer" | "x-api-key";
export type CustomByokRoute = "aggregator" | "direct";

export interface CustomByokModelConfig {
  id: string;
  upstreamId?: string;
  label?: string;
  kind: MediaKind;
  tasks?: readonly MediaTask[];
  priceUsd?: number;
  priceUnit?: MediaPrice["unit"];
}

export interface CustomByokProviderConfig {
  id: string;
  label: string;
  preset?: string;
  wireMode: CustomByokWireMode;
  route: CustomByokRoute;
  baseUrl: string;
  apiKey?: string;
  authHeader?: CustomByokAuthHeader;
  keyOptional?: boolean;
  allowPrivateNetwork?: boolean;
  headers?: Record<string, string>;
  models: CustomByokModelConfig[];
}

export interface SanitizedCustomByokProvider extends Omit<CustomByokProviderConfig, "apiKey" | "headers"> {
  apiKey?: string;
  apiKeySource: "env" | "config" | "none";
  apiKeyEnvVar?: string;
  hasApiKey: boolean;
  headers?: Record<string, string>;
}

export interface CustomByokPreset {
  id: string;
  label: string;
  baseUrl: string;
  wireMode: CustomByokWireMode;
  route: CustomByokRoute;
  authHeader?: CustomByokAuthHeader;
  allowPrivateNetwork?: boolean;
  keyOptional?: boolean;
  defaultEnvVar?: string;
  docsUrl?: string;
}

export interface CustomByokTestResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  models: string[];
  reason?: string;
}

export class CustomByokValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "CustomByokValidationError";
    this.code = code;
    this.status = status;
  }
}

export const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CANONICAL_MODEL_ID_RE = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/;
export const ENV_REF_RE = /^\$(?:([A-Z_][A-Z0-9_]*)|\{([A-Z_][A-Z0-9_]*)\})$/;

export const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "policy",
  "comfy",
  "__proto__",
  "prototype",
  "constructor",
]);

export const CUSTOM_WIRE_MODES: ReadonlySet<CustomByokWireMode> = new Set([
  "openai-images",
  "openai-chat-image",
  "openai-audio",
  "openai-videos",
]);

export const CUSTOM_ROUTES: ReadonlySet<CustomByokRoute> = new Set(["aggregator", "direct"]);
export const CUSTOM_AUTH_HEADERS: ReadonlySet<CustomByokAuthHeader> = new Set(["bearer", "x-api-key"]);
export const MEDIA_KINDS: ReadonlySet<MediaKind> = new Set(["image", "video", "audio"]);
export const PRICE_UNITS: ReadonlySet<MediaPrice["unit"]> = new Set([
  "second", "image", "request", "megapixel", "1k-tokens", "minute", "character",
]);

export const TASK_KINDS: Readonly<Record<MediaTask, readonly MediaKind[]>> = {
  "text-to-image": ["image"],
  "image-to-image": ["image"],
  "image-upscale": ["image"],
  "image-vectorize": ["image"],
  "image-segment": ["image"],
  "text-to-video": ["video"],
  "image-to-video": ["video"],
  "reference-to-video": ["video"],
  "video-to-video": ["video"],
  "video-extend": ["video"],
  "video-upscale": ["video"],
  lipsync: ["video"],
  avatar: ["video"],
  dubbing: ["video", "audio"],
  subtitles: ["video"],
  "text-to-audio": ["audio"],
  "video-to-audio": ["audio", "video"],
};

export function defaultTasksFor(kind: MediaKind, wireMode: CustomByokWireMode): MediaTask[] {
  if (kind === "image") {
    return wireMode === "openai-chat-image" ? ["text-to-image"] : ["text-to-image", "image-to-image"];
  }
  if (kind === "audio") return ["text-to-audio"];
  return ["text-to-video", "image-to-video"];
}

export function defaultPriceUnitFor(kind: MediaKind): MediaPrice["unit"] {
  if (kind === "image") return "image";
  if (kind === "audio") return "request";
  return "second";
}
