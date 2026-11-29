import type { CatalogModel, CatalogRoute, MediaPrice, MediaRoutingPolicy, MediaTask, RouteKind } from "./types.ts";

export type RouteChoice =
  | { kind: "chosen"; route: CatalogRoute }
  | { kind: "default"; route: CatalogRoute }
  | { kind: "needs-key"; route: CatalogRoute; candidates: readonly CatalogRoute[] }
  | { kind: "unavailable" };

/** Lowest published price of a route, in the unit this kind of model is normally sold by when one is listed. */
export function lowestRoutePrice(route: { pricing: readonly MediaPrice[] }, kind: CatalogModel["kind"]): number {
  const unit = kind === "image" ? "image" : "second";
  const comparable = route.pricing.some((p) => p.unit === unit) ? route.pricing.filter((p) => p.unit === unit) : route.pricing;
  return comparable.reduce((min, p) => Math.min(min, p.usd), Number.POSITIVE_INFINITY);
}

/** Comparator matching server preferredCandidate for all three routing policies. */
export function compareRoutesByPolicy<T extends { route: RouteKind; pricing: readonly MediaPrice[] }>(
  kind: CatalogModel["kind"],
  policy: MediaRoutingPolicy = "direct-first",
): (a: T, b: T) => number {
  const usd = (r: T) => lowestRoutePrice(r, kind);
  const comparePrice = (a: T, b: T) => {
    const ua = usd(a);
    const ub = usd(b);
    if (ua !== ub) return ua - ub;
    if (Number.isFinite(ua)) return Number(b.route === "direct") - Number(a.route === "direct");
    return 0;
  };
  if (policy === "cheapest") return comparePrice;
  if (policy === "subscription-first") {
    const tier = (r: T) => (r.route === "session" ? 0 : r.route === "mcp" ? 1 : 2);
    return (a, b) => {
      const ta = tier(a);
      const tb = tier(b);
      if (ta !== tb) return ta - tb;
      return ta < 2 ? 0 : comparePrice(a, b);
    };
  }
  return (a, b) => {
    const da = a.route === "direct";
    const db = b.route === "direct";
    if (da !== db) return da ? -1 : 1;
    return da ? 0 : comparePrice(a, b);
  };
}

/**
 * Route selection rule: an explicit choice wins, even without a key (the UI then asks for that key).
 * Otherwise, among keyed routes that serve the task, routes are ranked by `policy` (default "direct-first").
 * With no key anywhere, nothing runs: the UI asks for a key instead of silently picking a keyless route.
 */
export function chooseRoute(
  model: CatalogModel,
  chosenProviderId?: string,
  task?: MediaTask,
  policy: MediaRoutingPolicy = "direct-first",
): RouteChoice {
  const routes = task ? model.routes.filter((r) => !r.tasks || r.tasks.includes(task)) : model.routes;
  if (chosenProviderId) {
    const route = routes.find((r) => r.providerId === chosenProviderId);
    if (route)
      return route.keyConfigured ? { kind: "chosen", route } : { kind: "needs-key", route, candidates: [route] };
  }
  const byPolicy = compareRoutesByPolicy<CatalogRoute>(model.kind, policy);
  const keyed = routes.filter((r) => r.keyConfigured).sort(byPolicy);
  const pick = keyed[0];
  if (pick) return { kind: "default", route: pick };
  const ordered = [...routes].sort(byPolicy);
  const first = ordered[0];
  if (!first) return { kind: "unavailable" };
  return { kind: "needs-key", route: first, candidates: ordered };
}

export function modelHasKey(model: CatalogModel): boolean {
  return model.routes.some((r) => r.keyConfigured);
}
