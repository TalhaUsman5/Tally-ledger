import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { type AppConfig, CONFIG, loadConfig } from './config.js';
import { Database } from './db/database.js';
import { AccountsService } from './ledger/accounts.service.js';
import { LedgerService } from './ledger/ledger.service.js';
import { PaystackProvider } from './payments/paystack.js';
import { PgFakeStore } from './payments/fake-store.js';
import { FakePaystack } from './payments/paystack.fake.js';
import { FakeIdentity, IDENTITY_PROVIDER } from './payments/identity.js';
import { PAYMENT_PROVIDER } from './payments/provider.js';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    { provide: Database, inject: [CONFIG], useFactory: (c: AppConfig) => new Database(c.databaseUrl) },
    {
      provide: PAYMENT_PROVIDER,
      inject: [CONFIG, Database],
      // The fake keeps its state in Postgres, so the API and a separate worker
      // share it and a restart doesn't lose charges buyers are paying.
      useFactory: (c: AppConfig, db: Database) =>
        c.paystackMode === 'fake'
          ? new FakePaystack(c.paystackSecretKey, new PgFakeStore(db))
          : new PaystackProvider(c.paystackSecretKey, c.paystackBaseUrl, c.paystackTimeoutMs),
    },
    {
      // Fake identity checks only alongside fake payments (the demo); live mode has none.
      provide: IDENTITY_PROVIDER,
      inject: [CONFIG],
      useFactory: (c: AppConfig) => (c.paystackMode === 'fake' ? new FakeIdentity() : null),
    },
    AccountsService,
    LedgerService,
  ],
  exports: [CONFIG, Database, PAYMENT_PROVIDER, IDENTITY_PROVIDER, AccountsService, LedgerService],
})
export class CoreModule implements OnApplicationShutdown {
  constructor(@Inject(Database) private readonly db: Database) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.close();
  }
}
