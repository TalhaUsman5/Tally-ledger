import { Controller, Get, HttpCode, Inject, type INestApplication, Module, Res, ValidationPipe } from '@nestjs/common';
import type { Response } from 'express';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AuthController, UsersController } from './api/auth.controller.js';
import { DevController } from './api/dev.controller.js';
import { MeController, OpsController } from './api/me.controller.js';
import { LedgerController } from './api/ledger.controller.js';
import { OrdersController, VendorsController } from './api/marketplace.controller.js';
import { AllExceptionsFilter } from './common/errors.js';
import { AuthGuard } from './auth/auth.guard.js';
import { Public } from './common/http.js';
import { AuthService } from './auth/auth.service.js';
import { GOOGLE_OIDC, GoogleOidc } from './auth/google.js';
import { SandboxService } from './demo/sandbox.service.js';
import { RateLimiter } from './auth/rate-limiter.js';
import { type AppConfig, CONFIG } from './config.js';
import { Database } from './db/database.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { ExpoPushClient, FakePushClient, PUSH_CLIENT } from './notifications/push.client.js';
import { CoreModule } from './core.module.js';
import { IdempotencyInterceptor } from './idempotency/idempotency.interceptor.js';
import { JobsService } from './jobs/jobs.service.js';
import { FxService } from './marketplace/fx.service.js';
import { OrdersService } from './marketplace/orders.service.js';
import { PayoutsService } from './marketplace/payouts.service.js';
import { PortalService } from './marketplace/portal.service.js';
import { RefundsService } from './marketplace/refunds.service.js';
import { VendorsService } from './marketplace/vendors.service.js';
import { WithdrawalsService } from './marketplace/withdrawals.service.js';
import { ReconService } from './recon/recon.service.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';
import { WebhooksService } from './webhooks/webhooks.service.js';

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
  imports: [CoreModule],
  controllers: [
    HealthController,
    AuthController,
    UsersController,
    MeController,
    OpsController,
    VendorsController,
    OrdersController,
    LedgerController,
    WebhooksController,
    DevController,
  ],
  providers: [
    VendorsService,
    OrdersService,
    RefundsService,
    PayoutsService,
    WithdrawalsService,
    FxService,
    PortalService,
    WebhooksService,
    ReconService,
    JobsService,
    AuthService,
    SandboxService,
    {
      provide: GOOGLE_OIDC,
      inject: [CONFIG],
      useFactory: (c: AppConfig) =>
        c.googleClientId && c.googleClientSecret ? new GoogleOidc({ clientId: c.googleClientId, clientSecret: c.googleClientSecret }) : null,
    },
    RateLimiter,
    NotificationsService,
    {
      provide: PUSH_CLIENT,
      inject: [CONFIG],
      useFactory: (c: AppConfig) => (c.pushMode === 'fake' ? new FakePushClient() : new ExpoPushClient(c.expoAccessToken)),
    },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}

/** Shared by main.ts and the e2e tests so both run the same pipeline. */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  // Behind a load balancer, req.ip (used for login rate limits) must come from
  // X-Forwarded-For, but only when a trusted proxy set it.
  const config = app.get<AppConfig>(CONFIG);
  const trustProxy = config.trustProxy;
  if (config.corsOrigins.length) {
    app.enableCors({ origin: config.corsOrigins, allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'], exposedHeaders: ['Idempotent-Replayed', 'Retry-After'] });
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
