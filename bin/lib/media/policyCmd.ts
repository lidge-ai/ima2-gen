import type { ParsedArgs } from "../args.js";
import { routingPolicy, setRoutingPolicy } from "../mediaApi.js";
import { out } from "../output.js";
import type { Dict } from "./common.js";

export const ROUTING_POLICIES = ["direct-first", "cheapest", "subscription-first"] as const;
export type RoutingPolicy = (typeof ROUTING_POLICIES)[number];

export function parsePolicyOpt(value: unknown): RoutingPolicy | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!(ROUTING_POLICIES as readonly string[]).includes(text)) {
    throw new Error(`Invalid routing policy "${text}"; expected ${ROUTING_POLICIES.join(", ")}`);
  }
  return text as RoutingPolicy;
}

export async function policyCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const [, action, value] = args.positional;
  if (!action || action === "get") return routingPolicy(base);
  if (action === "set") {
    if (!value) {
      throw new Error(`Policy value required (${ROUTING_POLICIES.join(" | ")})`);
    }
    const policy = parsePolicyOpt(value)!;
    return setRoutingPolicy(base, policy);
  }
  throw new Error("Unknown policy command; expected get or set <direct-first|cheapest|subscription-first>");
}

export function printPolicy(data: Dict): void {
  const policy = String(data.policy ?? "");
  const source = typeof data.source === "string" ? data.source : "";
  out(`policy: ${policy}${source ? ` (source: ${source})` : ""}`);
  if (Array.isArray(data.choices) && data.choices.length) {
    out(`choices: ${(data.choices as unknown[]).map(String).join(", ")}`);
  }
}
