import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { AcceptInvitationResponse, InvitationOpenDTO } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { NoticeBootstrap, AllowUnselected, Public } from '../auth/public.decorator';
import { RuntimeLimits } from '../common/runtime-limits';
import { AcceptInvitationDto, InvitationOpenDto } from './dto/users.dto';
import { InvitationAcceptanceService } from './invitation-acceptance.service';

/** The invitee's side of an invitation (LP4-01; PR2 items 19, 22). */
@Controller('invitations')
export class InvitationsController {
  constructor(
    private readonly acceptance: InvitationAcceptanceService,
    private readonly limits: RuntimeLimits,
  ) {}

  /**
   * PR2: what an application link opens — public, consuming nothing; 410
   * `invitation_no_longer_valid` for every closed or unknown link. Bounded
   * per client address like the other public auth endpoints.
   */
  @Public()
  @Post('open')
  @HttpCode(200)
  async open(@Req() req: Request, @Body() dto: InvitationOpenDto): Promise<InvitationOpenDTO> {
    await this.limits.quota(`invitation-open:ip:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`, this.limits.config.AUTH_EMAIL_PER_IP_PER_MINUTE);
    return this.acceptance.open(dto.token);
  }

  /**
   * Accepts the link's membership for the signed-in recipient (PR2), or —
   * without a token — the caller's legacy invitation, as `/auth/confirm` did.
   * No organisation needs to be selected: a pending membership is not active.
   */
  @NoticeBootstrap()
  @AllowUnselected()
  @Post('accept')
  @HttpCode(200)
  async accept(@CurrentUser() user: RequestUser, @Body() dto: AcceptInvitationDto): Promise<AcceptInvitationResponse> {
    return this.acceptance.accept(user, dto.token);
  }
}
