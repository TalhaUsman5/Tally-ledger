import { Body, Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError } from '../common/errors.js';
import { Public } from '../common/http.js';
import { type AppConfig, CONFIG } from '../config.js';
import { JobsService } from '../jobs/jobs.service.js';
import { FakePaystackClient } from '../payments/paystack.fake.js';
import { PAYSTACK_CLIENT, type PaystackClient } from '../payments/paystack.types.js';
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
    @Inject(PAYSTACK_CLIENT) private readonly paystack: PaystackClient,
    @Inject(WebhooksService) private readonly webhooks: WebhooksService,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  @Public()
  @Post('paystack/charges/:reference/succeed')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate the buyer paying, then deliver charge.success' })
  @ApiBody({ schema: { properties: { deliveries: { type: 'integer', default: 1 } } }, required: false })
  async chargeSucceeded(@Param('reference') reference: string, @Body() body: { deliveries?: number }) {
    const charge = this.fake().completeCharge(reference);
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
    this.fake().setTransferStatus(reference, status as 'success' | 'failed' | 'reversed');
    return this.deliver(`transfer.${status}`, { reference, status }, body?.deliveries);
  }

  @Public()
  @Post('paystack/refunds/:refundId/:status')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate a refund outcome (processed | failed), then deliver the webhook' })
  async refund(@Param('refundId') refundId: string, @Param('status') status: string, @Body() body: { deliveries?: number }) {
    if (!['processed', 'failed'].includes(status)) throw new AppError(400, 'validation_error', 'bad status');
    this.fake().setRefundStatus(refundId, status as 'processed' | 'failed');
    return this.deliver(`refund.${status}`, { id: refundId, status }, body?.deliveries);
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

  private fake(): FakePaystackClient {
    if (this.config.paystackMode !== 'fake' || !(this.paystack instanceof FakePaystackClient)) {
      throw new AppError(404, 'not_found', 'Not found');
    }
    return this.paystack;
  }

  private async deliver(event: string, data: Record<string, unknown>, deliveries = 1) {
    const raw = Buffer.from(JSON.stringify({ event, data }));
    const signature = computePaystackSignature(raw, this.config.paystackSecretKey);
    const results = [];
    for (let i = 0; i < Math.min(Math.max(deliveries, 1), 10); i++) results.push(await this.webhooks.ingest(raw, signature));
    return { event, deliveries: results.length, stored: results.filter((r) => !r.duplicate).length };
  }
}
