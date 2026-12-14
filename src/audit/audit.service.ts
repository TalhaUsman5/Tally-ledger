import { Inject, Injectable } from '@nestjs/common';
import { Database, type Queryable } from '../db/database.js';

export interface AuditEntry {
  tenantId: string;
  /** user:<id>, service (the tenant's API key) or system. */
  actor: string;
  /** What happened, as noun.verb: approval.requested, journal.posted, withdrawal.requested. */
  action: string;
  target?: { type: string; id: string };
  details?: Record<string, unknown>;
}

export interface AuditEventRow {
  seq: bigint;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
  request_id: string | null;
  at: Date;
  hash: Buffer;
}

/**
 * The audit trail (migrations/007). record() takes the caller's transaction, so
 * an action and its audit row commit together or not at all. The database
 * numbers each tenant's events and chains their hashes; see verify().
 */
@Injectable()
export class AuditService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async record(sql: Queryable, e: AuditEntry): Promise<void> {
    await sql.exec(
      `INSERT INTO audit_events (tenant_id, seq, actor, action, target_type, target_id, details, prev_hash, hash)
       VALUES ($1, 0, $2, $3, $4, $5, $6, '', '')`, // seq and hashes are set by the chain trigger
      [e.tenantId, e.actor, e.action, e.target?.type ?? null, e.target?.id ?? null, JSON.stringify(e.details ?? {}, bigintSafe)],
    );
  }

  /** Newest first, keyset paginated by seq. */
  async list(tenantId: string, opts: { before?: bigint; limit: number }): Promise<AuditEventRow[]> {
    return this.db.tenant(tenantId).many<AuditEventRow>(
      `SELECT seq, actor, action, target_type, target_id, details, request_id, at, hash FROM audit_events
       WHERE tenant_id = $1 AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
      [tenantId, opts.before?.toString() ?? null, opts.limit],
    );
  }

  /** The latest event's number and hash: publish it elsewhere to anchor the chain. */
  async head(tenantId: string): Promise<{ seq: bigint; hash: Buffer } | null> {
    return this.db
      .tenant(tenantId)
      .maybeOne<{ seq: bigint; hash: Buffer }>(`SELECT seq, hash FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1`, [tenantId]);
  }
}

/** Rows that break a tenant's chain: wrong hash, wrong link, or a gap. Empty when intact. */
export const AUDIT_CHAIN_BREAKS_SQL = `
  SELECT seq, problem FROM (
    SELECT e.seq,
      CASE
        WHEN e.seq <> ROW_NUMBER() OVER w THEN 'gap or reordering before this event'
        WHEN e.prev_hash <> COALESCE(LAG(e.hash) OVER w, audit_genesis(e.tenant_id)) THEN 'does not link to the previous event'
        WHEN e.hash <> sha256(e.prev_hash || audit_payload(e)) THEN 'contents changed after it was written'
      END AS problem
    FROM audit_events e WHERE e.tenant_id = $1
    WINDOW w AS (ORDER BY e.seq)
  ) checked WHERE problem IS NOT NULL ORDER BY seq`;

function bigintSafe(_key: string, value: unknown) {
  return typeof value === 'bigint' ? value.toString() : value;
}
