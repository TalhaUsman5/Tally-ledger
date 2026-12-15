import { Body, Controller, DefaultValuePipe, Get, HttpCode, Inject, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  KycTierResponse,
  LimitsResponse,
  OrderResponse,
  PayoutAccountStateResponse,
  PayoutScheduleStateResponse,
  SetPayoutAccountResponse,
  StatementResponse,
  StatusHistoryResponse,
} from './responses.js';
import { sendStatementCsv } from './statements.js';
import { StatementsService } from '../marketplace/statements.service.js';
import { AutoPayoutsService } from '../marketplace/auto-payouts.service.js';
import { Errors } from '../common/errors.js';
import { CurrentTenant, Idempotent, IdempotencyKey, type Tenant } from '../common/http.js';
import { isCurrency, parseMinor } from '../common/money.js';
import { Database } from '../db/database.js';
import { FxService } from '../marketplace/fx.service.js';
import { OrdersService } from '../marketplace/orders.service.js';
import { PortalService } from '../marketplace/portal.service.js';
import { RefundsService } from '../marketplace/refunds.service.js';
import { KycService, TIER_NAMES } from '../marketplace/kyc.service.js';
import { PayoutAccountsService } from '../marketplace/payout-accounts.service.js';
import { orderView, payoutAccountView, quoteView, refundView, statusChangeView, withdrawalView } from '../marketplace/rows.js';
import type { Entity } from '../marketplace/state-machines.js';
import { StatusHistoryService } from '../marketplace/status-history.service.js';
import { VendorsService } from '../marketplace/vendors.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import {
  ConvertDto,
  CreateOrderDto,
  CreateQuoteDto,
  CreateRefundDto,
  CreateVendorDto,
  CreateWithdrawalDto,
  SetKycTierDto,
  SetPayoutAccountDto,
} from './dto.js';

const uuid = new ParseUUIDPipe();

@ApiTags('vendors')
@ApiBearerAuth()
@Controller('v1/vendors')
export class VendorsController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(FxService) private readonly fx: FxService,
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(PayoutAccountsService) private readonly payoutAccounts: PayoutAccountsService,
    @Inject(KycService) private readonly kyc: KycService,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(AutoPayoutsService) private readonly autoPayouts: AutoPayoutsService,
  ) {}

  @Get(':vendorId/payout-schedule')
  @ApiOperation({ summary: 'A vendor’s automatic payouts (only the vendor can turn them on)' })
  @ApiOkResponse({ type: PayoutScheduleStateResponse })
  async payoutSchedule(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string): Promise<PayoutScheduleStateResponse> {
    await this.portal.vendor(tenant.id, vendorId);
    return this.autoPayouts.state(tenant.id, vendorId);
  }

  @Get(':vendorId/statements/:month')
  @ApiOperation({ summary: 'A vendor’s account statement for a month (YYYY-MM, Lagos time)' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiOkResponse({ type: StatementResponse })
  statement(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Param('month') month: string,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
  ): Promise<StatementResponse> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return this.statements.month(tenant.id, vendorId, currency, month);
  }

  @Get(':vendorId/exports/transactions')
  @ApiOperation({ summary: 'A vendor’s transactions between two dates (inclusive, Lagos time, at most a year) as CSV' })
  @ApiQuery({ name: 'from', example: '2026-11-01' })
  @ApiQuery({ name: 'to', example: '2026-11-30' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiProduces('text/csv')
  async exportTransactions(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return sendStatementCsv(res, await this.statements.range(tenant.id, vendorId, currency, String(from ?? ''), String(to ?? '')));
  }

  @Get(':vendorId/limits')
  @ApiOperation({ summary: "A vendor's verification level, withdrawal limits, and what's left of them" })
  @ApiOkResponse({ type: LimitsResponse })
  limits(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string): Promise<LimitsResponse> {
    return this.kyc.limits(tenant.id, vendorId);
  }

  @Put(':vendorId/kyc')
  @ApiOperation({
    summary: "Set a vendor's verification level (the marketplace's own checks)",
    description: '0 can’t withdraw; 1 identity verified; 2 business verified. Audited, and the vendor is told.',
  })
  @ApiBody({ type: SetKycTierDto })
  @ApiOkResponse({ type: KycTierResponse })
  async setKyc(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string, @Body() body: SetKycTierDto): Promise<KycTierResponse> {
    const { to } = await this.db.tx((sql) => this.kyc.setTier(sql, tenant.id, vendorId, body.tier, 'service', body.reason), { tenantId: tenant.id });
    return { kycTier: to, tierName: TIER_NAMES[to] };
  }

  @Get(':vendorId/payout-account')
  @ApiOperation({ summary: "Where a vendor's withdrawals go" })
  @ApiOkResponse({ type: PayoutAccountStateResponse })
  async payoutAccount(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string): Promise<PayoutAccountStateResponse> {
    const account = await this.payoutAccounts.current(tenant.id, vendorId);
    return { payoutAccount: account ? payoutAccountView(account) : null };
  }

  @Put(':vendorId/payout-account')
  @ApiOperation({
    summary: "Set a vendor's payout bank account (verified with the bank)",
    description: 'As PUT /v1/me/payout-account: confirm the name from POST /v1/banks/resolve. A replacement starts the bank-change hold and notifies the vendor.',
  })
  @ApiBody({ type: SetPayoutAccountDto })
  @ApiOkResponse({ type: SetPayoutAccountResponse })
  async setPayoutAccount(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Body() body: SetPayoutAccountDto,
  ): Promise<SetPayoutAccountResponse> {
    const { account, changed } = await this.payoutAccounts.set(
      tenant.id,
      vendorId,
      { bankCode: body.bankCode, accountNumber: body.accountNumber, confirmedName: body.accountName },
      'service',
    );
    return { payoutAccount: payoutAccountView(account), changed };
  }

  @Get()
  @ApiOperation({ summary: 'List vendors' })
  list(@CurrentTenant() tenant: Tenant) {
    return this.portal.listVendors(tenant.id).then((data) => ({ data }));
  }

  @Get(':vendorId')
  get(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string) {
    return this.portal.vendor(tenant.id, vendorId);
  }

  @Get(':vendorId/activity')
  @ApiOperation({ summary: 'Wallet activity: one row per journal and currency, newest first' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'direction', required: false, enum: ['in', 'out'] })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  activity(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Query('limit', new DefaultValuePipe(30), ParseIntPipe) limit: number,
    @Query('currency') currency?: string,
    @Query('direction') direction?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (currency !== undefined && !isCurrency(currency)) throw Errors.validation('Unsupported currency');
    if (direction !== undefined && direction !== 'in' && direction !== 'out') throw Errors.validation('direction must be in or out');
    return this.portal.activity(tenant.id, vendorId, { currency, direction, cursor, limit: Math.min(Math.max(limit, 1), 100) });
  }

  @Get(':vendorId/earnings')
  @ApiOperation({ summary: 'Monthly sales, commission, refunds and net earnings' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'months', required: false })
  earnings(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Query('months', new DefaultValuePipe(6), ParseIntPipe) months: number,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
  ) {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return this.portal.earnings(tenant.id, vendorId, currency, Math.min(Math.max(months, 1), 24));
  }

  @Get(':vendorId/payouts')
  @ApiOperation({ summary: 'Earnings in the refund window and recent releases' })
  payouts(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string) {
    return this.portal.payouts(tenant.id, vendorId);
  }

  @Get(':vendorId/withdrawals')
  listWithdrawals(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string) {
    return this.portal.withdrawals(tenant.id, vendorId, 50);
  }

  @Get(':vendorId/orders')
  listOrders(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string) {
    return this.portal.orders(tenant.id, vendorId, 50);
  }

  @Post()
  @ApiBody({ type: CreateVendorDto })
  async create(@CurrentTenant() tenant: Tenant, @Body() body: CreateVendorDto) {
    const v = await this.vendors.create(tenant.id, body);
    return { id: v.id, name: v.name, paystackRecipientCode: body.paystackRecipientCode ?? null, kycTier: v.kyc_tier };
  }

  @Get(':vendorId/balances')
  @ApiOperation({ summary: 'Available and pending (in refund window) balance per currency' })
  async balances(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string) {
    return { vendorId, balances: await this.vendors.balances(tenant.id, vendorId) };
  }

  @Post(':vendorId/withdrawals')
  @Idempotent()
  @ApiOperation({ summary: 'Pay out available balance to the vendor bank account via a Paystack transfer' })
  @ApiBody({ type: CreateWithdrawalDto })
  async withdraw(
    @CurrentTenant() tenant: Tenant,
    @Param('vendorId', uuid) vendorId: string,
    @Body() body: CreateWithdrawalDto,
    @IdempotencyKey() key: string,
  ) {
    const w = await this.withdrawals.create(tenant, vendorId, { currency: body.currency, amount: parseMinor(body.amount) }, key);
    return withdrawalView(w);
  }

  @Post(':vendorId/fx-quotes')
  @ApiOperation({ summary: 'Lock an exchange rate for a short time' })
  @ApiBody({ type: CreateQuoteDto })
  async quote(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string, @Body() body: CreateQuoteDto) {
    const q = await this.fx.quote(tenant, vendorId, { from: body.from, to: body.to, amount: parseMinor(body.amount) });
    return quoteView(q);
  }

  @Post(':vendorId/fx-conversions')
  @Idempotent()
  @ApiOperation({ summary: 'Execute a quote: convert between two of the vendor’s currency wallets' })
  @ApiBody({ type: ConvertDto })
  async convert(@CurrentTenant() tenant: Tenant, @Param('vendorId', uuid) vendorId: string, @Body() body: ConvertDto) {
    return quoteView(await this.fx.convert(tenant, vendorId, body.quoteId));
  }
}

@ApiTags('orders')
@ApiBearerAuth()
@Controller('v1')
export class OrdersController {
  constructor(
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(StatusHistoryService) private readonly statusHistory: StatusHistoryService,
  ) {}

  @Post('orders')
  @Idempotent()
  @ApiOperation({ summary: 'Create an order and a Paystack checkout; paid funds are held in escrow' })
  @ApiBody({ type: CreateOrderDto })
  @ApiCreatedResponse({ type: OrderResponse })
  async create(@CurrentTenant() tenant: Tenant, @Body() body: CreateOrderDto, @IdempotencyKey() key: string): Promise<OrderResponse> {
    const order = await this.orders.create(
      tenant,
      { vendorId: body.vendorId, currency: body.currency, amount: parseMinor(body.amount), buyerEmail: body.buyerEmail },
      key,
    );
    return orderView(order);
  }

  @Get('orders/:orderId')
  @ApiOkResponse({ type: OrderResponse })
  async get(@CurrentTenant() tenant: Tenant, @Param('orderId', uuid) orderId: string): Promise<OrderResponse> {
    return orderView(await this.orders.get(tenant.id, orderId));
  }

  @Post('orders/:orderId/fulfil')
  @Idempotent()
  @HttpCode(200)
  @ApiOperation({ summary: 'Release escrow: vendor share to pending (refund window), commission to revenue' })
  @ApiOkResponse({ type: OrderResponse })
  async fulfil(@CurrentTenant() tenant: Tenant, @Param('orderId', uuid) orderId: string): Promise<OrderResponse> {
    return orderView(await this.orders.fulfil(tenant, orderId));
  }

  @Post('orders/:orderId/refunds')
  @Idempotent()
  @ApiOperation({ summary: 'Full or partial refund, from escrow or clawed back during the refund window' })
  @ApiBody({ type: CreateRefundDto })
  async refund(
    @CurrentTenant() tenant: Tenant,
    @Param('orderId', uuid) orderId: string,
    @Body() body: CreateRefundDto,
    @IdempotencyKey() key: string,
  ) {
    return refundView(await this.refunds.create(tenant, orderId, parseMinor(body.amount), key));
  }

  @Get('refunds/:refundId')
  async getRefund(@CurrentTenant() tenant: Tenant, @Param('refundId', uuid) refundId: string) {
    return refundView(await this.refunds.get(tenant.id, refundId));
  }

  @Get('withdrawals/:withdrawalId')
  async getWithdrawal(@CurrentTenant() tenant: Tenant, @Param('withdrawalId', uuid) id: string) {
    return withdrawalView(await this.withdrawals.get(tenant.id, id));
  }

  @Get('orders/:orderId/history')
  @ApiOperation({ summary: 'Every status the order has had, with what changed it' })
  @ApiOkResponse({ type: StatusHistoryResponse })
  orderHistory(@CurrentTenant() tenant: Tenant, @Param('orderId', uuid) id: string): Promise<StatusHistoryResponse> {
    return this.historyOf(tenant, 'order', id);
  }

  @Get('refunds/:refundId/history')
  @ApiOperation({ summary: 'Every status the refund has had, with what changed it' })
  @ApiOkResponse({ type: StatusHistoryResponse })
  refundHistory(@CurrentTenant() tenant: Tenant, @Param('refundId', uuid) id: string): Promise<StatusHistoryResponse> {
    return this.historyOf(tenant, 'refund', id);
  }

  @Get('withdrawals/:withdrawalId/history')
  @ApiOperation({ summary: 'Every status the withdrawal has had, with what changed it' })
  @ApiOkResponse({ type: StatusHistoryResponse })
  withdrawalHistory(@CurrentTenant() tenant: Tenant, @Param('withdrawalId', uuid) id: string): Promise<StatusHistoryResponse> {
    return this.historyOf(tenant, 'withdrawal', id);
  }

  private async historyOf(tenant: Tenant, entity: Entity, id: string): Promise<StatusHistoryResponse> {
    const rows = await this.statusHistory.history(tenant.id, entity, id);
    return { data: rows.map((r) => statusChangeView(r, { withContext: true })) };
  }
}
