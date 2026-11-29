import type { MediaModel, MediaPrice, MediaRoute } from "./mediaCatalog";
import { routeTasks } from "./mediaTasks";

export const MEDIA_ROUTING_POLICIES = ["direct-first", "cheapest", "subscription-first"] as const;
export type MediaRoutingPolicy = (typeof MEDIA_ROUTING_POLICIES)[number];

/** Lowest published price of a route, in the unit this kind of model is normally sold by when one is listed. */
export function lowestPrice(route: Pick<MediaRoute, "pricing">, kind: MediaModel["kind"]): MediaPrice | null {
  const unit = kind === "image" ? "image" : "second";
  const comparable = route.pricing.some((price) => price.unit === unit) ? route.pricing.filter((price) => price.unit === unit) : route.pricing;
  return comparable.reduce<MediaPrice | null>((min, price) => (!min || price.usd < min.usd ? price : min), null);
}

function supports(route: MediaRoute, task?: string): boolean {
  return !task || (routeTasks(route) as string[]).includes(task);
}

/** Order matching server preferredCandidate for all three routing policies. */
function byPreference(kind: MediaModel["kind"], policy: MediaRoutingPolicy = "direct-first") {
  const usd = (route: MediaRoute) => lowestPrice(route, kind)?.usd ?? Number.POSITIVE_INFINITY;
  const comparePrice = (a: MediaRoute, b: MediaRoute) => {
    const ua = usd(a);
    const ub = usd(b);
    if (ua !== ub) return ua - ub;
    if (Number.isFinite(ua)) return Number(b.route === "direct") - Number(a.route === "direct");
    return 0;
  };
  if (policy === "cheapest") return comparePrice;
  if (policy === "subscription-first") {
    const tier = (route: MediaRoute) => (route.route === "session" ? 0 : route.route === "mcp" ? 1 : 2);
    return (a: MediaRoute, b: MediaRoute) => {
      const ta = tier(a);
      const tb = tier(b);
      if (ta !== tb) return ta - tb;
      return ta < 2 ? 0 : comparePrice(a, b);
    };
  }
  return (a: MediaRoute, b: MediaRoute) => {
    const da = a.route === "direct";
    const db = b.route === "direct";
    if (da !== db) return da ? -1 : 1;
    return da ? 0 : comparePrice(a, b);
  };
}

/** Every route that can do the task, in the order the automatic choice considers them. */
export function candidateRoutes(model: MediaModel, task?: string, policy: MediaRoutingPolicy = "direct-first"): MediaRoute[] {
  return model.routes.filter((route) => supports(route, task)).sort(byPreference(model.kind, policy));
}

/** The route "Automatic" runs under the active routing policy. */
export function autoRoute(model: MediaModel, task?: string, policy: MediaRoutingPolicy = "direct-first"): MediaRoute | undefined {
  return candidateRoutes(model, task, policy).find((route) => route.hasKey);
}

export interface ResolvedRoute {
  route: MediaRoute;
  /** auto: chosen for the user. pinned: the user fixed it. needs-key: nothing runs until this route gets a key. */
  state: "auto" | "pinned" | "needs-key";
}

/**
 * A pinned route is honored even without a key (the UI then asks for that key) and is never swapped
 * for another one. Automatic never falls to a keyless route silently: with no key anywhere it names
 * the route to add a key for.
 */
export function resolveRoute(
  model: MediaModel,
  selection: { adapter?: string; routeMode?: "auto" | "pinned"; task?: string },
  policy: MediaRoutingPolicy = "direct-first",
): ResolvedRoute | undefined {
  if (selection.routeMode !== "auto" && selection.adapter) {
    const pinned = model.routes.find((route) => route.adapter === selection.adapter);
    if (pinned && supports(pinned, selection.task)) return { route: pinned, state: pinned.hasKey ? "pinned" : "needs-key" };
  }
  const keyed = autoRoute(model, selection.task, policy);
  if (keyed) return { route: keyed, state: "auto" };
  const first = candidateRoutes(model, selection.task, policy)[0];
  return first ? { route: first, state: "needs-key" } : undefined;
}

export function modelRunnable(model: MediaModel, task?: string): boolean {
  return autoRoute(model, task) !== undefined;
}

/** The route with the lowest published price for the task, keyed or not. Undefined when no route publishes one. */
export function cheapestRoute(model: MediaModel, task?: string): MediaRoute | undefined {
  let best: { route: MediaRoute; usd: number } | undefined;
  for (const route of model.routes.filter((entry) => supports(entry, task))) {
    const usd = lowestPrice(route, model.kind)?.usd;
    if (usd !== undefined && (!best || usd < best.usd)) best = { route, usd };
  }
  return best?.route;
}
