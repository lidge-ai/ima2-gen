import { familyAdapter } from "./family.js";

export function createGrokAdapter() {
  return familyAdapter("grok", ({ grok } = {}) => {
    if (!grok) return { ok: false, reason: "Grok login required" };
    if (grok.expired && !grok.refreshable) return { ok: false, reason: "Grok session expired" };
    return { ok: true };
  });
}
