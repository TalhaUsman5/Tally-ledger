import { Body, Controller, Get, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RateLimiter } from '../auth/rate-limiter.js';
import { Access, type AppRequest } from '../common/http.js';
import { PayoutAccountsService } from '../marketplace/payout-accounts.service.js';
import { ResolveAccountDto } from './dto.js';
import { BankListResponse, ResolvedAccountResponse } from './responses.js';

/** Bank lookups take a name from an account number: limited, since they reveal who banks where. */
const RESOLVES_PER_HOUR = 20;

@ApiTags('banks')
@ApiBearerAuth()
@Access('service', 'vendor', 'ops', 'admin')
@Controller('v1/banks')
export class BanksController {
  constructor(
    @Inject(PayoutAccountsService) private readonly payoutAccounts: PayoutAccountsService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Banks a payout can go to (Nigerian banks, naira)' })
  @ApiOkResponse({ type: BankListResponse })
  async list(): Promise<BankListResponse> {
    return { data: await this.payoutAccounts.banks() };
  }

  @Post('resolve')
  @HttpCode(200)
  @ApiOperation({ summary: "Ask the bank who holds an account, to show before saving it. Rate limited to 20 an hour." })
  @ApiBody({ type: ResolveAccountDto })
  @ApiOkResponse({ type: ResolvedAccountResponse })
  async resolve(@Req() req: AppRequest, @Body() body: ResolveAccountDto): Promise<ResolvedAccountResponse> {
    const p = req.principal!;
    const who = p.kind === 'user' ? `user:${p.userId}` : `tenant:${p.tenant.id}`;
    await this.limiter.hit({ key: `bank-resolve:${who}`, max: RESOLVES_PER_HOUR, windowSeconds: 3600 });
    const { bank, accountName } = await this.payoutAccounts.lookup(body);
    return { bank, accountNumber: body.accountNumber, accountName };
  }
}
