import { applyDecorators, createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import type { Request } from 'express';

export interface Tenant {
  id: string;
  name: string;
  commissionBps: number;
  payoutHoldSeconds: number;
}

export type Role = 'vendor' | 'ops' | 'admin';

/** Who is calling: a marketplace backend (API key) or a signed-in person (JWT). */
export type Principal =
  | { kind: 'service'; tenant: Tenant }
  | { kind: 'user'; tenant: Tenant; userId: string; role: Role; vendorId: string | null };

export type AppRequest = Request & { tenant?: Tenant; principal?: Principal; idempotencyKey?: string; rawBody?: Buffer };

export const IS_PUBLIC = 'ledger:isPublic';
export const ACCESS = 'ledger:access';
export const IDEMPOTENT = 'ledger:idempotent';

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

export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const key = ctx.switchToHttp().getRequest<AppRequest>().idempotencyKey;
  if (!key) throw new Error('IdempotencyKey used on a route without @Idempotent()');
  return key;
});
