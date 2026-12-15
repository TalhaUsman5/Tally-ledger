/**
 * The lifecycles of the stateful records. Postgres enforces the same machines
 * (migrations/005_state_machines.sql: a trigger refuses any other status change
 * and logs the legal ones in status_transitions); test/state-machines.spec.ts
 * fails if this file and the database disagree.
 *
 * `initial` lists the statuses a row may be created in; `next` the moves out of
 * each status. A status with no moves is final.
 */
export const MACHINES = {
  order: {
    initial: ['awaiting_payment'],
    next: {
      awaiting_payment: ['paid'],
      paid: ['settled'],
      settled: [],
    },
  },
  payout_hold: {
    initial: ['pending'],
    next: {
      pending: ['released'],
      released: [],
    },
  },
  refund: {
    initial: ['pending'],
    next: {
      // Submitted to Paystack, or escalated when the submission's outcome is unclear.
      pending: ['processing', 'needs_review', 'processed', 'failed'],
      processing: ['processed', 'failed'],
      needs_review: ['processed', 'failed'],
      processed: [],
      failed: [],
    },
  },
  withdrawal: {
    initial: ['funds_held'],
    next: {
      // Funds are held before the transfer is sent; "unknown" means we asked
      // Paystack and didn't hear back, so the money stays held until we know.
      funds_held: ['transfer_pending', 'unknown', 'completed', 'failed', 'reversed'],
      transfer_pending: ['unknown', 'completed', 'failed', 'reversed'],
      unknown: ['transfer_pending', 'completed', 'failed', 'reversed'],
      // A bank can return a transfer after reporting success.
      completed: ['reversed'],
      failed: [],
      reversed: [],
    },
  },
  approval_request: {
    initial: ['pending'],
    next: {
      // Approval executes the request in the same transaction; a request nobody
      // decides within its window expires.
      pending: ['approved', 'rejected', 'expired'],
      approved: [],
      rejected: [],
      expired: [],
    },
  },
  dispute: {
    initial: ['open'],
    next: {
      // The disputed money is set aside while open; the bank's decision settles it.
      open: ['won', 'lost'],
      won: [],
      lost: [],
    },
  },
  settlement: {
    initial: ['in_transit'],
    next: {
      // Paystack has paid it out; the bank statement shows it arrived.
      in_transit: ['deposited'],
      deposited: [],
    },
  },
} as const satisfies Record<string, { initial: readonly string[]; next: Record<string, readonly string[]> }>;

export type Entity = keyof typeof MACHINES;
export type StatusOf<E extends Entity> = keyof (typeof MACHINES)[E]['next'] & string;

export function canTransition<E extends Entity>(entity: E, from: StatusOf<E>, to: StatusOf<E>): boolean {
  const next = MACHINES[entity].next as Record<string, readonly string[]>;
  return next[from]?.includes(to) ?? false;
}

export function isFinal<E extends Entity>(entity: E, status: StatusOf<E>): boolean {
  const next = MACHINES[entity].next as Record<string, readonly string[]>;
  return (next[status]?.length ?? 0) === 0;
}

/** One row of the status log, as the API returns it. */
export interface TransitionRow {
  from_status: string | null;
  to_status: string;
  reason: string | null;
  context: string | null;
  at: Date;
}
