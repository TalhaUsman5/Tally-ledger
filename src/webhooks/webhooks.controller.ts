import { Controller, Headers, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { type AppRequest, Public } from '../common/http.js';
import { WebhooksService } from './webhooks.service.js';

@ApiExcludeController()
@Controller('webhooks')
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  /** Authenticated by HMAC signature over the raw body, not by API key. */
  @Public()
  @Post('paystack')
  @HttpCode(200)
  async paystack(@Req() req: AppRequest, @Headers('x-paystack-signature') signature?: string) {
    const { duplicate } = await this.webhooks.ingest(req.rawBody, signature);
    return { received: true, duplicate };
  }
}
