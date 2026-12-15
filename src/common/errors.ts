import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { DatabaseError } from 'pg';

export interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

/** An expected, client-facing failure with a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const Errors = {
  notFound: (what: string) => new AppError(404, 'not_found', `${what} not found`),
  validation: (message: string, details?: Record<string, unknown>) =>
    new AppError(400, 'validation_error', message, details),
  insufficientFunds: (accountId: string) =>
    new AppError(422, 'insufficient_funds', 'Insufficient funds', { accountId }),
  invalidState: (code: string, message: string) => new AppError(409, code, message),
  idempotencyKeyReused: () =>
    new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request'),
  requestInProgress: () =>
    new AppError(409, 'request_in_progress', 'A request with this Idempotency-Key is still being processed'),
  unauthorized: (message = 'Authentication required', code = 'unauthorized') => new AppError(401, code, message),
  forbidden: (message = 'You do not have access to this resource') => new AppError(403, 'forbidden', message),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError(429, 'rate_limited', 'Too many attempts. Try again later.', { retryAfterSeconds }),
  providerUnavailable: () =>
    new AppError(503, 'provider_unavailable', 'Payment provider is unavailable; retry with the same Idempotency-Key'),
};

function isErrorBody(value: unknown): value is ErrorBody {
  return typeof value === 'object' && value !== null && 'error' in value && typeof (value as ErrorBody).error?.code === 'string';
}

export function toErrorResponse(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof AppError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
    };
  }
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const response = err.getResponse();
    if (isErrorBody(response)) return { status, body: response }; // an idempotent replay
    const raw = typeof response === 'string' ? response : (response as { message?: unknown }).message;
    const message = Array.isArray(raw) ? raw.join('; ') : String(raw ?? err.message);
    const code = status === 400 ? 'validation_error' : (HttpStatus[status] ?? 'error').toLowerCase();
    return { status, body: { error: { code, message } } };
  }
  if (err instanceof DatabaseError && err.code === '23514' && err.constraint === 'balance_non_negative') {
    // The app checks funds first; this is the database backstop.
    return { status: 422, body: { error: { code: 'insufficient_funds', message: 'Insufficient funds' } } };
  }
  if (err instanceof DatabaseError && err.code === '23514' && err.constraint === 'books_closed') {
    // A journal dated inside a closed period, or an attempt to reopen one (migrations/008).
    return { status: 409, body: { error: { code: 'period_closed', message: err.message } } };
  }
  if (err instanceof DatabaseError && err.code === '23514' && (err.constraint === 'kyc_required' || err.constraint === 'withdrawal_limit_exceeded')) {
    // migrations/012: the database's own check of verification level and limits.
    return { status: 422, body: { error: { code: err.constraint, message: err.message } } };
  }
  if (err instanceof DatabaseError && err.code === '23514' && err.constraint?.startsWith('payout_account_')) {
    // migrations/010: a withdrawal during a bank-change hold or to a replaced
    // account, or an edit to a payout account (they're replaced, never edited).
    return { status: 409, body: { error: { code: err.constraint, message: err.message } } };
  }
  return { status: 500, body: { error: { code: 'internal_error', message: 'Internal server error' } } };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const { status, body } = toErrorResponse(exception);
    if (exception instanceof AppError) {
      if (status >= 500) this.logger.warn(`${exception.code}: ${exception.message}`);
    } else if (status >= 500) {
      this.logger.error(exception instanceof Error ? exception.stack : exception);
    }
    const res = host.switchToHttp().getResponse<Response>();
    const retryAfter = body.error.details?.retryAfterSeconds;
    if (status === 429 && typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter));
    res.status(status).json(body);
  }
}
