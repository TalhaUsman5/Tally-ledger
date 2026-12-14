import { Body, Controller, DefaultValuePipe, Delete, Get, HttpCode, Inject, Param, ParseIntPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { RateLimiter } from '../auth/rate-limiter.js';
import { Errors } from '../common/errors.js';
import { Access, CurrentTenant, CurrentUser, Idempotent, IdempotencyKey, type Tenant, type UserPrincipal } from '../common/http.js';
import { isCurrency, parseMinor } from '../common/money.js';
import { Database } from '../db/database.js';
import { FxService } from '../marketplace/fx.service.js';
import { PortalService } from '../marketplace/portal.service.js';
import { quoteView, statusChangeView, withdrawalView } from '../marketplace/rows.js';
import { StatusHistoryService } from '../marketplace/status-history.service.js';
import { VendorsService } from '../marketplace/vendors.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ReconService } from '../recon/recon.service.js';
import { ConvertDto, CreateQuoteDto, CreateWithdrawalDto, MarkReadDto, RegisterDeviceDto } from './dto.js';
import {
  ActivityPageResponse,
  BalancesResponse,
  EarningsResponse,
  FxQuoteResponse,
  MarkReadResponse,
  NotificationsPageResponse,
  PayoutsResponse,
  ReconReportResponse,
  VendorProfileResponse,
  StatusHistoryResponse,
  WithdrawalListResponse,
  WithdrawalResponse,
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
  ) {}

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
    const w = await this.withdrawals.create(me.tenant, me.vendorId!, { currency: body.currency, amount: parseMinor(body.amount) }, key);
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

/** Marketplace staff. Read-only: money moves only through the flows above. */
@ApiTags('ops (staff)')
@ApiBearerAuth()
@Access('ops', 'admin')
@Controller('v1/ops')
export class OpsController {
  constructor(
    @Inject(PortalService) private readonly portal: PortalService,
    @Inject(ReconService) private readonly recon: ReconService,
    @Inject(Database) private readonly db: Database,
  ) {}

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
