import { readFile } from "node:fs/promises";
import type { MediaKind, MediaModelSpec, MediaProviderAdapter, MediaTask } from "./contract.js";
import { BUILTIN_MEDIA_ADAPTERS } from "./adapters.js";

export const MEDIA_ROUTING_POLICIES = ["direct-first", "cheapest", "subscription-first"] as const;
export type MediaRoutingPolicy = (typeof MEDIA_ROUTING_POLICIES)[number];
export type MediaRoutingPolicySource = "env" | "config" | "default";

export function parseMediaRoutingPolicy(raw: unknown): MediaRoutingPolicy | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return (MEDIA_ROUTING_POLICIES as readonly string[]).includes(trimmed) ? (trimmed as MediaRoutingPolicy) : undefined;
}

export function resolveRoutingPolicy(
  fileConfig: Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { policy: MediaRoutingPolicy; source: MediaRoutingPolicySource } {
  const fromEnv = parseMediaRoutingPolicy(env.IMA2_MEDIA_ROUTING_POLICY);
  if (fromEnv) return { policy: fromEnv, source: "env" };
  const mediaCfg = fileConfig?.media;
  const rawConfig = mediaCfg && typeof mediaCfg === "object" && !Array.isArray(mediaCfg)
    ? (mediaCfg as Record<string, unknown>).routingPolicy
    : undefined;
  const fromConfig = parseMediaRoutingPolicy(rawConfig);
  if (fromConfig) return { policy: fromConfig, source: "config" };
  return { policy: "direct-first", source: "default" };
}

export async function loadRoutingPolicy(
  configFile: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ policy: MediaRoutingPolicy; source: MediaRoutingPolicySource }> {
  let fileConfig: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(configFile, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fileConfig = parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable config falls back to env/default.
  }
  return resolveRoutingPolicy(fileConfig, env);
}

export interface MediaRouteCandidate {
  adapter: MediaProviderAdapter;
  spec: MediaModelSpec;
}

export interface MediaCatalogModel {
  id: string;
  label: string;
  vendor: string;
  kind: MediaKind;
  /** Union of the tasks every route supports. */
  tasks: readonly MediaTask[];
  /** Direct routes first, then aggregators; registration order within each. */
  candidates: readonly MediaRouteCandidate[];
}

export type MediaRouteErrorCode =
  | "MEDIA_MODEL_UNKNOWN"
  | "MEDIA_ROUTE_UNKNOWN"
  | "MEDIA_TASK_UNSUPPORTED"
  | "MEDIA_KEY_MISSING";

export type MediaRouteSelection =
  | { ok: true; adapter: MediaProviderAdapter; spec: MediaModelSpec }
  | { ok: false; code: MediaRouteErrorCode; status: number; message: string; candidates: readonly string[] };

const ADAPTER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function groupModels(adapters: readonly MediaProviderAdapter[]): Map<string, MediaRouteCandidate[]> {
  const byId = new Map<string, MediaRouteCandidate[]>();
  for (const adapter of adapters) {
    for (const spec of adapter.listModels()) {
      const list = byId.get(spec.id) ?? [];
      if (list.some((c) => c.adapter.id === adapter.id)) {
        throw new Error(`media adapter ${adapter.id} lists model ${spec.id} twice`);
      }
      list.push({ adapter, spec });
      byId.set(spec.id, list);
    }
  }
  return byId;
}

function toCatalogModel(id: string, candidates: MediaRouteCandidate[]): MediaCatalogModel {
  const ordered = [
    ...candidates.filter((c) => c.adapter.route === "direct"),
    ...candidates.filter((c) => c.adapter.route !== "direct"),
  ];
  const first = ordered[0]!.spec;
  const tasks = [...new Set(ordered.flatMap((c) => c.spec.tasks))];
  return { id, label: first.label, vendor: first.vendor, kind: first.kind, tasks, candidates: ordered };
}

const LIVE_PREFIX = /^[a-z0-9][a-z0-9-]*\/$/;

/**
 * Model id → route candidates. Compiled catalogs are grouped once from a fixed adapter list; an
 * adapter with liveModels is read on every lookup, under an id prefix reserved for it alone.
 */
export class MediaRegistry {
  private readonly adapters = new Map<string, MediaProviderAdapter>();
  private readonly models = new Map<string, MediaCatalogModel>();
  private readonly live: MediaProviderAdapter[] = [];
  private remoteSafe: MediaRegistry | undefined;
  private hostSessionsSafe: MediaRegistry | undefined;

  constructor(adapters: readonly MediaProviderAdapter[]) {
    for (const adapter of adapters) {
      if (!ADAPTER_ID.test(adapter.id)) throw new Error(`invalid media adapter id: ${adapter.id}`);
      if (this.adapters.has(adapter.id)) throw new Error(`duplicate media adapter id: ${adapter.id}`);
      this.adapters.set(adapter.id, adapter);
      if (adapter.liveModels) this.addLive(adapter);
    }
    for (const [id, candidates] of groupModels(adapters.filter((adapter) => !adapter.liveModels))) {
      const owner = this.live.find((adapter) => id.startsWith(adapter.liveModels!.idPrefix));
      if (owner) throw new Error(`media model ${id} uses the id prefix reserved for ${owner.id}`);
      this.models.set(id, toCatalogModel(id, candidates));
    }
  }

  private addLive(adapter: MediaProviderAdapter): void {
    const prefix = adapter.liveModels!.idPrefix;
    if (!LIVE_PREFIX.test(prefix)) throw new Error(`invalid live model id prefix for ${adapter.id}: ${prefix}`);
    if (this.live.some((other) => other.liveModels!.idPrefix === prefix)) throw new Error(`duplicate live model id prefix: ${prefix}`);
    this.live.push(adapter);
  }

  /** A live adapter's current models. An id outside its prefix, or a repeat, is not a model of this catalog. */
  private liveModelsOf(adapter: MediaProviderAdapter): MediaCatalogModel[] {
    const seen = new Set<string>();
    const out: MediaCatalogModel[] = [];
    for (const spec of adapter.listModels()) {
      if (!spec.id.startsWith(adapter.liveModels!.idPrefix) || seen.has(spec.id)) continue;
      seen.add(spec.id);
      out.push(toCatalogModel(spec.id, [{ adapter, spec }]));
    }
    return out;
  }

  listAdapters(): readonly MediaProviderAdapter[] {
    return [...this.adapters.values()];
  }

  /**
   * The same catalog without "local" routes, for a server other people reach over the network: a
   * local route drives hardware and addresses on this machine's side of the firewall.
   */
  withoutLocal(): MediaRegistry {
    this.remoteSafe ??= new MediaRegistry(this.listAdapters().filter((adapter) => adapter.route !== "local"));
    return this.remoteSafe;
  }

  /**
   * The same catalog without "local", "mcp" or "session" routes, for a shared web server: neither
   * local hardware nor the host user's signed-in MCP or OAuth sessions may be exposed to remote users.
   */
  withoutHostSessions(): MediaRegistry {
    this.hostSessionsSafe ??= new MediaRegistry(
      this.listAdapters().filter((adapter) => adapter.route !== "local" && adapter.route !== "mcp" && adapter.route !== "session"),
    );
    return this.hostSessionsSafe;
  }

  getAdapter(id: string): MediaProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  listModels(kind?: MediaKind): readonly MediaCatalogModel[] {
    const all = [...this.models.values(), ...this.live.flatMap((adapter) => this.liveModelsOf(adapter))];
    return kind ? all.filter((m) => m.kind === kind) : all;
  }

  getModel(id: string): MediaCatalogModel | undefined {
    const compiled = this.models.get(id);
    if (compiled) return compiled;
    const owner = this.live.find((adapter) => id.startsWith(adapter.liveModels!.idPrefix));
    return owner ? this.liveModelsOf(owner).find((model) => model.id === id) : undefined;
  }
}

function routeError(code: MediaRouteErrorCode, status: number, message: string, candidates: readonly string[] = []): MediaRouteSelection {
  return { ok: false, code, status, message, candidates };
}

/** Lowest published price of a route, in the unit this kind of model is normally sold by when one is listed. */
function lowestPrice(spec: MediaModelSpec): number {
  const unit = spec.kind === "image" ? "image" : "second";
  const comparable = spec.pricing.some((price) => price.unit === unit) ? spec.pricing.filter((price) => price.unit === unit) : spec.pricing;
  return comparable.reduce((min, price) => Math.min(min, price.usd), Number.POSITIVE_INFINITY);
}

/** Lowest finite published price; tie-breaks direct before non-direct, then registry order. */
function cheapestPriced(list: readonly MediaRouteCandidate[]): MediaRouteCandidate | undefined {
  let best: { candidate: MediaRouteCandidate; usd: number } | undefined;
  for (const candidate of list) {
    const usd = lowestPrice(candidate.spec);
    if (!Number.isFinite(usd)) continue;
    if (
      !best ||
      usd < best.usd ||
      (usd === best.usd && candidate.adapter.route === "direct" && best.candidate.adapter.route !== "direct")
    ) {
      best = { candidate, usd };
    }
  }
  return best?.candidate;
}

/**
 * The one answer to "which route runs when none is named", governed by the active routing policy:
 * - "direct-first" (default): first keyed direct route, else cheapest keyed route (unpriced last).
 * - "cheapest": lowest finite published price across all keyed routes (direct tie-break), else first keyed.
 * - "subscription-first": first keyed session route, else first keyed MCP route, else cheapest keyed.
 *
 * A "local" route takes no special place in this order and needs none: a local model is its own
 * catalog entry under a reserved id prefix (comfy/<workflow>), so it is never a second route to a
 * model a paid route also serves. Choosing that model is the explicit choice to run locally, and its
 * one keyless route is then the answer here.
 */
export function preferredCandidate(
  candidates: readonly MediaRouteCandidate[],
  hasKey: (adapter: MediaProviderAdapter) => boolean,
  policy: MediaRoutingPolicy = "direct-first",
): MediaRouteCandidate | undefined {
  const keyed = candidates.filter((c) => hasKey(c.adapter));
  if (keyed.length === 0) return undefined;
  if (policy === "cheapest") {
    return cheapestPriced(keyed) ?? keyed[0];
  }
  if (policy === "subscription-first") {
    const session = keyed.find((c) => c.adapter.route === "session");
    if (session) return session;
    const mcp = keyed.find((c) => c.adapter.route === "mcp");
    if (mcp) return mcp;
    return cheapestPriced(keyed) ?? keyed[0];
  }
  const direct = keyed.find((c) => c.adapter.route === "direct");
  if (direct) return direct;
  return cheapestPriced(keyed) ?? keyed[0];
}

/**
 * Route rule (plan 261126): an explicit adapter is used as-is; otherwise preferredCandidate picks
 * among the routes that can do the task. A route without a key is never chosen silently, and
 * nothing here falls back after a failure.
 */
export function selectMediaRoute(
  model: MediaCatalogModel | undefined,
  options: {
    modelId: string;
    adapterId?: string | undefined;
    task: MediaTask;
    hasKey: (adapter: MediaProviderAdapter) => boolean;
    policy?: MediaRoutingPolicy | undefined;
  },
): MediaRouteSelection {
  if (!model) return routeError("MEDIA_MODEL_UNKNOWN", 404, `Unknown media model: ${options.modelId}`);
  const ids = model.candidates.map((c) => c.adapter.id);
  if (options.adapterId) {
    const chosen = model.candidates.find((c) => c.adapter.id === options.adapterId);
    if (!chosen) return routeError("MEDIA_ROUTE_UNKNOWN", 400, `${model.id} is not available through ${options.adapterId}`, ids);
    if (!chosen.spec.tasks.includes(options.task)) {
      return routeError("MEDIA_TASK_UNSUPPORTED", 400, `${model.id} via ${chosen.adapter.id} does not support ${options.task}`, ids);
    }
    if (!options.hasKey(chosen.adapter)) {
      const msg = chosen.adapter.route === "session"
        ? `Sign in to ${chosen.adapter.label} to use ${chosen.adapter.id}`
        : chosen.adapter.route === "mcp"
          ? `Connect ${chosen.adapter.label} to use ${chosen.adapter.id}`
          : `No key saved for ${chosen.adapter.label}`;
      return routeError("MEDIA_KEY_MISSING", 400, msg, [chosen.adapter.id]);
    }
    return { ok: true, adapter: chosen.adapter, spec: chosen.spec };
  }
  const capable = model.candidates.filter((c) => c.spec.tasks.includes(options.task));
  if (capable.length === 0) return routeError("MEDIA_TASK_UNSUPPORTED", 400, `${model.id} does not support ${options.task}`, ids);
  const keyed = preferredCandidate(capable, options.hasKey, options.policy);
  if (!keyed) {
    const names = capable.map((c) => c.adapter.id);
    const allSession = capable.every((c) => c.adapter.route === "session");
    const allMcp = capable.every((c) => c.adapter.route === "mcp");
    const msg = allSession
      ? `Sign in to a session route for ${model.id} (${names.join(", ")})`
      : allMcp
        ? `Connect an MCP route for ${model.id} (${names.join(", ")})`
        : `No key saved for any route to ${model.id} (${names.join(", ")})`;
    return routeError("MEDIA_KEY_MISSING", 400, msg, names);
  }
  return { ok: true, adapter: keyed.adapter, spec: keyed.spec };
}

let activeRegistry: MediaRegistry | null = null;

export function getMediaRegistry(): MediaRegistry {
  activeRegistry ??= new MediaRegistry(BUILTIN_MEDIA_ADAPTERS);
  return activeRegistry;
}
