import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../config.js";
import { getDb } from "./db.js";
import { encodeDelivery, generationFingerprint, type Delivery } from "./jobs/replayBody.js";
import { IDEMPOTENCY_TTL_MS } from "./jobs/idempotency.js";
import { writeTerminalJob, type TerminalJob } from "./jobs/terminalStore.js";

export interface Claim {
  request_id: string;
  owner_id: string;
  kind: string;
  payload: string | null;
  attempts: number;
  version: number;
  dispatched: number;
  key_created: number | null;
}
export const recovery = new AsyncLocalStorage<Claim>();
const local = new Map<string, string>();
const { leaseMs } = config.inflight;

export function existingDelivery(id: string, kind: string, delivery?: Delivery) {
  const row = getDb().prepare("SELECT kind,fingerprint,state,last_error FROM generation_queue WHERE request_id=?")
    .get(id) as { kind: string; fingerprint: string; state: string; last_error: string | null } | undefined;
  if (!row) return;
  if (delivery && row.kind === kind && row.fingerprint === generationFingerprint(delivery.body)) {
    if (delivery.key) bindKey(id, delivery.key, row);
    return { ok: true, replay: true, state: row.state, errorCode: row.last_error } as const;
  }
  return { ok: false, code: "REQUEST_ID_IN_USE" } as const;
}

// Called only inside admission's immediate transaction, after a matching fingerprint.
function bindKey(id: string, key: string, replay?: { state: string; last_error: string | null }) {
  const db = getDb();
  if (replay?.state === "terminal") {
    const saved = db.prepare(`SELECT terminal_status,terminal_payload FROM idempotency_keys
      JOIN generation_keys USING(key,request_id) WHERE request_id=? AND terminal_status IS NOT NULL LIMIT 1`)
      .get(id) as { terminal_status: string; terminal_payload: string } | undefined;
    // A generation originally submitted without a key has only its state replay.
    db.prepare(`UPDATE idempotency_keys SET terminal_status=?,terminal_payload=?
      WHERE key=? AND request_id=? AND terminal_status IS NULL`).run(saved?.terminal_status ?? "completed",
      saved?.terminal_payload ?? JSON.stringify({ requestId: id, async: true, state: replay.state, code: replay.last_error }), key, id);
  }
  db.prepare(`INSERT INTO generation_keys(key,request_id)
    SELECT key,request_id FROM idempotency_keys WHERE key=? AND request_id=?`).run(key, id);
}

export function hasDelivery(id: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM generation_queue WHERE request_id=?").get(id);
}

// Called in the same transaction as INSERT INTO inflight.
export function enqueue(id: string, kind: string, delivery: Delivery, now: number) {
  const owner = randomUUID();
  const payload = encodeDelivery(delivery);
  const db = getDb();
  db.prepare(`INSERT INTO generation_queue
    (request_id,kind,fingerprint,payload,state,enqueued_at,owner_id,lease_until,key_created)
    VALUES (?,?,?,?,'queued',?,?,?,(SELECT created_at FROM idempotency_keys WHERE key=? AND request_id=?))`)
    .run(id, kind, generationFingerprint(delivery.body), payload, now, owner, now + leaseMs, delivery.key ?? null, id);
  if (delivery.key) bindKey(id, delivery.key);
  const body = delivery.body;
  const filenames = [body.sourceFilename, body.startFrameFilename, body.endFrameFilename, body.referenceVideoFilename,
    ...(Array.isArray(body.referenceFilenames) ? body.referenceFilenames : []),
    ...(Array.isArray(body.references) ? body.references.map(item => item?.filename) : [])];
  const refs = filenames.filter(name => typeof name === "string" && /^tmpref_[0-9a-f]{16}_[1-3]\.(?:png|jpeg|webp)$/.test(name));
  for (const filename of new Set(refs)) db.prepare("INSERT INTO generation_refs VALUES (?,?)").run(id, filename);
  return owner;
}

export function attach(id: string, owner: string) {
  local.set(id, owner);
}

export function startDelivery(id: string, owner?: string) {
  if (!owner) return;
  const now = Date.now();
  const changed = getDb().prepare(`UPDATE generation_queue SET state='running', started_at=?,
    attempts=attempts+1, lease_until=? WHERE request_id=? AND state='queued' AND owner_id=?`)
    .run(now, now + leaseMs, id, owner).changes;
  if (!changed && !ownsClaim(id, owner)) throw new Error("Generation lease lost");
}

export function ownsClaim(id: string, owner: string) {
  return !!getDb().prepare("SELECT 1 FROM generation_queue WHERE request_id=? AND owner_id=? AND state='running'")
    .get(id, owner);
}

// Fence before any possibly billed operation. A lost response can mean success.
export function beforeDispatch(id: string, owner?: string) {
  if (!owner) return;
  const changed = getDb().prepare(`UPDATE generation_queue SET dispatched=1, lease_until=?
    WHERE request_id=? AND owner_id=? AND state='running' AND dispatched=0`)
    .run(Date.now() + leaseMs, id, owner).changes;
  if (!changed) throw new Error("Generation canceled or lease lost");
}

export function renewDeliveries(onLost: (id: string) => void) {
  const now = Date.now();
  for (const [id, owner] of local) {
    const changed = getDb().prepare("UPDATE generation_queue SET lease_until=? WHERE request_id=? AND owner_id=?")
      .run(now + leaseMs, id, owner).changes;
    if (!changed) {
      local.delete(id);
      onLost(id);
    }
  }
}

export function claimNext(now = Date.now(), includeMcp = true): Claim | undefined {
  const owner = randomUUID();
  const row = getDb().prepare(`UPDATE generation_queue SET owner_id=?, lease_until=?, started_at=?,
    state='running', attempts=attempts+1 WHERE request_id=(
      SELECT request_id FROM generation_queue WHERE state IN ('queued','running')
      AND (? OR kind NOT LIKE 'mcp-%') AND (lease_until IS NULL OR lease_until<=?) ORDER BY enqueued_at LIMIT 1)
    RETURNING request_id,owner_id,kind,payload,attempts,version,dispatched,key_created`)
    .get(owner, now + leaseMs, now, Number(includeMcp), now) as Claim | undefined;
  if (row) attach(row.request_id, owner);
  return row;
}

export function releaseDeliveries() {
  for (const [id, owner] of local) {
    getDb().prepare("UPDATE generation_queue SET owner_id=NULL, lease_until=0 WHERE request_id=? AND owner_id=?").run(id, owner);
  }
  local.clear();
}

export function keyForRecovery(claim: Claim) {
  const row = getDb().prepare(`SELECT key FROM idempotency_keys
    WHERE request_id=? AND created_at=? AND terminal_status IS NULL`)
    .get(claim.request_id, claim.key_created) as { key: string } | undefined;
  return row?.key ?? null;
}

export function settleDelivery(job: TerminalJob, owner?: string, payload?: Record<string, unknown>): boolean {
  const db = getDb();
  const id = job.requestId;
  const saved = db.transaction(() => {
    const row = db.prepare("SELECT owner_id,key_created FROM generation_queue WHERE request_id=? AND state!='terminal'")
      .get(id) as { owner_id: string; key_created: number | null } | undefined;
    if (!row || (owner && owner !== row.owner_id)) return false;
    writeTerminalJob(job);
    db.prepare("DELETE FROM inflight WHERE request_id=?").run(id);
    db.prepare("DELETE FROM generation_refs WHERE request_id=?").run(id);
    db.prepare(`UPDATE generation_queue SET state='terminal', payload=NULL, owner_id=NULL, lease_until=NULL,
      finished_at=?, last_error=? WHERE request_id=?`).run(job.finishedAt, job.errorCode ?? null, id);
    db.prepare(`UPDATE idempotency_keys SET terminal_status=?,terminal_payload=?
      WHERE request_id=? AND terminal_status IS NULL AND (
        key IN (SELECT key FROM generation_keys WHERE request_id=?) OR
        (created_at=? AND NOT EXISTS (SELECT 1 FROM generation_keys WHERE request_id=?))
      )`).run(
      job.status === "canceled" ? "error" : job.status,
      JSON.stringify(payload ?? { requestId: id, status: job.httpStatus, code: job.errorCode, meta: job.meta }), id, id, row.key_created, id);
    return true;
  }).immediate();
  if (saved) local.delete(id);
  return saved;
}

export function reapDeliveries(now: number) {
  getDb().prepare("DELETE FROM generation_queue WHERE state='terminal' AND finished_at<=?")
    .run(now - IDEMPOTENCY_TTL_MS);
}

export function missingTemporaryReference(id: string): boolean {
  const refs = getDb().prepare("SELECT filename FROM generation_refs WHERE request_id=?").all(id) as { filename: string }[];
  return refs.some(ref => !existsSync(join(config.storage.generatedDir, ref.filename)));
}

export function isGenerationReferenceRetained(filename: string) {
  if (!existsSync(config.storage.dbPath)) return false;
  return !!getDb().prepare("SELECT 1 FROM generation_refs WHERE filename=?").get(filename);
}
