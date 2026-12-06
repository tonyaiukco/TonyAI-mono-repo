import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { CursorPage, MembershipRowDTO, ListedUserDTO, UserSummaryDTO } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CanonicalIdPipe } from './canonical-id.pipe';
import { CentralReporterGrantDto, InviteUserDto, ListUsersQueryDto, ReplaceUserAccessDto, RestoreAccessDto, UpdateUserRoleDto } from './dto/users.dto';
import { UserLifecycleService } from './user-lifecycle.service';
import { UsersQueryService } from './users-query.service';

/**
 * User and access management (LP4-01; INC-2.6 §6) — the caller's own
 * organisation: a masterkey administers super_admins and auditors, a
 * super_admin the standard users of its companies (`AccessAdminService`);
 * a standard user and an auditor are refused (403), and an id of another
 * tenant answers 404, exactly as one that does not exist.
 */
@Controller('users')
export class UsersController {
  constructor(
    private readonly lifecycle: UserLifecycleService,
    private readonly query: UsersQueryService,
  ) {}

  /** Members, newest first (`CursorPage`). */
  @Get()
  list(@CurrentUser() user: RequestUser, @Query() params: ListUsersQueryDto): Promise<CursorPage<ListedUserDTO>> {
    return this.query.list(user, params);
  }

  /** Invites an account — 201 with the member, whose invitation shows whether the email went out. */
  @Post('invitations')
  invite(@CurrentUser() user: RequestUser, @Body() dto: InviteUserDto): Promise<UserSummaryDTO> {
    return this.lifecycle.invite(user, {
      email: dto.email,
      fullName: dto.fullName,
      role: dto.role,
      language: dto.language,
      access: dto.access ?? [],
      replaceRole: dto.replaceRole === true,
    });
  }

  /**
   * PR2 (item 22): the membership rows the caller administers — state,
   * pending invitation, kept withdrawals and their restore plans. Paged by
   * person like `GET /users`.
   */
  @Get('memberships')
  memberships(@CurrentUser() user: RequestUser, @Query() query: ListUsersQueryDto): Promise<CursorPage<MembershipRowDTO>> {
    return this.query.memberships(user, query);
  }

  /**
   * PR2 (item 22): gives back one kept withdrawal; answers the person's rows.
   * 404 outside the caller's scope (for a super_admin: any row not stored as
   * a standard user's company row), 409 `access_restore_incomplete` /
   * `access_restore_superseded` / `membership_exists` / `access_role_mismatch`.
   */
  @Post(':id/access/restore')
  @HttpCode(200)
  async restore(
    @CurrentUser() user: RequestUser,
    @Param('id', CanonicalIdPipe) id: string,
    @Body() dto: RestoreAccessDto,
  ): Promise<MembershipRowDTO[]> {
    return this.lifecycle.restoreAccess(user, id, dto);
  }

  /**
   * Re-sends an invitation not yet accepted: a new seven-day generation (PR2),
   * the open one superseded — its link stops working.
   */
  @Post(':id/invitation/resend')
  @HttpCode(200)
  resend(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string): Promise<UserSummaryDTO> {
    return this.lifecycle.resendInvitation(user, id);
  }

  /** PR2: cancels the open invitation; 409 `invitation_closed` when none is open. */
  @Post(':id/invitation/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string): Promise<UserSummaryDTO> {
    return this.lifecycle.cancelInvitation(user, id);
  }

  @Patch(':id/role')
  setRole(
    @CurrentUser() user: RequestUser,
    @Param('id', CanonicalIdPipe) id: string,
    @Body() dto: UpdateUserRoleDto,
  ): Promise<UserSummaryDTO> {
    return this.lifecycle.setRole(user, id, dto.role);
  }

  /**
   * The complete access of a super_admin or standard_user, within the actor's
   * scope. With `expectedAccess`, 409 `access_changed` when the person's rows
   * changed since the editor read them (nothing written).
   */
  @Put(':id/access')
  replaceAccess(
    @CurrentUser() user: RequestUser,
    @Param('id', CanonicalIdPipe) id: string,
    @Body() dto: ReplaceUserAccessDto,
  ): Promise<UserSummaryDTO> {
    return this.lifecycle.replaceAccess(user, id, dto.access, dto.expectedAccess);
  }

  /**
   * A standard user's central reporter grant, the whole of it — a masterkey's
   * power (`central_reporter.grant`; inc26-central-reporter-onboarding D6).
   * Answers the user's row, as the other access routes do.
   */
  @Put(':id/central-reporter-grant')
  setCentralReporterGrant(
    @CurrentUser() user: RequestUser,
    @Param('id', CanonicalIdPipe) id: string,
    @Body() dto: CentralReporterGrantDto,
  ): Promise<UserSummaryDTO> {
    return this.lifecycle.setCentralReporterGrant(user, id, dto);
  }

  @Post(':id/disable')
  @HttpCode(200)
  disable(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string): Promise<UserSummaryDTO> {
    return this.lifecycle.disable(user, id);
  }

  @Post(':id/enable')
  @HttpCode(200)
  enable(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string): Promise<UserSummaryDTO> {
    return this.lifecycle.enable(user, id);
  }
}
