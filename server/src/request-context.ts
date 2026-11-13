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
