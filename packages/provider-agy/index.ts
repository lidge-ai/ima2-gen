/** Bundled experiment. The host supplies transport and registry access.
 * Only a binary probe is possible, so never claim login was verified. */
import type { familyAdapter } from "../../lib/providers/adapters/family.js";

export function createAgyAdapter(bind: typeof familyAdapter) {
  return bind("agy", snapshot => snapshot?.agyInstalled
    ? { ok: true, reason: "binary installed; login cannot be probed" }
    : { ok: false, reason: snapshot ? "binary not installed" : "binary not probed" });
}
