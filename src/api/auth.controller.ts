import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthService } from '../auth/auth.service.js';
import { Access, type AppRequest, CurrentTenant, Public, type Tenant } from '../common/http.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreateUserDto, GoogleSignInDto, LoginDto, LogoutDto, RefreshDto } from './dto.js';
import { GoogleSignInResponse, TokenPairResponse } from './responses.js';
@ApiTags('auth')
@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign in with email and password; returns a 15-minute access token and a rotating refresh token' })
  @ApiBody({ type: LoginDto })
  @ApiOkResponse({ type: TokenPairResponse })
  login(@Body() body: LoginDto, @Req() req: AppRequest): Promise<TokenPairResponse> {
    return this.auth.login(body.email, body.password, { ip: req.ip ?? 'unknown', device: body.device });
  }

  @Public()
  @Post('google')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in with Google (OIDC authorization code + PKCE). Links an invited user by verified email, or opens a sandbox store where the marketplace allows it.',
  })
  @ApiBody({ type: GoogleSignInDto })
  @ApiOkResponse({ type: GoogleSignInResponse })
  google(@Body() body: GoogleSignInDto, @Req() req: AppRequest): Promise<GoogleSignInResponse> {
    const { device, ...exchange } = body;
    return this.auth.googleSignIn(exchange, { ip: req.ip ?? 'unknown', device });
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'Exchange a refresh token for a new pair. Each refresh token works once.' })
  @ApiBody({ type: RefreshDto })
  @ApiOkResponse({ type: TokenPairResponse })
  refresh(@Body() body: RefreshDto): Promise<TokenPairResponse> {
    return this.auth.refresh(body.refreshToken);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  @ApiOperation({ summary: 'End this sign-in and stop pushes to this device' })
  @ApiBody({ type: LogoutDto })
  async logout(@Body() body: LogoutDto) {
    await this.auth.logout(body.refreshToken);
    if (body.pushToken) await this.notifications.unregisterToken(body.pushToken);
  }
}

/** Marketplace backend (API key) provisions the people who sign in. */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('v1/users')
export class UsersController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post()
  @Access('service', 'admin')
  @ApiOperation({ summary: 'Create a user: a vendor’s login (role vendor) or staff (ops, admin)' })
  @ApiBody({ type: CreateUserDto })
  create(@CurrentTenant() tenant: Tenant, @Body() body: CreateUserDto) {
    return this.auth.createUser(tenant.id, body);
  }
}
