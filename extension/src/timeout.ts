// ---- timeouts ----
// No chrome.* call is guaranteed to settle: executeScript blocks while the page shows a JS dialog
// (alert/confirm/prompt/beforeunload) or its renderer is hung, and debugger commands can wedge the same
// way. Every such call goes through withTimeout so the agent gets an actionable error instead of a hang.

class TimeoutError extends Error {
  code = "TIMEOUT";
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string | (() => string)): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(typeof label === "function" ? label() : label)), ms);
  });
  p.catch(() => undefined); // the loser of the race must not surface as an unhandled rejection
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export const isTimeout = (e: unknown): boolean => e instanceof TimeoutError;
