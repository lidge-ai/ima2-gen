import type { RuntimeContext } from "../../runtimeContext.js";
import { getProviderAdapter } from "../adapters/index.js";
import { assertDirectGrokKey } from "./admission.js";
import type { ExecutionProgress, ExecutionSurface, ImageExecutionRequest, PreparedImageExecution } from "./types.js";

export type * from "./types.js";

export function prepareImageExecution<R extends ImageExecutionRequest>(
  ctx: RuntimeContext, request: R, progress?: ExecutionProgress,
): Promise<PreparedImageExecution<R["surface"]>>;
export async function prepareImageExecution(
  ctx: RuntimeContext, request: ImageExecutionRequest, progress?: ExecutionProgress,
): Promise<PreparedImageExecution<ExecutionSurface>> {
  assertDirectGrokKey(ctx, request.provider);
  const prepared = await getProviderAdapter(ctx, request.provider).prepareImageExecution(ctx, request, progress);
  return { execute: async () => {
    assertDirectGrokKey(ctx, request.provider);
    return await prepared.execute();
  } };
}
