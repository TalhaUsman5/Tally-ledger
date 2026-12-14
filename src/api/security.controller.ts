import { Body, Controller, Delete, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { StepUpService } from '../auth/step-up.service.js';
import { Access, CurrentUser, RequireStepUp, StepUpGrant, type UserPrincipal } from '../common/http.js';
import { ConfirmAuthenticatorDto, StepUpDto } from './dto.js';
import { AuthenticatorSetupResponse, RecoveryCodesResponse, SecurityStateResponse, StepUpResponse } from './responses.js';

/**
 * A signed-in person's second factor: an authenticator app (TOTP) and recovery
 * codes, and the step-up tokens that changes to where money goes ask for.
 */
@ApiTags('security')
@ApiBearerAuth()
@Access('vendor', 'ops', 'admin')
@Controller('v1/security')
export class SecurityController {
  constructor(@Inject(StepUpService) private readonly stepUp: StepUpService) {}

  @Get()
  @ApiOperation({ summary: 'Is an authenticator app set up, and how many recovery codes are left' })
  @ApiOkResponse({ type: SecurityStateResponse })
  state(@CurrentUser() me: UserPrincipal): Promise<SecurityStateResponse> {
    return this.stepUp.state(me.userId);
  }

  @Post('authenticator')
  @ApiOperation({
    summary: 'Start setting up an authenticator app',
    description:
      'Returns the secret as a QR-code URI and as text. Needs a sign-in from the last 10 minutes (403 recent_sign_in_required), ' +
      'so a session copied from someone else can’t add its own phone. Nothing is protected by it until it is confirmed.',
  })
  @ApiCreatedResponse({ type: AuthenticatorSetupResponse })
  begin(@CurrentUser() me: UserPrincipal): Promise<AuthenticatorSetupResponse> {
    return this.stepUp.beginEnrolment(me);
  }

  @Post('authenticator/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Finish set-up with a code from the app. Returns 10 recovery codes, shown only this once.' })
  @ApiBody({ type: ConfirmAuthenticatorDto })
  @ApiOkResponse({ type: RecoveryCodesResponse })
  confirm(@CurrentUser() me: UserPrincipal, @Body() body: ConfirmAuthenticatorDto): Promise<RecoveryCodesResponse> {
    return this.stepUp.confirmEnrolment(me, body.code);
  }

  @Delete('authenticator')
  @RequireStepUp('manage_security')
  @ApiOperation({ summary: 'Remove the authenticator app and its recovery codes (needs a code from it, purpose manage_security)' })
  @ApiOkResponse({ type: SecurityStateResponse })
  remove(@CurrentUser() me: UserPrincipal, @StepUpGrant() grant: string | null): Promise<SecurityStateResponse> {
    return this.stepUp.removeAuthenticator(me, grant!);
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @RequireStepUp('manage_security')
  @ApiOperation({ summary: 'Replace the recovery codes with 10 new ones (needs a code, purpose manage_security)' })
  @ApiOkResponse({ type: RecoveryCodesResponse })
  replaceRecoveryCodes(@CurrentUser() me: UserPrincipal, @StepUpGrant() grant: string | null): Promise<RecoveryCodesResponse> {
    return this.stepUp.replaceRecoveryCodes(me, grant!);
  }

  @Post('step-up')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Prove it’s you again: exchange a fresh code for a 5-minute, single-use token for one purpose',
    description:
      'A 6-digit code from the app (each works once) or a recovery code. Five wrong codes per 15 minutes. ' +
      '403 step_up_enrolment_required if no authenticator app is set up; 422 invalid_code.',
  })
  @ApiBody({ type: StepUpDto })
  @ApiOkResponse({ type: StepUpResponse })
  verify(@CurrentUser() me: UserPrincipal, @Body() body: StepUpDto): Promise<StepUpResponse> {
    return this.stepUp.verify(me, body.purpose, body.code);
  }
}
