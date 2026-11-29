import { readCustomMcpProvidersFromConfig } from "../../../mcp/providerRegistry.js";
import type { MediaProviderAdapter } from "../contract.js";
import { createCustomMcpMediaAdapter } from "../mcp/custom.js";
import type { AssertPublicTarget } from "../mcp/shared.js";
import { MediaRegistry } from "../registry.js";
import { createOpenAICompatibleAdapter } from "./openaiCompat.js";
import type { DnsLookupFn } from "./ssrf.js";
import { readCustomByokProviders } from "./store.js";

export interface ResolveMediaRegistryOptions {
  webAccess?: boolean | undefined;
  dnsLookup?: DnsLookupFn | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  assertTarget?: AssertPublicTarget | undefined;
}

const cache = new WeakMap<MediaRegistry, { fingerprint: string; registry: MediaRegistry }>();

/**
 * Overlay validated custom BYOK + custom MCP adapters onto a base MediaRegistry.
 * B2: when webAccess is true, returns base.withoutHostSessions() with ZERO custom adapters.
 */
export function resolveMediaRegistry(
  base: MediaRegistry,
  fileConfig: Readonly<Record<string, unknown>>,
  options: ResolveMediaRegistryOptions = {},
): MediaRegistry {
  if (options.webAccess) {
    return base.withoutHostSessions();
  }
  const customByok = readCustomByokProviders(fileConfig);
  const customMcp = readCustomMcpProvidersFromConfig(fileConfig);
  if (customByok.length === 0 && customMcp.length === 0) {
    return base;
  }

  const canMemoize = !options.dnsLookup && !options.env && !options.assertTarget;
  const fingerprint = canMemoize ? JSON.stringify({ customByok, customMcp }) : "";
  if (canMemoize) {
    const cached = cache.get(base);
    if (cached && cached.fingerprint === fingerprint) return cached.registry;
  }

  const existingIds = new Set(base.listAdapters().map((adapter) => adapter.id));
  const reservedPrefixes = base.listAdapters()
    .map((adapter) => adapter.liveModels?.idPrefix)
    .filter((p): p is string => Boolean(p));

  const customAdapters: MediaProviderAdapter[] = [];
  const hasReservedModelPrefix = (adapter: MediaProviderAdapter): boolean =>
    adapter.listModels().some((m) => reservedPrefixes.some((prefix) => m.id.startsWith(prefix)));

  for (const cfg of customByok) {
    if (existingIds.has(cfg.id)) continue;
    try {
      const adapter = createOpenAICompatibleAdapter(cfg, { dnsLookup: options.dnsLookup, env: options.env });
      if (hasReservedModelPrefix(adapter)) continue;
      existingIds.add(adapter.id);
      customAdapters.push(adapter);
    } catch {
      continue;
    }
  }

  for (const cfg of customMcp) {
    if (existingIds.has(cfg.id)) continue;
    try {
      const adapter = createCustomMcpMediaAdapter(cfg, { assertTarget: options.assertTarget });
      if (hasReservedModelPrefix(adapter)) continue;
      existingIds.add(adapter.id);
      customAdapters.push(adapter);
    } catch {
      continue;
    }
  }

  if (customAdapters.length === 0) return base;
  let merged: MediaRegistry;
  try {
    merged = new MediaRegistry([...base.listAdapters(), ...customAdapters]);
  } catch {
    return base;
  }
  if (canMemoize) cache.set(base, { fingerprint, registry: merged });
  return merged;
}
