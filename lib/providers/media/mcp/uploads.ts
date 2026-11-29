import {
  importUrlToHiggsfield,
  uploadBufferToHiggsfield,
  type HiggsfieldMediaType,
} from "../../../mcp/adapters/higgsfieldUpload.js";
import { uploadBufferToRunway } from "../../../mcp/adapters/runwayUpload.js";
import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { MediaAdapterContext, MediaInput } from "../contract.js";
import { McpAdapterError, requireConnectedMcp, validateOutputUrl, type AssertPublicTarget } from "./shared.js";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export const HIGGSFIELD_MEDIA_PREFIX = "higgsfield-media://";
export type { HiggsfieldMediaType };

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

function mapUploadError(error: unknown): never {
  if (error instanceof McpAdapterError) throw error;
  if (!(error instanceof Error)) throw error;
  const msg = error.message;
  if (msg === "MCP_UPLOAD_EMPTY") {
    throw new McpAdapterError("UPLOAD_EMPTY", "Upload input bytes are empty", { category: "invalid-request", status: 400 });
  }
  if (msg === "MCP_UPLOAD_TOO_LARGE") {
    throw new McpAdapterError("UPLOAD_TOO_LARGE", `Upload input exceeds ${MAX_UPLOAD_BYTES} bytes`, { category: "invalid-request", status: 400 });
  }
  if (msg.startsWith("MCP_UPLOAD_PUT_FAILED:")) {
    const parsed = Number(msg.slice("MCP_UPLOAD_PUT_FAILED:".length));
    const status = Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : 502;
    throw new McpAdapterError("UPLOAD_PUT_FAILED", `Presigned upload failed with HTTP ${status}`, {
      category: status >= 500 ? "upstream" : "invalid-request",
      status,
      retryable: status >= 500,
    });
  }
  const upstreamCodes = [
    "MCP_UPLOAD_INIT_INVALID",
    "MCP_UPLOAD_ETAG_MISSING",
    "MCP_UPLOAD_COMPLETE_INVALID",
    "MCP_UPLOAD_CONFIRM_FAILED",
    "MCP_UPLOAD_CONFIRM_INVALID",
    "MCP_IMPORT_URL_FAILED",
    "MCP_IMPORT_URL_INVALID",
  ] as const;
  for (const prefix of upstreamCodes) {
    if (msg === prefix || msg.startsWith(`${prefix}:`)) {
      throw new McpAdapterError(prefix.slice(4), msg, { category: "upstream", status: 502 });
    }
  }
  throw error;
}

function validatedTarget(assertTarget: AssertPublicTarget): AssertPublicTarget {
  return async (url: URL) => {
    await validateOutputUrl(url.toString(), assertTarget);
  };
}

export async function uploadRunwayInput(
  ctx: MediaAdapterContext,
  input: MediaInput,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<{ url: string }> {
  const manager = requireConnectedMcp(ctx, "runway", "RUNWAY_MCP");
  const bytes = requireBytes(input);
  try {
    const assetUrl = await uploadBufferToRunway(manager, bytes, {
      filename: filenameForMime(input.mimeType),
      mimeType: input.mimeType,
      maxBytes: MAX_UPLOAD_BYTES,
      fetchImpl: ctx.fetch,
      signal: ctx.signal,
      assertTarget: validatedTarget(assertTarget),
    });
    return { url: await validateOutputUrl(assetUrl, assertTarget) };
  } catch (error) {
    mapUploadError(error);
  }
}

export async function uploadHiggsfieldInput(
  ctx: MediaAdapterContext,
  input: MediaInput,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<{ url: string }> {
  const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
  const bytes = requireBytes(input);
  try {
    const mediaId = await uploadBufferToHiggsfield(manager, bytes, {
      filename: filenameForMime(input.mimeType),
      mimeType: input.mimeType,
      maxBytes: MAX_UPLOAD_BYTES,
      fetchImpl: ctx.fetch,
      signal: ctx.signal,
      assertTarget: validatedTarget(assertTarget),
    });
    return { url: `${HIGGSFIELD_MEDIA_PREFIX}${mediaId}` };
  } catch (error) {
    mapUploadError(error);
  }
}

export async function importHiggsfieldUrl(
  ctx: MediaAdapterContext,
  rawUrl: string,
  mediaType: HiggsfieldMediaType,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<string> {
  const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
  const safeUrl = await validateOutputUrl(rawUrl, assertTarget);
  try {
    return await importUrlToHiggsfield(manager, safeUrl, mediaType, {
      signal: ctx.signal,
      assertTarget: validatedTarget(assertTarget),
    });
  } catch (error) {
    mapUploadError(error);
  }
}
