import { Body, ConflictException, Controller, Get, Injectable, Put } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsDefined, IsIn, IsObject, Matches, ValidateIf, ValidateNested } from 'class-validator';
import { Prisma } from '@tonyai/db';
import { type SelectorPreferencesDTO, type SelectorTarget } from '@tonyai/shared-types';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { UUID_SHAPE } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { AUTHORITY_NODE_SELECT, offeredCompanies } from './company-authority';
import { AllowUnselected } from './public.decorator';
import { CurrentUser } from './current-user.decorator';
import type { RequestUser } from './auth.types';

class TargetDto {
  @IsIn(['organisation', 'company'])
  kind!: 'organisation' | 'company';

  @Matches(UUID_SHAPE)
  organisationId!: string;

  @ValidateIf((value: TargetDto) => value.kind === 'company' || value.subsidiaryId !== undefined)
  @Matches(UUID_SHAPE)
  subsidiaryId?: string;
}
class VisibilityDto {
  @IsObject()
  @IsDefined()
  @ValidateNested()
  @Type(() => TargetDto)
  target!: TargetDto;

  @IsBoolean()
  hidden!: boolean;
}

function selectable(userId: string): Prisma.OrganisationWhereInput {
  return { archivedAt: null, offboardedAt: null, memberships: { some: { profileId: userId, removedAt: null, acceptedAt: { not: null } } } };
}

/** The companies a person is offered in `organisationIds`, by the one rule `GET /me` lists its tiles with. */
async function offeredIn(tx: Prisma.TransactionClient, userId: string, organisationIds: string[]): Promise<Set<string>> {
  const memberships = await tx.organisationMembership.findMany({
    where: { profileId: userId, organisationId: { in: organisationIds }, acceptedAt: { not: null }, removedAt: null, organisation: { archivedAt: null, offboardedAt: null } },
    select: { organisationId: true, role: true },
  });
  const organisationId = { in: memberships.map(m => m.organisationId) };
  const nodes = await tx.subsidiary.findMany({ where: { organisationId }, select: { ...AUTHORITY_NODE_SELECT, organisationId: true } });
  const access = await tx.userSubsidiaryAccess.findMany({ where: { userId, organisationId }, select: { organisationId: true, subsidiaryId: true, kind: true, role: true } });
  return new Set(memberships.flatMap(m => offeredCompanies(
    nodes.filter(n => n.organisationId === m.organisationId), m.role, access.filter(a => a.organisationId === m.organisationId),
  ).map(offered => offered.node.id)));
}

@Injectable()
export class SelectorPreferencesService {
  constructor(private readonly db: PrismaService) {}

  async read(userId: string, tx: Prisma.TransactionClient = this.db): Promise<SelectorPreferencesDTO> {
    const organisations = await tx.hiddenOrganisation.findMany({
      where: { userId, organisation: selectable(userId) }, select: { organisationId: true }, orderBy: { organisationId: 'asc' },
    });
    // A row outlives the access: it is left out while the company is not offered.
    const stored = await tx.hiddenCompany.findMany({ where: { userId },
      select: { organisationId: true, subsidiaryId: true }, orderBy: { subsidiaryId: 'asc' } });
    const offered = stored.length ? await offeredIn(tx, userId, [...new Set(stored.map(row => row.organisationId))]) : new Set<string>();
    const companies = stored.filter(row => offered.has(row.subsidiaryId));
    return { hidden: [...organisations.map(row => ({ kind: 'organisation' as const, ...row })),
      ...companies.map(row => ({ kind: 'company' as const, ...row }))] };
  }

  async set(user: RequestUser, target: SelectorTarget, hidden: boolean) {
    return this.db.$transaction(async tx => {
      const organisationId = target.organisationId.toLowerCase();
      const userId = user.id;
      if (target.kind === 'organisation') {
        if (!await tx.organisation.findFirst({ where: { id: organisationId, ...selectable(userId) }, select: { id: true } })) throw new ResourceNotFoundError('organisation_not_found');
        if (hidden && user.organisationId === organisationId) throw new ConflictException(errorBody('current_organisation_hide_forbidden', 'The current organisation cannot be hidden.'));
        if (hidden) await tx.hiddenOrganisation.createMany({ data: [{ userId, organisationId }], skipDuplicates: true });
        else await tx.hiddenOrganisation.deleteMany({ where: { userId, organisationId } });
      } else {
        const subsidiaryId = target.subsidiaryId.toLowerCase();
        if (!(await offeredIn(tx, userId, [organisationId])).has(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
        if (hidden) await tx.hiddenCompany.createMany({ data: [{ userId, organisationId, subsidiaryId }], skipDuplicates: true });
        else await tx.hiddenCompany.deleteMany({ where: { userId, organisationId, subsidiaryId } });
      }
      return this.read(userId, tx);
    });
  }
}

@AllowUnselected()
@Controller('me/selector-preferences')
export class SelectorPreferencesController {
  constructor(private readonly service: SelectorPreferencesService) {}
  @Get()
  read(@CurrentUser() user: RequestUser) { return this.service.read(user.id); }

  @Put()
  set(@CurrentUser() user: RequestUser, @Body() dto: VisibilityDto) {
    const { organisationId, kind } = dto.target;
    return this.service.set(user, kind === 'company' ? { kind, organisationId, subsidiaryId: dto.target.subsidiaryId! } : { kind, organisationId }, dto.hidden);
  }
}
