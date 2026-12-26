import type { MediaModelSpec, MediaSubmitRequest } from "../contract.js";
import { fail } from "./_l4kit/errors.js";
import { readVendorOptions, refuseUnsupportedFields, requirePrompt, requireSingleOutput, requireTask } from "./_l4kit/request.js";

const PREFIX = "STABILITY";
function option(form: FormData, key: string, value: unknown, allowed: readonly string[] | [number, number], integer = false): void {
  if (value === undefined) return;
  const valid = typeof allowed[0] === "number"
    ? typeof value === "number" && Number.isFinite(value) && value >= (allowed[0] as number) && value <= (allowed[1] as number) && (!integer || Number.isInteger(value))
    : typeof value === "string" && (allowed as readonly string[]).includes(value);
  if (!valid) fail(PREFIX, "INVALID_OPTION", `Invalid ${key}`, { category: "invalid-request" });
  form.set(key, String(value));
}

export function buildStabilityBody(model: MediaModelSpec, request: MediaSubmitRequest): { body: FormData; path: string; format: string; async: boolean } {
  requireTask(PREFIX, model, request);
  refuseUnsupportedFields(PREFIX, model, request);
  requireSingleOutput(PREFIX, request);
  if (request.inputs.length) fail(PREFIX, "UNEXPECTED_INPUT", "Text-to-audio takes no inputs", { category: "invalid-request" });
  const options = readVendorOptions(PREFIX, request, ["output_format", "steps", "cfg_scale"]);
  const form = new FormData();
  form.set("prompt", requirePrompt(PREFIX, request));
  form.set("model", model.upstreamId);
  if (request.durationSec !== undefined) form.set("duration", String(request.durationSec));
  option(form, "seed", request.seed, [0, 4294967294], true);
  option(form, "output_format", options.output_format, ["mp3", "wav"]);
  option(form, "steps", options.steps, [4, 8], true);
  option(form, "cfg_scale", options.cfg_scale, [1, 25]);
  const format = typeof options.output_format === "string" ? options.output_format : "mp3";
  const async = model.upstreamId === "stable-audio-3";
  const path = async ? "/v2beta/audio/stable-audio/text-to-audio" : "/v2beta/audio/stable-audio-2/text-to-audio";
  return { body: form, path, format, async };
}
