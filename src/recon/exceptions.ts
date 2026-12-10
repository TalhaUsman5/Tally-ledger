import type { Sql } from '../db/database.js';

/** Records something a human must look at. Idempotent per (kind, reference). */
export async function recordReconException(
  sql: Sql,
  input: { tenantId: string | null; kind: string; reference: string; details?: Record<string, unknown> },
): Promise<void> {
  await sql.exec(
    `INSERT INTO recon_exceptions (tenant_id, kind, reference, details) VALUES ($1, $2, $3, $4)
     ON CONFLICT (kind, reference) DO NOTHING`,
    [input.tenantId, input.kind, input.reference, JSON.stringify(input.details ?? {}, (_, v) => (typeof v === 'bigint' ? v.toString() : v))],
  );
}
