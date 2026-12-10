import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { type AppConfig, CONFIG, loadConfig } from './config.js';
import { Database } from './db/database.js';
import { AccountsService } from './ledger/accounts.service.js';
import { LedgerService } from './ledger/ledger.service.js';
import { FakePaystackClient } from './payments/paystack.fake.js';
import { HttpPaystackClient } from './payments/paystack.http.js';
import { PAYSTACK_CLIENT } from './payments/paystack.types.js';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    { provide: Database, inject: [CONFIG], useFactory: (c: AppConfig) => new Database(c.databaseUrl) },
    {
      provide: PAYSTACK_CLIENT,
      inject: [CONFIG],
      useFactory: (c: AppConfig) =>
        c.paystackMode === 'fake'
          ? new FakePaystackClient()
          : new HttpPaystackClient(c.paystackSecretKey, c.paystackBaseUrl, c.paystackTimeoutMs),
    },
    AccountsService,
    LedgerService,
  ],
  exports: [CONFIG, Database, PAYSTACK_CLIENT, AccountsService, LedgerService],
})
export class CoreModule implements OnApplicationShutdown {
  constructor(@Inject(Database) private readonly db: Database) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.close();
  }
}
