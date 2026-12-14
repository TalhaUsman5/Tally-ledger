import { randomBytes, randomInt } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import type { StepUpPurpose, UserPrincipal } from '../common/http.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database, type Sql } from '../db/database.js';
import { RateLimiter } from './rate-limiter.js';
import { base32Encode, matchTotp, newTotpSecret, otpauthUri, SecretBox } from './totp.js';

/** How long a step-up grant lasts: long enough to finish one form. */
export const STEP_UP_TTL_SECONDS = 300;
/** Setting up an authenticator needs a sign-in this recent (password or Google). */
export const RECENT_SIGN_IN_SECONDS = 600;
/** An authenticator not confirmed within this is abandoned. */
const ENROLMENT_TTL_SECONDS = 15 * 60;
const RECOVERY_CODE_COUNT = 10;
/** Shown in authenticator apps next to the code. */
const ISSUER = 'Tally';
/**
 * Wrong codes per person: with three valid codes in the window at any moment, five
 * guesses per 15 minutes make guessing a 6-digit code take years. Shared by
 * enrolment, step-up and recovery codes, so one can't be used to dodge another.
 */
const CODE_ATTEMPTS = { max: 5, windowSeconds: 15 * 60 };

// No 0/O, 1/I/L: recovery codes get read off paper.
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

interface AuthenticatorRow {
  id: string;
  user_id: string;
  secret_sealed: Buffer;
  last_used_step: string | null; // bigint
  confirmed_at: Date | null;
  created_at: Date;
}

export interface SecurityState {
  authenticator: { enrolledAt: string } | null;
  recoveryCodesLeft: number;
}

/** The person's own security changes, told to them in the app (and by push). */
export type SecurityChange = 'authenticator_added' | 'authenticator_removed' | 'recovery_code_used';

export const normaliseRecoveryCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Step-up authentication: a second, fresh proof of who's asking before an action
 * that moves where money goes. A session (even a stolen one) isn't enough; a code
 * from the person's authenticator app, or a recovery code, is.
 *
 * Verifying a code issues a grant: random, stored as a SHA-256, for one purpose,
 * valid 5 minutes, spent once, inside the transaction of the change it allows.
 */
@Injectable()
export class StepUpService {
  private readonly logger = new Logger(StepUpService.name);
  private readonly box: SecretBox;

  constructor(
    @Inject(CONFIG) config: AppConfig,
    @Inject(Database) private readonly db: Database,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    if (!config.mfaEncryptionKey && process.env.NODE_ENV === 'production') {
      this.logger.warn('MFA_ENCRYPTION_KEY is not set; authenticator secrets are sealed with a key derived from JWT_SECRET.');
    }
    // HKDF: the sealing key never shares bytes with the secret it comes from.
    this.box = SecretBox.derive(config.mfaEncryptionKey ?? config.jwtSecret, 'mfa-secrets/v1');
  }

  async state(userId: string): Promise<SecurityState> {
    const row = await this.db.sql.maybeOne<{ confirmed_at: Date; left: number }>(
      `SELECT a.confirmed_at, (SELECT count(*)::int FROM recovery_codes r WHERE r.authenticator_id = a.id AND r.used_at IS NULL) AS left
       FROM user_authenticators a WHERE a.user_id = $1 AND a.confirmed_at IS NOT NULL AND a.removed_at IS NULL`,
      [userId],
    );
    return { authenticator: row ? { enrolledAt: row.confirmed_at.toISOString() } : null, recoveryCodesLeft: row?.left ?? 0 };
  }

  async enrolled(userId: string): Promise<boolean> {
    return (await this.state(userId)).authenticator !== null;
  }

  /**
   * Starts setting up an authenticator app. Needs a recent sign-in, so a session
   * taken from someone (a copied refresh token) can't add the thief's own phone.
   * Replacing one means removing it first, which itself needs a code from it.
   */
  async beginEnrolment(me: UserPrincipal): Promise<{ secret: string; otpauthUri: string; expiresAt: string }> {
    const ageMs = me.authTime ? Date.now() - me.authTime.getTime() : Infinity;
    if (ageMs > RECENT_SIGN_IN_SECONDS * 1000) {
      throw new AppError(403, 'recent_sign_in_required', 'For your security, sign in again before setting up an authenticator app.', {
        maxAgeSeconds: RECENT_SIGN_IN_SECONDS,
      });
    }
    const secret = newTotpSecret();
    const { email, created_at } = await this.db.tx(async (sql) => {
      await this.lockUser(sql, me.userId);
      if (await this.active(sql, me.userId)) {
        throw new AppError(409, 'authenticator_exists', 'An authenticator app is already set up. Remove it first to switch to another.');
      }
      await sql.exec(`UPDATE user_authenticators SET removed_at = now() WHERE user_id = $1 AND confirmed_at IS NULL AND removed_at IS NULL`, [
        me.userId,
      ]);
      const user = await sql.one<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [me.userId]);
      const row = await sql.one<{ created_at: Date }>(
        `INSERT INTO user_authenticators (user_id, secret_sealed) VALUES ($1, $2) RETURNING created_at`,
        [me.userId, this.box.seal(secret, me.userId)],
      );
      return { email: user.email, created_at: row.created_at };
    });
    return {
      secret: base32Encode(secret),
      otpauthUri: otpauthUri(secret, email, ISSUER),
      expiresAt: new Date(created_at.getTime() + ENROLMENT_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /** Finishes set-up with a first code from the app; returns recovery codes, shown once. */
  async confirmEnrolment(me: UserPrincipal, code: string): Promise<{ recoveryCodes: string[]; state: SecurityState }> {
    await this.limiter.hit({ key: `step-up:user:${me.userId}`, ...CODE_ATTEMPTS });
    const recoveryCodes = await this.db.tx(async (sql) => {
      await this.lockUser(sql, me.userId);
      const pending = await sql.maybeOne<AuthenticatorRow & { stale: boolean }>(
        `SELECT *, created_at < now() - make_interval(secs => $2) AS stale FROM user_authenticators
         WHERE user_id = $1 AND confirmed_at IS NULL AND removed_at IS NULL`,
        [me.userId, ENROLMENT_TTL_SECONDS],
      );
      if (!pending || pending.stale) {
        throw new AppError(409, 'no_pending_authenticator', 'Set-up has expired. Start again to get a new QR code.');
      }
      const step = matchTotp(this.box.open(pending.secret_sealed, me.userId), code);
      if (step === null) throw invalidCode();
      await sql.exec(`UPDATE user_authenticators SET confirmed_at = now(), last_used_step = $2 WHERE id = $1`, [pending.id, step]);
      const codes = await this.issueRecoveryCodes(sql, pending.id);
      await this.record(sql, me, 'security.authenticator_added', pending.id, {});
      await this.notify(sql, me, 'authenticator_added');
      return codes;
    });
    await this.limiter.reset(`step-up:user:${me.userId}`);
    return { recoveryCodes, state: await this.state(me.userId) };
  }

  /**
   * Checks a code (6 digits from the app, or a recovery code) and issues a grant
   * for one purpose. A code is accepted once: a time step at or before the last
   * one used is refused, so a code seen over someone's shoulder is already spent.
   */
  async verify(me: UserPrincipal, purpose: StepUpPurpose, code: string): Promise<{ token: string; expiresAt: string; method: 'totp' | 'recovery_code' }> {
    await this.limiter.hit({ key: `step-up:user:${me.userId}`, ...CODE_ATTEMPTS });
    const token = randomBytes(32).toString('base64url');
    const result = await this.db.tx(async (sql) => {
      const auth = await this.active(sql, me.userId, { lock: true });
      if (!auth) throw enrolmentRequired();
      let method: 'totp' | 'recovery_code';
      if (/^[0-9]{6}$/.test(code.trim())) {
        const step = matchTotp(this.box.open(auth.secret_sealed, me.userId), code.trim());
        if (step === null || (auth.last_used_step !== null && step <= Number(auth.last_used_step))) throw invalidCode();
        await sql.exec(`UPDATE user_authenticators SET last_used_step = $2 WHERE id = $1`, [auth.id, step]);
        method = 'totp';
      } else {
        const used = await sql.maybeOne<{ id: string }>(
          `UPDATE recovery_codes SET used_at = now() WHERE authenticator_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
          [auth.id, sha256(normaliseRecoveryCode(code))],
        );
        if (!used) throw invalidCode();
        method = 'recovery_code';
        await this.notify(sql, me, 'recovery_code_used');
      }
      const grant = await sql.one<{ id: string; expires_at: Date }>(
        `INSERT INTO step_up_grants (tenant_id, user_id, purpose, method, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING id, expires_at`,
        [me.tenant.id, me.userId, purpose, method, sha256(token), STEP_UP_TTL_SECONDS],
      );
      await this.record(sql, me, 'security.step_up', grant.id, { purpose, method });
      return { expiresAt: grant.expires_at.toISOString(), method };
    });
    await this.limiter.reset(`step-up:user:${me.userId}`);
    return { token, ...result };
  }

  /**
   * Read-only check (the guard): is this an unspent, unexpired grant of this
   * person's for this purpose? Returns its id; spending it is the handler's job.
   */
  async check(me: UserPrincipal, purpose: StepUpPurpose, token: string | undefined): Promise<string> {
    const grant = token
      ? await this.db.sql.maybeOne<{ id: string }>(
          `SELECT id FROM step_up_grants
           WHERE token_hash = $1 AND user_id = $2 AND purpose = $3 AND used_at IS NULL AND expires_at > now()`,
          [sha256(token), me.userId, purpose],
        )
      : null;
    if (grant) return grant.id;
    if (!(await this.enrolled(me.userId))) throw enrolmentRequired();
    throw stepUpRequired(purpose);
  }

  /**
   * Spends a grant inside the caller's transaction. If that transaction rolls back
   * (the change failed), the grant is unspent again and can be retried in its 5 minutes.
   */
  async spend(sql: Sql, grantId: string, purpose: StepUpPurpose): Promise<void> {
    const n = await sql.exec(`UPDATE step_up_grants SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()`, [grantId]);
    if (n !== 1) throw stepUpRequired(purpose);
  }

  /** Removes the authenticator (and its recovery codes). Needs a code from it first. */
  async removeAuthenticator(me: UserPrincipal, grantId: string): Promise<SecurityState> {
    await this.db.tx(async (sql) => {
      await this.spend(sql, grantId, 'manage_security');
      const auth = await this.active(sql, me.userId, { lock: true });
      if (!auth) throw enrolmentRequired();
      await sql.exec(`UPDATE user_authenticators SET removed_at = now() WHERE id = $1`, [auth.id]);
      await sql.exec(`UPDATE recovery_codes SET used_at = now() WHERE authenticator_id = $1 AND used_at IS NULL`, [auth.id]);
      await this.record(sql, me, 'security.authenticator_removed', auth.id, {});
      await this.notify(sql, me, 'authenticator_removed');
    });
    return this.state(me.userId);
  }

  /** Swaps the recovery codes for new ones (the old set stops working). Needs a code. */
  async replaceRecoveryCodes(me: UserPrincipal, grantId: string): Promise<{ recoveryCodes: string[]; state: SecurityState }> {
    const recoveryCodes = await this.db.tx(async (sql) => {
      await this.spend(sql, grantId, 'manage_security');
      const auth = await this.active(sql, me.userId, { lock: true });
      if (!auth) throw enrolmentRequired();
      await sql.exec(`UPDATE recovery_codes SET used_at = now() WHERE authenticator_id = $1 AND used_at IS NULL`, [auth.id]);
      const codes = await this.issueRecoveryCodes(sql, auth.id);
      await this.record(sql, me, 'security.recovery_codes_replaced', auth.id, {});
      return codes;
    });
    return { recoveryCodes, state: await this.state(me.userId) };
  }

  private active(sql: Sql, userId: string, opts: { lock?: boolean } = {}): Promise<AuthenticatorRow | null> {
    return sql.maybeOne<AuthenticatorRow>(
      `SELECT * FROM user_authenticators WHERE user_id = $1 AND confirmed_at IS NOT NULL AND removed_at IS NULL${opts.lock ? ' FOR UPDATE' : ''}`,
      [userId],
    );
  }

  /** Serialises one person's set-up steps (two tabs, double clicks). */
  private async lockUser(sql: Sql, userId: string): Promise<void> {
    await sql.one(`SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [userId]);
  }

  private async issueRecoveryCodes(sql: Sql, authenticatorId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
      const raw = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
      return `${raw.slice(0, 5)}-${raw.slice(5)}`;
    });
    for (const code of codes) {
      await sql.exec(`INSERT INTO recovery_codes (authenticator_id, code_hash) VALUES ($1, $2)`, [authenticatorId, sha256(normaliseRecoveryCode(code))]);
    }
    return codes;
  }

  private record(sql: Sql, me: UserPrincipal, action: string, targetId: string, details: Record<string, unknown>) {
    return this.audit.record(sql, {
      tenantId: me.tenant.id,
      actor: `user:${me.userId}`,
      action,
      target: { type: 'user', id: me.userId },
      details: { ...details, ref: targetId },
    });
  }

  private async notify(sql: Sql, me: UserPrincipal, change: SecurityChange): Promise<void> {
    await sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'user.security_changed', $2)`, [
      me.tenant.id,
      { userId: me.userId, change },
    ]);
  }
}

const invalidCode = () => new AppError(422, 'invalid_code', 'That code didn’t work. Check your authenticator app and try the newest code.');

// 403, not 401: the session is fine. Clients treat 401 as "signed out".
const enrolmentRequired = () =>
  new AppError(403, 'step_up_enrolment_required', 'Set up an authenticator app first: this change needs a code from it.');

const stepUpRequired = (purpose: StepUpPurpose) =>
  new AppError(403, 'step_up_required', 'Enter a code from your authenticator app to confirm this change.', { purpose });

