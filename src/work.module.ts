import { Module } from '@nestjs/common';
import { AuditService } from './audit/audit.service.js';
import { Alerts, ALERTS } from './common/alerts.js';
import { type AppConfig, CONFIG } from './config.js';
import { CoreModule } from './core.module.js';
import { JobsService } from './jobs/jobs.service.js';
import { ApprovalsService } from './marketplace/approvals.service.js';
import { AutoPayoutsService } from './marketplace/auto-payouts.service.js';
import { DisputesService } from './marketplace/disputes.service.js';
import { KycService } from './marketplace/kyc.service.js';
import { OrdersService } from './marketplace/orders.service.js';
import { PayoutsService } from './marketplace/payouts.service.js';
import { RefundsService } from './marketplace/refunds.service.js';
import { SettlementsService } from './marketplace/settlements.service.js';
import { VendorsService } from './marketplace/vendors.service.js';
import { WithdrawalsService } from './marketplace/withdrawals.service.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { ExpoPushClient, FakePushClient, PUSH_CLIENT } from './notifications/push.client.js';
import { ReconService } from './recon/recon.service.js';
import { WebhooksService } from './webhooks/webhooks.service.js';

const services = [
  AuditService,
  ApprovalsService,
  KycService,
  VendorsService,
  OrdersService,
  RefundsService,
  DisputesService,
  SettlementsService,
  PayoutsService,
  WithdrawalsService,
  AutoPayoutsService,
  WebhooksService,
  NotificationsService,
  ReconService,
  JobsService,
];

/**
 * The services that move money in the background, the jobs that drive them, and
 * the scheduled reconciliation that checks the result.
 * Both processes load it: the API (main.ts, through AppModule) and the worker
 * (worker.ts, through WorkerModule), so a job runs the same code wherever it runs.
 */
@Module({
  imports: [CoreModule],
  providers: [
    ...services,
    {
      provide: PUSH_CLIENT,
      inject: [CONFIG],
      useFactory: (c: AppConfig) => (c.pushMode === 'fake' ? new FakePushClient() : new ExpoPushClient(c.expoAccessToken)),
    },
    { provide: ALERTS, inject: [CONFIG], useFactory: (c: AppConfig) => new Alerts(c.alertWebhookUrl) },
  ],
  exports: [...services, PUSH_CLIENT, ALERTS],
})
export class WorkModule {}
