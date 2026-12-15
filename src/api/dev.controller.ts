import { Body, Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError } from '../common/errors.js';
import { Public } from '../common/http.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { SettlementsService } from '../marketplace/settlements.service.js';
import { FakePaystack } from '../payments/paystack.fake.js';
import { PAYMENT_PROVIDER, type PaymentProvider } from '../payments/provider.js';
import { computePaystackSignature } from '../payments/signature.js';
import { WebhooksService } from '../webhooks/webhooks.service.js';

/**
 * Fake-mode only: plays Paystack's part. Changes the fake provider's state,
 * then delivers a *signed* webhook through the real verification path, as
 * many times as asked, so you can watch duplicates being ignored.
 */
@ApiTags('dev (fake Paystack only)')
@Controller('dev')
export class DevController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(WebhooksService) private readonly webhooks: WebhooksService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SettlementsService) private readonly settlements: SettlementsService,
    @Inject(Database) private readonly db: Database,
  ) {}

  @Public()
  @Post('paystack/charges/:reference/succeed')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate the buyer paying, then deliver charge.success' })
  @ApiBody({ schema: { properties: { deliveries: { type: 'integer', default: 1 } } }, required: false })
  async chargeSucceeded(@Param('reference') reference: string, @Body() body: { deliveries?: number }) {
    const charge = await this.fake().completeCharge(reference);
    return this.deliver(
      'charge.success',
      { id: Number(reference.replace(/\D/g, '').slice(0, 9)) || 1, reference, status: 'success', amount: Number(charge.amount), currency: charge.currency, fees: Number(charge.fees) },
      body?.deliveries,
    );
  }

  @Public()
  @Post('paystack/transfers/:reference/:status')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate a transfer outcome (success | failed | reversed), then deliver the webhook' })
  async transfer(@Param('reference') reference: string, @Param('status') status: string, @Body() body: { deliveries?: number }) {
    if (!['success', 'failed', 'reversed'].includes(status)) throw new AppError(400, 'validation_error', 'bad status');
    await this.fake().setTransferStatus(reference, status);
    return this.deliver(`transfer.${status}`, { reference, status }, body?.deliveries);
  }

  @Public()
  @Post('paystack/refunds/:refundId/:status')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate a refund outcome (processed | failed), then deliver the webhook' })
  async refund(@Param('refundId') refundId: string, @Param('status') status: string, @Body() body: { deliveries?: number }) {
    if (!['processed', 'failed'].includes(status)) throw new AppError(400, 'validation_error', 'bad status');
    await this.fake().setRefundStatus(refundId, status);
    return this.deliver(`refund.${status}`, { id: refundId, status }, body?.deliveries);
  }

  @Public()
  @Post('paystack/charges/:reference/dispute')
  @HttpCode(200)
  @ApiOperation({ summary: "Simulate the buyer's bank disputing a paid charge, then deliver charge.dispute.create" })
  @ApiBody({ schema: { properties: { amount: { type: 'string', description: 'Minor units; default the whole charge' }, reason: { type: 'string', default: 'fraud' } } }, required: false })
  async dispute(@Param('reference') reference: string, @Body() body: { amount?: string; reason?: string; deliveries?: number }) {
    if (body?.amount !== undefined && !/^[1-9][0-9]{0,15}$/.test(String(body.amount))) throw new AppError(400, 'validation_error', 'bad amount');
    let id: string;
    try {
      id = await this.fake().openDispute(reference, { amount: body?.amount ? BigInt(body.amount) : undefined, reason: body?.reason?.slice(0, 50) });
    } catch (err) {
      throw new AppError(404, 'not_found', (err as Error).message);
    }
    return { disputeId: id, ...(await this.deliver('charge.dispute.create', { id, transaction: { reference }, status: 'awaiting-merchant-feedback' }, body?.deliveries)) };
  }

  @Public()
  @Post('paystack/disputes/:disputeId/:outcome')
  @HttpCode(200)
  @ApiOperation({ summary: "Simulate the bank's decision (won | lost), then deliver charge.dispute.resolve. Takes Paystack's dispute id or ours." })
  async resolveDispute(@Param('disputeId') id: string, @Param('outcome') outcome: string, @Body() body: { deliveries?: number }) {
    if (outcome !== 'won' && outcome !== 'lost') throw new AppError(400, 'validation_error', 'bad outcome');
    this.fake();
    const ours = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? await this.db.sql.maybeOne<{ provider_dispute_id: string }>(`SELECT provider_dispute_id FROM disputes WHERE id = $1`, [id])
      : null;
    const disputeId = ours?.provider_dispute_id ?? id;
    try {
      await this.fake().resolveDispute(disputeId, outcome);
    } catch (err) {
      throw new AppError(404, 'not_found', (err as Error).message);
    }
    return this.deliver('charge.dispute.resolve', { id: disputeId, status: 'resolved' }, body?.deliveries);
  }

  @Public()
  @Post('paystack/settle')
  @HttpCode(200)
  @ApiOperation({ summary: "Simulate Paystack's daily settlement (every marketplace's charges so far), then sync settlements" })
  @ApiBody({ schema: { properties: { on: { type: 'string', example: '2026-12-15', description: 'Settlement day; default today (Lagos)' } } }, required: false })
  async settle(@Body() body: { on?: string }) {
    const on = body?.on ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new AppError(400, 'validation_error', 'on must be YYYY-MM-DD');
    const made = await this.fake().settle(on);
    const synced = await this.settlements.sync({ from: on, to: on });
    return { settlements: made.map((s) => ({ settlementId: s.settlementId, currency: s.currency, amount: s.amount.toString(), lines: s.lines.length })), ...synced };
  }

  @Public()
  @Post('jobs/run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run every background job once; "now" fast-forwards the payout clock' })
  @ApiBody({ schema: { properties: { now: { type: 'string', format: 'date-time' } } }, required: false })
  async runJobs(@Body() body: { now?: string }) {
    this.fake();
    return this.jobs.runAllOnce({ now: body?.now ? new Date(body.now) : undefined });
  }

  private fake(): FakePaystack {
    if (this.config.paystackMode !== 'fake' || !(this.provider instanceof FakePaystack)) {
      throw new AppError(404, 'not_found', 'Not found');
    }
    return this.provider;
  }

  private async deliver(event: string, data: Record<string, unknown>, deliveries = 1) {
    const raw = Buffer.from(JSON.stringify({ event, data }));
    const signature = computePaystackSignature(raw, this.config.paystackSecretKey);
    const results = [];
    for (let i = 0; i < Math.min(Math.max(deliveries, 1), 10); i++) results.push(await this.webhooks.ingest('paystack', raw, { 'x-paystack-signature': signature }));
    return { event, deliveries: results.length, stored: results.filter((r) => !r.duplicate).length };
  }
}
