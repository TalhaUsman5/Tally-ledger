import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { type AppRequest, Public } from '../common/http.js';
import { WebhooksService } from './webhooks.service.js';

@ApiExcludeController()
@Controller('webhooks')
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  /**
   * POST /webhooks/<provider>, e.g. /webhooks/paystack. Authenticated by the
   * provider's signature over the raw body, not by API key.
   */
  @Public()
  @Post(':provider')
  @HttpCode(200)
  async receive(@Param('provider') provider: string, @Req() req: AppRequest) {
    const { duplicate } = await this.webhooks.ingest(provider, req.rawBody, req.headers);
    return { received: true, duplicate };
  }
}
