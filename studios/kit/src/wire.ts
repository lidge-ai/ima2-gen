/**
 * Wire shapes of the ima2 server (lane L0, routes/media.ts, routes/workflows.ts,
 * routes/history.ts, routes/keys.ts). Only adapt.ts reads these; the rest of
 * the kit and every studio work with the UI-facing types in types.ts.
 */
import type {
  MediaKind, MediaModelSpec, MediaPrice, MediaProviderError, MediaRoutingPolicy, MediaRoutingPolicySource, MediaTask, WorkflowCredit, WorkflowText,
} from "./types.ts";

export interface WireLogo {
  id: string;
  name: string;
  urls: { primary?: string; dark?: string; light?: string; mark?: string };
  source?: string;
}

export type WireRouteKind = "direct" | "aggregator" | "local" | "mcp" | "session";

export type WireSessionState = "ready" | "not_logged_in" | "reauth_required";

export type WireMcpState = "disconnected" | "connecting" | "auth_required" | "connected" | "offline" | "error";

export interface WireMcpStatus {
  provider: string;
  state: WireMcpState;
  authorizationUrl?: string;
  detail?: string;
  toolCount?: number;
  connectedAt?: string;
}

export interface WireMcpProvider {
  id: string;
  endpoint: string;
  enabled: boolean;
  executable?: boolean;
  lockReason?: string;
  status: WireMcpStatus;
}

export interface WireRoute {
  adapter: string;
  route: WireRouteKind;
  label: string;
  logo?: WireLogo | null;
  upstreamId: string;
  tasks: readonly MediaTask[];
  params: MediaModelSpec["params"];
  pricing: readonly MediaPrice[];
  docsUrl: string;
  hasKey: boolean;
  /** The route needs no key (a local server); never asked for one. */
  keyless?: boolean;
  /** MCP provider id when route === "mcp". */
  mcpProvider?: string;
  /** OAuth session provider id when route === "session". */
  sessionProvider?: string;
}

export interface WireModel {
  id: string;
  label: string;
  vendor: string;
  logo?: WireLogo | null;
  kind: MediaKind;
  tasks: readonly MediaTask[];
  routes: readonly WireRoute[];
  defaultRoute: string | null;
}

export interface WireExtraField {
  name: string;
  secret: boolean;
  required: boolean;
  configured: boolean;
  source?: string;
  value?: string | null;
}

export interface WireAdapter {
  id: string;
  label: string;
  route: WireRouteKind;
  logo?: WireLogo | null;
  keyVocabulary: string;
  consoleUrl: string;
  keyPrefix: string | null;
  hasKey: boolean;
  keyless?: boolean;
  keySource: string | null;
  maskedKey?: string | null;
  extraFields: readonly WireExtraField[];
  modelCount: number;
  mcpProvider?: string;
  mcpState?: WireMcpState;
  mcpExecutable?: boolean;
  mcpLockReason?: string;
  sessionProvider?: string;
  sessionState?: WireSessionState;
  sessionLoginCommand?: string;
}

export interface WireCatalog {
  models: readonly WireModel[];
  adapters: readonly WireAdapter[];
  routingPolicy?: MediaRoutingPolicy;
}

export interface WireRoutingPolicy {
  policy: MediaRoutingPolicy;
  source: MediaRoutingPolicySource;
  choices: readonly MediaRoutingPolicy[];
}

export interface WireInput {
  ref: string;
  mimeType: string;
  bytes: number;
}

export interface WireAccepted {
  requestId: string;
  model?: string;
  adapter?: string;
  workflow?: string;
}

/** Inflight or terminal job record (lib/inflight.ts). */
export interface WireJob {
  requestId: string;
  kind: string;
  prompt?: string;
  meta?: Readonly<Record<string, unknown>>;
  startedAt: number;
  phase?: string;
  phaseAt?: number;
  status?: string;
  finishedAt?: number;
  errorCode?: string;
}

export interface WireOutput {
  filename: string;
  url: string;
  mediaType: MediaKind;
  mimeType: string;
  bytes: number;
}

export interface WireErrorBody {
  ok?: false;
  code?: string;
  error?: string;
  status?: number;
  category?: MediaProviderError["category"];
  retryable?: boolean;
  field?: string;
}

/* ---------- workflows (lib/workflows/types.ts) ---------- */

interface WireFieldBase {
  name: string;
  label: string;
  help?: string;
  required: boolean;
  /** Required unless the named field is given (required is then false). */
  requiredUnless?: string;
}
export type WireField =
  | (WireFieldBase & { type: "text"; maxLength: number; multiline?: boolean })
  | (WireFieldBase & { type: "enum"; options: readonly { value: string; label: string }[]; default?: string })
  | (WireFieldBase & { type: "integer"; min: number; max: number; default?: number })
  | (WireFieldBase & { type: "boolean"; default: boolean })
  | (WireFieldBase & { type: "media"; accept: MediaKind; min: number; max: number; minDurationSec?: number; maxDurationSec?: number })
  | (WireFieldBase & { type: "colors"; min: number; max: number })
  /** An ordered cut list: each shot is { prompt, durationSec } in whole seconds. */
  | (WireFieldBase & { type: "shots"; min: number; max: number; promptMaxLength: number });

export interface WireSlot {
  name: string;
  label: string;
  task: MediaTask;
  defaultModel: string;
  alternatives: readonly string[];
  tierModels?: Readonly<Record<string, string>>;
  defaultRoute?: string;
  /** One plain sentence for people: what the step does. */
  description?: string;
  /** Projects and papers the step follows (shown once per workflow, collapsed). */
  credits?: readonly WorkflowCredit[];
  available: Readonly<Record<string, boolean>>;
  /** model id -> can run now (a saved key, or the slot's signed-in session). Absent when the server cannot tell. */
  runnable?: Readonly<Record<string, boolean>>;
}

export interface WireWorkflow {
  id: string;
  label: string;
  description: string;
  fields: readonly WireField[];
  slots: readonly WireSlot[];
  tierField?: string;
  preset?: { label?: string; losses?: readonly { aspect?: string; detail?: string }[]; billingNote?: string };
  i18n?: Readonly<Record<string, WorkflowText>>;
}

export interface WireStepEstimate {
  stepId: string;
  model?: string;
  usd: number | null;
  source?: string;
  checkedAt?: string;
  note?: string;
  units?: { unit: MediaPrice["unit"]; quantity: number; variant?: string };
}

export interface WireStepSummary {
  id: string;
  label: string;
  kind: string;
  dependsOn: readonly string[];
  model?: string;
  route?: string;
  /** Workflow slot this media step fills (servers with step slots). */
  slot?: string;
  final: boolean;
  /** The label in other languages (ko today). */
  i18n?: Readonly<Record<string, { label?: string }>>;
}

export interface WireEstimateResponse {
  estimate: { usd: number; complete: boolean; steps: readonly WireStepEstimate[] };
  steps: readonly WireStepSummary[];
}

/* ---------- history (routes/history.ts) ---------- */

export interface WireHistoryRow {
  filename: string;
  url: string;
  thumb: string | null;
  mediaType: string;
  createdAt: number;
  prompt: string | null;
  model: string | null;
  provider: string | null;
  requestId: string | null;
  kind: string | null;
  isFavorite?: boolean;
  width?: number;
  height?: number;
  duration?: number;
  workflow?: string;
  folderId?: string | null;
  /** The route's adapter id and the request's settings, on results made through /api/media (lib/providers/media/runner.ts). */
  adapter?: string | null;
  media?: {
    task?: string; durationSec?: number | null; resolution?: string | null; aspectRatio?: string | null;
    audio?: boolean | null; quality?: string; inputRoles?: readonly string[];
  } | null;
}

export interface WireHistoryPage {
  items: readonly WireHistoryRow[];
  total: number;
  matched?: number;
  nextCursor: { before: number; beforeFilename: string } | { after: number; afterFilename: string } | null;
  facets?: { model?: readonly { value: string; count: number }[] };
}

/** POST /api/media/estimate answer (lib/providers/media/estimate.ts). Only the fields the studio reads. */
export interface WireMediaEstimate {
  model: string;
  adapter: string;
  route: WireRouteKind;
  usd: number | null;
  quote: { state: string; usd?: number; min?: number; max?: number; unit?: string; quantity?: number; price?: import("./types.ts").MediaPrice };
  local?: { expectedSec: number | null; basis: string; mayBill: boolean };
  note?: string;
}
