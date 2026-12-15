import { Controller, Get, HttpCode, Inject, type INestApplication, Module, Res, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Response } from 'express';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AuthController, UsersController } from './api/auth.controller.js';
import { BanksController } from './api/banks.controller.js';
import { DevController } from './api/dev.controller.js';
import { MeController, OpsController } from './api/me.controller.js';
import { SecurityController } from './api/security.controller.js';
import { KycLimitsController } from './api/kyc.controller.js';
import { LedgerController } from './api/ledger.controller.js';
import { OrdersController, VendorsController } from './api/marketplace.controller.js';
import { AllExceptionsFilter } from './common/errors.js';
import { AuthGuard } from './auth/auth.guard.js';
import { Public } from './common/http.js';
import { requestContext } from './common/request-context.js';
import { AuthService } from './auth/auth.service.js';
import { StepUpService } from './auth/step-up.service.js';
import { GOOGLE_OIDC, GoogleOidc } from './auth/google.js';
import { SandboxService } from './demo/sandbox.service.js';
import { RateLimiter } from './auth/rate-limiter.js';
import { type AppConfig, CONFIG } from './config.js';
import { Database } from './db/database.js';
import { CoreModule } from './core.module.js';
import { IdempotencyInterceptor } from './idempotency/idempotency.interceptor.js';
import { FxService } from './marketplace/fx.service.js';
import { PayoutAccountsService } from './marketplace/payout-accounts.service.js';
import { StatementsService } from './marketplace/statements.service.js';
import { PortalService } from './marketplace/portal.service.js';
import { StatusHistoryService } from './marketplace/status-history.service.js';
import { BooksService } from './ledger/books.service.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';
import { WorkModule } from './work.module.js';

@Controller('health')
class HealthController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  /** Liveness: the process is up. Restart it if this fails. */
  @Public()
  @Get(['', 'live'])
  live() {
    return { status: 'ok' };
  }

  /**
   * Readiness: can this instance serve traffic? Postgres is required. Redis
   * is reported but not required, because rate limiting fails open.
   */
  @Public()
  @Get('ready')
  @HttpCode(200)
  async ready(@Res({ passthrough: true }) res: Response) {
    const [postgres, redis] = await Promise.all([
      this.db.sql.one<{ ok: number }>('SELECT 1 AS ok').then(() => true, () => false),
      this.limiter.ping(),
    ]);
    if (!postgres) res.status(503);
    return { status: postgres ? 'ok' : 'unavailable', postgres, redis };
  }
}

@Module({
  imports: [CoreModule, WorkModule],
  controllers: [
    HealthController,
    AuthController,
    UsersController,
    MeController,
    SecurityController,
    KycLimitsController,
    BanksController,
    OpsController,
    VendorsController,
    OrdersController,
    LedgerController,
    WebhooksController,
    DevController,
  ],
  providers: [
    PayoutAccountsService,
    FxService,
    PortalService,
    StatementsService,
    StatusHistoryService,
    BooksService,
    AuthService,
    StepUpService,
    SandboxService,
    {
      provide: GOOGLE_OIDC,
      inject: [CONFIG],
      useFactory: (c: AppConfig) =>
        c.googleClientId && c.googleClientSecret ? new GoogleOidc({ clientId: c.googleClientId, clientSecret: c.googleClientSecret }) : null,
    },
    RateLimiter,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}

/** Shared by main.ts and the e2e tests so both run the same pipeline. */
export function configureApp(app: INestApplication): void {
  app.use(requestContext);
  // Bank statements arrive as CSV (POST /v1/ops/bank-statements): a year of a busy account fits in 5 MB.
  (app as NestExpressApplication).useBodyParser('text', { type: 'text/csv', limit: '5mb' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  // Behind a load balancer, req.ip (used for login rate limits) must come from
  // X-Forwarded-For, but only when a trusted proxy set it.
  const config = app.get<AppConfig>(CONFIG);
  const trustProxy = config.trustProxy;
  if (config.corsOrigins.length) {
    app.enableCors({ origin: config.corsOrigins, allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id', 'X-Step-Up-Token'], exposedHeaders: ['Idempotent-Replayed', 'Retry-After', 'X-Request-Id'] });
  }
  if (trustProxy) (app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void }).set('trust proxy', trustProxy);
  SwaggerModule.setup('docs', app, () => openApiDocument(app));
}

/** The OpenAPI document served at /docs and written to openapi.json (npm run api:types). */
export function openApiDocument(app: INestApplication) {
  const config = new DocumentBuilder()
    .setTitle('Idempotent Ledger')
    .setDescription(
      'Multi-currency double-entry ledger for a marketplace: escrow, delayed vendor payouts, refunds, FX, Paystack. ' +
        'All amounts are integer strings in minor units. Every money-moving POST requires an Idempotency-Key.',
    )
    .setVersion('0.1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Tenant API key (marketplace backend) or a user access token (JWT)' })
    .build();
  return SwaggerModule.createDocument(app, config);
}
