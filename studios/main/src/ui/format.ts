import {
  formatUsd,
  type CatalogModel,
  type CatalogRoute,
  type MediaPrice,
  type MediaTask,
  type RouteKind,
} from "@ima2/studio-kit";
import { getLocale, messages, tr, type Locale } from "../i18n.ts";

const TASKS = messages<MediaTask>(
  {
    "text-to-image": "Text to image",
    "image-to-image": "Edit",
    "image-upscale": "Upscale",
    "text-to-video": "Text to video",
    "image-to-video": "Image to video",
    "reference-to-video": "References",
    "video-to-video": "Video to video",
    "video-extend": "Extend",
    "video-upscale": "Upscale",
    lipsync: "Lip sync",
    avatar: "Avatar",
    "text-to-audio": "Audio",
    "video-to-audio": "Sound for video",
    "image-vectorize": "Vectorize",
    "image-segment": "Segment",
    dubbing: "Dubbing",
    subtitles: "Subtitles",
  },
  {
    "text-to-image": "텍스트로 이미지",
    "image-to-image": "편집",
    "image-upscale": "업스케일",
    "text-to-video": "텍스트로 영상",
    "image-to-video": "이미지로 영상",
    "reference-to-video": "레퍼런스",
    "video-to-video": "영상으로 영상",
    "video-extend": "늘리기",
    "video-upscale": "업스케일",
    lipsync: "립싱크",
    avatar: "아바타",
    "text-to-audio": "오디오",
    "video-to-audio": "영상 사운드",
    "image-vectorize": "벡터화",
    "image-segment": "분할",
    dubbing: "더빙",
    subtitles: "자막",
  },
);

const M = messages(
  {
    from: "from {price}",
    none: "No published price",
    account: "Account credits",
    justNow: "just now",
    min: "{n} min ago",
    hour: "{n} h ago",
    day: "{n} d ago",
    second: "s",
    image: "image",
    request: "request",
    megapixel: "MP",
    "1k-tokens": "1K tokens",
    minute: "min",
    character: "char",
  },
  {
    from: "{price}부터",
    none: "공개 가격 없음",
    account: "계정 크레딧",
    justNow: "방금",
    min: "{n}분 전",
    hour: "{n}시간 전",
    day: "{n}일 전",
    second: "초",
    image: "장",
    request: "요청",
    megapixel: "MP",
    "1k-tokens": "1천 토큰",
    minute: "분",
    character: "자",
  },
);

const ROUTE_KINDS = messages<RouteKind>(
  {
    direct: "direct",
    aggregator: "aggregator",
    local: "this computer, no provider charge",
    mcp: "MCP",
    session: "Account",
  },
  {
    direct: "직접 연결",
    aggregator: "중개 서비스",
    local: "이 컴퓨터에서 실행, 요금 없음",
    mcp: "MCP",
    session: "계정 연결",
  },
);

const ROUTE_META = messages(
  {
    mcpConnected: "MCP · Account credits",
    mcpDisconnected: "MCP · Not connected",
    sessionConnected: "Account · Signed in",
    sessionDisconnected: "Account · Sign in required",
  },
  {
    mcpConnected: "MCP · 계정 크레딧",
    mcpDisconnected: "MCP · 연결 필요",
    sessionConnected: "계정 · 로그인됨",
    sessionDisconnected: "계정 · 로그인 필요",
  },
);

export function routeKindLabel(route: RouteKind, lang: Locale = getLocale()): string {
  return ROUTE_KINDS[lang][route] ?? route;
}

export function mcpRouteMeta(route: Pick<CatalogRoute, "keyConfigured">): string {
  return tr(ROUTE_META, route.keyConfigured ? "mcpConnected" : "mcpDisconnected");
}

export function sessionRouteMeta(route: Pick<CatalogRoute, "keyConfigured">): string {
  return tr(ROUTE_META, route.keyConfigured ? "sessionConnected" : "sessionDisconnected");
}

export function taskLabel(task: MediaTask): string {
  return TASKS[getLocale()][task] ?? task;
}

function perUnit(price: MediaPrice): string {
  const units = ["second", "image", "request", "megapixel", "1k-tokens", "minute", "character"] as const;
  const unit = (units as readonly string[]).includes(price.unit) ? tr(M, price.unit as (typeof units)[number]) : price.unit;
  return formatUsd({ usd: price.usd, basis: "" }) + "/" + unit;
}

/** "from $0.05/s" across every route, or null when nothing is published. */
export function fromPrice(routes: readonly CatalogRoute[]): string | null {
  const prices = routes.flatMap((route) => route.pricing);
  if (prices.length === 0) return null;
  const cheapest = prices.reduce((min, price) => (price.usd < min.usd ? price : min));
  return tr(M, "from", { price: perUnit(cheapest) });
}

export function routePrice(route: CatalogRoute): string {
  if ((route.route === "mcp" || route.route === "session") && route.pricing.length === 0) return tr(M, "account");
  if (route.pricing.length === 0) return tr(M, "none");
  const cheapest = route.pricing.reduce((min, price) => (price.usd < min.usd ? price : min));
  return route.pricing.length > 1 ? tr(M, "from", { price: perUnit(cheapest) }) : perUnit(cheapest);
}

export function modelKinds(model: CatalogModel): string {
  return modelKindList(model).join(" · ");
}

/** Up to three distinct task labels, for places that lay each one out on its own. */
export function modelKindList(model: CatalogModel): string[] {
  return model.tasks
    .map(taskLabel)
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, 3);
}

export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return tr(M, "justNow");
  if (seconds < 3600) return tr(M, "min", { n: Math.round(seconds / 60) });
  if (seconds < 86_400) return tr(M, "hour", { n: Math.round(seconds / 3600) });
  return tr(M, "day", { n: Math.round(seconds / 86_400) });
}

export function vendorLabel(vendor: string): string {
  return vendor
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const NAMES = messages(
  { comfyLocal: "ComfyUI (your server)", length: "{min} to {max} seconds" },
  { comfyLocal: "ComfyUI (내 서버)", length: "{min}~{max}초" },
);

/** A route's name; the server sends English, so routes it names for the person's own machine are worded here. */
export function routeName(route: Pick<CatalogRoute, "providerId" | "label">): string {
  return route.providerId === "comfy-local" ? tr(NAMES, "comfyLocal") : route.label;
}

/** A media input's length limit, e.g. "4 to 15 seconds" / "4~15초". */
export function lengthLimit(range: { min: number; max: number } | undefined): string | undefined {
  return range ? tr(NAMES, "length", { min: range.min, max: range.max }) : undefined;
}
