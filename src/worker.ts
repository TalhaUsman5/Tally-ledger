import 'reflect-metadata';
import { createServer } from 'node:http';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppLogger } from './common/logger.js';
import { loadConfig } from './config.js';
import { JobsService } from './jobs/jobs.service.js';
import { WorkerModule } from './worker.module.js';

/**
 * The background worker: webhooks, the outbox, payout release, stale withdrawal
 * and refund checks, push delivery. Run it next to the API (`node dist/worker.js`,
 * same image) and start the API with JOBS_ENABLED=false, so a slow job never
 * competes with requests for the event loop or the connection pool, and the two
 * scale and restart independently. Migrations stay with the API's release step.
 */
async function bootstrap() {
  const config = loadConfig();
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: new AppLogger({ format: config.logFormat, level: config.logLevel }) });
  app.enableShutdownHooks();
  const jobs = app.get(JobsService);
  jobs.start();

  // Liveness for the container health check (the image's HEALTHCHECK asks
  // /health/live on PORT), plus each job's last run, for whoever is debugging.
  const server = createServer((req, res) => {
    const ok = req.url === '/health' || req.url === '/health/live';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { status: 'ok', jobs: jobs.status() } : { error: 'not found' }));
  });
  server.listen(config.port);
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  new Logger('Worker').log(`background jobs running (health: http://localhost:${config.port}/health)`);
}

await bootstrap();
