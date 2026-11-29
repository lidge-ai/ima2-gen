import type { ParsedArgs } from "../args.js";
import { confirmDestructiveAction } from "../destructive-confirm.js";
import {
  addCustomMcpProvider, mcpConnect, mcpDisconnect, mcpModels, mcpProviders, mcpRefresh, mcpStatus,
  removeCustomMcpProvider,
} from "../mediaApi.js";
import { MediaApiError } from "../mediaErrors.js";
import { out } from "../output.js";
import { openUrl } from "../platform.js";
import { numberFlag, pairs, type Dict } from "./common.js";
import { assertProviderId, parseModelSpecs } from "./providerCmd.js";

const TRANSPORTS = ["http", "stdio"] as const;
const AUTH_MODES = ["oauth", "bearer", "none"] as const;

function record(value: unknown): Dict {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Dict : {};
}

function isPendingState(state: unknown): boolean {
  return state === "auth_required" || state === "connecting";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectProvider(base: string, provider: string, args: ParsedArgs): Promise<Dict> {
  let result = await mcpConnect(base, provider);
  const initialStatus = record(result.status);
  if (
    initialStatus.state === "auth_required"
    && typeof initialStatus.authorizationUrl === "string"
    && args["no-open"] !== true
    && args.json !== true
  ) {
    openUrl(initialStatus.authorizationUrl);
  }
  if (!args.wait) return result;
  const timeoutSec = numberFlag(args, "timeout") ?? 120;
  if (timeoutSec <= 0) throw new Error("Invalid --timeout");
  const deadline = Date.now() + timeoutSec * 1000;
  while (isPendingState(record(result.status).state)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ...result, timedOut: true };
    await sleep(Math.min(300, remaining));
    result = await mcpStatus(base, provider);
  }
  return result;
}

async function disconnectProvider(base: string, provider: string, args: ParsedArgs): Promise<Dict> {
  if (!args.yes && !process.stdin.isTTY) {
    throw new MediaApiError("MEDIA_CONFIRM_REQUIRED", "Use --yes in non-interactive mode");
  }
  if (!await confirmDestructiveAction(`Disconnect MCP provider ${provider}?`, Boolean(args.yes))) {
    return { ok: false };
  }
  return mcpDisconnect(base, provider);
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

function buildMcpAddBody(id: string, args: ParsedArgs): { body: Dict; secrets: string[] } {
  const transport = typeof args.transport === "string" ? args.transport : "";
  if (!(TRANSPORTS as readonly string[]).includes(transport)) {
    throw new Error("--transport is required (http or stdio)");
  }
  if (transport === "http" && typeof args.endpoint !== "string") {
    throw new Error("--endpoint is required for --transport http");
  }
  if (transport === "stdio" && typeof args.command !== "string") {
    throw new Error("--command is required for --transport stdio");
  }
  const authMode = typeof args.auth === "string" ? args.auth : undefined;
  if (authMode && !(AUTH_MODES as readonly string[]).includes(authMode)) {
    throw new Error(`Invalid --auth "${authMode}"; expected ${AUTH_MODES.join(", ")}`);
  }
  const bearerToken = typeof args.token === "string" ? args.token : undefined;
  const cmdArgs = Array.isArray(args.arg) ? args.arg as string[] : [];
  const env = pairs(args.env);
  const models = parseModelSpecs(args.model);
  const tools: Dict = {
    ...(typeof args["image-tool"] === "string" ? { generateImage: args["image-tool"] } : {}),
    ...(typeof args["video-tool"] === "string" ? { generateVideo: args["video-tool"] } : {}),
    ...(typeof args["audio-tool"] === "string" ? { generateAudio: args["audio-tool"] } : {}),
    ...(typeof args["poll-tool"] === "string" ? { poll: args["poll-tool"] } : {}),
    ...(typeof args["job-id-field"] === "string" ? { jobIdField: args["job-id-field"] } : {}),
    ...(typeof args["status-field"] === "string" ? { statusField: args["status-field"] } : {}),
    ...(typeof args["output-field"] === "string" ? { outputField: args["output-field"] } : {}),
  };
  const body: Dict = {
    id,
    transport,
    ...(typeof args.label === "string" ? { label: args.label } : {}),
    ...(typeof args.endpoint === "string" ? { endpoint: args.endpoint } : {}),
    ...(authMode ? { authMode } : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(typeof args.command === "string" ? { command: args.command } : {}),
    ...(cmdArgs.length ? { args: cmdArgs } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(args["allow-private-network"] ? { allowPrivateNetwork: true } : {}),
    ...(Object.keys(tools).length ? { tools } : {}),
    ...(models.length ? { models } : {}),
  };
  const secrets = collectSecrets([bearerToken, ...Object.values(env)]);
  return { body, secrets };
}

async function removeProvider(base: string, provider: string, args: ParsedArgs): Promise<Dict> {
  if (!args.yes && !process.stdin.isTTY) {
    throw new MediaApiError("MEDIA_CONFIRM_REQUIRED", "Use --yes in non-interactive mode");
  }
  if (!await confirmDestructiveAction(`Remove custom MCP provider ${provider}?`, Boolean(args.yes))) {
    return { ok: false };
  }
  return removeCustomMcpProvider(base, provider);
}

export async function mcpCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const [, action, provider] = args.positional;
  if (!action || action === "status") {
    return provider ? mcpStatus(base, provider) : mcpProviders(base);
  }
  if (action === "add") {
    const id = assertProviderId(provider, "MCP provider");
    const { body, secrets } = buildMcpAddBody(id, args);
    return addCustomMcpProvider(base, body, secrets);
  }
  if (action === "remove") {
    return removeProvider(base, assertProviderId(provider, "MCP provider"), args);
  }
  if (!provider) throw new Error("MCP provider required (e.g. runway, higgsfield)");
  if (action === "connect") return connectProvider(base, provider, args);
  if (action === "refresh") return mcpRefresh(base, provider);
  if (action === "disconnect") return disconnectProvider(base, provider, args);
  if (action === "models") return mcpModels(base, provider);
  throw new Error("Unknown mcp command; expected status, connect, refresh, disconnect, models, add, or remove");
}

export function printMcp(data: Dict): void {
  if (Array.isArray(data.providers)) {
    out("provider  state  enabled  executable");
    for (const item of data.providers as Dict[]) {
      const state = String(record(item.status).state ?? "unknown");
      out(`${String(item.id)}  ${state}  ${item.enabled ? "yes" : "no"}  ${item.executable ? "yes" : "no"}`);
    }
    return;
  }
  if (data.status && typeof data.status === "object" && !Array.isArray(data.status)) {
    const status = record(data.status);
    out(`${String(status.provider ?? "mcp")}  state:${String(status.state ?? "unknown")}`);
    if (typeof status.authorizationUrl === "string") out(`authorizationUrl: ${status.authorizationUrl}`);
    if (typeof status.lastError === "string" && status.lastError) out(`error: ${status.lastError}`);
    if (typeof data.note === "string") out(`note: ${data.note}`);
    if (data.timedOut) out("timedOut: true");
    return;
  }
  out(JSON.stringify(data, null, 2));
}
