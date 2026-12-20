import { AsyncLocalStorage } from "node:async_hooks";

// Keep cancellation scoped to one MCP request, including its nested batch steps and hub calls.
// A process-wide signal would let one client cancel another client's browser work.
const requests = new AsyncLocalStorage<AbortSignal | undefined>();

export function requestSignal(): AbortSignal | undefined {
  return requests.getStore();
}

export function withRequestSignal<T>(signal: AbortSignal | undefined, run: () => T): T {
  return requests.run(signal, run);
}

export function cancellationError(): Error {
  return Object.assign(new Error("Browser request cancelled"), { name: "AbortError", code: "CANCELLED" });
}

export function throwIfCancelled(signal = requestSignal()): void {
  if (signal?.aborted) throw cancellationError();
}

// Each MCP client owns its own task handles. A batch keeps a snapshot, even if another
// request on this client binds a different tab while the batch is waiting.
export interface BrowserTarget {
  key: string;
  instance?: string;
  mode?: "background" | "shared";
  tabId?: number;
}
export interface TaskRequest {
  target: BrowserTarget;
  current: BrowserTarget;
  batch: boolean;
  tool: string;
}
const tasks = new AsyncLocalStorage<TaskRequest>();
export const currentTask = () => tasks.getStore();
export function withTask<T>(target: BrowserTarget, tool: string, run: () => T): T {
  return tasks.run({ target, current: { ...target }, batch: tool === "browser_batch", tool }, run);
}
