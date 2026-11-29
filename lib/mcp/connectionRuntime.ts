import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { legacyEndpointForProvider, type ServerOAuthProvider } from "./oauthProvider.js";
import type { CustomMcpProviderConfig, McpProviderDescriptor } from "./providerRegistry.js";
import { inspectTokenRecord, type McpTokenInspection } from "./tokenStore.js";
import type { McpConnectionStatus } from "./types.js";
import { validateCustomBaseUrl, type DnsLookupFn } from "../providers/media/custom/ssrf.js";
import { resolvePolymorphicSecret } from "../providers/media/custom/store.js";
import { CustomByokValidationError } from "../providers/media/custom/types.js";

export type McpTransport = StreamableHTTPClientTransport | StdioClientTransport;

export interface ProviderSession {
  state: McpConnectionStatus["state"];
  client?: Client | undefined;
  transport?: McpTransport | undefined;
  authorizationUrl?: string | undefined;
  detail?: string | undefined;
  connectedAt?: string | undefined;
  toolCount?: number | undefined;
  snapshotDiff?: { drifted: string[]; missing: string[]; added: string[] } | undefined;
  identity?: McpConnectionIdentity | undefined;
  expectedClose?: boolean | undefined;
}

export interface PendingAuth {
  provider: string;
  generation: number;
  transport: StreamableHTTPClientTransport;
  expiresAt: number;
}

export interface McpConnectionManagerOptions {
  enabledProviders: string[];
  tokenDir: string;
  getOrigin: () => string;
  getCustomProviders?: () => readonly CustomMcpProviderConfig[];
  env?: Readonly<Record<string, string | undefined>>;
  dnsLookup?: DnsLookupFn | undefined;
  fetch?: FetchLike | undefined;
  now?: () => number;
  pendingAuthTtlMs?: number | undefined;
  restoreTimeoutMs?: number | undefined;
  reconnectDelayMs?: number | undefined;
  transportFactory?: (endpoint: string, authProvider: ServerOAuthProvider) => StreamableHTTPClientTransport;
  customTransportFactory?: (
    descriptor: CustomMcpProviderConfig,
    authProvider?: ServerOAuthProvider,
  ) => McpTransport;
  clientFactory?: () => Client;
}

export function isOAuthDescriptor(descriptor: McpProviderDescriptor): boolean {
  if (!descriptor.custom) return true;
  return descriptor.transport === "http" && descriptor.authMode === "oauth";
}

export function createCustomMcpNoRedirectFetch(baseFetch?: FetchLike): FetchLike {
  const impl: FetchLike = baseFetch ?? ((url, init) => globalThis.fetch(url, init));
  return async (url, init) => {
    const res = await impl(url, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error("MCP_REDIRECT_BLOCKED");
    }
    return res;
  };
}

export async function validateCustomMcpConnectTarget(
  descriptor: McpProviderDescriptor,
  dnsLookup?: DnsLookupFn,
): Promise<void> {
  if (!descriptor.custom || descriptor.transport !== "http" || !descriptor.customConfig) return;
  try {
    await validateCustomBaseUrl(descriptor.customConfig.endpoint ?? "", {
      allowPrivateNetwork: descriptor.customConfig.allowPrivateNetwork,
      dnsLookup,
    });
  } catch (error) {
    if (error instanceof CustomByokValidationError) {
      throw new Error(`${error.code}:${error.message}`, { cause: error });
    }
    throw error;
  }
}

export function createDirectCustomTransport(
  cfg: CustomMcpProviderConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  baseFetch?: FetchLike,
): McpTransport {
  if (cfg.transport === "stdio") {
    const childEnv: Record<string, string> = { ...getDefaultEnvironment() };
    for (const [k, rawVal] of Object.entries(cfg.env ?? {})) {
      const resolved = resolvePolymorphicSecret(rawVal, env);
      if (resolved.value !== undefined) childEnv[k] = resolved.value;
    }
    return new StdioClientTransport({
      command: cfg.command!,
      args: [...(cfg.args ?? [])],
      env: childEnv,
    });
  }
  const headers: Record<string, string> = {};
  if (cfg.authMode === "bearer") {
    const resolved = resolvePolymorphicSecret(cfg.bearerToken, env);
    if (resolved.value) headers["Authorization"] = "Bearer " + resolved.value;
  }
  return new StreamableHTTPClientTransport(
    new URL(cfg.endpoint!),
    {
      fetch: createCustomMcpNoRedirectFetch(baseFetch),
      requestInit: { ...(Object.keys(headers).length > 0 ? { headers } : {}), redirect: "manual" },
    },
  );
}

export function publicStatus(provider: string, session?: ProviderSession): McpConnectionStatus {
  if (!session) return { provider, state: "disconnected" };
  return {
    provider,
    state: session.state,
    ...(session.authorizationUrl ? { authorizationUrl: session.authorizationUrl } : {}),
    ...(session.detail ? { detail: session.detail } : {}),
    ...(session.toolCount !== undefined ? { toolCount: session.toolCount } : {}),
    ...(session.connectedAt ? { connectedAt: session.connectedAt } : {}),
    ...(session.snapshotDiff ? { snapshotDiff: session.snapshotDiff } : {}),
  };
}

export function addCandidate<T>(map: Map<string, Set<T>>, provider: string, value: T): void {
  const set = map.get(provider) ?? new Set<T>();
  set.add(value);
  map.set(provider, set);
}

export function removeCandidate<T>(map: Map<string, Set<T>>, provider: string, value: T): void {
  const set = map.get(provider);
  set?.delete(value);
  if (set?.size === 0) map.delete(provider);
}

export function inspectRestore(
  tokenDir: string,
  provider: string,
  endpoint: string,
  origin: string,
): McpTokenInspection {
  return inspectTokenRecord(tokenDir, provider, {
    provider,
    endpoint,
    redirectOrigin: origin,
    legacyEndpoint: legacyEndpointForProvider(provider),
  });
}

export interface McpConnectionIdentity {
  generation: number;
  epoch: number;
}

export function sameConnection(
  left: McpConnectionIdentity | null | undefined,
  right: McpConnectionIdentity | null | undefined,
): boolean {
  return Boolean(left && right && left.generation === right.generation && left.epoch === right.epoch);
}

export function markSessionInvalid(
  session: ProviderSession | undefined,
  identity: McpConnectionIdentity | null,
  error: unknown,
): void {
  if (!(error instanceof UnauthorizedError) && !/unauthorized|connection closed/i.test(String((error as Error)?.message))) return;
  if (!sameConnection(session?.identity, identity)) return;
  session!.state = "offline";
  session!.detail = "MCP_SESSION_INVALID";
}

/** Pinned @modelcontextprotocol/sdk 1.29 retry-exhaustion contract. */
export function isTerminalTransportError(error: unknown): boolean {
  return String((error as Error)?.message ?? error).startsWith("Maximum reconnection attempts (");
}

export async function runBounded<T>(
  values: readonly T[],
  limit: number,
  worker: (value: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const next = async (): Promise<void> => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      const value = values[index];
      if (value === undefined) continue;
      await worker(value);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, () => next()));
}
