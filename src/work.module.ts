import { Module } from '@nestjs/common';
import { type AppConfig, CONFIG } from './config.js';
import { CoreModule } from './core.module.js';
import { JobsService } from './jobs/jobs.service.js';
import { OrdersService } from './marketplace/orders.service.js';
import { PayoutsService } from './marketplace/payouts.service.js';
import { RefundsService } from './marketplace/refunds.service.js';
import { VendorsService } from './marketplace/vendors.service.js';
import { WithdrawalsService } from './marketplace/withdrawals.service.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { ExpoPushClient, FakePushClient, PUSH_CLIENT } from './notifications/push.client.js';
import { WebhooksService } from './webhooks/webhooks.service.js';

const services = [
  VendorsService,
  OrdersService,
  RefundsService,
  PayoutsService,
  WithdrawalsService,
  WebhooksService,
  NotificationsService,
  JobsService,
];

/**
 * The services that move money in the background, and the jobs that drive them.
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
  ],
  exports: [...services, PUSH_CLIENT],
})
export class WorkModule {}
