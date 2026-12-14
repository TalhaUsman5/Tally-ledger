import { AsyncLocalStorage } from 'node:async_hooks';

/** What every log line written while handling one request or job run carries. */
export interface LogContext {
  /** The X-Request-Id of the HTTP request being served (taken from the caller or minted). */
  requestId?: string;
  /** The background job being run, and that run's id. */
  job?: string;
  runId?: string;
}

const storage = new AsyncLocalStorage<LogContext>();

/** Runs fn with ctx added to the current context; it follows every await inside. */
export function runWithContext<T>(ctx: LogContext, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...ctx }, fn);
}

export function currentContext(): LogContext {
  return storage.getStore() ?? {};
}

/** A caller's request id is echoed only if it looks like one: no log injection, no megabyte ids. */
export function acceptableRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}
