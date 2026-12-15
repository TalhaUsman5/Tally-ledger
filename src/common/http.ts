import { applyDecorators, createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import type { Request } from 'express';

export interface Tenant {
  id: string;
  name: string;
  commissionBps: number;
  /** VAT on the commission, charged on top (basis points; 750 = 7.5%). */
  vatBps: number;
  payoutHoldSeconds: number;
}

export type Role = 'vendor' | 'ops' | 'admin';

/** Who is calling: a marketplace backend (API key) or a signed-in person (JWT). */
export type Principal =
  | { kind: 'service'; tenant: Tenant }
  | {
      kind: 'user';
      tenant: Tenant;
      userId: string;
      role: Role;
      vendorId: string | null;
      /** When this sign-in was proved with a password or Google (kept across refreshes). */
      authTime: Date | null;
    };

/** Actions that need a fresh one-time code as well as a session (step-up). */
export type StepUpPurpose = 'payout_account' | 'manage_security' | 'auto_payout';
export const STEP_UP_PURPOSES: readonly StepUpPurpose[] = ['payout_account', 'manage_security', 'auto_payout'];
export const STEP_UP_HEADER = 'X-Step-Up-Token';

export type AppRequest = Request & {
  tenant?: Tenant;
  principal?: Principal;
  idempotencyKey?: string;
  rawBody?: Buffer;
  /** The step-up grant checked by the guard, to be spent with the change it allows. */
  stepUpGrantId?: string;
};

export const IS_PUBLIC = 'ledger:isPublic';
export const ACCESS = 'ledger:access';
export const IDEMPOTENT = 'ledger:idempotent';
export const STEP_UP = 'ledger:stepUp';

/** Skips authentication (webhooks authenticate by signature instead). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Who may call a route: 'service' (tenant API key) and/or user roles.
 * Routes without it are service-only, so a vendor's JWT can never reach the
 * marketplace-wide endpoints by accident.
 */
export const Access = (...allowed: Array<'service' | Role>) => SetMetadata(ACCESS, allowed);

/** Requires an Idempotency-Key header and replays the stored response on retry. */
export const Idempotent = () =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      description: 'Unique per logical operation (a UUID). Retrying with the same key never repeats the effect.',
    }),
  );

/**
 * A signed-in person must also send a step-up token for this purpose (from
 * POST /v1/security/step-up). The guard checks it; the handler spends it, with
 * @StepUpGrant(), in the transaction that makes the change. Machine callers (a
 * tenant API key) aren't asked: there is no person to ask.
 */
export const RequireStepUp = (purpose: StepUpPurpose) =>
  applyDecorators(
    SetMetadata(STEP_UP, purpose),
    ApiHeader({
      name: STEP_UP_HEADER,
      required: false,
      description: `Required for signed-in people: a token from POST /v1/security/step-up with purpose "${purpose}". Single use, 5 minutes.`,
    }),
  );

/** The checked step-up grant's id, or null for a machine caller. */
export const StepUpGrant = createParamDecorator((_: unknown, ctx: ExecutionContext): string | null => {
  return ctx.switchToHttp().getRequest<AppRequest>().stepUpGrantId ?? null;
});

export const CurrentTenant = createParamDecorator((_: unknown, ctx: ExecutionContext): Tenant => {
  const tenant = ctx.switchToHttp().getRequest<AppRequest>().tenant;
  if (!tenant) throw new Error('CurrentTenant used on a public route');
  return tenant;
});

export type UserPrincipal = Extract<Principal, { kind: 'user' }>;

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): UserPrincipal => {
  const principal = ctx.switchToHttp().getRequest<AppRequest>().principal;
  if (principal?.kind !== 'user') throw new Error('CurrentUser used on a route that allows non-user callers');
  return principal;
});

/** Whoever is calling: the marketplace's API key or a signed-in person. */
export const CurrentPrincipal = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<AppRequest>().principal;
  if (!principal) throw new Error('CurrentPrincipal used on a public route');
  return principal;
});

export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const key = ctx.switchToHttp().getRequest<AppRequest>().idempotencyKey;
  if (!key) throw new Error('IdempotencyKey used on a route without @Idempotent()');
  return key;
});
