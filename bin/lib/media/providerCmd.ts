import type { ParsedArgs } from "../args.js";
import { confirmDestructiveAction } from "../destructive-confirm.js";
import { addMediaProvider, mediaProviders, removeMediaProvider, testMediaProvider } from "../mediaApi.js";
import { MediaApiError } from "../mediaErrors.js";
import { out } from "../output.js";
import { pairs, type Dict } from "./common.js";

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WIRE_FORMATS = ["openai-images", "openai-chat-image", "openai-audio", "openai-videos"] as const;
const ROUTE_KINDS = ["aggregator", "direct"] as const;
const AUTH_HEADERS = ["bearer", "x-api-key"] as const;
const MODEL_KINDS = new Set(["image", "video", "audio"]);

export interface ParsedModelSpec {
  id: string;
  upstreamId: string;
  kind: "image" | "video" | "audio";
  priceUsd?: number;
}

export function assertProviderId(id: string | undefined, label = "Provider"): string {
  if (!id || !PROVIDER_ID_RE.test(id)) {
    throw new Error(`${label} id must match /^[a-z0-9][a-z0-9-]{0,63}$/`);
  }
  return id;
}

export function parseModelSpec(raw: string): ParsedModelSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty --model specification");
  let work = trimmed;
  let priceUsd: number | undefined;
  let kind: "image" | "video" | "audio" = "image";

  const priceColon = work.lastIndexOf(":");
  if (priceColon > 0) {
    const tail = work.slice(priceColon + 1);
    if (/^\d+(?:\.\d+)?$/.test(tail)) {
      const n = Number(tail);
      if (!Number.isFinite(n)) throw new Error(`Invalid model price in --model: ${raw}`);
      priceUsd = n;
      work = work.slice(0, priceColon);
    }
  }

  const kindColon = work.lastIndexOf(":");
  if (kindColon > 0) {
    const tail = work.slice(kindColon + 1);
    if (MODEL_KINDS.has(tail)) {
      kind = tail as "image" | "video" | "audio";
      work = work.slice(0, kindColon);
    }
  }

  const eq = work.indexOf("=");
  const id = (eq >= 0 ? work.slice(0, eq) : work).trim();
  const upstreamId = (eq >= 0 ? work.slice(eq + 1) : id).trim();
  if (!id || !upstreamId) throw new Error(`Invalid --model specification: ${raw}`);
  return { id, upstreamId, kind, ...(priceUsd !== undefined ? { priceUsd } : {}) };
}

export function parseModelSpecs(values: unknown): ParsedModelSpec[] {
  const list = Array.isArray(values) ? values as string[] : [];
  return list.map(parseModelSpec);
}

function checkEnum(value: unknown, allowed: readonly string[], flag: string): string | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (!allowed.includes(text)) throw new Error(`Invalid --${flag} "${text}"; expected ${allowed.join(", ")}`);
  return text;
}

function collectSecrets(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    if (!raw || raw.startsWith("$")) continue;
    out.push(raw);
    const bearer = /^Bearer\s+(\S+)$/i.exec(raw.trim());
    if (bearer?.[1]) out.push(bearer[1]);
  }
  return out;
}

function buildAddBody(id: string, args: ParsedArgs): { body: Dict; secrets: string[] } {
  const wireMode = checkEnum(args.wire, WIRE_FORMATS, "wire");
  const route = checkEnum(args.route, ROUTE_KINDS, "route");
  const authHeader = checkEnum(args["auth-header"], AUTH_HEADERS, "auth-header");
  const headers = pairs(args.header);
  const models = parseModelSpecs(args.model);
  const apiKey = typeof args["api-key"] === "string" ? args["api-key"] : undefined;
  const body: Dict = {
    id,
    ...(typeof args.preset === "string" ? { preset: args.preset } : {}),
    ...(typeof args.label === "string" ? { label: args.label } : {}),
    ...(typeof args["base-url"] === "string" ? { baseUrl: args["base-url"] } : {}),
    ...(wireMode ? { wireMode } : {}),
    ...(route ? { route } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(authHeader ? { authHeader } : {}),
    ...(args["key-optional"] ? { keyOptional: true } : {}),
    ...(args["allow-private-network"] ? { allowPrivateNetwork: true } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(models.length ? { models } : {}),
  };
  return { body, secrets: collectSecrets([apiKey, ...Object.values(headers)]) };
}

async function removeProvider(base: string, id: string, args: ParsedArgs): Promise<Dict> {
  if (!args.yes && !process.stdin.isTTY) {
    throw new MediaApiError("MEDIA_CONFIRM_REQUIRED", "Use --yes in non-interactive mode");
  }
  if (!await confirmDestructiveAction(`Remove custom provider ${id}?`, Boolean(args.yes))) {
    return { ok: false };
  }
  return removeMediaProvider(base, id);
}

export async function providerCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const [, action, id] = args.positional;
  if (!action || action === "list") return mediaProviders(base);
  if (action === "presets") {
    const data = await mediaProviders(base);
    return { presets: Array.isArray(data.presets) ? data.presets : [] };
  }
  const providerId = assertProviderId(id);
  if (action === "add") {
    const { body, secrets } = buildAddBody(providerId, args);
    return addMediaProvider(base, body, secrets);
  }
  if (action === "test") return testMediaProvider(base, providerId);
  if (action === "remove") return removeProvider(base, providerId, args);
  throw new Error("Unknown provider command; expected presets, list, add, test, or remove");
}

function printPresetTable(presets: Dict[]): void {
  if (!presets.length) { out("(no provider presets)"); return; }
  out("id  label  wireMode  route  baseUrl");
  for (const p of presets) {
    out(`${String(p.id ?? "")}  ${String(p.label ?? "")}  ${String(p.wireMode ?? "")}  ${String(p.route ?? "")}  ${String(p.baseUrl ?? "")}`);
  }
}

function printProviderTable(providers: Dict[]): void {
  if (!providers.length) { out("(no custom providers configured)"); return; }
  out("id  label  wireMode  route  baseUrl  key  models");
  for (const p of providers) {
    const key = typeof p.apiKey === "string" && p.apiKey ? p.apiKey : p.keyOptional ? "optional" : p.hasApiKey ? "yes" : "no";
    const count = Array.isArray(p.models) ? p.models.length : 0;
    out(`${String(p.id ?? "")}  ${String(p.label ?? "")}  ${String(p.wireMode ?? "")}  ${String(p.route ?? "")}  ${String(p.baseUrl ?? "")}  ${key}  ${count}`);
  }
}

export function printProvider(data: Dict, action?: string): void {
  if (action === "presets" && Array.isArray(data.presets)) {
    printPresetTable(data.presets as Dict[]);
    return;
  }
  if ((!action || action === "list") && Array.isArray(data.providers)) {
    printProviderTable(data.providers as Dict[]);
    return;
  }
  if (action === "test") {
    const models = Array.isArray(data.models) ? data.models.length : 0;
    const status = data.status !== undefined ? ` status:${String(data.status)}` : "";
    const latency = typeof data.latencyMs === "number" ? ` latency:${data.latencyMs}ms` : "";
    out(`ok:${data.ok ? "yes" : "no"}${status}${latency} models:${models}`);
    if (typeof data.reason === "string" && data.reason) out(`reason: ${data.reason}`);
    return;
  }
  out(JSON.stringify(data, null, 2));
}
