import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, Errors } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import { ACCESS, type AppRequest, IS_PUBLIC, type Principal, type Role, type Tenant } from '../common/http.js';
import { Database } from '../db/database.js';
import { AuthService } from './auth.service.js';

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
