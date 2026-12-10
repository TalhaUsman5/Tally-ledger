import { randomUUID } from 'expo-crypto';
import { useCallback, useRef } from 'react';
import { ApiError } from './api';

/** Answers that mean "outcome unknown or not yet decided": retry with the SAME key. */
const RETRY_SAME_KEY = new Set(['network_error', 'request_in_progress', 'provider_unavailable', 'rate_limited']);

/**
 * One Idempotency-Key per user intent. Created on first submit (not render),
 * kept across retries while the outcome is unknown (a flaky mobile network is
 * exactly when a request may have landed without its response coming back),
 * and replaced once the server gives a definite answer, so a corrected retry
 * is a new request instead of a replay of the old error.
 */
export function useIdempotencyKey() {
  const key = useRef<string | null>(null);
  const current = useCallback(() => (key.current ??= randomUUID()), []);
  const settle = useCallback((err?: unknown) => {
    const keep = err instanceof ApiError && (err.isNetwork || err.status >= 500 || RETRY_SAME_KEY.has(err.code));
    if (!keep) key.current = null;
  }, []);
  /** The intent changed (new amount, new currency): the next submit is a new request. */
  const reset = useCallback(() => {
    key.current = null;
  }, []);
  return { current, settle, reset };
}
