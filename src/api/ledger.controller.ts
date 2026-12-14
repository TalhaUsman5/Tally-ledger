import { Body, Controller, DefaultValuePipe, Get, Inject, Param, ParseIntPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { BalanceAsOfResponse, ReconReportResponse } from './responses.js';
import { Errors } from '../common/errors.js';
import { CurrentTenant, Idempotent, IdempotencyKey, type Tenant } from '../common/http.js';
import { AuditService } from '../audit/audit.service.js';
import { Database } from '../db/database.js';
import { BooksService } from '../ledger/books.service.js';
import { AccountsService } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { Account, Journal, Posting } from '../ledger/ledger.types.js';
import { ReconService } from '../recon/recon.service.js';
import { CreateAccountDto, PostJournalDto } from './dto.js';

const uuid = new ParseUUIDPipe();

const accountView = (a: Account, balance: bigint) => ({
  id: a.id,
  code: a.code,
  type: a.type,
  currency: a.currency,
  allowNegative: a.allowNegative,
  balanceMode: a.balanceMode,
  balance: balance.toString(),
});

const postingView = (p: Posting) => ({
  id: p.id.toString(),
  accountId: p.accountId,
  currency: p.currency,
  amount: p.amount.toString(),
  balanceAfter: p.balanceAfter?.toString() ?? null,
  accountVersion: p.accountVersion?.toString() ?? null,
});

const journalView = (j: Journal) => ({
  id: j.id,
  kind: j.kind,
  idempotencyKey: j.idempotencyKey,
  reversesId: j.reversesId,
  metadata: j.metadata,
  effectiveAt: j.effectiveAt.toISOString(),
  createdAt: j.createdAt.toISOString(),
  postings: j.postings.map(postingView),
});

@ApiTags('ledger')
@ApiBearerAuth()
@Controller('v1')
export class LedgerController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(ReconService) private readonly recon: ReconService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(BooksService) private readonly books: BooksService,
  ) {}

  @Post('accounts')
  @ApiOperation({ summary: 'Create (or fetch) an external account, for direct use of the ledger API' })
  @ApiBody({ type: CreateAccountDto })
  async createAccount(@CurrentTenant() tenant: Tenant, @Body() body: CreateAccountDto) {
    return this.db.tx(async (sql) => {
      const account = await this.accounts.ensure(
        sql,
        tenant.id,
        { code: body.code, type: body.type, allowNegative: body.allowNegative, balanceMode: 'eager' },
        body.currency,
      );
      return accountView(account, await this.accounts.balance(sql, account));
    }, { tenantId: tenant.id });
  }

  @Get('accounts/:accountId')
  async getAccount(@CurrentTenant() tenant: Tenant, @Param('accountId', uuid) accountId: string) {
    return this.db.tx(async (sql) => {
      const account = await this.accounts.get(sql, tenant.id, accountId);
      return accountView(account, await this.accounts.balance(sql, account));
    }, { tenantId: tenant.id });
  }

  @Get('accounts/:accountId/balance')
  @ApiOperation({ summary: "An account's balance at the end of a UTC day, from the nearest closing snapshot plus postings since" })
  @ApiQuery({ name: 'asOf', required: true, example: '2026-11-30' })
  @ApiOkResponse({ type: BalanceAsOfResponse })
  async balanceAsOf(
    @CurrentTenant() tenant: Tenant,
    @Param('accountId', uuid) accountId: string,
    @Query('asOf') asOf: string,
  ): Promise<BalanceAsOfResponse> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf ?? '') || Number.isNaN(Date.parse(`${asOf}T00:00:00Z`))) {
      throw Errors.validation('asOf must be a date, YYYY-MM-DD');
    }
    return this.db.tx(async (sql) => {
      const account = await this.accounts.get(sql, tenant.id, accountId);
      const { balance, fromSnapshot } = await this.books.balanceAsOf(sql, accountId, asOf);
      return { accountId, currency: account.currency, asOf, balance: balance.toString(), fromSnapshot };
    }, { tenantId: tenant.id });
  }

  @Get('accounts/:accountId/postings')
  @ApiOperation({ summary: 'Account statement, newest first (keyset pagination)' })
  @ApiQuery({ name: 'before', required: false, description: 'Posting id cursor from the previous page' })
  @ApiQuery({ name: 'limit', required: false })
  async statement(
    @CurrentTenant() tenant: Tenant,
    @Param('accountId', uuid) accountId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before') before?: string,
  ) {
    if (before !== undefined && !/^[1-9][0-9]*$/.test(before)) throw Errors.validation('before must be a posting id');
    const rows = await this.db.tx(async (sql) => {
      await this.accounts.get(sql, tenant.id, accountId);
      return this.ledger.listPostings(sql, accountId, {
        before: before ? BigInt(before) : undefined,
        limit: Math.min(Math.max(limit, 1), 200),
      });
    }, { tenantId: tenant.id });
    return {
      data: rows.map((p) => ({ ...postingView(p), journalId: p.journalId, kind: p.kind, createdAt: p.createdAt.toISOString() })),
      nextCursor: rows.length ? rows[rows.length - 1]!.id.toString() : null,
    };
  }

  @Post('journals')
  @Idempotent()
  @ApiOperation({ summary: 'Post a balanced journal between "ext:" accounts' })
  @ApiBody({ type: PostJournalDto })
  async postJournal(@CurrentTenant() tenant: Tenant, @Body() body: PostJournalDto, @IdempotencyKey() key: string) {
    const result = await this.db.tx(async (sql) => {
      for (const line of body.lines) {
        const account = await this.accounts.get(sql, tenant.id, line.accountId);
        // Marketplace accounts only move through their own flows.
        if (!account.code.startsWith('ext:')) throw Errors.validation(`Account ${account.id} is not an ext: account`);
      }
      const posted = await this.ledger.post(sql, {
        tenantId: tenant.id,
        idempotencyKey: `api:${key}`,
        kind: body.kind,
        metadata: body.metadata,
        lines: body.lines.map((l) => ({ accountId: l.accountId, amount: BigInt(l.amount) })),
      });
      if (!posted.replayed) {
        await this.audit.record(sql, {
          tenantId: tenant.id,
          actor: 'service',
          action: 'journal.posted',
          target: { type: 'journal', id: posted.journal.id },
          details: { kind: body.kind, lines: body.lines },
        });
      }
      return posted;
    }, { tenantId: tenant.id });
    return journalView(result.journal);
  }

  @Get('journals/:journalId')
  async getJournal(@CurrentTenant() tenant: Tenant, @Param('journalId', uuid) journalId: string) {
    return journalView(await this.db.tx((sql) => this.ledger.getJournal(sql, tenant.id, journalId), { tenantId: tenant.id }));
  }

  @Get('reconciliation')
  @ApiTags('reconciliation')
  @ApiOperation({ summary: 'Run the internal reconciliation checks for this tenant' })
  @ApiOkResponse({ type: ReconReportResponse })
  async reconcile(@CurrentTenant() tenant: Tenant): Promise<ReconReportResponse> {
    return this.recon.run(tenant.id);
  }
}
