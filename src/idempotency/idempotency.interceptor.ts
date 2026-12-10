import {
  type CallHandler,
  type ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { catchError, from, mergeMap, type Observable, of, throwError } from 'rxjs';
import { AppError, Errors, toErrorResponse } from '../common/errors.js';
import { canonicalJson, sha256 } from '../common/hash.js';
import { type AppRequest, IDEMPOTENT } from '../common/http.js';
import { Database } from '../db/database.js';

const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{8,255}$/;
const LOCK_SECONDS = 60;

interface StoredRequest {
  request_hash: Buffer;
  status: 'in_progress' | 'completed';
  response_code: number | null;
  response_body: unknown;
  locked_until: Date | null;
}

type Begin = { kind: 'proceed' } | { kind: 'replay'; code: number; body: unknown };

/**
 * HTTP-level idempotency (the Stripe pattern):
 *   new key                     → run the handler, store the response
 *   same key, same request      → replay the stored response
 *   same key, still running     → 409, client retries later
 *   same key, different request → 422
 *
 * This layer exists for *response replay* and to stop concurrent duplicates.
 * It is not what prevents double-spending: every money movement underneath
 * also carries a key derived from this one, enforced by a unique index in the
 * same transaction as the postings. If this table lost a row, a retry would
 * still post nothing twice.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(Database) private readonly db: Database,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.reflector.get<boolean>(IDEMPOTENT, ctx.getHandler())) return next.handle();

    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key || !KEY_PATTERN.test(key)) {
      throw new AppError(400, 'idempotency_key_required', 'Idempotency-Key header is required (8-255 chars of [A-Za-z0-9_-:.])');
    }
    const tenantId = req.tenant!.id;
    // Keys are scoped to the caller, not just the tenant: two vendors of one
    // marketplace who pick the same key must not see each other's responses.
    const principal = req.principal;
    if (principal?.kind === 'user' && key.length > 200) {
      throw new AppError(400, 'idempotency_key_required', 'Idempotency-Key must be at most 200 characters');
    }
    const scopedKey = principal?.kind === 'user' ? `user:${principal.userId}:${key}` : key;
    const requestHash = sha256(canonicalJson({ method: req.method, path: req.path, body: req.body ?? null }));
    const successCode =
      this.reflector.get<number>(HTTP_CODE_METADATA, ctx.getHandler()) ?? (req.method === 'POST' ? 201 : 200);
    req.idempotencyKey = scopedKey;

    return from(this.begin(tenantId, scopedKey, requestHash)).pipe(
      mergeMap((begin) => {
        if (begin.kind === 'replay') {
          res.setHeader('Idempotent-Replayed', 'true');
          if (begin.code >= 400) return throwError(() => new HttpException(begin.body as object, begin.code));
          return of(begin.body);
        }
        return next.handle().pipe(
          mergeMap((body) => from(this.complete(tenantId, scopedKey, successCode, body)).pipe(mergeMap(() => of(body)))),
          catchError((err: unknown) => from(this.fail(tenantId, scopedKey, err)).pipe(mergeMap(() => throwError(() => err)))),
        );
      }),
    );
  }

  private async begin(tenantId: string, key: string, requestHash: Buffer): Promise<Begin> {
    const inserted = await this.db.sql.exec(
      `INSERT INTO idempotency_requests (tenant_id, key, request_hash, status, locked_until)
       VALUES ($1, $2, $3, 'in_progress', now() + make_interval(secs => $4))
       ON CONFLICT (tenant_id, key) DO NOTHING`,
      [tenantId, key, requestHash, LOCK_SECONDS],
    );
    if (inserted === 1) return { kind: 'proceed' };

    return this.db.tx(async (sql) => {
      const row = await sql.one<StoredRequest & { lock_expired: boolean }>(
        `SELECT *, (locked_until IS NULL OR locked_until < now()) AS lock_expired
         FROM idempotency_requests WHERE tenant_id = $1 AND key = $2 FOR UPDATE`,
        [tenantId, key],
      );
      if (!row.request_hash.equals(requestHash)) throw Errors.idempotencyKeyReused();
      if (row.status === 'completed') return { kind: 'replay', code: row.response_code!, body: row.response_body };
      if (!row.lock_expired) throw Errors.requestInProgress();
      // The previous attempt died mid-flight. Take over: the handler is safe to
      // re-run because each step below it is idempotent on its own key.
      await sql.exec(
        `UPDATE idempotency_requests SET locked_until = now() + make_interval(secs => $3) WHERE tenant_id = $1 AND key = $2`,
        [tenantId, key, LOCK_SECONDS],
      );
      return { kind: 'proceed' } as const;
    });
  }

  private async complete(tenantId: string, key: string, code: number, body: unknown): Promise<void> {
    await this.db.sql.exec(
      `UPDATE idempotency_requests
       SET status = 'completed', response_code = $3, response_body = $4, completed_at = now(), locked_until = NULL
       WHERE tenant_id = $1 AND key = $2`,
      [tenantId, key, code, JSON.stringify(body ?? null)],
    );
  }

  /**
   * A 4xx is a definite answer for this request, so it is stored and replayed.
   * A 5xx is not: release the key so the client can retry with it. Neither is
   * a 429: "not now" must not become the permanent answer for this key.
   */
  private async fail(tenantId: string, key: string, err: unknown): Promise<void> {
    const { status, body } = toErrorResponse(err);
    if (status >= 400 && status < 500 && status !== 429) {
      await this.complete(tenantId, key, status, body);
    } else {
      await this.db.sql.exec(
        `DELETE FROM idempotency_requests WHERE tenant_id = $1 AND key = $2 AND status = 'in_progress'`,
        [tenantId, key],
      );
    }
  }
}
