/** All four surfaces use the same typed prepare/execute contract. The caller
 * owns the job handle, persistence, cancellation and the decision to retry. */
import type { RuntimeContext } from "../../runtimeContext.js";
import type { ExecutionProgress, ImageExecutionRequest, PreparedImageExecution } from "../execution/types.js";
import type { CoreProviderId } from "../registry.js";
import type { CoreProviderModel } from "../types.js";

/** Results of probes owned by the host. Never pass tokens to a plugin. */
export interface ReadinessSnapshot {
  agyInstalled?: boolean;
  grok?: { expired: boolean; refreshable: boolean };
}

export interface AuthResult {
  ok: boolean;
  /** Why authentication is unavailable, in the wording the UI already shows. */
  reason?: string;
}

/**
 * A provider error in one shape, owned by the adapter that produced it.
 *
 * Today each lane's error codes are spread across the route that calls it. An
 * adapter that normalizes its own errors is what lets a shared contract suite
 * assert on them without knowing which provider it is testing.
 */
export interface ProviderError {
  code: string;
  message: string;
  status?: number;
  retryable?: boolean;
  providerState?: string;
}

export interface ProviderAdapterV1 {
  readonly laneId: CoreProviderId;
  /** Whether this lane can be used right now, read from the live runtime context. */
  validateAuth(snapshot?: ReadinessSnapshot): AuthResult;
  /** Derived from the registry, never hand-written. */
  listModels(): readonly CoreProviderModel[];
  normalizeError(error: unknown): ProviderError;
  prepareImageExecution<R extends ImageExecutionRequest>(
    ctx: RuntimeContext, request: R, progress?: ExecutionProgress,
  ): Promise<PreparedImageExecution<R["surface"]>>;
}
