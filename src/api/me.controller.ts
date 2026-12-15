import { Body, Controller, DefaultValuePipe, Delete, Get, HttpCode, Inject, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { RateLimiter } from '../auth/rate-limiter.js';
import { Errors } from '../common/errors.js';
import { StepUpService } from '../auth/step-up.service.js';
import { Access, CurrentPrincipal, CurrentTenant, CurrentUser, Idempotent, type Principal, IdempotencyKey, RequireStepUp, StepUpGrant, type Tenant, type UserPrincipal } from '../common/http.js';
import { isCurrency, parseMinor } from '../common/money.js';
import { Database } from '../db/database.js';
import { BooksService } from '../ledger/books.service.js';
import { FxService } from '../marketplace/fx.service.js';
import { ApprovalsService } from '../marketplace/approvals.service.js';
import { PortalService } from '../marketplace/portal.service.js';
import { StatementsService } from '../marketplace/statements.service.js';
import { AutoPayoutsService } from '../marketplace/auto-payouts.service.js';
import { DisputesService } from '../marketplace/disputes.service.js';
import { SettlementsService } from '../marketplace/settlements.service.js';
import { sendStatementCsv } from './statements.js';
import { KycService } from '../marketplace/kyc.service.js';
import { PayoutAccountsService } from '../marketplace/payout-accounts.service.js';
import { MACHINES } from '../marketplace/state-machines.js';
import {
  type ApprovalRow,
  approvalView,
  type DisputeStatus,
  disputeView,
  payoutAccountView,
  quoteView,
  statusChangeView,
  vendorDisputeView,
  withdrawalView,
} from '../marketplace/rows.js';
import { StatusHistoryService } from '../marketplace/status-history.service.js';
import { VendorsService } from '../marketplace/vendors.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ReconService } from '../recon/recon.service.js';
import { type WebhookEventRow, type WebhookState, WebhooksService } from '../webhooks/webhooks.service.js';
import {
  CloseBooksDto,
  ConvertDto,
  CreateAdjustmentDto,
  CreateQuoteDto,
  CreateWithdrawalDto,
  DecisionDto,
  DisputeEvidenceDto,
  MarkReadDto,
  RegisterDeviceDto,
  RequestKycChangeDto,
  RespondToDisputeDto,
  SetPayoutAccountDto,
  SetPayoutScheduleDto,
  SyncSettlementsDto,
  VerifyBvnDto,
} from './dto.js';
import {
  ActivityPageResponse,
  BalancesResponse,
  EarningsResponse,
  FeesReportResponse,
  FxQuoteResponse,
  MarkReadResponse,
  NotificationsPageResponse,
  PayoutsResponse,
  ReconReportResponse,
  VendorProfileResponse,
  StatusHistoryResponse,
  BooksResponse,
  CloseBooksResponse,
  ApprovalListResponse,
  ApprovalResponse,
  AuditHeadResponse,
  AuditPageResponse,
  KycTierResponse,
  LimitsResponse,
  PayoutAccountStateResponse,
  PayoutScheduleStateResponse,
  SetPayoutAccountResponse,
  StatementResponse,
  WebhookEventResponse,
  WebhookListResponse,
  WithdrawalListResponse,
  WithdrawalResponse,
  DISPUTE_STATUSES,
  DisputeListResponse,
  DisputeResponse,
  SettlementDetailResponse,
  SettlementListResponse,
  SettlementSyncResponse,
  StatementImportResponse,
  VendorDisputeListResponse,
  VendorDisputeResponse,
} from './responses.js';

const WITHDRAWALS_PER_HOUR = 10;

/**
 * Everything a signed-in vendor can do, always scoped to their own vendor.
 * There is no vendor id in these paths: it comes from the token, so there is
 * nothing to tamper with (no IDOR by changing a URL).
 */
@ApiTags('me (vendor app)')
@ApiBearerAuth()
@Access('vendor')
@Controller('v1/me')
export class MeController {
  constructor(
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(FxService) private readonly fx: FxService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(StatusHistoryService) private readonly statusHistory: StatusHistoryService,
    @Inject(PayoutAccountsService) private readonly payoutAccounts: PayoutAccountsService,
    @Inject(StepUpService) private readonly stepUp: StepUpService,
    @Inject(KycService) private readonly kyc: KycService,
    @Inject(StatementsService) private readonly statements: StatementsService,
    @Inject(AutoPayoutsService) private readonly autoPayouts: AutoPayoutsService,
    @Inject(DisputesService) private readonly disputes: DisputesService,
  ) {}

  @Get('disputes')
  @ApiOperation({ summary: 'Payments a buyer’s bank is disputing (chargebacks), open ones first' })
  @ApiOkResponse({ type: VendorDisputeListResponse })
  async listDisputes(@CurrentUser() me: UserPrincipal): Promise<VendorDisputeListResponse> {
    return { data: (await this.disputes.list(me.tenant.id, { vendorId: me.vendorId! })).map(vendorDisputeView) };
  }

  @Get('disputes/:disputeId')
  @ApiOkResponse({ type: VendorDisputeResponse })
  async getDispute(@CurrentUser() me: UserPrincipal, @Param('disputeId', new ParseUUIDPipe()) id: string): Promise<VendorDisputeResponse> {
    return vendorDisputeView(await this.disputes.get(me.tenant.id, id, { vendorId: me.vendorId! }));
  }

  @Put('disputes/:disputeId/evidence')
  @ApiOperation({
    summary: 'Tell the marketplace what happened: who bought, what was delivered, where and when',
    description: 'The marketplace sends it to the buyer’s bank if it contests the dispute. Can be revised until the marketplace answers.',
  })
  @ApiBody({ type: DisputeEvidenceDto })
  @ApiOkResponse({ type: VendorDisputeResponse })
  async submitEvidence(
    @CurrentUser() me: UserPrincipal,
    @Param('disputeId', new ParseUUIDPipe()) id: string,
    @Body() body: DisputeEvidenceDto,
  ): Promise<VendorDisputeResponse> {
    const { customerName, customerEmail, customerPhone, serviceDetails, deliveryAddress, deliveryDate } = body;
    const evidence = { customerName, customerEmail, serviceDetails, ...(customerPhone ? { customerPhone } : {}), ...(deliveryAddress ? { deliveryAddress } : {}), ...(deliveryDate ? { deliveryDate } : {}) };
    return vendorDisputeView(await this.disputes.submitEvidence(me.tenant, { userId: me.userId, vendorId: me.vendorId! }, id, evidence));
  }

  @Get('payout-schedule')
  @ApiOperation({ summary: 'My automatic payouts: the schedule (null when off), when the next one goes, and recent runs' })
  @ApiOkResponse({ type: PayoutScheduleStateResponse })
  payoutSchedule(@CurrentUser() me: UserPrincipal): Promise<PayoutScheduleStateResponse> {
    return this.autoPayouts.state(me.tenant.id, me.vendorId!);
  }

  @Put('payout-schedule')
  @RequireStepUp('auto_payout')
  @ApiOperation({
    summary: 'Turn on or change automatic payouts',
    description:
      'Daily or weekly at 09:00 Lagos time, the available balance (capped by the verification level’s limits) is withdrawn to the payout ' +
      'bank account, if it is at least minAmount. Needs a step-up token for "auto_payout", level 1 and a payout account.',
  })
  @ApiBody({ type: SetPayoutScheduleDto })
  @ApiOkResponse({ type: PayoutScheduleStateResponse })
  setPayoutSchedule(
    @CurrentUser() me: UserPrincipal,
    @Body() body: SetPayoutScheduleDto,
    @StepUpGrant() grant: string | null,
  ): Promise<PayoutScheduleStateResponse> {
    return this.autoPayouts.set(
      me.tenant.id,
      me.vendorId!,
      { currency: body.currency, frequency: body.frequency, weekday: body.weekday ?? null, minAmount: parseMinor(body.minAmount) },
      `user:${me.userId}`,
      (sql) => this.stepUp.spend(sql, grant!, 'auto_payout'),
    );
  }

  @Delete('payout-schedule')
  @ApiOperation({ summary: 'Turn automatic payouts off (no code needed: it only stops money moving)' })
  @ApiOkResponse({ type: PayoutScheduleStateResponse })
  removePayoutSchedule(@CurrentUser() me: UserPrincipal): Promise<PayoutScheduleStateResponse> {
    return this.autoPayouts.remove(me.tenant.id, me.vendorId!, `user:${me.userId}`);
  }

  @Get('limits')
  @ApiOperation({ summary: 'My verification level, withdrawal limits, and what’s left of them' })
  @ApiOkResponse({ type: LimitsResponse })
  limits(@CurrentUser() me: UserPrincipal): Promise<LimitsResponse> {
    return this.kyc.limits(me.tenant.id, me.vendorId!);
  }

  @Post('kyc/bvn')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Verify my identity with my BVN (level 1)',
    description:
      'The BVN’s owner must be the holder of my checked payout bank account. Only the last four digits are kept. Three tries a day. ' +
      '422 bvn_not_found, bvn_name_mismatch, checked_bank_account_required; 503 identity_checks_unavailable where no provider is set up.',
  })
  @ApiBody({ type: VerifyBvnDto })
  @ApiOkResponse({ type: KycTierResponse })
  async verifyBvn(@CurrentUser() me: UserPrincipal, @Body() body: VerifyBvnDto): Promise<KycTierResponse> {
    // Each try is a paid lookup that reveals whose BVN a number is.
    await this.limiter.hit({ key: `kyc-bvn:vendor:${me.vendorId}`, max: 3, windowSeconds: 86_400 });
    return this.kyc.verifyBvn(me.tenant.id, me.vendorId!, body.bvn, `user:${me.userId}`);
  }

  @Get()
  @ApiOperation({ summary: 'The signed-in vendor' })
  @ApiOkResponse({ type: VendorProfileResponse })
  async profile(@CurrentUser() me: UserPrincipal): Promise<VendorProfileResponse> {
    return { ...(await this.portal.vendor(me.tenant.id, me.vendorId!)), role: me.role, userId: me.userId, marketplace: me.tenant.name };
  }

  @Get('balances')
  @ApiOkResponse({ type: BalancesResponse })
  async balances(@CurrentUser() me: UserPrincipal): Promise<BalancesResponse> {
    return { vendorId: me.vendorId, balances: await this.vendors.balances(me.tenant.id, me.vendorId!) };
  }

  @Get('activity')
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'direction', required: false, enum: ['in', 'out'] })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: ActivityPageResponse })
  activity(
    @CurrentUser() me: UserPrincipal,
    @Query('limit', new DefaultValuePipe(30), ParseIntPipe) limit: number,
    @Query('currency') currency?: string,
    @Query('direction') direction?: string,
    @Query('cursor') cursor?: string,
  ): Promise<ActivityPageResponse> {
    if (currency !== undefined && !isCurrency(currency)) throw Errors.validation('Unsupported currency');
    if (direction !== undefined && direction !== 'in' && direction !== 'out') throw Errors.validation('direction must be in or out');
    return this.portal.activity(me.tenant.id, me.vendorId!, { currency, direction, cursor, limit: Math.min(Math.max(limit, 1), 100) });
  }

  @Get('earnings')
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'months', required: false })
  @ApiOkResponse({ type: EarningsResponse })
  earnings(
    @CurrentUser() me: UserPrincipal,
    @Query('months', new DefaultValuePipe(6), ParseIntPipe) months: number,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
  ): Promise<EarningsResponse> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return this.portal.earnings(me.tenant.id, me.vendorId!, currency, Math.min(Math.max(months, 1), 24));
  }

  @Get('payouts')
  @ApiOkResponse({ type: PayoutsResponse })
  payouts(@CurrentUser() me: UserPrincipal): Promise<PayoutsResponse> {
    return this.portal.payouts(me.tenant.id, me.vendorId!);
  }

  @Get('statements/:month')
  @ApiOperation({ summary: 'My account statement for a month (YYYY-MM, Lagos time): opening and closing balances and every movement' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiOkResponse({ type: StatementResponse })
  statement(
    @CurrentUser() me: UserPrincipal,
    @Param('month') month: string,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
  ): Promise<StatementResponse> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return this.statements.month(me.tenant.id, me.vendorId!, currency, month);
  }

  @Get('exports/transactions')
  @ApiOperation({ summary: 'My transactions between two dates (inclusive, Lagos time, at most a year) as CSV' })
  @ApiQuery({ name: 'from', example: '2026-11-01' })
  @ApiQuery({ name: 'to', example: '2026-11-30' })
  @ApiQuery({ name: 'currency', required: false })
  @ApiProduces('text/csv')
  async exportTransactions(
    @CurrentUser() me: UserPrincipal,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return sendStatementCsv(res, await this.statements.range(me.tenant.id, me.vendorId!, currency, String(from ?? ''), String(to ?? '')));
  }

  @Get('payout-account')
  @ApiOperation({ summary: 'Where my withdrawals go' })
  @ApiOkResponse({ type: PayoutAccountStateResponse })
  async payoutAccount(@CurrentUser() me: UserPrincipal): Promise<PayoutAccountStateResponse> {
    const account = await this.payoutAccounts.current(me.tenant.id, me.vendorId!);
    return { payoutAccount: account ? payoutAccountView(account) : null };
  }

  @Put('payout-account')
  @RequireStepUp('payout_account')
  @ApiOperation({
    summary: 'Set my payout bank account',
    description:
      'Look the account up first (POST /v1/banks/resolve) and send back the name the bank gave, with a step-up token for "payout_account" ' +
      '(POST /v1/security/step-up). Replacing an account puts withdrawals on hold ' +
      "for the marketplace's bank-change hold (24 hours by default) and notifies every login of the vendor. Five changes a day.",
  })
  @ApiBody({ type: SetPayoutAccountDto })
  @ApiOkResponse({ type: SetPayoutAccountResponse })
  async setPayoutAccount(
    @CurrentUser() me: UserPrincipal,
    @Body() body: SetPayoutAccountDto,
    @StepUpGrant() grant: string | null,
  ): Promise<SetPayoutAccountResponse> {
    await this.limiter.hit({ key: `payout-account:vendor:${me.vendorId}`, max: 5, windowSeconds: 86_400 });
    const { account, changed } = await this.payoutAccounts.set(
      me.tenant.id,
      me.vendorId!,
      { bankCode: body.bankCode, accountNumber: body.accountNumber, confirmedName: body.accountName },
      `user:${me.userId}`,
      // The grant is spent only if the account is saved.
      (sql) => this.stepUp.spend(sql, grant!, 'payout_account'),
    );
    return { payoutAccount: payoutAccountView(account), changed };
  }

  @Get('withdrawals')
  @ApiOkResponse({ type: WithdrawalListResponse })
  listWithdrawals(@CurrentUser() me: UserPrincipal): Promise<WithdrawalListResponse> {
    return this.portal.withdrawals(me.tenant.id, me.vendorId!, 50);
  }

  @Get('withdrawals/:withdrawalId/history')
  @ApiOperation({ summary: 'The steps one of my withdrawals has been through, oldest first' })
  @ApiOkResponse({ type: StatusHistoryResponse })
  async withdrawalHistory(
    @CurrentUser() me: UserPrincipal,
    @Param('withdrawalId', new ParseUUIDPipe()) id: string,
  ): Promise<StatusHistoryResponse> {
    const rows = await this.statusHistory.history(me.tenant.id, 'withdrawal', id, { vendorId: me.vendorId! });
    return { data: rows.map((r) => statusChangeView(r, { withContext: false })) };
  }

  @Post('withdrawals')
  @Idempotent()
  @ApiOperation({ summary: 'Withdraw available balance to the vendor’s bank. Rate limited to 10 an hour.' })
  @ApiBody({ type: CreateWithdrawalDto })
  @ApiCreatedResponse({ type: WithdrawalResponse })
  async withdraw(@CurrentUser() me: UserPrincipal, @Body() body: CreateWithdrawalDto, @IdempotencyKey() key: string): Promise<WithdrawalResponse> {
    // Counted only when the handler runs: an idempotent replay costs nothing.
    await this.limiter.hit({ key: `withdraw:vendor:${me.vendorId}`, max: WITHDRAWALS_PER_HOUR, windowSeconds: 3600 });
    const w = await this.withdrawals.create(me.tenant, me.vendorId!, { currency: body.currency, amount: parseMinor(body.amount) }, key, `user:${me.userId}`);
    return withdrawalView(w);
  }

  @Post('fx-quotes')
  @ApiBody({ type: CreateQuoteDto })
  @ApiCreatedResponse({ type: FxQuoteResponse })
  async quote(@CurrentUser() me: UserPrincipal, @Body() body: CreateQuoteDto): Promise<FxQuoteResponse> {
    return quoteView(await this.fx.quote(me.tenant, me.vendorId!, { from: body.from, to: body.to, amount: parseMinor(body.amount) }));
  }

  @Post('fx-conversions')
  @Idempotent()
  @ApiBody({ type: ConvertDto })
  @ApiCreatedResponse({ type: FxQuoteResponse })
  async convert(@CurrentUser() me: UserPrincipal, @Body() body: ConvertDto): Promise<FxQuoteResponse> {
    return quoteView(await this.fx.convert(me.tenant, me.vendorId!, body.quoteId));
  }

  @Get('notifications')
  @ApiQuery({ name: 'before', required: false, description: 'ISO timestamp cursor' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: NotificationsPageResponse })
  listNotifications(
    @CurrentUser() me: UserPrincipal,
    @Query('limit', new DefaultValuePipe(30), ParseIntPipe) limit: number,
    @Query('before') before?: string,
  ): Promise<NotificationsPageResponse> {
    if (before !== undefined && Number.isNaN(Date.parse(before))) throw Errors.validation('before must be an ISO timestamp');
    return this.notifications.list(me.tenant.id, me.userId, { limit: Math.min(Math.max(limit, 1), 100), before });
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiBody({ type: MarkReadDto })
  @ApiOkResponse({ type: MarkReadResponse })
  async markRead(@CurrentUser() me: UserPrincipal, @Body() body: MarkReadDto): Promise<MarkReadResponse> {
    return { updated: await this.notifications.markRead(me.tenant.id, me.userId, body.ids ?? 'all') };
  }

  @Post('devices')
  @HttpCode(204)
  @ApiOperation({ summary: 'Register this device’s Expo push token' })
  @ApiBody({ type: RegisterDeviceDto })
  async registerDevice(@CurrentUser() me: UserPrincipal, @Body() body: RegisterDeviceDto) {
    await this.notifications.registerDevice(me.userId, body.token, body.platform);
  }

  @Delete('devices')
  @HttpCode(204)
  @ApiBody({ type: RegisterDeviceDto })
  async unregisterDevice(@CurrentUser() me: UserPrincipal, @Body() body: RegisterDeviceDto) {
    await this.notifications.unregisterDevice(me.userId, body.token);
  }
}

/**
 * Marketplace staff. Money still moves only through the flows above: what staff
 * can start here (an adjustment, a replayed webhook) goes through the same
 * checks, approvals and audit trail.
 */
@ApiTags('ops (staff)')
@ApiBearerAuth()
@Access('ops', 'admin')
@Controller('v1/ops')
export class OpsController {
  constructor(
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(ReconService) private readonly recon: ReconService,
    @Inject(Database) private readonly db: Database,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(BooksService) private readonly booksService: BooksService,
    @Inject(WebhooksService) private readonly webhooks: WebhooksService,
    @Inject(DisputesService) private readonly disputes: DisputesService,
    @Inject(SettlementsService) private readonly settlements: SettlementsService,
    @Inject(StatusHistoryService) private readonly statusHistory: StatusHistoryService,
  ) {}

  @Get('disputes')
  @ApiOperation({ summary: 'Chargebacks, open ones first' })
  @ApiQuery({ name: 'status', required: false, enum: DISPUTE_STATUSES })
  @ApiQuery({ name: 'vendorId', required: false })
  @ApiOkResponse({ type: DisputeListResponse })
  async listDisputes(@CurrentTenant() tenant: Tenant, @Query('status') status?: string, @Query('vendorId') vendorId?: string): Promise<DisputeListResponse> {
    if (status !== undefined && !(DISPUTE_STATUSES as string[]).includes(status)) throw Errors.validation('Unknown status');
    if (vendorId !== undefined && !/^[0-9a-f-]{36}$/i.test(vendorId)) throw Errors.validation('vendorId must be a UUID');
    return { data: (await this.disputes.list(tenant.id, { status: status as DisputeStatus | undefined, vendorId })).map(disputeView) };
  }

  @Get('disputes/:disputeId')
  @ApiOkResponse({ type: DisputeResponse })
  async getDispute(@CurrentTenant() tenant: Tenant, @Param('disputeId', new ParseUUIDPipe()) id: string): Promise<DisputeResponse> {
    return disputeView(await this.disputes.get(tenant.id, id));
  }

  @Get('disputes/:disputeId/history')
  @ApiOkResponse({ type: StatusHistoryResponse })
  async disputeHistory(@CurrentTenant() tenant: Tenant, @Param('disputeId', new ParseUUIDPipe()) id: string): Promise<StatusHistoryResponse> {
    const rows = await this.statusHistory.history(tenant.id, 'dispute', id);
    return { data: rows.map((r) => statusChangeView(r, { withContext: true })) };
  }

  @Post('disputes/:disputeId/respond')
  @Idempotent()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Answer the buyer’s bank: accept (the buyer is refunded) or contest with the vendor’s evidence. Audited.',
    description: 'Contesting needs the vendor to have given evidence. Accepting closes the dispute as lost.',
  })
  @ApiBody({ type: RespondToDisputeDto })
  @ApiOkResponse({ type: DisputeResponse })
  async respondToDispute(
    @CurrentUser() me: UserPrincipal,
    @Param('disputeId', new ParseUUIDPipe()) id: string,
    @Body() body: RespondToDisputeDto,
  ): Promise<DisputeResponse> {
    return disputeView(await this.disputes.respond(me.tenant, me.userId, id, body.decision, body.message));
  }

  @Get('settlements')
  @Access('service', 'ops', 'admin')
  @ApiOperation({
    summary: 'Paystack settlements, each checked three ways: against the ledger, and against the bank statement',
    description: 'Also what is in transit (paid out, not yet seen at the bank) and bank credits no settlement explains.',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-12-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-31' })
  @ApiOkResponse({ type: SettlementListResponse })
  async listSettlements(@CurrentTenant() tenant: Tenant, @Query() q: SyncSettlementsDto): Promise<SettlementListResponse> {
    return this.settlements.list(tenant.id, { from: q.from, to: q.to });
  }

  @Get('settlements/:settlementId')
  @Access('service', 'ops', 'admin')
  @ApiOperation({ summary: 'One settlement, line by line, with what the ledger says about each' })
  @ApiOkResponse({ type: SettlementDetailResponse })
  getSettlement(@CurrentTenant() tenant: Tenant, @Param('settlementId', new ParseUUIDPipe()) id: string): Promise<SettlementDetailResponse> {
    return this.settlements.get(tenant.id, id);
  }

  @Post('settlements/sync')
  @Access('service', 'ops', 'admin')
  @HttpCode(200)
  @ApiOperation({ summary: 'Fetch settlements from Paystack now (the worker does it hourly). Safe to repeat.' })
  @ApiBody({ type: SyncSettlementsDto, required: false })
  @ApiOkResponse({ type: SettlementSyncResponse })
  syncSettlements(@Body() body: SyncSettlementsDto): Promise<SettlementSyncResponse> {
    return this.settlements.sync({ from: body?.from, to: body?.to });
  }

  @Post('bank-statements')
  @Access('service', 'ops', 'admin')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Upload the bank statement (CSV) for the account Paystack settles to; its credits are matched to settlements',
    description:
      'Send the file as the body with Content-Type: text/csv. Columns are found by name: a date, a narration or description, and credit and ' +
      'debit (or one signed amount); balance is optional. Dates are day first. Lines already imported from an overlapping statement are skipped. ' +
      'Staff, or the marketplace’s backend with its API key (to upload statements automatically).',
  })
  @ApiConsumes('text/csv')
  @ApiQuery({ name: 'currency', required: false, example: 'NGN' })
  @ApiQuery({ name: 'fileName', required: false })
  @ApiBody({ schema: { type: 'string', example: 'Date,Narration,Debit,Credit,Balance\n02/12/2026,PAYSTACK SETTLEMENT 7000001,,45250.00,45250.00\n' } })
  @ApiOkResponse({ type: StatementImportResponse })
  importBankStatement(
    @CurrentPrincipal() who: Principal,
    @Body() csv: unknown,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
    @Query('fileName') fileName?: string,
  ): Promise<StatementImportResponse> {
    if (typeof csv !== 'string' || !csv.trim()) throw Errors.validation('Send the statement as the body, with Content-Type: text/csv');
    if (!isCurrency(currency)) throw Errors.validation('Unknown currency');
    return this.settlements.importStatement(who.tenant, who.kind === 'user' ? who.userId : null, { csv, currency, fileName });
  }

  @Post('adjustments')
  @Idempotent()
  @ApiOperation({ summary: "Ask for a manual change to a vendor's balance. Moves nothing until another staff member approves it." })
  @ApiBody({ type: CreateAdjustmentDto })
  @ApiCreatedResponse({ type: ApprovalResponse })
  async requestAdjustment(@CurrentUser() me: UserPrincipal, @Body() body: CreateAdjustmentDto, @IdempotencyKey() key: string): Promise<ApprovalResponse> {
    parseMinor(body.amount);
    const { vendorId, currency, amount, direction, memo } = body;
    return approvalView(await this.approvals.requestAdjustment(me.tenant, me.userId, { vendorId, currency, amount, direction }, memo, key));
  }

  @Post('kyc-changes')
  @Idempotent()
  @ApiOperation({ summary: "Ask to change a vendor's verification level. Nothing changes until another staff member approves it." })
  @ApiBody({ type: RequestKycChangeDto })
  @ApiCreatedResponse({ type: ApprovalResponse })
  async requestKycChange(@CurrentUser() me: UserPrincipal, @Body() body: RequestKycChangeDto, @IdempotencyKey() key: string): Promise<ApprovalResponse> {
    return approvalView(await this.approvals.requestKycChange(me.tenant, me.userId, { vendorId: body.vendorId, tier: body.tier }, body.memo, key));
  }

  @Get('approvals')
  @ApiQuery({ name: 'status', required: false, enum: Object.keys(MACHINES.approval_request.next) })
  @ApiOkResponse({ type: ApprovalListResponse })
  async listApprovals(@CurrentTenant() tenant: Tenant, @Query('status') status?: string): Promise<ApprovalListResponse> {
    if (status !== undefined && !(status in MACHINES.approval_request.next)) throw Errors.validation('Unknown status');
    return { data: (await this.approvals.list(tenant.id, status as ApprovalRow['status'] | undefined)).map(approvalView) };
  }

  @Post('approvals/:approvalId/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve and carry out a request. Not by the person who asked (four eyes).' })
  @ApiBody({ type: DecisionDto, required: false })
  @ApiOkResponse({ type: ApprovalResponse })
  async approve(@CurrentUser() me: UserPrincipal, @Param('approvalId', new ParseUUIDPipe()) id: string, @Body() body: DecisionDto): Promise<ApprovalResponse> {
    return approvalView(await this.approvals.approve(me.tenant, me.userId, id, body?.note));
  }

  @Post('approvals/:approvalId/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject a request (or withdraw your own)' })
  @ApiBody({ type: DecisionDto, required: false })
  @ApiOkResponse({ type: ApprovalResponse })
  async reject(@CurrentUser() me: UserPrincipal, @Param('approvalId', new ParseUUIDPipe()) id: string, @Body() body: DecisionDto): Promise<ApprovalResponse> {
    return approvalView(await this.approvals.reject(me.tenant, me.userId, id, body?.note));
  }

  @Get('webhooks')
  @ApiOperation({ summary: "Provider webhooks about this marketplace's orders, withdrawals and refunds, newest first" })
  @ApiQuery({ name: 'state', required: false, enum: ['pending', 'processed', 'dead'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: WebhookListResponse })
  async listWebhooks(
    @CurrentTenant() tenant: Tenant,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('state') state?: string,
  ): Promise<WebhookListResponse> {
    if (state !== undefined && !['pending', 'processed', 'dead'].includes(state)) throw Errors.validation('Unknown state');
    return { data: (await this.webhooks.list(tenant.id, { state: state as WebhookState | undefined, limit })).map(webhookView) };
  }

  @Post('webhooks/:webhookId/replay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Retry a webhook the worker gave up on, once the cause is fixed. Audited.' })
  @ApiOkResponse({ type: WebhookEventResponse })
  async replayWebhook(@CurrentUser() me: UserPrincipal, @Param('webhookId') id: string): Promise<WebhookEventResponse> {
    return webhookView(await this.webhooks.replay(me.tenant.id, me.userId, id));
  }

  @Get('audit')
  @ApiOperation({ summary: 'The audit trail, newest first' })
  @ApiQuery({ name: 'before', required: false, description: 'seq cursor from the previous page' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: AuditPageResponse })
  async auditTrail(
    @CurrentTenant() tenant: Tenant,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before') before?: string,
  ): Promise<AuditPageResponse> {
    if (before !== undefined && !/^[1-9][0-9]*$/.test(before)) throw Errors.validation('before must be a seq');
    const rows = await this.audit.list(tenant.id, { before: before ? BigInt(before) : undefined, limit: Math.min(Math.max(limit, 1), 200) });
    return {
      data: rows.map((r) => ({
        seq: r.seq.toString(),
        actor: r.actor,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        details: r.details,
        requestId: r.request_id,
        at: r.at.toISOString(),
        hash: r.hash.toString('hex'),
      })),
      nextCursor: rows.length ? rows[rows.length - 1]!.seq.toString() : null,
    };
  }

  @Get('audit/head')
  @ApiOperation({ summary: 'The latest audit event: record its hash elsewhere to anchor the chain' })
  @ApiOkResponse({ type: AuditHeadResponse })
  async auditHead(@CurrentTenant() tenant: Tenant): Promise<AuditHeadResponse> {
    const head = await this.audit.head(tenant.id);
    return { seq: head?.seq.toString() ?? null, hash: head?.hash.toString('hex') ?? null };
  }

  @Get('books')
  @ApiOperation({ summary: 'How far the books are closed' })
  @ApiOkResponse({ type: BooksResponse })
  books(@CurrentTenant() tenant: Tenant): Promise<BooksResponse> {
    return this.booksService.state(tenant.id);
  }

  @Post('books/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close the books through a month end: snapshot every balance, then refuse journals dated in the period. Cannot be undone.' })
  @ApiBody({ type: CloseBooksDto })
  @ApiOkResponse({ type: CloseBooksResponse })
  async closeBooks(@CurrentUser() me: UserPrincipal, @Body() body: CloseBooksDto): Promise<CloseBooksResponse> {
    return this.db.tx(async (sql) => {
      const closed = await this.booksService.close(sql, me.tenant.id, body.through);
      await this.audit.record(sql, {
        tenantId: me.tenant.id,
        actor: `user:${me.userId}`,
        action: 'books.closed',
        target: { type: 'books', id: closed.closedThrough },
        details: { accounts: closed.accounts },
      });
      return closed;
    }, { tenantId: me.tenant.id });
  }

  @Get('fees')
  @ApiOperation({ summary: "The marketplace's takings by month: sales, refunds, commission, VAT collected and Paystack fees" })
  @ApiQuery({ name: 'currency', required: false })
  @ApiQuery({ name: 'months', required: false })
  @ApiOkResponse({ type: FeesReportResponse })
  fees(
    @CurrentTenant() tenant: Tenant,
    @Query('months', new DefaultValuePipe(6), ParseIntPipe) months: number,
    @Query('currency', new DefaultValuePipe('NGN')) currency: string,
  ): Promise<FeesReportResponse> {
    if (!isCurrency(currency)) throw Errors.validation('Unsupported currency');
    return this.portal.fees(tenant.id, currency, Math.min(Math.max(months, 1), 24));
  }

  @Get('reconciliation')
  @ApiOperation({ summary: 'Run the reconciliation checks' })
  @ApiOkResponse({ type: ReconReportResponse })
  reconciliation(@CurrentTenant() tenant: Tenant): Promise<ReconReportResponse> {
    return this.recon.run(tenant.id);
  }

  @Get('vendors')
  async vendors(@CurrentTenant() tenant: Tenant) {
    return { data: await this.portal.listVendors(tenant.id) };
  }

  @Get('withdrawals/attention')
  @ApiOperation({ summary: 'Withdrawals whose outcome is unknown or that have been in flight for over an hour' })
  async attention(@CurrentTenant() tenant: Tenant) {
    const rows = await this.db.tenant(tenant.id).many<Parameters<typeof withdrawalView>[0]>(
      `SELECT * FROM withdrawals
       WHERE tenant_id = $1 AND (status = 'unknown' OR (status IN ('funds_held', 'transfer_pending') AND created_at < now() - interval '1 hour'))
       ORDER BY created_at LIMIT 200`,
      [tenant.id],
    );
    return { data: rows.map(withdrawalView) };
  }
}

function webhookView(r: WebhookEventRow): WebhookEventResponse {
  return {
    id: r.id.toString(),
    provider: r.provider,
    type: r.event_type,
    subjectKind: r.subject_kind,
    subjectReference: r.subject_ref,
    state: r.dead_at ? 'dead' : r.processed_at ? 'processed' : 'pending',
    attempts: r.attempts,
    lastError: r.last_error,
    receivedAt: r.received_at.toISOString(),
    processedAt: r.processed_at?.toISOString() ?? null,
    deadAt: r.dead_at?.toISOString() ?? null,
  };
}
