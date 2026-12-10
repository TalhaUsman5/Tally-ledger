'use client';

import { useActionState, useRef } from 'react';
import type { ActionState } from '@/app/actions';

// Answers that don't settle the request: safe (and correct) to retry with the same key.
const RETRY_SAME_KEY = new Set(['api_unreachable', 'request_in_progress', 'provider_unavailable']);

/**
 * Wraps a server action so every logical submission carries one
 * Idempotency-Key. Double clicks and retries reuse it; once the API has given
 * a definite answer, the next submission gets a fresh key.
 */
export function useIdempotentAction<T>(action: (state: ActionState<T>, formData: FormData) => Promise<ActionState<T>>) {
  const key = useRef<string | null>(null);
  const [state, dispatch, pending] = useActionState(async (prev: ActionState<T>, formData: FormData) => {
    key.current ??= crypto.randomUUID();
    formData.set('idempotencyKey', key.current);
    const result = await action(prev, formData);
    if (result.status === 'ok' || (result.status === 'error' && !RETRY_SAME_KEY.has(result.code ?? ''))) {
      key.current = null;
    }
    return result;
  }, { status: 'idle' } as ActionState<T>);
  return [state, dispatch, pending] as const;
}
