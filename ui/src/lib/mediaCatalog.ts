import { jsonFetch } from "./api-core";
import type { MediaRoutingPolicy } from "./mediaRoutes";

export type { MediaRoutingPolicy };

export interface MediaLogo {
  id: string;
  name: string;
  urls: { primary?: string; dark?: string; light?: string; mark?: string };
  source: string | null;
}

export interface MediaPrice {
  unit: string;
  usd: number;
  variant?: string;
  source: string;
  checkedAt: string;
}

export type MediaKind = "image" | "video" | "audio";

/** A vendorOptions key the route declares as a setting. "voice" takes an id from GET /api/media/voices. */
export interface MediaOptionSpec {
  name: string;
  type: "enum" | "text" | "boolean" | "voice";
  values?: readonly string[];
  required?: boolean;
  tasks?: readonly string[];
  maxLength?: number;
}

/** One media input a task needs on a route. */
export interface MediaInputRequirement { role: string; min: number; max: number; tasks?: readonly string[] }

/** The common fields one task takes on one route, where that differs from the route's lists. */
export interface MediaTaskFields {
  accepts: readonly string[];
  requires?: readonly string[];
  durationsSec?: readonly number[];
  resolutions?: readonly string[];
  aspectRatios?: readonly string[];
}

export interface MediaParams {
  durationsSec?: readonly number[];
  /** A free length in seconds instead of a list (audio). */
  durationRange?: { minSec: number; maxSec: number; tasks?: readonly string[]; required?: boolean };
  resolutions?: readonly string[];
  aspectRatios?: readonly string[];
  /** Quality tiers this route prices separately, in the provider's spelling. */
  qualities?: readonly string[];
  maxReferenceImages?: number;
  maxReferenceVideos?: number;
  nativeAudio?: boolean;
  negativePrompt?: boolean;
  seed?: boolean;
  inputs?: readonly MediaInputRequirement[];
  options?: readonly MediaOptionSpec[];
  taskFields?: Readonly<Record<string, MediaTaskFields>>;
}

export type MediaRouteKind = "direct" | "aggregator" | "local" | "mcp" | "session";

export type MediaMcpState = "disconnected" | "connecting" | "auth_required" | "connected" | "offline" | "error";

export type MediaSessionState = "ready" | "not_logged_in" | "reauth_required";

export interface MediaRoute {
  adapter: string;
  /** "local" runs on the user's own machine; "mcp" runs on a connected MCP account; "session" runs on a signed-in OAuth session. */
  route: MediaRouteKind;
  label: string;
  logo: MediaLogo | null;
  upstreamId: string;
  tasks: readonly string[];
  params: MediaParams;
  /** The route's resolutions with the catalog's label for each: value is what the provider is sent. */
  resolutionOptions?: readonly { value: string; label: string }[];
  pricing: readonly MediaPrice[];
  docsUrl: string;
  hasKey: boolean;
  keyless?: boolean;
  mcpProvider?: string;
  sessionProvider?: string;
}

export interface MediaModel {
  id: string;
  label: string;
  vendor: string;
  logo: MediaLogo | null;
  kind: MediaKind;
  tasks: readonly string[];
  routes: readonly MediaRoute[];
  defaultRoute: string | null;
  /** The provider is retiring this model; only the model window says so. */
  retiring?: boolean;
}

/** A provider lane as the catalog lists it; never contains a key value. */
export interface MediaAdapter {
  id: string;
  label: string;
  route: MediaRouteKind;
  logo: MediaLogo | null;
  keyVocabulary: string;
  consoleUrl: string;
  keyPrefix: string | null;
  hasKey: boolean;
  keyless?: boolean;
  keySource?: string;
  maskedKey?: string | null;
  extraFields: { name: string; secret: boolean; required: boolean; configured?: boolean; source?: string; value?: string | null }[];
  mcpProvider?: string;
  mcpState?: MediaMcpState;
  mcpExecutable?: boolean;
  mcpLockReason?: string;
  sessionProvider?: string;
  sessionState?: MediaSessionState;
  sessionLoginCommand?: string;
}

const RETIRING: readonly string[] = ["deprecated", "legacy", "retiring"];

/**
 * Catalog labels mark a model being retired with a suffix ("GPT Image 2 (deprecated)"). The name is shown
 * clean everywhere; the model window reads the flag and shows its own badge (studios/kit does the same).
 */
export function modelName(label: string): { label: string; retiring: boolean } {
  const text = label.trimEnd();
  const open = text.lastIndexOf("(");
  if (!text.endsWith(")") || open <= 0) return { label, retiring: false };
  const name = text.slice(0, open).trimEnd();
  return RETIRING.includes(text.slice(open + 1, -1).trim().toLowerCase()) && name ? { label: name, retiring: true } : { label, retiring: false };
}

/** Catalog models with clean names; a model that is not retiring carries no flag. */
export function namedModels(models: readonly MediaModel[]): MediaModel[] {
  return models.map((model) => { const name = modelName(model.label); return name.retiring ? { ...model, label: name.label, retiring: true } : model; });
}

/** The sizes a route offers: the provider's value and the label the catalog gives it (the value itself from a server without labels). */
export function resolutionChoices(route: Pick<MediaRoute, "params" | "resolutionOptions">): { value: string; label: string }[] {
  if (route.resolutionOptions?.length) return route.resolutionOptions.map((option) => ({ value: option.value, label: option.label }));
  return (route.params.resolutions ?? []).map((value) => ({ value, label: value }));
}

/** How a saved resolution reads today: the catalog's label for that route when it still lists the value. */
export function resolutionShown(models: readonly MediaModel[], modelId: string | null | undefined, adapter: string | null | undefined, value: string): string {
  const route = models.find((model) => model.id === modelId)?.routes.find((entry) => entry.adapter === adapter);
  return (route ? resolutionChoices(route).find((option) => option.value === value)?.label : undefined) ?? value;
}

/** The maker's name: the catalog's logo entry when it has one, otherwise the id read as a name ("black-forest-labs" → "Black Forest Labs"). */
export function makerName(model: Pick<MediaModel, "vendor" | "logo">): string {
  if (model.logo?.name) return model.logo.name;
  return model.vendor.split(/[-_]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

export function fetchMediaCatalog(kind: MediaKind) {
  return jsonFetch<{ models: MediaModel[]; adapters: unknown[]; routingPolicy?: MediaRoutingPolicy }>(`/api/media/catalog?kind=${kind}`);
}

export function logoUrl(logo: MediaLogo | null | undefined): string | undefined {
  return logo?.urls.mark ?? logo?.urls.primary ?? logo?.urls.dark ?? logo?.urls.light;
}

/**
 * Plate behind the file logoUrl picks. Files are shown unaltered (no recolouring), so a
 * file drawn in white ink for dark backgrounds gets a dark plate and every other file a light one.
 */
export function logoPlate(logo: MediaLogo | null | undefined): "light" | "dark" {
  const url = logoUrl(logo);
  return url !== undefined && url === logo?.urls.dark ? "dark" : "light";
}

export function formatMediaPrice(price: MediaPrice): string {
  return `$${price.usd} / ${price.unit}${price.variant ? ` · ${price.variant}` : ""}`;
}

export function chooseMediaRoute(model: MediaModel, adapter?: string | null): MediaRoute | undefined {
  return model.routes.find((route) => route.adapter === (adapter ?? model.defaultRoute));
}

export function allowedMediaValue<T>(value: T | undefined, allowed: readonly T[] | undefined): T | undefined {
  return value !== undefined && allowed?.includes(value) ? value : undefined;
}
