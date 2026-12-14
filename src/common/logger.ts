import type { LoggerService } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { currentContext } from './context.js';

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'verbose';

export interface LoggerOptions {
  /** json: one JSON object per line, for a log pipeline. pretty: one readable line, for a terminal. */
  format: 'json' | 'pretty';
  /** debug also writes debug and verbose lines. */
  level: 'info' | 'debug';
}

/**
 * The process logger (API and worker). Every line carries the request id or job
 * run it was written under, and the OpenTelemetry trace and span ids when tracing
 * is on, so a log search and a trace lead to each other. Pass a plain object as
 * the message to log fields: logger.log({ msg: 'paid', orderId }).
 */
export class AppLogger implements LoggerService {
  constructor(private readonly opts: LoggerOptions) {}

  log(message: unknown, ...rest: unknown[]) {
    this.write('info', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]) {
    this.write('verbose', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]) {
    this.write('fatal', message, rest);
  }

  private write(level: Level, message: unknown, rest: unknown[]) {
    if ((level === 'debug' || level === 'verbose') && this.opts.level !== 'debug') return;
    // Nest passes (message, context) or, for errors, (message, stack, context).
    const params = [...rest];
    const context = params.length && typeof params.at(-1) === 'string' ? (params.pop() as string) : undefined;
    const stack = level === 'error' && typeof params[0] === 'string' ? (params.shift() as string) : undefined;

    const fields: Record<string, unknown> = {};
    let msg: string;
    if (message instanceof Error) {
      msg = message.message;
      fields.stack = message.stack;
    } else if (message && typeof message === 'object') {
      const { msg: m, ...more } = message as Record<string, unknown>;
      msg = typeof m === 'string' ? m : '';
      Object.assign(fields, more);
    } else {
      msg = String(message);
    }
    if (stack) fields.stack = stack;
    const span = trace.getActiveSpan()?.spanContext();
    const entry = {
      time: new Date().toISOString(),
      level,
      context,
      msg,
      ...currentContext(),
      ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
      ...fields,
    };
    const out = level === 'error' || level === 'fatal' ? process.stderr : process.stdout;
    out.write(`${this.opts.format === 'json' ? JSON.stringify(entry, jsonSafe) : pretty(entry)}\n`);
  }
}

function jsonSafe(_key: string, value: unknown) {
  return typeof value === 'bigint' ? value.toString() : value;
}

function pretty(entry: Record<string, unknown>): string {
  const { time, level, context, msg, stack, ...fields } = entry;
  const kv = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v, jsonSafe)}`)
    .join(' ');
  const head = `${String(time).slice(11, 23)} ${String(level).toUpperCase().padEnd(5)} ${context ? `[${String(context)}] ` : ''}${String(msg)}`;
  return [head, kv].filter(Boolean).join('  ') + (stack ? `\n${String(stack)}` : '');
}
