import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import { collectResultText, extractHttpsUrls } from "../../../mcp/providerAdapter.js";
import type { MediaAdapterContext, MediaInput } from "../contract.js";
import { McpAdapterError, requireConnectedMcp, validateOutputUrl, type AssertPublicTarget } from "./shared.js";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const UPLOAD_RATIONALE = "ima2 local studio: uploading user-owned media as generation input.";

export const HIGGSFIELD_MEDIA_PREFIX = "higgsfield-media://";
export type HiggsfieldMediaType = "image" | "video" | "audio";

export function parseHiggsfieldMediaId(url: string): string | null {
  if (!url.startsWith(HIGGSFIELD_MEDIA_PREFIX)) return null;
  const id = url.slice(HIGGSFIELD_MEDIA_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

export function higgsfieldMediaTypeFor(mimeType: string): HiggsfieldMediaType {
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "image";
}

function structuredOf(result: Record<string, unknown>): Record<string, unknown> {
  const value = result.structuredContent;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function filenameForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "input.jpg";
  if (lower.includes("webp")) return "input.webp";
  if (lower.includes("gif")) return "input.gif";
  if (lower.includes("mp4")) return "input.mp4";
  if (lower.includes("webm")) return "input.webm";
  if (lower.includes("quicktime")) return "input.mov";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "input.mp3";
  if (lower.includes("wav")) return "input.wav";
  return "input.png";
}

function requireBytes(input: MediaInput): Uint8Array {
  const bytes = input.bytes;
  if (!bytes || bytes.byteLength === 0) {
    throw new McpAdapterError("UPLOAD_EMPTY", "Upload input bytes are empty", { category: "invalid-request", status: 400 });
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new McpAdapterError("UPLOAD_TOO_LARGE", `Upload input exceeds ${MAX_UPLOAD_BYTES} bytes`, { category: "invalid-request", status: 400 });
  }
  return bytes;
}

function findRunwayUploadId(result: Record<string, unknown>): string | null {
  const structured = structuredOf(result);
  if (typeof structured.uploadId === "string" && structured.uploadId) return structured.uploadId;
  const match = collectResultText(result).match(/uploadId:?\s*`?([0-9a-f-]{36})/i);
  return match?.[1] ?? null;
}

function findRunwayUploadUrl(result: Record<string, unknown>): string | null {
  const structured = structuredOf(result);
  for (const key of ["uploadUrls", "urls", "parts"]) {
    const value = structured[key];
    if (!Array.isArray(value) || value.length === 0) continue;
    const first = value[0];
    const url = typeof first === "string" ? first : (first as { url?: unknown })?.url;
    if (typeof url === "string" && url) return url;
  }
  if (typeof structured.uploadUrl === "string" && structured.uploadUrl) return structured.uploadUrl;
  return extractHttpsUrls(collectResultText(result)).find((u) => /[?&]X-Amz-/i.test(u)) ?? null;
}

async function putPresignedBytes(
  ctx: MediaAdapterContext,
  rawUrl: string,
  bytes: Uint8Array,
  mimeType: string,
  assertTarget: AssertPublicTarget,
): Promise<Response> {
  const safeUrl = await validateOutputUrl(rawUrl, assertTarget);
  const response = await ctx.fetch(safeUrl, {
    method: "PUT",
    redirect: "error",
    body: new Uint8Array(bytes),
    headers: { "content-type": mimeType, "content-length": String(bytes.byteLength) },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (!response.ok) {
    throw new McpAdapterError("UPLOAD_PUT_FAILED", `Presigned upload failed with HTTP ${response.status}`, {
      category: response.status >= 500 ? "upstream" : "invalid-request",
      status: response.status,
      retryable: response.status >= 500,
    });
  }
  return response;
}

export async function uploadRunwayInput(
  ctx: MediaAdapterContext,
  input: MediaInput,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<{ url: string }> {
  const manager = requireConnectedMcp(ctx, "runway", "RUNWAY_MCP");
  const bytes = requireBytes(input);
  const callOpts = ctx.signal ? { signal: ctx.signal } : {};
  const init = await manager.callTool("runway", "init_upload", {
    rationale: UPLOAD_RATIONALE,
    filename: filenameForMime(input.mimeType),
    fileSize: bytes.byteLength,
    mimeType: input.mimeType,
  }, callOpts);
  const uploadId = findRunwayUploadId(init);
  const uploadUrl = findRunwayUploadUrl(init);
  if (!uploadId || !uploadUrl) {
    throw new McpAdapterError("UPLOAD_INIT_INVALID", "Runway init_upload did not return uploadId and presigned URL", { category: "upstream", status: 502 });
  }
  const putRes = await putPresignedBytes(ctx, uploadUrl, bytes, input.mimeType, assertTarget);
  const etag = putRes.headers.get("etag");
  if (!etag) {
    throw new McpAdapterError("UPLOAD_ETAG_MISSING", "Runway upload PUT response lacked ETag", { category: "upstream", status: 502 });
  }
  const complete = await manager.callTool("runway", "complete_upload", {
    rationale: UPLOAD_RATIONALE,
    uploadId,
    parts: [{ partNumber: 1, etag: etag.replaceAll('"', "") }],
  }, callOpts);
  const text = collectResultText(complete);
  const assetUrl =
    (typeof structuredOf(complete).url === "string" && (structuredOf(complete).url as string)) ||
    extractHttpsUrls(text).find((u) => /\/datasets?\//.test(u) && !/[?&]X-Amz-/i.test(u)) ||
    extractHttpsUrls(text)[0];
  if (!assetUrl) {
    throw new McpAdapterError("UPLOAD_COMPLETE_INVALID", "Runway complete_upload did not return an asset URL", { category: "upstream", status: 502 });
  }
  return { url: await validateOutputUrl(assetUrl, assertTarget) };
}

function providerErrorText(result: Record<string, unknown>): string | null {
  const error = structuredOf(result).error;
  return typeof error === "string" && error ? error.slice(0, 120) : null;
}

export async function uploadHiggsfieldInput(
  ctx: MediaAdapterContext,
  input: MediaInput,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<{ url: string }> {
  const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
  const bytes = requireBytes(input);
  const callOpts = ctx.signal ? { signal: ctx.signal } : {};
  const init = await manager.callTool("higgsfield", "media_upload", {
    filename: filenameForMime(input.mimeType),
    content_type: input.mimeType,
  }, callOpts);
  const uploads = structuredOf(init).uploads;
  const slot = Array.isArray(uploads) ? (uploads[0] as Record<string, unknown> | undefined) : undefined;
  const uploadUrl = typeof slot?.upload_url === "string" ? slot.upload_url : null;
  const mediaId = typeof slot?.media_id === "string" ? slot.media_id : null;
  if (!uploadUrl || !mediaId) {
    const detail = providerErrorText(init);
    throw new McpAdapterError("UPLOAD_INIT_INVALID", `Higgsfield media_upload failed${detail ? `: ${detail}` : ""}`, { category: "upstream", status: 502 });
  }
  await putPresignedBytes(ctx, uploadUrl, bytes, input.mimeType, assertTarget);
  const confirmed = await manager.callTool("higgsfield", "media_confirm", {
    type: higgsfieldMediaTypeFor(input.mimeType),
    media_id: mediaId,
  }, callOpts);
  const confirmError = providerErrorText(confirmed);
  if (confirmError) {
    throw new McpAdapterError("UPLOAD_CONFIRM_FAILED", `Higgsfield media_confirm failed: ${confirmError}`, { category: "upstream", status: 502 });
  }
  const results = structuredOf(confirmed).results;
  const confirmedId = Array.isArray(results) ? (results[0] as Record<string, unknown> | undefined)?.media_id : undefined;
  if (typeof confirmedId !== "string" || !confirmedId) {
    throw new McpAdapterError("UPLOAD_CONFIRM_INVALID", "Higgsfield media_confirm did not return a media_id", { category: "upstream", status: 502 });
  }
  return { url: `${HIGGSFIELD_MEDIA_PREFIX}${confirmedId}` };
}

export async function importHiggsfieldUrl(
  ctx: MediaAdapterContext,
  rawUrl: string,
  mediaType: HiggsfieldMediaType,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<string> {
  const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
  const safeUrl = await validateOutputUrl(rawUrl, assertTarget);
  const result = await manager.callTool("higgsfield", "media_import_url", {
    url: safeUrl,
    type: mediaType,
  }, ctx.signal ? { signal: ctx.signal } : {});
  const detail = providerErrorText(result);
  if (detail) {
    throw new McpAdapterError("IMPORT_URL_FAILED", `Higgsfield media_import_url failed: ${detail}`, { category: "upstream", status: 502 });
  }
  const mediaId = structuredOf(result).media_id;
  if (typeof mediaId !== "string" || !mediaId) {
    throw new McpAdapterError("IMPORT_URL_INVALID", "Higgsfield media_import_url did not return a media_id", { category: "upstream", status: 502 });
  }
  return mediaId;
}
