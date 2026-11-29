// Runway local-media upload (060 WP6): init_upload -> PUT parts -> complete_upload.
// Every PUT destination gets the same public-HTTPS/IP validation as downloads —
// hostile MCP output must not redirect local media elsewhere.
import { readFile } from "node:fs/promises";
import type { McpConnectionManager } from "../connectionManager.js";
import { assertPublicHttps } from "../downloadMediaResult.js";
import { collectResultText, extractHttpsUrls } from "../providerAdapter.js";

const RATIONALE = "ima2 local studio: uploading a user-owned local media file as generation input.";

function structuredOf(result: Record<string, unknown>): Record<string, unknown> {
  const value = result.structuredContent;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function findUploadUrls(result: Record<string, unknown>): string[] {
  const structured = structuredOf(result);
  for (const key of ["uploadUrls", "urls", "parts"]) {
    const value = structured[key];
    if (Array.isArray(value) && value.length) {
      const urls = value.map((v) => (typeof v === "string" ? v : (v as { url?: string })?.url)).filter((v): v is string => typeof v === "string");
      if (urls.length) return urls;
    }
  }
  if (typeof structured.uploadUrl === "string") return [structured.uploadUrl];
  // Live shape (2026-07): text-only response embedding presigned PUT URLs
  // (X-Amz-* query params) inside a curl example.
  return extractHttpsUrls(collectResultText(result)).filter((u) => /[?&]X-Amz-/i.test(u));
}

function findUploadId(result: Record<string, unknown>): string | null {
  const structured = structuredOf(result);
  if (typeof structured.uploadId === "string") return structured.uploadId;
  const match = collectResultText(result).match(/uploadId:?\s*`?([0-9a-f-]{36})/i);
  return match?.[1] ?? null;
}

export interface RunwayBufferUploadOptions {
  filename: string;
  mimeType: string;
  maxBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
  assertTarget?: ((url: URL) => Promise<void>) | undefined;
}

function uploadSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(180_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function extractAssetUrl(complete: Record<string, unknown>): string | undefined {
  const structuredUrl = structuredOf(complete).url;
  if (typeof structuredUrl === "string" && /^https:\/\//i.test(structuredUrl)) return structuredUrl;
  const urls = extractHttpsUrls(collectResultText(complete));
  return urls.find((u) => /\/datasets?\//.test(u) && !/[?&]X-Amz-/i.test(u)) ?? urls[0];
}

/** Upload an in-memory buffer; returns the Runway-hosted asset URL. */
export async function uploadBufferToRunway(
  manager: Pick<McpConnectionManager, "callTool">,
  bytes: Uint8Array,
  options: RunwayBufferUploadOptions,
): Promise<string> {
  if (bytes.byteLength === 0) throw new Error("MCP_UPLOAD_EMPTY");
  if (bytes.byteLength > (options.maxBytes ?? 100 * 1024 * 1024)) throw new Error("MCP_UPLOAD_TOO_LARGE");

  const initArgs = {
    rationale: RATIONALE,
    filename: options.filename,
    fileSize: bytes.byteLength,
    mimeType: options.mimeType,
  };
  const init = options.signal
    ? await manager.callTool("runway", "init_upload", initArgs, { signal: options.signal })
    : await manager.callTool("runway", "init_upload", initArgs);
  const uploadId = findUploadId(init);
  const uploadUrls = findUploadUrls(init);
  const firstUpload = uploadUrls[0];
  if (!uploadId || !firstUpload) throw new Error("MCP_UPLOAD_INIT_INVALID");

  // Single-part upload: PUT the whole buffer to the first URL (fixture: parts[]
  // is required even for single-part uploads).
  const target = new URL(firstUpload);
  await (options.assertTarget ?? assertPublicHttps)(target);
  const body: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const response = await (options.fetchImpl ?? fetch)(target, {
    method: "PUT",
    redirect: "error",
    body,
    headers: { "content-type": options.mimeType, "content-length": String(bytes.byteLength) },
    signal: uploadSignal(options.signal),
  });
  if (!response.ok) throw new Error(`MCP_UPLOAD_PUT_FAILED:${response.status}`);
  const etag = response.headers.get("etag");
  if (!etag) throw new Error("MCP_UPLOAD_ETAG_MISSING");

  const completeArgs = {
    rationale: RATIONALE,
    uploadId,
    parts: [{ partNumber: 1, etag: etag.replaceAll('"', "") }],
  };
  const complete = options.signal
    ? await manager.callTool("runway", "complete_upload", completeArgs, { signal: options.signal })
    : await manager.callTool("runway", "complete_upload", completeArgs);
  const assetUrl = extractAssetUrl(complete);
  if (!assetUrl) throw new Error("MCP_UPLOAD_COMPLETE_INVALID");
  return assetUrl;
}

/** Upload a validated local file; returns the Runway-hosted asset URL. */
export async function uploadLocalMediaToRunway(
  manager: Pick<McpConnectionManager, "callTool">,
  filePath: string,
  options: { fileName: string; mimeType: string; maxBytes?: number },
): Promise<string> {
  const bytes = await readFile(filePath);
  return uploadBufferToRunway(manager, bytes, {
    filename: options.fileName,
    mimeType: options.mimeType,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
  });
}
