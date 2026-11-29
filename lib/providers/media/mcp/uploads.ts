import sharp from "sharp";
import {
  importUrlToHiggsfield,
  uploadBufferToHiggsfield,
  type HiggsfieldMediaType,
} from "../../../mcp/adapters/higgsfieldUpload.js";
import { uploadBufferToRunway } from "../../../mcp/adapters/runwayUpload.js";
import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { MediaAdapterContext, MediaInput } from "../contract.js";
import { probeMp4 } from "../mp4Probe.js";
import { McpAdapterError, requireConnectedMcp, validateOutputUrl, type AssertPublicTarget } from "./shared.js";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export const HIGGSFIELD_MEDIA_PREFIX = "higgsfield-media://";
export type { HiggsfieldMediaType };

export interface ParsedHiggsfieldMediaRef {
  mediaId: string;
  width?: number;
  height?: number;
  durationSec?: number;
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parsePositiveFloat(raw: string | null): number | undefined {
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseHiggsfieldMediaRef(url: string): ParsedHiggsfieldMediaRef | null {
  if (!url.startsWith(HIGGSFIELD_MEDIA_PREFIX)) return null;
  const rest = url.slice(HIGGSFIELD_MEDIA_PREFIX.length);
  const qIndex = rest.indexOf("?");
  const mediaId = (qIndex === -1 ? rest : rest.slice(0, qIndex)).trim();
  if (!mediaId) return null;
  if (qIndex === -1) return { mediaId };
  const params = new URLSearchParams(rest.slice(qIndex + 1));
  const width = parsePositiveInt(params.get("w"));
  const height = parsePositiveInt(params.get("h"));
  const durationSec = parsePositiveFloat(params.get("d"));
  return {
    mediaId,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

export function parseHiggsfieldMediaId(url: string): string | null {
  return parseHiggsfieldMediaRef(url)?.mediaId ?? null;
}

async function probeHiggsfieldInputMetadata(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ width?: number; height?: number; durationSec?: number }> {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) {
    try {
      const meta = await sharp(bytes).metadata();
      const w = meta.width;
      const h = meta.height;
      if (typeof w === "number" && Number.isInteger(w) && w > 0 && typeof h === "number" && Number.isInteger(h) && h > 0) {
        return { width: w, height: h };
      }
    } catch {
      return {};
    }
    return {};
  }
  if (lower.startsWith("video/")) {
    try {
      const probed = probeMp4(bytes);
      const w = Math.round(probed.width);
      const h = Math.round(probed.height);
      const d = Number.isFinite(probed.durationSec) && probed.durationSec > 0
        ? Math.round(probed.durationSec * 1000) / 1000
        : undefined;
      if (Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0) {
        return { width: w, height: h, ...(d !== undefined ? { durationSec: d } : {}) };
      }
    } catch {
      return {};
    }
  }
  return {};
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
    const probed = await probeHiggsfieldInputMetadata(bytes, input.mimeType);
    const qs = new URLSearchParams();
    if (probed.width !== undefined && probed.height !== undefined) {
      qs.set("w", String(probed.width));
      qs.set("h", String(probed.height));
      if (probed.durationSec !== undefined) qs.set("d", String(probed.durationSec));
    }
    const query = qs.toString();
    return { url: query ? `${HIGGSFIELD_MEDIA_PREFIX}${mediaId}?${query}` : `${HIGGSFIELD_MEDIA_PREFIX}${mediaId}` };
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
