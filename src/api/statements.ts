import type { Response } from 'express';
import type { Currency } from '../common/money.js';
import { type StatementLine, statementCsv } from '../marketplace/statements.service.js';

/** Sends a date-range statement as a CSV download. */
export function sendStatementCsv(
  res: Response,
  s: { from: string; to: string; currency: Currency; vendor: { name: string }; opening: { total: string }; closing: { total: string }; lines: StatementLine[] },
): string {
  const slug = s.vendor.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'vendor';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-${s.currency}-${s.from}-to-${s.to}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  return statementCsv(s);
}
