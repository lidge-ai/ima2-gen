type GateError = { message: string; param: string | null; code: string | null };

/**
 * Request fields that OpenAI gates per organization or project (GIF preview, SVG
 * model selection, markup) or per model. A rejection that names one of them means
 * "not enabled for you", which the caller should show as such instead of a generic
 * parameter error.
 */
const GATED_PARAMS: Record<string, string> = {
  output_format: "this output format",
  frame_count: "GIF output",
  frame_duration_ms: "GIF output",
  svg: "SVG output",
  "svg.model": "SVG model selection",
  markup: "markup-guided edits",
  complexity: "the complexity setting",
  model: "this image model",
};
const GATE_WORDING = /not enabled|not available|\baccess\b|preview|not supported for this (?:organization|project)/i;

export function gatedFeature(status: number, upstream: GateError | null): string | null {
  if (!upstream?.param || upstream.code === "moderation_blocked") return null;
  if (!Object.hasOwn(GATED_PARAMS, upstream.param)) return null;
  if (status !== 403 && !(status === 400 && GATE_WORDING.test(upstream.message))) return null;
  if (upstream.param === "output_format") {
    if (/\bgif\b/i.test(upstream.message)) return "GIF output";
    if (/\bsvg\b/i.test(upstream.message)) return "SVG output";
  }
  return GATED_PARAMS[upstream.param] ?? null;
}

/** Only classify a tool parameter if the indexed tool actually generates images. */
export function responsesImageGate(status: number, error: GateError | null, payload: unknown): string | null {
  const match = error?.param?.match(/^tools(?:\[(\d+)\]|\.(\d+))\.(model|complexity|output_format)$/);
  if (!match || !error) return null;
  const tools = (payload as { tools?: unknown } | null)?.tools;
  const index = Number(match[1] ?? match[2]);
  if (!Array.isArray(tools) || tools[index]?.type !== "image_generation") return null;
  return gatedFeature(status, { ...error, param: match[3]! });
}
