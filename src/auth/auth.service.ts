import { randomBytes, randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { AppError, Errors } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database, type Sql } from '../db/database.js';
import { SandboxService } from '../demo/sandbox.service.js';
import { GOOGLE_OIDC, type GoogleCodeExchange, type GoogleOidc } from './google.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './passwords.js';
import { RateLimiter } from './rate-limiter.js';

import type { Role } from '../common/http.js';

export type { Role };
export const ROLES: readonly Role[] = ['vendor', 'ops', 'admin'];

export interface AccessClaims {
  sub: string; // user id
  tid: string; // tenant id
  role: Role;
  vid: string | null; // vendor id, for role=vendor
  /** OIDC's auth_time: when this sign-in was proved, unchanged by refreshes. Null in tokens from before it existed. */
  authTime: Date | null;
}

export interface TokenPair {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  tokenType: 'Bearer';
}

interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  password_hash: string | null; // null: signs in with Google only
  role: Role;
  vendor_id: string | null;
  disabled_at: Date | null;
}

const ISSUER = 'idempotent-ledger';
const AUDIENCE = 'ledger-api';

// Failed-login limits. Per email stops guessing one account's password; per IP
// stops spraying one password across many accounts.
/**
 * Rotation races: a browser fires parallel requests, or a phone retries after a
 * lost response, all carrying the token that was just rotated. Inside this
 * window the old token gets another pair in the same family instead of
 * tripping theft detection (Auth0's "reuse interval"). Past it, reuse revokes
 * the family.
 */
const REUSE_GRACE_MS = 30_000;
const LOGIN_PER_EMAIL = { max: 5, windowSeconds: 15 * 60 };
const LOGIN_PER_IP = { max: 30, windowSeconds: 15 * 60 };
const GOOGLE_PER_IP = { max: 30, windowSeconds: 15 * 60 };
const SANDBOX_PER_IP = { max: 5, windowSeconds: 24 * 3600 };

/**
 * Access tokens: short-lived (15 min) HS256 JWTs, verified without a database
 * round trip for the signature. The guard still loads the user, so disabling
 * an account takes effect on the next request rather than at token expiry.
 *
 * Refresh tokens: opaque, random, stored as a SHA-256, rotated on every use.
 * Reusing a rotated token revokes the whole family (the sign-in), because it
 * means two parties hold the same token and one of them is not the user.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly key: Uint8Array;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly db: Database,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(SandboxService) private readonly sandbox: SandboxService,
    @Inject(GOOGLE_OIDC) private readonly google: GoogleOidc | null,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.key = new TextEncoder().encode(config.jwtSecret);
  }

  async createUser(
    tenantId: string,
    input: { email: string; password: string; role: Role; vendorId?: string | null },
  ): Promise<{ id: string; email: string; role: Role; vendorId: string | null }> {
    const email = input.email.trim().toLowerCase();
    if (input.role === 'vendor' && !input.vendorId) throw Errors.validation('vendorId is required for role vendor');
    if (input.role !== 'vendor' && input.vendorId) throw Errors.validation('Only vendor users belong to a vendor');
    if (input.vendorId) {
      const vendor = await this.db.sql.maybeOne(`SELECT 1 FROM vendors WHERE tenant_id = $1 AND id = $2`, [tenantId, input.vendorId]);
      if (!vendor) throw Errors.notFound('Vendor');
    }
    const passwordHash = await hashPassword(input.password);
    const row = await this.db.tx(async (sql) => {
      const created = await sql.maybeOne<{ id: string }>(
        `INSERT INTO users (tenant_id, email, password_hash, role, vendor_id) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [tenantId, email, passwordHash, input.role, input.vendorId ?? null],
      );
      // Who was given which role (staff roles can request and approve adjustments).
      if (created) {
        await this.audit.record(sql, {
          tenantId,
          actor: 'service',
          action: 'user.created',
          target: { type: 'user', id: created.id },
          details: { email, role: input.role, vendorId: input.vendorId ?? null },
        });
      }
      return created;
    });
    if (!row) throw new AppError(409, 'email_taken', 'A user with this email already exists');
    return { id: row.id, email, role: input.role, vendorId: input.vendorId ?? null };
  }

  async login(emailInput: string, password: string, ctx: { ip: string; device?: string }): Promise<TokenPair> {
    const email = emailInput.trim().toLowerCase();
    await this.limiter.hit({ key: `login:email:${email}`, ...LOGIN_PER_EMAIL }, { key: `login:ip:${ctx.ip}`, ...LOGIN_PER_IP });

    const user = await this.db.sql.maybeOne<UserRow>(`SELECT * FROM users WHERE email = $1`, [email]);
    // Always run scrypt, so unknown emails take as long as wrong passwords.
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok || user.disabled_at) {
      throw Errors.unauthorized('Email or password is incorrect', 'invalid_credentials');
    }
    await this.limiter.reset(`login:email:${email}`);
    return this.db.tx((sql) => this.issue(sql, user, randomUUID(), ctx.device));
  }

  /**
   * Sign in with Google. The Google account (by its stable `sub`) is linked to
   * a user the first time: an invited user with the same, Google-verified email,
   * or, where the tenant allows it, a new sandbox store. Never by an unverified
   * email, which would let anyone claim an invited user's account.
   */
  async googleSignIn(input: GoogleCodeExchange, ctx: { ip: string; device?: string }): Promise<TokenPair & { sandboxCreated: boolean }> {
    if (!this.google) throw new AppError(404, 'google_disabled', 'Google sign-in is not enabled');
    await this.limiter.hit({ key: `google:ip:${ctx.ip}`, ...GOOGLE_PER_IP });
    const g = await this.google.exchange(input);
    if (!g.emailVerified) {
      throw new AppError(403, 'google_email_unverified', 'Your Google account’s email address is not verified.');
    }

    return this.db.tx(async (sql) => {
      // Serialise concurrent first sign-ins of one Google account (double
      // clicks, two tabs), so it can never be linked twice or get two stores.
      await sql.exec(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`google:${g.subject}`]);

      let sandboxCreated = false;
      let user = await sql.maybeOne<UserRow>(
        `UPDATE user_identities i SET last_used_at = now() FROM users u
         WHERE i.provider = 'google' AND i.subject = $1 AND u.id = i.user_id RETURNING u.*`,
        [g.subject],
      );
      if (!user) {
        user = await sql.maybeOne<UserRow>(`SELECT * FROM users WHERE email = $1 FOR UPDATE`, [g.email]);
        if (user) {
          const linked = await sql.maybeOne(`SELECT 1 FROM user_identities WHERE user_id = $1 AND provider = 'google'`, [user.id]);
          if (linked) throw new AppError(409, 'google_account_mismatch', 'This account is linked to a different Google account.');
        } else {
          await this.limiter.hit({ key: `sandbox:ip:${ctx.ip}`, ...SANDBOX_PER_IP });
          const store = await this.sandbox.create(sql, g);
          user = await sql.one<UserRow>(
            `INSERT INTO users (tenant_id, email, password_hash, role, vendor_id, display_name)
             VALUES ($1, $2, NULL, 'vendor', $3, $4) RETURNING *`,
            [store.tenantId, g.email, store.vendorId, g.name],
          );
          sandboxCreated = true;
        }
        await sql.exec(`INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', $1, $2, $3)`, [
          g.subject,
          user.id,
          g.email,
        ]);
      }
      if (user.disabled_at) throw Errors.unauthorized('This account has been disabled', 'account_disabled');
      return { ...(await this.issue(sql, user, randomUUID(), ctx.device)), sandboxCreated };
    });
  }

  /** Rotates a refresh token. Reuse of a rotated token revokes the sign-in. */
  async refresh(refreshToken: string): Promise<TokenPair> {
    const outcome = await this.db.tx(async (sql) => {
      const row = await sql.maybeOne<{
        id: string;
        family_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        device: string | null;
        user_id: string;
        replaced_by: string | null;
        expired: boolean;
        in_grace: boolean;
      }>(
        // Time comparisons use the database clock, so every API instance agrees.
        `SELECT *, expires_at <= now() AS expired,
                (revoked_at IS NOT NULL AND now() - revoked_at < make_interval(secs => $2)) AS in_grace
         FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
        [sha256(refreshToken), REUSE_GRACE_MS / 1000],
      );
      if (!row) return { error: 'invalid' as const };
      if (row.expired) return { error: 'invalid' as const };
      const user = await sql.one<UserRow>(`SELECT * FROM users WHERE id = $1`, [row.user_id]);
      if (user.disabled_at) return { error: 'invalid' as const };
      if (row.revoked_at) {
        // Signed out (revoked without a successor): just invalid, not a theft signal.
        if (!row.replaced_by) return { error: 'invalid' as const };
        const inGrace = row.in_grace;
        const familyLive =
          inGrace &&
          (await sql.maybeOne(`SELECT 1 FROM refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL AND expires_at > now() LIMIT 1`, [
            row.family_id,
          ]));
        if (familyLive) return { pair: await this.issue(sql, user, row.family_id, row.device ?? undefined) };
        await sql.exec(`UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [row.family_id]);
        return { error: 'reused' as const, userId: row.user_id };
      }
      const pair = await this.issue(sql, user, row.family_id, row.device ?? undefined);
      await sql.exec(
        `UPDATE refresh_tokens SET revoked_at = now(), replaced_by = (SELECT id FROM refresh_tokens WHERE token_hash = $2) WHERE id = $1`,
        [row.id, sha256(pair.refreshToken)],
      );
      return { pair };
    });
    if ('pair' in outcome && outcome.pair) return outcome.pair;
    if (outcome.error === 'reused') {
      // Committed above: the family stays revoked even though this request fails.
      this.logger.warn(`refresh token reuse for user ${outcome.userId}; sign-in revoked`);
      throw Errors.unauthorized('This session was ended for your security. Please sign in again.', 'refresh_token_reused');
    }
    throw Errors.unauthorized('Session expired. Please sign in again.', 'invalid_refresh_token');
  }

  /** Ends one sign-in (the token's family). Unknown tokens are ignored. */
  async logout(refreshToken: string): Promise<void> {
    await this.db.sql.exec(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1) AND revoked_at IS NULL`,
      [sha256(refreshToken)],
    );
  }

  async verifyAccessToken(token: string): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
        // exp is stamped by one instance and checked by another: allow for clock skew.
        clockTolerance: 30,
      });
      const { sub, tid, role, vid, auth_time } = payload as Partial<Omit<AccessClaims, 'authTime'>> & { auth_time?: unknown };
      if (typeof sub !== 'string' || typeof tid !== 'string' || !ROLES.includes(role as Role)) throw new Error('bad claims');
      return {
        sub,
        tid,
        role: role as Role,
        vid: typeof vid === 'string' ? vid : null,
        authTime: typeof auth_time === 'number' ? new Date(auth_time * 1000) : null,
      };
    } catch {
      throw Errors.unauthorized('Access token is invalid or expired', 'invalid_token');
    }
  }

  private async issue(sql: Sql, user: UserRow, familyId: string, device?: string): Promise<TokenPair> {
    // A new sign-in starts its family now; a refresh keeps the family's original time.
    const refreshToken = randomBytes(32).toString('base64url');
    const { expires_at: refreshExp, authenticated_at: authAt } = await sql.one<{ expires_at: Date; authenticated_at: Date }>(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, device, authenticated_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5,
               coalesce((SELECT min(authenticated_at) FROM refresh_tokens WHERE family_id = $2), now()))
       RETURNING expires_at, authenticated_at`,
      [user.id, familyId, sha256(refreshToken), this.config.refreshTokenTtlSeconds, device?.slice(0, 200) ?? null],
    );

    const now = Math.floor(Date.now() / 1000);
    const accessExp = now + this.config.accessTokenTtlSeconds;
    const claims = { tid: user.tenant_id, role: user.role, vid: user.vendor_id, auth_time: Math.floor(authAt.getTime() / 1000) };
    const accessToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user.id)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(accessExp)
      .setJti(randomUUID())
      .sign(this.key);

    return {
      accessToken,
      accessTokenExpiresAt: new Date(accessExp * 1000).toISOString(),
      refreshToken,
      refreshTokenExpiresAt: refreshExp.toISOString(),
      tokenType: 'Bearer',
    };
  }
}
