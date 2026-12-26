import type { RuntimeContext } from "../../runtimeContext.js";
import { familyAdapter } from "./family.js";

export function createOAuthAdapter(ctx: RuntimeContext) {
  return familyAdapter("oauth", () => ctx.oauthReadyState === "ready"
    ? { ok: true }
    : { ok: false, reason: `GPT OAuth ${ctx.oauthReadyState ?? "not ready"}` });
}
