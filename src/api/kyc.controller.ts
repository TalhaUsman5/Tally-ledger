import { Body, Controller, Get, Inject, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Access, CurrentTenant, type Tenant } from '../common/http.js';
import { parseMinor } from '../common/money.js';
import { KycService } from '../marketplace/kyc.service.js';
import { SetKycLimitDto } from './dto.js';
import { TenantLimitsResponse } from './responses.js';

/** The withdrawal limits for each verification level, per currency. */
@ApiTags('kyc')
@ApiBearerAuth()
@Controller('v1/kyc/limits')
export class KycLimitsController {
  constructor(@Inject(KycService) private readonly kyc: KycService) {}

  @Get()
  @Access('service', 'ops', 'admin')
  @ApiOperation({ summary: 'The limits in force: this marketplace’s own where set, the defaults otherwise' })
  @ApiOkResponse({ type: TenantLimitsResponse })
  async list(@CurrentTenant() tenant: Tenant): Promise<TenantLimitsResponse> {
    return { data: await this.kyc.tenantLimits(tenant.id) };
  }

  @Put()
  @ApiOperation({ summary: 'Set this marketplace’s limits for one level and currency (per withdrawal ≤ 24 hours ≤ 30 days). Audited.' })
  @ApiBody({ type: SetKycLimitDto })
  @ApiOkResponse({ type: TenantLimitsResponse })
  async set(@CurrentTenant() tenant: Tenant, @Body() body: SetKycLimitDto): Promise<TenantLimitsResponse> {
    const data = await this.kyc.setTenantLimit(
      tenant.id,
      { tier: body.tier, currency: body.currency, perWithdrawal: parseMinor(body.perWithdrawal), daily: parseMinor(body.daily), monthly: parseMinor(body.monthly) },
      'service',
    );
    return { data };
  }
}
