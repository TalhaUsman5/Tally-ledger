import { AppError } from '../common/errors.js';
import { type Currency, exponentOf } from '../common/money.js';

/** One line of a bank statement, amounts in minor units: money in positive, out negative. */
export interface BankLine {
  postedOn: string; // YYYY-MM-DD
  narration: string;
  amount: bigint;
  balance: bigint | null;
}

export const MAX_STATEMENT_ROWS = 20_000;

/** Paystack pays out the next working day or so: a deposit up to this many days after a settlement still matches it. */
export const DEPOSIT_WINDOW_DAYS = 3;

/**
 * Reads a bank statement exported as CSV. Banks don't agree on a layout, so the
 * header row is found by its names (account details above it are skipped) and
 * the columns are matched by common names: a date, a narration, and either
 * separate credit and debit columns or one signed amount. Dates are read day
 * first (Nigerian banks write 05/12/2026 and 05-Dec-2026). Rows without an
 * amount or a date (opening balance, totals) are skipped.
 */
export function parseBankStatement(csv: string, currency: Currency): { lines: BankLine[]; periodFrom: string; periodTo: string } {
  const rows = parseCsv(csv.replace(/^﻿/, ''));
  const headerAt = rows.findIndex((r) => columnsOf(r) !== null);
  if (headerAt < 0) {
    throw bad('No header row found: expected a date column, a narration or description, and credit/debit or amount columns');
  }
  const cols = columnsOf(rows[headerAt] ?? [])!;
  const exp = exponentOf(currency);
  const lines: BankLine[] = [];
  for (let i = headerAt + 1; i < rows.length; i++) {
    const row = rows[i] ?? [];
    const cell = (c: number | undefined) => (c === undefined ? '' : (row[c] ?? '').trim());
    const lineNo = i + 1;
    let amount: bigint;
    if (cols.amount !== undefined) {
      amount = money(cell(cols.amount), exp, lineNo);
    } else {
      amount = money(cell(cols.credit), exp, lineNo) - money(cell(cols.debit), exp, lineNo);
    }
    const dateText = cell(cols.date);
    // Opening balance, blank lines, and totals (an amount but no date).
    if (amount === 0n || !dateText) continue;
    const postedOn = parseDay(dateText);
    if (!postedOn) throw bad(`Line ${lineNo}: can't read the date "${dateText.slice(0, 40)}"`);
    const balanceText = cell(cols.balance);
    lines.push({
      postedOn,
      narration: cell(cols.narration).replace(/\s+/g, ' ').slice(0, 500),
      amount,
      balance: balanceText ? money(balanceText, exp, lineNo) : null,
    });
    if (lines.length > MAX_STATEMENT_ROWS) throw bad(`A statement can have at most ${MAX_STATEMENT_ROWS} lines; split it by month`);
  }
  if (!lines.length) throw bad('The statement has no transactions');
  const days = lines.map((l) => l.postedOn).sort();
  return { lines, periodFrom: days[0]!, periodTo: days[days.length - 1]! };
}

const bad = (message: string) => new AppError(400, 'invalid_statement', message);

const NAMES = {
  // Earlier names win: the transaction date over the value date.
  date: ['transaction date', 'trans date', 'tran date', 'txn date', 'posted date', 'posting date', 'date', 'value date'],
  narration: ['narration', 'description', 'transaction details', 'details', 'remarks', 'particulars'],
  credit: ['credit', 'credits', 'credit amount', 'money in', 'deposit', 'deposits', 'lodgement', 'cr'],
  debit: ['debit', 'debits', 'debit amount', 'money out', 'withdrawal', 'withdrawals', 'dr'],
  amount: ['amount', 'transaction amount'],
  balance: ['balance', 'running balance', 'closing balance', 'balance amount'],
};

type Columns = { date: number; narration: number; credit?: number; debit?: number; amount?: number; balance?: number };

function columnsOf(row: string[]): Columns | null {
  // "Credit (₦)" and "Credit Amount." both read as their words.
  const names = row.map((h) => h.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim());
  const find = (options: string[]) => {
    for (const o of options) {
      const i = names.indexOf(o);
      if (i >= 0) return i;
    }
    return undefined;
  };
  const date = find(NAMES.date);
  const narration = find(NAMES.narration);
  const credit = find(NAMES.credit);
  const debit = find(NAMES.debit);
  const amount = credit === undefined ? find(NAMES.amount) : undefined;
  if (date === undefined || narration === undefined || (credit === undefined && amount === undefined)) return null;
  return { date, narration, credit, debit, amount, balance: find(NAMES.balance) };
}

/** "1,234,567.89", "₦ 500.00", "(250.00)" or "-250" to minor units, exactly. Blank is 0. */
function money(text: string, exp: number, lineNo: number): bigint {
  let t = text.replace(/[\s,₦$]|NGN|USD|GHS|KES|ZAR/g, '');
  if (!t || t === '-') return 0n;
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }
  if (t.startsWith('-')) {
    negative = !negative;
    t = t.slice(1);
  }
  const m = new RegExp(`^(\\d{1,15})(?:\\.(\\d{1,${exp}}))?$`).exec(t);
  if (!m) throw bad(`Line ${lineNo}: "${text.slice(0, 40)}" is not an amount`);
  const minor = BigInt(m[1]!) * 10n ** BigInt(exp) + BigInt((m[2] ?? '').padEnd(exp, '0') || '0');
  return negative ? -minor : minor;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** YYYY-MM-DD from 2026-12-05, 05/12/2026, 05-12-26, 05-Dec-2026 or 5 December 2026; null if none of those. */
export function parseDay(text: string): string | null {
  let y: number, m: number, d: number;
  let r: RegExpExecArray | null;
  if ((r = /^(\d{4})-(\d{2})-(\d{2})/.exec(text))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4}|\d{2})\b/.exec(text))) [d, m, y] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[/\- ]([A-Za-z]{3})[A-Za-z]*[/\-, ]+(\d{4}|\d{2})\b/.exec(text))) {
    [d, m, y] = [Number(r[1]), MONTHS.indexOf(r[2]!.toLowerCase()) + 1, Number(r[3])];
  } else return null;
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** RFC 4180: commas, quoted fields with "" for a quote, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
