/**
 * OpenTelemetry tracing, loaded before the app: node --import ./dist/telemetry.js dist/main.js
 *
 * Off (and free) unless an exporter is configured with the standard variables:
 * OTEL_EXPORTER_OTLP_ENDPOINT (+ OTEL_EXPORTER_OTLP_HEADERS for a hosted backend
 * such as Honeycomb, Grafana Cloud or a local Jaeger), or OTEL_TRACES_EXPORTER=console
 * to print spans while debugging. Sampling follows OTEL_TRACES_SAMPLER; the polling
 * jobs make a trace per run, so a busy deployment samples, e.g.
 * OTEL_TRACES_SAMPLER=parentbased_traceidratio, OTEL_TRACES_SAMPLER_ARG=0.1.
 *
 * Traced: incoming HTTP (not health checks), Nest handlers, outgoing HTTP (Paystack,
 * Expo push), every Postgres query and Redis command, and each background job run.
 * SQL is recorded as written, with $1 placeholders: parameter values (amounts,
 * emails, tokens) never leave the process.
 */
import { register } from 'node:module';

const env = process.env;
const exporterConfigured = Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_TRACES_EXPORTER);

if (exporterConfigured && env.OTEL_SDK_DISABLED !== 'true') {
  // The app is ESM: instrumentations patch pg, ioredis and express through this loader hook.
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  const [{ NodeSDK }, { HttpInstrumentation }, { ExpressInstrumentation }, { NestInstrumentation }, { PgInstrumentation }, { IORedisInstrumentation }] =
    await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/instrumentation-http'),
      import('@opentelemetry/instrumentation-express'),
      import('@opentelemetry/instrumentation-nestjs-core'),
      import('@opentelemetry/instrumentation-pg'),
      import('@opentelemetry/instrumentation-ioredis'),
    ]);
  const sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME ?? (process.argv[1]?.endsWith('worker.js') ? 'ledger-worker' : 'ledger-api'),
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => req.url?.startsWith('/health') ?? false }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
    ],
  });
  sdk.start();
  // Flush buffered spans on the way out (Nest's own shutdown hooks run on the same signals).
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void sdk.shutdown().catch(() => {}));
}

export {};
