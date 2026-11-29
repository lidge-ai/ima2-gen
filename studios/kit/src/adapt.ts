/**
 * Translates the server's wire shapes (wire.ts) into the UI-facing kit types
 * (types.ts) and back. Pure functions; client.ts does the I/O.
 */
import { wireRef } from "./elements.ts";
import { compareRoutesByPolicy } from "./routing.ts";
import type { Catalog, CatalogModel, CatalogProvider, Job, JobError, KeyStatus, MediaModelSpec, MediaQuote, MediaRoutingPolicy, MediaSubmitBody, SubmitInput } from "./types.ts";
import type { WireAdapter, WireCatalog, WireJob, WireMediaEstimate, WireModel, WireRoute } from "./wire.ts";
import { tidyResolutions } from "./resolutions.ts";

/* ---------- catalog and keys ---------- */

/** Lists merged from several routes read in order: shortest clip first, each resolution once by size. */
function unionParams(routes: readonly WireRoute[]): MediaModelSpec["params"] {
  const out: Record<string, unknown> = {};
  for (const route of routes) {
    for (const [key, value] of Object.entries(route.params)) {
      // What a task needs is a property of one route's form, not of the model: read it from routeParams.
      if (key === "inputs" || key === "options") continue;
      const prev = out[key];
      if (Array.isArray(value)) out[key] = [...new Set([...((prev as unknown[]) ?? []), ...value])];
      else if (typeof value === "number") out[key] = Math.max(Number(prev ?? 0), value);
      else if (typeof value === "boolean") out[key] = Boolean(prev) || value;
    }
  }
  if (Array.isArray(out.durationsSec)) out.durationsSec = [...(out.durationsSec as number[])].sort((a, b) => a - b);
  if (Array.isArray(out.resolutions)) out.resolutions = tidyResolutions(out.resolutions as string[]);
  return out as MediaModelSpec["params"];
}

function toModel(model: WireModel, policy: MediaRoutingPolicy = "direct-first"): CatalogModel {
  const byPolicy = compareRoutesByPolicy<WireRoute>(model.kind, policy);
  const routes = [...model.routes].sort((a, b) => Number(b.hasKey) - Number(a.hasKey) || byPolicy(a, b));
  return {
    id: model.id,
    vendor: model.vendor,
    ...nameParts(model.label),
    kind: model.kind,
    tasks: model.tasks,
    params: unionParams(routes),
    routes: routes.map((r) => ({
      providerId: r.adapter, route: r.route, label: r.label, upstreamId: r.upstreamId,
      pricing: r.pricing, docsUrl: r.docsUrl, keyConfigured: r.hasKey, tasks: r.tasks,
      ...(r.keyless ? { keyless: true } : {}),
      ...(r.mcpProvider ? { mcpProvider: r.mcpProvider } : {}),
      ...(r.sessionProvider ? { sessionProvider: r.sessionProvider } : {}),
    })),
    routeParams: Object.fromEntries(routes.map((r) => [r.adapter, r.params])),
    defaultRoute: model.defaultRoute,
  };
}

/**
 * Catalog labels mark a model being retired with a suffix ("GPT Image 2 (deprecated)"). The name is
 * kept clean everywhere; screens that choose a model read retiring and show their own badge.
 */
const RETIRING = new Set(["deprecated", "legacy", "retiring"]);

export function nameParts(label: string): { label: string; retiring?: true } {
  // Plain string checks (no backtracking regex on catalog text).
  const text = label.trimEnd();
  const open = text.lastIndexOf("(");
  if (!text.endsWith(")") || open <= 0) return { label };
  const word = text.slice(open + 1, -1).trim().toLowerCase();
  const name = text.slice(0, open).trimEnd();
  return RETIRING.has(word) && name ? { label: name, retiring: true } : { label };
}

function toProvider(a: WireAdapter): CatalogProvider {
  return {
    id: a.id, label: a.label, route: a.route, keyVocabulary: a.keyVocabulary, consoleUrl: a.consoleUrl,
    ...(a.keyPrefix ? { keyPrefix: a.keyPrefix } : {}),
    keyConfigured: a.hasKey,
    ...(a.keyless ? { keyless: true } : {}),
    ...(a.mcpProvider ? { mcpProvider: a.mcpProvider } : {}),
    ...(a.mcpState ? { mcpState: a.mcpState } : {}),
    ...(a.mcpExecutable !== undefined ? { mcpExecutable: a.mcpExecutable } : {}),
    ...(a.mcpLockReason ? { mcpLockReason: a.mcpLockReason } : {}),
    ...(a.sessionProvider ? { sessionProvider: a.sessionProvider } : {}),
    ...(a.sessionState ? { sessionState: a.sessionState } : {}),
    ...(a.sessionLoginCommand ? { sessionLoginCommand: a.sessionLoginCommand } : {}),
    extraFields: a.extraFields.map((f) => ({ name: f.name, secret: f.secret, required: f.required })),
  };
}

export function toCatalog(wire: WireCatalog): Catalog {
  const routingPolicy = wire.routingPolicy;
  return {
    models: wire.models.map((m) => toModel(m, routingPolicy)),
    providers: wire.adapters.map(toProvider),
    ...(routingPolicy ? { routingPolicy } : {}),
  };
}

/** One status per key vocabulary, built from the catalog's adapter list (several adapters can share a key). */
export function toKeyStatuses(wire: WireCatalog): KeyStatus[] {
  const byVocab = new Map<string, WireAdapter[]>();
  // Keyless lanes (local servers), MCP account lanes and OAuth session lanes have no API key to paste or show a status for.
  for (const a of wire.adapters.filter((adapter) => !adapter.keyless && !adapter.mcpProvider && adapter.route !== "mcp" && !adapter.sessionProvider && adapter.route !== "session")) {
    byVocab.set(a.keyVocabulary, [...(byVocab.get(a.keyVocabulary) ?? []), a]);
  }
  return [...byVocab.entries()].map(([vocab, adapters]) => {
    const first = adapters[0]!;
    const source = first.keySource === "env" ? "env" : first.keySource === "config" ? "config" : null;
    return {
      keyVocabulary: vocab,
      providerIds: adapters.map((a) => a.id),
      configured: adapters.some((a) => a.hasKey),
      source,
      extraFields: first.extraFields.map((f) => ({ name: f.name, secret: f.secret, required: f.required, configured: f.configured })),
    };
  });
}

/* ---------- submit ---------- */

function wireInput(input: SubmitInput): Record<string, string> {
  return "inputId" in input ? { role: input.role, ...wireRef(input.inputId) } : { role: input.role, url: input.url };
}

export function toWireSubmit(body: MediaSubmitBody, sessionId?: string): Record<string, unknown> {
  const { provider, clientRequestId, inputs, ...rest } = body;
  return {
    ...rest,
    ...(provider ? { adapter: provider } : {}),
    ...(clientRequestId ? { requestId: clientRequestId } : {}),
    ...(sessionId ? { sessionId } : {}),
    inputs: inputs.map(wireInput),
  };
}

/* ---------- jobs ---------- */

const iso = (ms: number | undefined) => new Date(ms ?? Date.now()).toISOString();

function terminalStatus(status: string): Job["status"] {
  if (status === "completed" || status === "succeeded") return "succeeded";
  if (status === "canceled" || status === "cancelled") return "canceled";
  return "failed";
}

/** A job record from GET /api/media/jobs. Outputs arrive only through events and history. */
export function fromWireJob(wire: WireJob): Job {
  const meta = wire.meta ?? {};
  const str = (k: string) => (typeof meta[k] === "string" ? (meta[k] as string) : undefined);
  const status: Job["status"] = wire.status ? terminalStatus(wire.status) : wire.phase === "queued" ? "queued" : "running";
  const job: Job = {
    jobId: wire.requestId,
    kind: wire.kind === "workflow" ? "workflow" : "media",
    target: str("model") ?? str("workflow") ?? "",
    status,
    createdAt: iso(wire.startedAt),
    updatedAt: iso(wire.finishedAt ?? wire.phaseAt ?? wire.startedAt),
    request: { prompt: wire.prompt ?? "" } as MediaSubmitBody,
    outputs: [],
  };
  const provider = str("adapter");
  if (provider) job.provider = provider;
  // A finished job is complete whether its progress came from events or only from this record.
  if (status === "succeeded") job.progress = 1;
  if (status === "failed" && wire.errorCode) {
    // The live "error" event carries the category; a record read back after a reload only has it
    // when the server stored it in meta. Without it the card falls back to the generic message.
    const category = CATEGORIES.find((c) => c === str("category")) ?? "unknown";
    job.error = { code: wire.errorCode, message: wire.errorCode, category, retryable: meta.retryable === true };
  }
  return job;
}

const CATEGORIES: readonly JobError["category"][] = [
  "auth", "quota", "rate-limit", "invalid-request", "moderation", "not-found", "upstream", "timeout", "unknown",
];

/* ---------- estimates ---------- */

/** The server's quote as it came, checked for shape; anything unrecognised reads "unknown", never a figure. */
export function toQuote(wire: WireMediaEstimate["quote"] | undefined): MediaQuote {
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const unit = typeof wire?.unit === "string" ? wire.unit : "";
  switch (wire?.state) {
    case "exact":
    case "from":
      return num(wire.usd) && num(wire.quantity) && wire.price
        ? { state: wire.state, usd: wire.usd, unit, quantity: wire.quantity, price: wire.price }
        : { state: "unknown" };
    case "range":
      return num(wire.min) && num(wire.max) && num(wire.quantity)
        ? { state: "range", min: wire.min, max: wire.max, unit, quantity: wire.quantity }
        : { state: "unknown" };
    case "usage":
      return { state: "usage", unit };
    case "unpriced":
    case "local":
    case "account":
      return { state: wire.state };
    default:
      return { state: "unknown" };
  }
}
