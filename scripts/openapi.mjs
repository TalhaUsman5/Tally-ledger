/**
 * Writes openapi.json from the compiled API (run `nest build` first: Swagger
 * reads the decorator type metadata that tsc emits and esbuild/tsx doesn't).
 * No database or listening server is needed. `npm run api:types` then
 * generates the TypeScript types the web and mobile apps compile against.
 */
import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';

process.env.JOBS_ENABLED = 'false';
const { AppModule, openApiDocument } = await import('../dist/app.module.js');
const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
const doc = openApiDocument(app);
writeFileSync('openapi.json', `${JSON.stringify(doc, null, 2)}\n`);
await app.close();
console.log(`openapi.json: ${Object.keys(doc.paths).length} paths, ${Object.keys(doc.components?.schemas ?? {}).length} schemas`);
process.exit(0);
