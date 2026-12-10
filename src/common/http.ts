import {
  applyDecorators,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiHeader } from '@nestjs/swagger';
import type { Request } from 'express';
import { Database } from '../db/database.js';
import { AuthService } from '../auth/auth.service.js';
import { AppError, Errors } from './errors.js';
import { sha256 } from './hash.js';

export interface Tenant {
  id: string;
  name: string;
  commissionBps: number;
  payoutHoldSeconds: number;
}

export type Role = 'vendor' | 'ops' | 'admin';

/** Who is calling: a marketplace backend (API key) or a signed-in person (JWT). */
export type Principal =
  | { kind: 'service'; tenant: Tenant }
  | { kind: 'user'; tenant: Tenant; userId: string; role: Role; vendorId: string | null };

export type AppRequest = Request & { tenant?: Tenant; principal?: Principal; idempotencyKey?: string; rawBody?: Buffer };

const IS_PUBLIC = 'ledger:isPublic';
const ACCESS = 'ledger:access';
export const IDEMPOTENT = 'ledger:idempotent';

/** Skips authentication (webhooks authenticate by signature instead). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Who may call a route: 'service' (tenant API key) and/or user roles.
 * Routes without it are service-only, so a vendor's JWT can never reach the
 * marketplace-wide endpoints by accident.
 */
export const Access = (...allowed: Array<'service' | Role>) => SetMetadata(ACCESS, allowed);

/** Requires an Idempotency-Key header and replays the stored response on retry. */
export const Idempotent = () =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      description: 'Unique per logical operation (a UUID). Retrying with the same key never repeats the effect.',
    }),
  );

export const CurrentTenant = createParamDecorator((_: unknown, ctx: ExecutionContext): Tenant => {
  const tenant = ctx.switchToHttp().getRequest<AppRequest>().tenant;
  if (!tenant) throw new Error('CurrentTenant used on a public route');
  return tenant;
});

export type UserPrincipal = Extract<Principal, { kind: 'user' }>;

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): UserPrincipal => {
  const principal = ctx.switchToHttp().getRequest<AppRequest>().principal;
  if (principal?.kind !== 'user') throw new Error('CurrentUser used on a route that allows non-user callers');
  return principal;
});

export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const key = ctx.switchToHttp().getRequest<AppRequest>().idempotencyKey;
  if (!key) throw new Error('IdempotencyKey used on a route without @Idempotent()');
  return key;
});

interface TenantRow {
  id: string;
  name: string;
  commission_bps: number;
  payout_hold_seconds: number;
}

const toTenant = (row: TenantRow): Tenant => ({
  id: row.id,
  name: row.name,
  commissionBps: row.commission_bps,
  payoutHoldSeconds: row.payout_hold_seconds,
});

/**
 * Authenticates `Authorization: Bearer <credential>`:
 *  - a tenant API key (only its SHA-256 is stored): the marketplace backend;
 *  - a JWT access token: a vendor or staff member, checked against @Access.
 * The user row is re-read on every request, so a disabled account or a
 * changed role applies immediately, not when the 15-minute token expires.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(Database) private readonly db: Database,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const allowed = this.reflector.getAllAndOverride<Array<'service' | Role>>(ACCESS, targets) ?? ['service'];
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const match = /^Bearer (\S+)$/.exec(req.header('authorization') ?? '');
    if (!match) throw new AppError(401, 'unauthorized', 'Missing or malformed Authorization header');
    const credential = match[1]!;

    const principal = credential.split('.').length === 3 ? await this.user(credential) : await this.service(credential);
    const who = principal.kind === 'service' ? 'service' : principal.role;
    if (!allowed.includes(who)) throw Errors.forbidden();
    req.principal = principal;
    req.tenant = principal.tenant;
    return true;
  }

  private async service(apiKey: string): Promise<Principal> {
    const row = await this.db.sql.maybeOne<TenantRow>(
      `SELECT id, name, commission_bps, payout_hold_seconds FROM tenants WHERE api_key_hash = $1`,
      [sha256(apiKey)],
    );
    if (!row) throw new AppError(401, 'unauthorized', 'Invalid API key');
    return { kind: 'service', tenant: toTenant(row) };
  }

  private async user(token: string): Promise<Principal> {
    const claims = await this.auth.verifyAccessToken(token);
    const row = await this.db.sql.maybeOne<TenantRow & { role: Role; vendor_id: string | null; disabled_at: Date | null }>(
      `SELECT t.id, t.name, t.commission_bps, t.payout_hold_seconds, u.role, u.vendor_id, u.disabled_at
       FROM users u JOIN tenants t ON t.id = u.tenant_id
       WHERE u.id = $1 AND u.tenant_id = $2`,
      [claims.sub, claims.tid],
    );
    if (!row || row.disabled_at) throw Errors.unauthorized('Account is not active', 'invalid_token');
    return { kind: 'user', tenant: toTenant(row), userId: claims.sub, role: row.role, vendorId: row.vendor_id };
  }
}
