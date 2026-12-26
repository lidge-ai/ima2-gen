import { createHash } from "node:crypto";

// Never serialize the HTTP request, headers, runtime context or arbitrary extension fields.
const fields = new Set(`prompt provider model quality size format moderation n mode references imageToolModel
  reasoningEffort webSearchEnabled sessionId clientNodeId complexity frameCount frameDurationMs svgModel
  svgReasoningEffort composerPrompt composerInsertedPrompts backgroundPreset elementIds presetIds sizeNudge
  storyboard providerUrl comfyParams negativePrompt steps scale cfgRescale sampler noiseSchedule seed
  straightAlpha varietyPlus autoSmea decrisper ucPresetId qualityPresetId maxImages parentNodeId
  extraParentNodeIds externalSrc contextMode searchMode elementRevisions elementNotes topic duration
  resolution aspectRatio continueFromVideo continuityLineage referenceImages referenceFilenames sourceImage
  sourceFilename referenceAudios lastFrame keyframes generateAudio planner plannerModel kind ratio
  startFrameUrl startFrameFilename endFrameFilename referenceVideoFilename characterElementId parameters`.split(/\s+/));

export interface Delivery {
  body: Record<string, unknown>;
  provider: string;
  key?: string | null;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

export function generationFingerprint(body: Record<string, unknown>): string {
  const entries = Object.entries(body).filter(([k]) => !["async", "requestId", "clientRequestId", "idempotencyKey"].includes(k));
  return createHash("sha256").update(JSON.stringify(canonical(Object.fromEntries(entries)))).digest("hex");
}

function unsafe(value: unknown): boolean {
  if (typeof value === "string") {
    return /(?:\bBearer\s+\S+|\bsk-[\w-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?:\/\/[^\s/]+@|https?:\/\/\S*[?#])/i.test(value);
  }
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    /key$|token|secret|credential|password|authorization|cookie|headers|signature|authdata|sessiondata/i.test(key) || unsafe(child));
}

export function encodeDelivery({ body, provider }: Delivery): string | null {
  const data = Object.fromEntries(Object.entries(body).filter(([key]) => fields.has(key)));
  if (unsafe(data)) return null;
  return JSON.stringify({ ...data, provider });
}
