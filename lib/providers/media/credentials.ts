import { readFile } from "node:fs/promises";
import {
  listProviders,
  readCustomMcpProvidersFromConfig,
  type CustomMcpProviderConfig,
} from "../../mcp/providerRegistry.js";
import type { McpConnectionState } from "../../mcp/types.js";
import { readCustomByokProviders, resolvePolymorphicSecret } from "./custom/store.js";
import type {
  MediaCredentialSpec,
  MediaMcpConnectionManager,
  MediaProviderAdapter,
  MediaSessionProviderSnapshot,
  MediaSessionState,
} from "./contract.js";

export type MediaKeySource = "env" | "config" | "none";

export interface McpProviderStateSnapshot {
  state: McpConnectionState;
  executable: boolean;
  lockReason?: string;
}

export interface ResolvedMediaCredential {
  apiKey: string | undefined;
  source: MediaKeySource;
  extra: Record<string, string>;
  extraSources: Record<string, MediaKeySource>;
  /** Required extra fields with no value. */
  missingExtra: string[];
  /** Every secret value, for redaction. */
  secrets: string[];
  /** A secret extra field has a value (some vendors authenticate with an access-key pair alone). */
  hasSecretExtra: boolean;
  /** The route needs no key (MediaCredentialSpec.keyless). */
  keyless: boolean;
  /** Live connected & executable MCP session backing this adapter. */
  mcpConnected?: boolean;
  mcpState?: McpConnectionState;
  mcpExecutable?: boolean;
  mcpLockReason?: string;
  /** Signed-in OAuth session backing this adapter. */
  sessionReady?: boolean;
  sessionState?: MediaSessionState;
  sessionLoginCommand?: string;
}

export interface MediaKeyLookup {
  env: Readonly<Record<string, string | undefined>>;
  fileConfig: Readonly<Record<string, unknown>>;
  mcpProviders?: Readonly<Record<string, McpProviderStateSnapshot>>;
  sessionProviders?: Readonly<Record<string, MediaSessionProviderSnapshot>>;
}

/** Legacy vocabularies keep the key names the server already reads (routes/keys.ts). */
export const LEGACY_KEY_VOCABULARIES = ["openai", "xai", "gemini", "atlascloud", "minimax", "nai", "vertex"] as const;

export async function readConfigFileSafe(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function storedExtras(fileConfig: Readonly<Record<string, unknown>>, vocabulary: string): Record<string, unknown> {
  const all = fileConfig.mediaKeyExtras;
  if (!all || typeof all !== "object") return {};
  const mine = (all as Record<string, unknown>)[vocabulary];
  return mine && typeof mine === "object" ? mine as Record<string, unknown> : {};
}

function resolveApiKey(spec: MediaCredentialSpec, lookup: MediaKeyLookup): { apiKey?: string; source: MediaKeySource } {
  for (const name of spec.envVars) {
    const v = nonEmpty(lookup.env[name]);
    if (v) return { apiKey: v, source: "env" };
  }
  const fromFile = nonEmpty(lookup.fileConfig[spec.configKey]);
  if (fromFile) return { apiKey: fromFile, source: "config" };
  const custom = readCustomByokProviders(lookup.fileConfig).find((p) => p.id === spec.keyVocabulary);
  if (custom?.apiKey) {
    const resolved = resolvePolymorphicSecret(custom.apiKey, lookup.env);
    if (resolved.value) return { apiKey: resolved.value, source: resolved.source };
  }
  return { source: "none" };
}

function snapshotMcpProvider(
  providerId: string,
  mcpManager?: MediaMcpConnectionManager,
  customProviders?: readonly CustomMcpProviderConfig[],
): McpProviderStateSnapshot {
  const descriptor = listProviders([providerId], customProviders).find((entry) => entry.id === providerId);
  const executable = descriptor?.executable === true;
  let state: McpConnectionState = "disconnected";
  if (mcpManager) {
    try {
      state = mcpManager.status(providerId).state;
    } catch {
      state = "disconnected";
    }
  }
  return {
    state,
    executable,
    ...(descriptor?.lockReason ? { lockReason: descriptor.lockReason } : {}),
  };
}

function loadMcpSnapshots(
  mcpManager?: MediaMcpConnectionManager,
  customProviders?: readonly CustomMcpProviderConfig[],
): Record<string, McpProviderStateSnapshot> {
  const out: Record<string, McpProviderStateSnapshot> = {};
  for (const descriptor of listProviders([], customProviders)) {
    out[descriptor.id] = snapshotMcpProvider(descriptor.id, mcpManager, customProviders);
  }
  return out;
}

function resolveMcpCredential(providerId: string, lookup: MediaKeyLookup): ResolvedMediaCredential {
  const customProviders = readCustomMcpProvidersFromConfig(lookup.fileConfig);
  const snap = lookup.mcpProviders?.[providerId] ?? snapshotMcpProvider(providerId, undefined, customProviders);
  return {
    apiKey: undefined,
    source: "none",
    extra: {},
    extraSources: {},
    missingExtra: [],
    secrets: [],
    hasSecretExtra: false,
    keyless: false,
    mcpConnected: snap.state === "connected" && snap.executable,
    mcpState: snap.state,
    mcpExecutable: snap.executable,
    ...(snap.lockReason ? { mcpLockReason: snap.lockReason } : {}),
  };
}

const SESSION_LOGIN_COMMANDS: Readonly<Record<string, string>> = {
  "openai-oauth": "ima2 login",
  "xai-oauth": "ima2 grok login",
};

function resolveSessionCredential(providerId: string, lookup: MediaKeyLookup): ResolvedMediaCredential {
  const snap = lookup.sessionProviders?.[providerId];
  const loginCommand = snap?.loginCommand ?? SESSION_LOGIN_COMMANDS[providerId];
  return {
    apiKey: undefined,
    source: "none",
    extra: {},
    extraSources: {},
    missingExtra: [],
    secrets: [],
    hasSecretExtra: false,
    keyless: false,
    sessionReady: snap?.ready === true,
    sessionState: snap?.state ?? "not_logged_in",
    ...(loginCommand ? { sessionLoginCommand: loginCommand } : {}),
  };
}

/** env first, then config.json; extra fields from their own env var, then config.mediaKeyExtras. */
export function resolveMediaCredential(spec: MediaCredentialSpec, lookup: MediaKeyLookup): ResolvedMediaCredential {
  if (spec.mcpProvider) return resolveMcpCredential(spec.mcpProvider, lookup);
  if (spec.sessionProvider) return resolveSessionCredential(spec.sessionProvider, lookup);
  const key = resolveApiKey(spec, lookup);
  const stored = storedExtras(lookup.fileConfig, spec.keyVocabulary);
  const extra: Record<string, string> = {};
  const extraSources: Record<string, MediaKeySource> = {};
  const missingExtra: string[] = [];
  const secrets = key.apiKey ? [key.apiKey] : [];
  let hasSecretExtra = false;
  for (const field of spec.extraFields ?? []) {
    const fromEnv = nonEmpty(lookup.env[field.envVar]);
    const value = fromEnv ?? nonEmpty(stored[field.name]);
    extraSources[field.name] = fromEnv ? "env" : value ? "config" : "none";
    if (value) {
      extra[field.name] = value;
      if (field.secret) { secrets.push(value); hasSecretExtra = true; }
    } else if (field.required) {
      missingExtra.push(field.name);
    }
  }
  return { apiKey: key.apiKey, source: key.source, extra, extraSources, missingExtra, secrets, hasSecretExtra, keyless: spec.keyless === true };
}

/**
 * Usable when the main key or any secret extra field is set (L2: Kling's newer API key and
 * Tencent's SecretId/SecretKey are extras), and no required extra is missing. The adapter
 * reports a credential its chosen endpoint still lacks as its own auth error.
 * A keyless route, a live connected executable MCP session, or a signed-in OAuth session is also usable.
 */
export function credentialReady(resolved: ResolvedMediaCredential): boolean {
  if (resolved.keyless) return true;
  if (resolved.mcpConnected) return resolved.missingExtra.length === 0;
  if (resolved.sessionReady) return resolved.missingExtra.length === 0;
  return (Boolean(resolved.apiKey) || resolved.hasSecretExtra) && resolved.missingExtra.length === 0;
}

/** One key-store entry per vocabulary; the first registered adapter defines it. Keyless, MCP and session routes have no entry. */
export function mediaKeyVocabularies(adapters: readonly MediaProviderAdapter[]): Map<string, MediaProviderAdapter> {
  const out = new Map<string, MediaProviderAdapter>();
  for (const adapter of adapters) {
    if (adapter.credential.keyless || Boolean(adapter.credential.mcpProvider) || Boolean(adapter.credential.sessionProvider)) continue;
    if (!out.has(adapter.credential.keyVocabulary)) out.set(adapter.credential.keyVocabulary, adapter);
  }
  return out;
}

/** Resolves credentials for many adapters against one env + config + MCP + session snapshot. */
export class MediaKeySnapshot {
  private readonly cache = new Map<string, ResolvedMediaCredential>();
  constructor(private readonly lookup: MediaKeyLookup) {}

  static async load(
    configFile: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
    mcpManager?: MediaMcpConnectionManager,
    sessionSnapshot?: Readonly<Record<string, MediaSessionProviderSnapshot>>,
  ): Promise<MediaKeySnapshot> {
    const fileConfig = await readConfigFileSafe(configFile);
    const customProviders = readCustomMcpProvidersFromConfig(fileConfig);
    return new MediaKeySnapshot({
      env,
      fileConfig,
      mcpProviders: loadMcpSnapshots(mcpManager, customProviders),
      ...(sessionSnapshot ? { sessionProviders: sessionSnapshot } : {}),
    });
  }

  resolve(adapter: MediaProviderAdapter): ResolvedMediaCredential {
    const hit = this.cache.get(adapter.id);
    if (hit) return hit;
    const resolved = resolveMediaCredential(adapter.credential, this.lookup);
    this.cache.set(adapter.id, resolved);
    return resolved;
  }

  hasKey(adapter: MediaProviderAdapter): boolean {
    return credentialReady(this.resolve(adapter));
  }
}
