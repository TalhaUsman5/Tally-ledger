/**
 * Response shapes, documented for OpenAPI.
 *
 * Controllers declare these as their return types, so `tsc` checks what the
 * services really return against them; `npm run api:types` turns the OpenAPI
 * document into the TypeScript types the web and mobile apps compile against.
 * A breaking change to a response therefore fails a build, not a user.
 *
 * Money is always an integer string in minor units (kobo, cents).
 */
import { ApiProperty } from '@nestjs/swagger';
import { MACHINES } from '../marketplace/state-machines.js';

const MONEY = { type: String, example: '1250000', description: 'Integer amount in minor units' } as const;
const ISO = { type: String, format: 'date-time' } as const;
const NULLABLE_ISO = { ...ISO, nullable: true, type: String } as const;
const UUID = { type: String, format: 'uuid' } as const;

export const WITHDRAWAL_STATUSES = Object.keys(MACHINES.withdrawal.next) as (keyof typeof MACHINES.withdrawal.next)[];
export const ORDER_STATUSES = Object.keys(MACHINES.order.next) as (keyof typeof MACHINES.order.next)[];

// ---- auth --------------------------------------------------------------------------

export class TokenPairResponse {
  @ApiProperty() accessToken!: string;
  @ApiProperty(ISO) accessTokenExpiresAt!: string;
  @ApiProperty() refreshToken!: string;
  @ApiProperty(ISO) refreshTokenExpiresAt!: string;
  @ApiProperty({ enum: ['Bearer'] }) tokenType!: 'Bearer';
}

export class GoogleSignInResponse extends TokenPairResponse {
  @ApiProperty({ description: 'True when this sign-in opened a new sandbox store' }) sandboxCreated!: boolean;
}

// ---- vendor (me) -------------------------------------------------------------------

export class PayoutAccountResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ enum: ['verified', 'legacy'], description: 'verified: the bank confirmed the holder. legacy: a recipient code set without a bank check' })
  source!: 'verified' | 'legacy';
  @ApiProperty({ type: String, nullable: true, example: '058' }) bankCode!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'Guaranty Trust Bank' }) bankName!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '••••6789', description: 'Last four digits only' }) accountNumber!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'ADAEZE OKAFOR', description: "The holder's name, as the bank gave it" }) accountName!: string | null;
  @ApiProperty({ example: 'RCP_1a2b3c4d5e' }) recipientCode!: string;
  @ApiProperty({ ...ISO, description: 'Withdrawals to this account are allowed from this time' }) usableFrom!: string;
  @ApiProperty({ description: 'True while a recent change is on hold' }) onHold!: boolean;
  @ApiProperty(ISO) createdAt!: string;
}

export class PayoutAccountStateResponse {
  @ApiProperty({ type: PayoutAccountResponse, nullable: true }) payoutAccount!: PayoutAccountResponse | null;
}

export class SetPayoutAccountResponse {
  @ApiProperty({ type: PayoutAccountResponse }) payoutAccount!: PayoutAccountResponse;
  @ApiProperty({ description: 'False when this was already the account in use (nothing changed, no new hold)' }) changed!: boolean;
}

export class BankResponse {
  @ApiProperty({ example: '058' }) code!: string;
  @ApiProperty({ example: 'Guaranty Trust Bank' }) name!: string;
}

export class BankListResponse {
  @ApiProperty({ type: [BankResponse] }) data!: BankResponse[];
}

export class ResolvedAccountResponse {
  @ApiProperty({ type: BankResponse }) bank!: BankResponse;
  @ApiProperty({ example: '0123456789' }) accountNumber!: string;
  @ApiProperty({ example: 'ADAEZE OKAFOR', description: "The holder's name according to the bank. Show it and have the person confirm it." }) accountName!: string;
}

export class VendorProfileResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true, description: 'The active payout account’s recipient code' }) paystackRecipientCode!: string | null;
  @ApiProperty({ type: PayoutAccountResponse, nullable: true }) payoutAccount!: PayoutAccountResponse | null;
  @ApiProperty({ enum: [0, 1, 2], description: 'Verification level: 0 can’t withdraw, 1 identity verified, 2 business verified' }) kycTier!: number;
  @ApiProperty(ISO) createdAt!: string;
  @ApiProperty() payoutHoldSeconds!: number;
  @ApiProperty({ description: 'How long withdrawals wait after the payout bank account changes' }) bankChangeHoldSeconds!: number;
  @ApiProperty({ description: 'Marketplace commission in basis points' }) commissionBps!: number;
  @ApiProperty({ description: 'VAT charged on the commission, in basis points (750 = 7.5%)' }) vatBps!: number;
  @ApiProperty({ description: 'A self-serve demo store (Google sign-in) with sample history' }) sandbox!: boolean;
  @ApiProperty({ enum: ['vendor', 'ops', 'admin'] }) role!: 'vendor' | 'ops' | 'admin';
  @ApiProperty(UUID) userId!: string;
  @ApiProperty({ description: 'The marketplace (tenant) name' }) marketplace!: string;
}

export class BalanceResponse {
  @ApiProperty({ example: 'NGN' }) currency!: string;
  @ApiProperty(MONEY) available!: string;
  @ApiProperty(MONEY) pending!: string;
  @ApiProperty({ ...MONEY, description: 'What the vendor owes after a lost chargeback took more than their balance; their next released sales repay it' })
  owed!: string;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' }, description: 'Ledger account ids by bucket' })
  accounts!: Record<string, string>;
}

export class BalancesResponse {
  @ApiProperty({ ...UUID, type: String, nullable: true }) vendorId!: string | null;
  @ApiProperty({ type: [BalanceResponse] }) balances!: BalanceResponse[];
}

export class ActivityItemResponse {
  @ApiProperty(UUID) journalId!: string;
  @ApiProperty({ example: 'payout_released', description: 'Journal kind' }) kind!: string;
  @ApiProperty(ISO) effectiveAt!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ ...MONEY, description: 'Signed change to available + pending' }) net!: string;
  @ApiProperty({ ...MONEY, description: 'Signed' }) availableDelta!: string;
  @ApiProperty({ ...MONEY, description: 'Signed' }) pendingDelta!: string;
  @ApiProperty({ type: String, nullable: true }) orderId!: string | null;
  @ApiProperty({ type: String, nullable: true }) withdrawalId!: string | null;
  @ApiProperty({ type: String, nullable: true }) refundId!: string | null;
  @ApiProperty({ type: String, nullable: true }) quoteId!: string | null;
  @ApiProperty({ type: () => SaleBreakdownResponse, nullable: true, description: 'For a sale: what was charged and where it went' })
  breakdown!: SaleBreakdownResponse | null;
}

/** One sale split as it was settled: gross = commission + VAT + vendor share. Refunds not deducted. */
export class SaleBreakdownResponse {
  @ApiProperty({ ...MONEY, description: 'What the buyer paid' }) gross!: string;
  @ApiProperty({ ...MONEY, description: 'Marketplace commission' }) commission!: string;
  @ApiProperty({ ...MONEY, description: 'VAT on the commission' }) vat!: string;
  @ApiProperty({ ...MONEY, description: 'The vendor’s share' }) net!: string;
}

export class ActivityPageResponse {
  @ApiProperty({ type: [ActivityItemResponse] }) data!: ActivityItemResponse[];
  @ApiProperty({ type: String, nullable: true, description: 'Pass as `cursor` for the next page' }) nextCursor!: string | null;
}

export class EarningsMonthResponse {
  @ApiProperty({ example: '2026-11' }) month!: string;
  @ApiProperty() orders!: number;
  @ApiProperty(MONEY) gross!: string;
  @ApiProperty({ ...MONEY, description: 'Commission kept, after refunds' }) commission!: string;
  @ApiProperty({ ...MONEY, description: 'VAT on the commission, after refunds' }) vat!: string;
  @ApiProperty(MONEY) refunds!: string;
  @ApiProperty(MONEY) net!: string;
}

export class EarningsResponse {
  @ApiProperty() currency!: string;
  @ApiProperty({ type: [EarningsMonthResponse] }) months!: EarningsMonthResponse[];
}

export class StatementBalanceResponse {
  @ApiProperty(MONEY) available!: string;
  @ApiProperty(MONEY) pending!: string;
  @ApiProperty(MONEY) total!: string;
}

export class StatementLineResponse {
  @ApiProperty(UUID) journalId!: string;
  @ApiProperty(ISO) at!: string;
  @ApiProperty({ example: 'order_settled', description: 'Journal kind' }) kind!: string;
  @ApiProperty({ example: 'Sale' }) description!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Order, withdrawal, refund or quote id' }) reference!: string | null;
  @ApiProperty({ ...MONEY, type: String, nullable: true, description: 'For a sale: what the buyer paid' }) gross!: string | null;
  @ApiProperty({ ...MONEY, type: String, nullable: true, description: 'For a sale: the commission' }) commission!: string | null;
  @ApiProperty({ ...MONEY, type: String, nullable: true, description: 'For a sale: VAT on the commission' }) vat!: string | null;
  @ApiProperty({ ...MONEY, description: 'Signed change to the total balance' }) amount!: string;
  @ApiProperty({ ...MONEY, description: 'Total balance after this line' }) balance!: string;
}

export class StatementTotalsResponse {
  @ApiProperty({ ...MONEY, description: 'Vendor share of sales' }) sales!: string;
  @ApiProperty({ ...MONEY, description: 'What buyers paid for those sales' }) gross!: string;
  @ApiProperty(MONEY) commission!: string;
  @ApiProperty(MONEY) vat!: string;
  @ApiProperty({ ...MONEY, description: 'Signed: refunds less refunds reversed' }) refunds!: string;
  @ApiProperty({ ...MONEY, description: 'Signed: withdrawals less returned' }) withdrawals!: string;
  @ApiProperty({ ...MONEY, description: 'Signed: conversions and adjustments' }) other!: string;
}

export class StatementVendorResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty() name!: string;
}

export class StatementResponse {
  @ApiProperty({ example: '2026-11' }) month!: string;
  @ApiProperty({ type: StatementVendorResponse }) vendor!: StatementVendorResponse;
  @ApiProperty() marketplace!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ example: 'Africa/Lagos' }) timeZone!: string;
  @ApiProperty({ type: StatementBalanceResponse }) opening!: StatementBalanceResponse;
  @ApiProperty({ type: StatementBalanceResponse, description: 'Opening plus every line' }) closing!: StatementBalanceResponse;
  @ApiProperty({ type: StatementTotalsResponse }) totals!: StatementTotalsResponse;
  @ApiProperty({ type: [StatementLineResponse] }) lines!: StatementLineResponse[];
  @ApiProperty(ISO) generatedAt!: string;
}

export class PayoutScheduleResponse {
  @ApiProperty({ example: 'NGN' }) currency!: string;
  @ApiProperty({ enum: ['daily', 'weekly'] }) frequency!: string;
  @ApiProperty({ type: Number, nullable: true, description: 'For weekly: ISO weekday, 1 = Monday' }) weekday!: number | null;
  @ApiProperty({ ...MONEY, description: 'Smallest amount sent' }) minAmount!: string;
  @ApiProperty(ISO) updatedAt!: string;
}

export class PayoutRunResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ example: '2026-12-15', description: 'The Lagos day it ran for' }) runOn!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ enum: ['started', 'paid', 'skipped'] }) status!: string;
  @ApiProperty({ ...MONEY, type: String, nullable: true }) amount!: string | null;
  @ApiProperty({ type: String, nullable: true }) withdrawalId!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'below_minimum', description: 'Why nothing was sent' }) reason!: string | null;
  @ApiProperty(ISO) createdAt!: string;
}

export class PayoutScheduleStateResponse {
  @ApiProperty({ type: PayoutScheduleResponse, nullable: true, description: 'Null when automatic payouts are off' }) schedule!: PayoutScheduleResponse | null;
  @ApiProperty(NULLABLE_ISO) nextRunAt!: string | null;
  @ApiProperty({ type: [PayoutRunResponse], description: 'The last ten runs, newest first' }) runs!: PayoutRunResponse[];
}

export class FeesMonthResponse {
  @ApiProperty({ example: '2026-11' }) month!: string;
  @ApiProperty({ description: 'Orders paid this month' }) orders!: number;
  @ApiProperty({ ...MONEY, description: 'What buyers paid for those orders' }) sales!: string;
  @ApiProperty({ ...MONEY, description: 'Refunds completed this month' }) refunds!: string;
  @ApiProperty({ ...MONEY, description: 'Commission earned, net of refunds (ledger)' }) commission!: string;
  @ApiProperty({ ...MONEY, description: 'VAT collected and owed to the tax authority, net of refunds (ledger)' }) vat!: string;
  @ApiProperty({ ...MONEY, description: 'Paystack fees the marketplace absorbed (ledger)' }) paystackFees!: string;
  @ApiProperty({ ...MONEY, description: 'Commission less Paystack fees; VAT is not revenue' }) netRevenue!: string;
}

export class FeesReportResponse {
  @ApiProperty() currency!: string;
  @ApiProperty({ type: [FeesMonthResponse] }) months!: FeesMonthResponse[];
}

export class PayoutHoldResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) orderId!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ ...MONEY, description: 'Vendor share still due after refunds' }) amount!: string;
  @ApiProperty(MONEY) settledAmount!: string;
  @ApiProperty(MONEY) refundedTotal!: string;
  @ApiProperty({ ...MONEY, description: 'Commission on this sale, after refunds' }) commission!: string;
  @ApiProperty({ ...MONEY, description: 'VAT on the commission, after refunds' }) vat!: string;
  @ApiProperty({ enum: ['pending', 'released'] }) status!: string;
  @ApiProperty(ISO) settledAt!: string;
  @ApiProperty(ISO) releaseAt!: string;
  @ApiProperty(NULLABLE_ISO) releasedAt!: string | null;
  @ApiProperty({ description: 'A refund is in flight, so release waits for it' }) blockedByRefund!: boolean;
}

export class PayoutsResponse {
  @ApiProperty({ type: [PayoutHoldResponse] }) data!: PayoutHoldResponse[];
}

export class WithdrawalResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty({ enum: WITHDRAWAL_STATUSES }) status!: string;
  @ApiProperty() currency!: string;
  @ApiProperty(MONEY) amount!: string;
  @ApiProperty({ type: String, nullable: true }) providerTransferCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) failureReason!: string | null;
  @ApiProperty(ISO) createdAt!: string;
}

export class WithdrawalListItemResponse extends WithdrawalResponse {
  @ApiProperty(ISO) updatedAt!: string;
}

export class WithdrawalListResponse {
  @ApiProperty({ type: [WithdrawalListItemResponse] }) data!: WithdrawalListItemResponse[];
}

export class FxQuoteResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty() fromCurrency!: string;
  @ApiProperty() toCurrency!: string;
  @ApiProperty(MONEY) fromAmount!: string;
  @ApiProperty(MONEY) toAmount!: string;
  @ApiProperty({ example: '0.00063870', description: 'Decimal string, spread included' }) rate!: string;
  @ApiProperty(ISO) expiresAt!: string;
  @ApiProperty(NULLABLE_ISO) usedAt!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Set once converted' }) journalId!: string | null;
}

export class NotificationResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ example: 'payout_released' }) kind!: string;
  @ApiProperty() title!: string;
  @ApiProperty() body!: string;
  @ApiProperty({ type: 'object', additionalProperties: true, description: 'Deep-link data, e.g. { screen, id }' }) data!: unknown;
  @ApiProperty() read!: boolean;
  @ApiProperty(ISO) createdAt!: string;
}

export class NotificationsPageResponse {
  @ApiProperty() unread!: number;
  @ApiProperty({ type: [NotificationResponse] }) data!: NotificationResponse[];
}

export class MarkReadResponse {
  @ApiProperty() updated!: number;
}

// ---- marketplace -------------------------------------------------------------------

export class OrderResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty({ enum: ORDER_STATUSES }) status!: string;
  @ApiProperty() currency!: string;
  @ApiProperty(MONEY) amount!: string;
  @ApiProperty(MONEY) refundedAmount!: string;
  @ApiProperty({ ...MONEY, description: 'Set aside for open chargebacks, or lost to them' }) disputedAmount!: string;
  @ApiProperty() commissionBps!: number;
  @ApiProperty({ description: 'VAT on the commission in basis points, fixed when the order was placed' }) vatBps!: number;
  @ApiProperty() paystackReference!: string;
  @ApiProperty({ type: String, nullable: true }) authorizationUrl!: string | null;
  @ApiProperty({ ...MONEY, type: String, nullable: true }) paystackFee!: string | null;
  @ApiProperty(NULLABLE_ISO) paidAt!: string | null;
  @ApiProperty(NULLABLE_ISO) settledAt!: string | null;
  @ApiProperty(ISO) createdAt!: string;
}

export class ReconCheckResponse {
  @ApiProperty({ example: 'trial_balance' }) name!: string;
  @ApiProperty() description!: string;
  @ApiProperty() ok!: boolean;
  @ApiProperty({ type: 'array', items: {}, description: 'Rows that break the check (empty when ok)' }) breaks!: unknown[];
}

export class ReconReportResponse {
  @ApiProperty() ok!: boolean;
  @ApiProperty(ISO) checkedAt!: string;
  @ApiProperty({ type: [ReconCheckResponse] }) checks!: ReconCheckResponse[];
  @ApiProperty({ type: 'array', items: {}, description: 'Open reconciliation exceptions' }) openExceptions!: unknown[];
}

export class StatusChangeResponse {
  @ApiProperty({ type: String, nullable: true, description: 'null for the status the record was created in' }) from!: string | null;
  @ApiProperty() to!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Why it failed or needs attention, when known' }) reason!: string | null;
  @ApiProperty(ISO) at!: string;
  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description: 'What made the change: request:<X-Request-Id> or job:<name>:<run id>. Not shown to vendors.',
  })
  by?: string | null;
}

export class StatusHistoryResponse {
  @ApiProperty({ type: [StatusChangeResponse] }) data!: StatusChangeResponse[];
}

export class AdjustmentResponse {
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty() currency!: string;
  @ApiProperty(MONEY) amount!: string;
  @ApiProperty({ enum: ['credit', 'debit'] }) direction!: string;
}

export class KycChangeResponse {
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty({ enum: [0, 1, 2] }) tier!: number;
}

export class ApprovalResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ enum: ['vendor_adjustment', 'kyc_tier_change'] }) kind!: string;
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty({ type: AdjustmentResponse, nullable: true, description: 'For kind vendor_adjustment' }) adjustment!: AdjustmentResponse | null;
  @ApiProperty({ type: KycChangeResponse, nullable: true, description: 'For kind kyc_tier_change' }) kycChange!: KycChangeResponse | null;
  @ApiProperty() memo!: string;
  @ApiProperty({ enum: Object.keys(MACHINES.approval_request.next) }) status!: string;
  @ApiProperty(UUID) requestedBy!: string;
  @ApiProperty(ISO) requestedAt!: string;
  @ApiProperty(ISO) expiresAt!: string;
  @ApiProperty({ ...UUID, type: String, nullable: true }) decidedBy!: string | null;
  @ApiProperty(NULLABLE_ISO) decidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) decisionNote!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true, description: 'The posted adjustment, once approved' }) journalId!: string | null;
}

export class ApprovalListResponse {
  @ApiProperty({ type: [ApprovalResponse] }) data!: ApprovalResponse[];
}

export class AuditEventResponse {
  @ApiProperty({ type: String, example: '42', description: "Position in this tenant's chain" }) seq!: string;
  @ApiProperty({ example: 'user:6f1c…' }) actor!: string;
  @ApiProperty({ example: 'approval.approved' }) action!: string;
  @ApiProperty({ type: String, nullable: true }) targetType!: string | null;
  @ApiProperty({ type: String, nullable: true }) targetId!: string | null;
  @ApiProperty({ type: Object }) details!: Record<string, unknown>;
  @ApiProperty({ type: String, nullable: true }) requestId!: string | null;
  @ApiProperty(ISO) at!: string;
  @ApiProperty({ description: 'sha256(previous hash ‖ this event), hex' }) hash!: string;
}

export class WebhookEventResponse {
  @ApiProperty({ type: String, example: '1042' }) id!: string;
  @ApiProperty({ example: 'paystack' }) provider!: string;
  @ApiProperty({ example: 'transfer.success', description: "The provider's own name for the event" }) type!: string;
  @ApiProperty({ type: String, nullable: true, enum: ['charge', 'transfer', 'refund', 'dispute'], description: 'What it is about; null for events we ignore' })
  subjectKind!: 'charge' | 'transfer' | 'refund' | 'dispute' | null;
  @ApiProperty({ type: String, nullable: true, description: 'Charge reference, withdrawal id, or provider refund or dispute id' }) subjectReference!: string | null;
  @ApiProperty({ enum: ['pending', 'processed', 'dead'] }) state!: 'pending' | 'processed' | 'dead';
  @ApiProperty({ description: 'Attempts since it was received or last replayed' }) attempts!: number;
  @ApiProperty({ type: String, nullable: true }) lastError!: string | null;
  @ApiProperty(ISO) receivedAt!: string;
  @ApiProperty(NULLABLE_ISO) processedAt!: string | null;
  @ApiProperty({ ...NULLABLE_ISO, description: 'When we gave up on it' }) deadAt!: string | null;
}

export class WebhookListResponse {
  @ApiProperty({ type: [WebhookEventResponse] }) data!: WebhookEventResponse[];
}

export class AuditPageResponse {
  @ApiProperty({ type: [AuditEventResponse] }) data!: AuditEventResponse[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}

export class AuditHeadResponse {
  @ApiProperty({ type: String, nullable: true, example: '42' }) seq!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Record it outside the database to anchor the chain' }) hash!: string | null;
}

export class BooksResponse {
  @ApiProperty({ type: String, nullable: true, example: '2026-10-31', description: 'Journals dated on or before this day are refused' }) closedThrough!: string | null;
  @ApiProperty({ example: '2026-11-30', description: 'The latest month end that has passed' }) closableThrough!: string;
}

export class CloseBooksResponse {
  @ApiProperty({ example: '2026-11-30' }) closedThrough!: string;
  @ApiProperty({ description: 'Accounts whose balance was snapshotted' }) accounts!: number;
}

export class BalanceAsOfResponse {
  @ApiProperty(UUID) accountId!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ example: '2026-11-30' }) asOf!: string;
  @ApiProperty(MONEY) balance!: string;
  @ApiProperty({ type: String, nullable: true, description: 'The closing snapshot the figure starts from, if any' }) fromSnapshot!: string | null;
}


export class AuthenticatorStateResponse {
  @ApiProperty(ISO) enrolledAt!: string;
}

export class SecurityStateResponse {
  @ApiProperty({ type: AuthenticatorStateResponse, nullable: true, description: 'The authenticator app in use, if one is set up' })
  authenticator!: AuthenticatorStateResponse | null;
  @ApiProperty({ description: 'Unused recovery codes' }) recoveryCodesLeft!: number;
}

export class AuthenticatorSetupResponse {
  @ApiProperty({ example: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', description: 'For typing into the app by hand (base32)' }) secret!: string;
  @ApiProperty({ example: 'otpauth://totp/Tally:ada%40example.com?secret=…&issuer=Tally', description: 'Show as a QR code, or open on the phone' })
  otpauthUri!: string;
  @ApiProperty({ ...ISO, description: 'Confirm with a code before this, or start again' }) expiresAt!: string;
}

export class RecoveryCodesResponse {
  @ApiProperty({ type: [String], example: ['K7MQP-2WXRT'], description: 'Shown once. Each works once, instead of a code from the app.' })
  recoveryCodes!: string[];
  @ApiProperty({ type: SecurityStateResponse }) state!: SecurityStateResponse;
}

export class StepUpResponse {
  @ApiProperty({ description: 'Send as the X-Step-Up-Token header. Works once, for the purpose asked for.' }) token!: string;
  @ApiProperty(ISO) expiresAt!: string;
  @ApiProperty({ enum: ['totp', 'recovery_code'] }) method!: 'totp' | 'recovery_code';
}

export class CurrencyLimitResponse {
  @ApiProperty({ example: 'NGN' }) currency!: string;
  @ApiProperty({ ...MONEY, nullable: true, description: 'Most in one withdrawal; null: none set, so none allowed' }) perWithdrawal!: string | null;
  @ApiProperty({ ...MONEY, nullable: true, description: 'Most in any 24 hours' }) daily!: string | null;
  @ApiProperty({ ...MONEY, nullable: true, description: 'Most in any 30 days' }) monthly!: string | null;
  @ApiProperty({ ...MONEY, description: 'Withdrawn in the last 24 hours (failed and reversed ones don’t count)' }) usedToday!: string;
  @ApiProperty({ ...MONEY, description: 'Withdrawn in the last 30 days' }) usedThisMonth!: string;
  @ApiProperty({ ...MONEY, description: 'The most one withdrawal could be right now' }) availableNow!: string;
}

export class KycCheckSummaryResponse {
  @ApiProperty({ enum: ['verified', 'name_mismatch', 'not_found'] }) outcome!: string;
  @ApiProperty(ISO) at!: string;
}

export class LimitsResponse {
  @ApiProperty({ enum: [0, 1, 2], description: '0 not verified (no withdrawals), 1 identity verified, 2 business verified' }) kycTier!: number;
  @ApiProperty({ example: 'Identity verified' }) tierName!: string;
  @ApiProperty({ description: 'Whether a BVN check can be run here (no provider in live mode yet)' }) identityChecksAvailable!: boolean;
  @ApiProperty({ type: KycCheckSummaryResponse, nullable: true }) lastCheck!: KycCheckSummaryResponse | null;
  @ApiProperty({ type: [CurrencyLimitResponse] }) currencies!: CurrencyLimitResponse[];
}

export class KycTierResponse {
  @ApiProperty({ enum: [0, 1, 2] }) kycTier!: number;
  @ApiProperty({ example: 'Identity verified' }) tierName!: string;
}

export class TenantLimitResponse {
  @ApiProperty({ enum: [1, 2] }) tier!: number;
  @ApiProperty({ example: 'NGN' }) currency!: string;
  @ApiProperty(MONEY) perWithdrawal!: string;
  @ApiProperty(MONEY) daily!: string;
  @ApiProperty(MONEY) monthly!: string;
  @ApiProperty({ description: 'This marketplace’s own value (false: the default)' }) custom!: boolean;
}

export class TenantLimitsResponse {
  @ApiProperty({ type: [TenantLimitResponse] }) data!: TenantLimitResponse[];
}

// ---- chargebacks -----------------------------------------------------------------------

export const DISPUTE_STATUSES = Object.keys(MACHINES.dispute.next) as (keyof typeof MACHINES.dispute.next)[];

export class DisputeEvidenceResponse {
  @ApiProperty() customerName!: string;
  @ApiProperty() customerEmail!: string;
  @ApiProperty({ required: false }) customerPhone?: string;
  @ApiProperty() serviceDetails!: string;
  @ApiProperty({ required: false }) deliveryAddress?: string;
  @ApiProperty({ required: false, example: '2026-11-28' }) deliveryDate?: string;
}

/** A chargeback as the vendor sees it. */
export class VendorDisputeResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) orderId!: string;
  @ApiProperty(UUID) vendorId!: string;
  @ApiProperty({ enum: DISPUTE_STATUSES }) status!: 'open' | 'won' | 'lost';
  @ApiProperty() currency!: string;
  @ApiProperty({ ...MONEY, description: 'What the buyer’s bank claimed' }) claimedAmount!: string;
  @ApiProperty({ ...MONEY, description: 'What was set aside (no more than was left of the order)' }) amount!: string;
  @ApiProperty({ ...MONEY, description: 'The part taken from the vendor (0 if the order hadn’t settled)' }) vendorPart!: string;
  @ApiProperty({ ...MONEY, description: 'The part of vendorPart their balance couldn’t cover, now owed' }) debt!: string;
  @ApiProperty({ type: String, nullable: true, example: 'fraud', description: 'The bank’s reason, as the provider words it' }) reason!: string | null;
  @ApiProperty({ ...NULLABLE_ISO, description: 'Evidence is needed before this' }) dueAt!: string | null;
  @ApiProperty({ type: DisputeEvidenceResponse, nullable: true }) evidence!: DisputeEvidenceResponse | null;
  @ApiProperty(NULLABLE_ISO) evidenceAt!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: ['accepted', 'contested'], description: 'The marketplace’s answer to the bank' })
  response!: 'accepted' | 'contested' | null;
  @ApiProperty(NULLABLE_ISO) respondedAt!: string | null;
  @ApiProperty(ISO) createdAt!: string;
  @ApiProperty(NULLABLE_ISO) resolvedAt!: string | null;
}

export class VendorDisputeListResponse {
  @ApiProperty({ type: [VendorDisputeResponse] }) data!: VendorDisputeResponse[];
}

/** A chargeback as staff see it: where the money came from and who did what. */
export class DisputeResponse extends VendorDisputeResponse {
  @ApiProperty({ enum: ['escrow', 'pending', 'available'], description: 'Where the money was set aside from' }) stage!: string;
  @ApiProperty(MONEY) commissionPart!: string;
  @ApiProperty(MONEY) vatPart!: string;
  @ApiProperty() providerDisputeId!: string;
  @ApiProperty({ example: 'awaiting-merchant-feedback' }) providerStatus!: string;
  @ApiProperty({ type: String, nullable: true }) evidenceBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) respondedBy!: string | null;
}

export class DisputeListResponse {
  @ApiProperty({ type: [DisputeResponse] }) data!: DisputeResponse[];
}

// ---- settlement reconciliation ------------------------------------------------------------

export class SettlementBankResponse {
  @ApiProperty({
    enum: ['deposited', 'awaiting_statement', 'missing'],
    description: 'deposited: matched to a bank credit. awaiting_statement: no statement covers its days yet. missing: one does, and it isn’t there',
  })
  state!: 'deposited' | 'awaiting_statement' | 'missing';
  @ApiProperty({ type: String, nullable: true, example: '2026-12-02' }) postedOn!: string | null;
  @ApiProperty({ type: String, nullable: true }) narration!: string | null;
}

export class SettlementResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ example: 'paystack' }) provider!: string;
  @ApiProperty() providerSettlementId!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ example: '2026-12-01' }) settledOn!: string;
  @ApiProperty({ ...MONEY, description: 'Paid to the bank' }) amount!: string;
  @ApiProperty({ ...MONEY, description: 'Charges in it' }) gross!: string;
  @ApiProperty({ ...MONEY, description: 'Paystack’s fees on those charges' }) fees!: string;
  @ApiProperty({ ...MONEY, description: 'Refunds and chargebacks taken out of it' }) deductions!: string;
  @ApiProperty({ enum: Object.keys(MACHINES.settlement.next) }) status!: 'in_transit' | 'deposited';
  @ApiProperty({ description: 'Lines the ledger disagrees with, plus 1 if they don’t add up to the amount. 0: the ledger agrees.' }) breaks!: number;
  @ApiProperty(NULLABLE_ISO) depositedAt!: string | null;
}

export class SettlementListItemResponse extends SettlementResponse {
  @ApiProperty({ type: SettlementBankResponse }) bank!: SettlementBankResponse;
}

export class BankLineResponse {
  @ApiProperty(UUID) id!: string;
  @ApiProperty() currency!: string;
  @ApiProperty({ example: '2026-12-02' }) postedOn!: string;
  @ApiProperty() narration!: string;
  @ApiProperty({ ...MONEY, description: 'Signed: money in is positive' }) amount!: string;
  @ApiProperty({ ...MONEY, type: String, nullable: true }) balance!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true, description: 'The settlement it paid' }) settlementId!: string | null;
}

export class InTransitResponse {
  @ApiProperty() currency!: string;
  @ApiProperty(MONEY) amount!: string;
  @ApiProperty() settlements!: number;
}

export class SettlementListResponse {
  @ApiProperty({ type: [SettlementListItemResponse] }) data!: SettlementListItemResponse[];
  @ApiProperty({ type: [InTransitResponse], description: 'Paid out by Paystack, not yet seen at the bank' }) inTransit!: InTransitResponse[];
  @ApiProperty({ type: [BankLineResponse], description: 'Recent bank credits no settlement explains' }) unmatchedCredits!: BankLineResponse[];
}

export class SettlementLineResponse {
  @ApiProperty({ enum: ['charge', 'refund', 'chargeback'] }) kind!: string;
  @ApiProperty({ description: 'Charge reference, or the provider’s refund or dispute id' }) reference!: string;
  @ApiProperty(MONEY) amount!: string;
  @ApiProperty(MONEY) fees!: string;
  @ApiProperty({ enum: ['matched', 'unknown', 'mismatch', 'duplicate'], description: 'What the ledger says about it' }) result!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) details!: Record<string, unknown>;
}

export class SettlementDetailResponse extends SettlementResponse {
  @ApiProperty({ type: BankLineResponse, nullable: true }) deposit!: BankLineResponse | null;
  @ApiProperty({ type: [SettlementLineResponse], description: 'Breaks first' }) lines!: SettlementLineResponse[];
}

export class SettlementSyncResponse {
  @ApiProperty({ description: 'Settlements the provider listed' }) fetched!: number;
  @ApiProperty({ description: 'New ones recorded' }) recorded!: number;
}

export class StatementImportResponse {
  @ApiProperty(UUID) importId!: string;
  @ApiProperty({ example: '2026-12-01' }) periodFrom!: string;
  @ApiProperty({ example: '2026-12-31' }) periodTo!: string;
  @ApiProperty({ description: 'Transactions read' }) lines!: number;
  @ApiProperty({ description: 'Not seen in an earlier statement' }) newLines!: number;
  @ApiProperty({ description: 'Money-in lines' }) credits!: number;
  @ApiProperty({ description: 'Settlements matched to a deposit by this import' }) matched!: number;
}
