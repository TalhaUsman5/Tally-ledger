import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { acceptableRequestId, runWithContext } from './context.js';

const logger = new Logger('HTTP');

/**
 * Gives every request an id: the caller's X-Request-Id when it sent a sane one
 * (the web app sends its own, so one id spans browser server and API), else a
 * fresh UUID. The id is echoed back in X-Request-Id and is on every log line
 * written while the request is served. One access line per request on finish;
 * health checks are skipped, they'd drown everything else.
 */
export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers['x-request-id'];
  const requestId = acceptableRequestId(header) ? header : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const started = performance.now();
  res.on('finish', () => {
    const path = req.originalUrl.split('?')[0] ?? '';
    if (path.startsWith('/health')) return;
    const durationMs = Math.round(performance.now() - started);
    // Query strings stay out of logs: they can carry cursors and search terms.
    logger.log({ msg: `${req.method} ${path} ${res.statusCode} ${durationMs}ms`, method: req.method, path, status: res.statusCode, durationMs, requestId });
  });
  runWithContext({ requestId }, next);
}
