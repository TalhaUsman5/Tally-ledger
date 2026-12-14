# syntax=docker/dockerfile:1
# Ledger API. Build: docker build -t ledger-api .
# Release step (once per deploy): docker run --rm -e DATABASE_URL=... ledger-api node dist/migrate-cli.js

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

# Demo data loader (dev dependencies + scripts). Not the runtime image:
#   docker compose -f docker-compose.prod.yml --profile demo run --rm seed
FROM build AS tools
COPY scripts ./scripts
COPY migrations ./migrations
CMD ["sh", "-c", "npm run db:seed && npm run db:seed-demo"]

FROM node:24-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
USER node
EXPOSE 3000
# Liveness only: readiness (/health/ready) is for the load balancer, which should
# stop routing here when Postgres is unreachable, not restart the container.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# telemetry.js turns on OpenTelemetry tracing when OTEL_* variables configure an exporter.
CMD ["node", "--import", "./dist/telemetry.js", "dist/main.js"]
