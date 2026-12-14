import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule, configureApp } from './app.module.js';
import { AppLogger } from './common/logger.js';
import { loadConfig, migrationUrl } from './config.js';
import { runMigrations } from './db/migrate.js';

async function bootstrap() {
  const config = loadConfig();
  const logger = new AppLogger({ format: config.logFormat, level: config.logLevel });
  Logger.overrideLogger(logger); // the migration lines below are written before the app exists
  // Hosts without a release step (free tiers) migrate on boot. Safe with several
  // instances: the runner holds an advisory lock, so the others wait. That lock is
  // session-scoped, so behind a transaction pooler (Neon's pooled URL, PgBouncer)
  // point MIGRATION_DATABASE_URL at a direct connection.
  if (process.env.MIGRATE_ON_START === 'true') {
    const applied = await runMigrations(migrationUrl(config));
    new Logger('Migrations').log(applied.length ? `applied ${applied.join(', ')}` : 'schema up to date');
  }
  // rawBody: webhook signatures are computed over the exact bytes received.
  const app = await NestFactory.create(AppModule, { rawBody: true, logger });
  configureApp(app);
  await app.listen(config.port);
  new Logger('Bootstrap').log(`listening on http://localhost:${config.port} (docs: /docs, Paystack mode: ${config.paystackMode})`);
}

await bootstrap();
