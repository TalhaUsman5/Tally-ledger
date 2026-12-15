import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsBoolean,
  IsEmail,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';
import { MINOR_AMOUNT_PATTERN, SUPPORTED_CURRENCIES, type Currency } from '../common/money.js';
import { STEP_UP_PURPOSES, type StepUpPurpose } from '../common/http.js';

const AMOUNT_DOC = {
  type: String,
  example: '1050000',
  description: 'Positive integer in minor units (kobo, cents), as a string so it never passes through a float.',
};
const CURRENCY_DOC = { enum: SUPPORTED_CURRENCIES, example: 'NGN' };
const amountMessage = { message: 'amount must be a positive integer string in minor units' };

export class CreateVendorDto {
  @ApiProperty({ example: 'Ada Foods' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiPropertyOptional({ example: 'RCP_1a2b3c4d5e', description: 'Paystack transfer recipient code' })
  @IsOptional()
  @Matches(/^RCP_[A-Za-z0-9]+$/)
  paystackRecipientCode?: string;

  @ApiPropertyOptional({
    enum: [0, 1, 2],
    description: 'For a marketplace that verifies sellers itself: how far it has (1 identity, 2 business). Defaults to 0, which can’t withdraw.',
  })
  @IsOptional()
  @IsIn([0, 1, 2])
  kycTier?: 0 | 1 | 2;
}

export class CreateOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  vendorId: string;

  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty(AMOUNT_DOC)
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  amount: string;

  @ApiProperty({ example: 'buyer@example.com' })
  @IsEmail()
  buyerEmail: string;
}

export class CreateRefundDto {
  @ApiProperty(AMOUNT_DOC)
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  amount: string;
}

export class CreateWithdrawalDto {
  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty(AMOUNT_DOC)
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  amount: string;
}

export class CreateQuoteDto {
  @ApiProperty({ ...CURRENCY_DOC, example: 'NGN' })
  @IsIn(SUPPORTED_CURRENCIES)
  from: Currency;

  @ApiProperty({ ...CURRENCY_DOC, example: 'USD' })
  @IsIn(SUPPORTED_CURRENCIES)
  to: Currency;

  @ApiProperty(AMOUNT_DOC)
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  amount: string;
}

export class ConvertDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  quoteId: string;
}

export class CreateAccountDto {
  @ApiProperty({ example: 'ext:cash:lagos', description: 'Must start with "ext:"; other prefixes are reserved.' })
  @Matches(/^ext:[a-z0-9:_-]{1,100}$/)
  code: string;

  @ApiProperty({ enum: ['asset', 'liability', 'equity', 'revenue', 'expense'] })
  @IsIn(['asset', 'liability', 'equity', 'revenue', 'expense'])
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty({ default: false })
  @IsBoolean()
  allowNegative: boolean;
}

export class JournalLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  accountId: string;

  @ApiProperty({ type: String, example: '-50000', description: 'Minor units. Positive = debit, negative = credit.' })
  @Matches(/^-?[1-9][0-9]{0,15}$/)
  amount: string;
}

export class PostJournalDto {
  @ApiProperty({ example: 'manual_adjustment' })
  @Matches(/^[a-z][a-z0-9_]{0,63}$/)
  kind: string;

  @ApiProperty({ type: [JournalLineDto] })
  @ValidateNested({ each: true })
  @ArrayMinSize(2)
  @Type(() => JournalLineDto)
  lines: JournalLineDto[];

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

// ---- Auth and users ----------------------------------------------------------------

export class GoogleSignInDto {
  @ApiProperty({ description: 'The one-time authorization code Google returned to the redirect URI' })
  @IsString()
  @Length(1, 2048)
  code: string;

  @ApiProperty({ description: 'PKCE code verifier generated when the sign-in started' })
  @IsString()
  @Length(43, 128)
  codeVerifier: string;

  @ApiProperty({ example: 'https://tally-ledger-sepia.vercel.app/auth/google/callback' })
  @IsString()
  @Length(1, 500)
  redirectUri: string;

  @ApiProperty({ description: 'Nonce sent in the authorization request; must match the ID token' })
  @IsString()
  @Length(16, 256)
  nonce: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  device?: string;
}

export class LoginDto {
  @ApiProperty({ example: 'adire@tally.demo' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'tally-demo-2026' })
  @IsString()
  @Length(1, 200)
  password: string;

  @ApiPropertyOptional({ example: 'iPhone 15 · iOS 19', description: 'Shown in a future "active sessions" list' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  device?: string;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  @Length(20, 200)
  refreshToken: string;
}

export class LogoutDto extends RefreshDto {
  @ApiPropertyOptional({ description: 'This device’s Expo push token, so it stops receiving pushes' })
  @IsOptional()
  @IsString()
  @Length(1, 300)
  pushToken?: string;
}

export class CreateUserDto {
  @ApiProperty({ example: 'owner@adire.ng' })
  @IsEmail()
  email: string;

  @ApiProperty({ minLength: 10 })
  @IsString()
  @Length(10, 200)
  password: string;

  @ApiProperty({ enum: ['vendor', 'ops', 'admin'] })
  @IsIn(['vendor', 'ops', 'admin'])
  role: 'vendor' | 'ops' | 'admin';

  @ApiPropertyOptional({ format: 'uuid', description: 'Required for role vendor' })
  @IsOptional()
  @IsUUID()
  vendorId?: string;
}

export class RegisterDeviceDto {
  @ApiProperty({ example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]' })
  @IsString()
  @Length(1, 300)
  token: string;

  @ApiProperty({ enum: ['ios', 'android', 'web'] })
  @IsIn(['ios', 'android', 'web'])
  platform: 'ios' | 'android' | 'web';
}

export class MarkReadDto {
  @ApiPropertyOptional({ type: [String], description: 'Omit to mark everything read' })
  @IsOptional()
  @IsUUID('all', { each: true })
  ids?: string[];
}

export class CreateAdjustmentDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  vendorId: string;

  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty(AMOUNT_DOC)
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  amount: string;

  @ApiProperty({ enum: ['credit', 'debit'], description: "credit raises the vendor's available balance; debit lowers it" })
  @IsIn(['credit', 'debit'])
  direction: 'credit' | 'debit';

  @ApiProperty({ example: 'Goodwill credit for order #1042 delivered late', description: 'Why: kept with the request, the journal and the audit trail' })
  @IsString()
  @Length(5, 500)
  memo: string;
}

export class DecisionDto {
  @ApiPropertyOptional({ example: 'Checked against the delivery log' })
  @IsOptional()
  @IsString()
  @Length(1, 500)
  note?: string;
}

export class CloseBooksDto {
  @ApiProperty({ example: '2026-11-30', description: 'A month end that has passed (UTC). Journals dated on or before it are refused afterwards.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'through must be a date, YYYY-MM-DD' })
  through: string;
}

export class ResolveAccountDto {
  @ApiProperty({ example: '058', description: 'Bank code from GET /v1/banks' })
  @IsString()
  @Length(1, 12)
  bankCode: string;

  @ApiProperty({ example: '0123456789', description: 'NUBAN: 10 digits' })
  @Matches(/^\d{10}$/, { message: 'accountNumber must be 10 digits' })
  accountNumber: string;
}

export class SetPayoutAccountDto extends ResolveAccountDto {
  @ApiProperty({
    example: 'ADAEZE OKAFOR',
    description: "The holder's name as POST /v1/banks/resolve returned it, confirmed by the person. If the bank now says otherwise, nothing is saved.",
  })
  @IsString()
  @Length(1, 120)
  accountName: string;
}


export class ConfirmAuthenticatorDto {
  @ApiProperty({ example: '492039', description: 'The 6-digit code the app shows now' })
  @Matches(/^[0-9]{6}$/, { message: 'code must be 6 digits' })
  code: string;
}

export class StepUpDto {
  @ApiProperty({ enum: STEP_UP_PURPOSES, description: 'What the token will allow; it works for nothing else' })
  @IsIn(STEP_UP_PURPOSES)
  purpose: StepUpPurpose;

  @ApiProperty({ example: '492039', description: 'A 6-digit code from the authenticator app, or a recovery code (ABCDE-FGHJK)' })
  @IsString()
  @Length(6, 20)
  code: string;
}

export class VerifyBvnDto {
  @ApiProperty({ example: '22212345678', description: '11 digits. Only the last four are kept.' })
  @Matches(/^\d{11}$/, { message: 'A BVN is 11 digits' })
  bvn: string;
}

export class SetKycTierDto {
  @ApiProperty({ enum: [0, 1, 2] })
  @IsIn([0, 1, 2])
  tier: 0 | 1 | 2;

  @ApiProperty({ example: 'CAC certificate RC1234567 checked', description: 'Why: kept in the audit trail' })
  @IsString()
  @Length(5, 500)
  reason: string;
}

export class RequestKycChangeDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  vendorId: string;

  @ApiProperty({ enum: [0, 1, 2] })
  @IsIn([0, 1, 2])
  tier: 0 | 1 | 2;

  @ApiProperty({ example: 'CAC certificate RC1234567 checked against the registry', description: 'Why: kept with the request and the audit trail' })
  @IsString()
  @Length(5, 500)
  memo: string;
}

export class SetKycLimitDto {
  @ApiProperty({ enum: [1, 2] })
  @IsIn([1, 2])
  tier: 1 | 2;

  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty({ ...AMOUNT_DOC, description: 'Most in one withdrawal (minor units)' })
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  perWithdrawal: string;

  @ApiProperty({ ...AMOUNT_DOC, description: 'Most in any 24 hours' })
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  daily: string;

  @ApiProperty({ ...AMOUNT_DOC, description: 'Most in any 30 days' })
  @Matches(MINOR_AMOUNT_PATTERN, amountMessage)
  monthly: string;
}

export class SetPayoutScheduleDto {
  @ApiProperty(CURRENCY_DOC)
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  @ApiProperty({ enum: ['daily', 'weekly'], description: 'Payouts go at 09:00 Lagos time' })
  @IsIn(['daily', 'weekly'])
  frequency: 'daily' | 'weekly';

  @ApiPropertyOptional({ enum: [1, 2, 3, 4, 5, 6, 7], description: 'For weekly: ISO weekday, 1 = Monday' })
  @IsOptional()
  @IsIn([1, 2, 3, 4, 5, 6, 7])
  weekday?: number;

  @ApiProperty({ ...AMOUNT_DOC, example: '500000', description: 'Don’t pay out less than this (minor units)' })
  @Matches(MINOR_AMOUNT_PATTERN, { message: 'minAmount must be a positive integer string in minor units' })
  minAmount: string;
}

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** The vendor's account of the sale, sent to the buyer's bank if staff contest. */
export class DisputeEvidenceDto {
  @ApiProperty({ example: 'Chiamaka Obi', description: 'The buyer, as they gave their name' })
  @IsString()
  @Length(2, 200)
  customerName: string;

  @ApiProperty({ example: 'buyer@example.com' })
  @IsEmail()
  customerEmail: string;

  @ApiPropertyOptional({ example: '08031234567' })
  @IsOptional()
  @Matches(/^\+?[0-9 ]{7,20}$/, { message: 'customerPhone must be a phone number' })
  customerPhone?: string;

  @ApiProperty({ example: 'Two pairs of Ankara trousers, delivered by GIG Logistics (waybill GIG-48213), signed for by the buyer.' })
  @IsString()
  @Length(20, 2000)
  serviceDetails: string;

  @ApiPropertyOptional({ example: '12 Admiralty Way, Lekki, Lagos' })
  @IsOptional()
  @IsString()
  @Length(5, 500)
  deliveryAddress?: string;

  @ApiPropertyOptional({ example: '2026-11-28', description: 'YYYY-MM-DD' })
  @IsOptional()
  @Matches(DAY, { message: 'deliveryDate must be YYYY-MM-DD' })
  deliveryDate?: string;
}

export class RespondToDisputeDto {
  @ApiProperty({ enum: ['accept', 'contest'], description: 'accept: the buyer is refunded. contest: send the vendor’s evidence to the bank.' })
  @IsIn(['accept', 'contest'])
  decision: 'accept' | 'contest';

  @ApiProperty({ example: 'Goods delivered and signed for; see the waybill.' })
  @IsString()
  @Length(5, 500)
  message: string;
}

export class SyncSettlementsDto {
  @ApiPropertyOptional({ example: '2026-12-01', description: 'First day, YYYY-MM-DD (default: two weeks ago)' })
  @IsOptional()
  @Matches(DAY, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-15', description: 'Last day, YYYY-MM-DD (default: today, Lagos)' })
  @IsOptional()
  @Matches(DAY, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}
