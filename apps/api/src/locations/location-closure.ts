import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, HttpCode, Param, Post } from '@nestjs/common';
import { Validate, ValidatorConstraint, type ValidationArguments, type ValidatorConstraintInterface } from 'class-validator';
import type { Location } from '@tonyai/db';
import { can, holdsRecords, isOperatingMonth, REPORTING_YEAR_MAX, type LocationClosure, type LocationClosureResult } from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { codedConstraint } from '../common/coded-validation.pipe';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { ReportingYearClosedError } from '../inventory-boundary/errors';
import { lockReportingYear } from '../inventory-boundary/year-closure';
import { PrismaService } from '../prisma/prisma.service';

const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit' });
export const istanbulMonth = (instant: Date) => calendar.format(instant);
const storedMonth = (date: Date | null) => date?.toISOString().slice(0, 7) ?? null;
export const invalidMonth = () => new BadRequestException(errorBody('location_operating_month_invalid', 'Invalid operating month.'));
export const closureConflict = () => new ConflictException(errorBody('location_closure_conflict', 'Location closure state changed.'));

@ValidatorConstraint({ name: 'operatingMonth', async: false })
class OperatingMonth implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments) {
    const body = args.object;
    if (args.property === 'expectedLastOperatingMonth') {
      if (!('expectedLastOperatingMonth' in body) || value === undefined) return false;
      if (value === null) return true;
    }
    return isOperatingMonth(value);
  }
  defaultMessage() { return 'Supply a valid operating month.'; }
}
const month = () => Validate(OperatingMonth, codedConstraint('location_operating_month_invalid'));
class CloseBody { @month() declare lastOperatingMonth: string }
class ReopenBody { @month() declare expectedLastOperatingMonth: string | null }

type Site = Pick<Location, 'retiredAt' | 'retiredBy' | 'lastOperatingMonth'>;
export function closureOf(site: Site, allowed: boolean): LocationClosure {
  if (!site.retiredAt) return { state: 'open', retiredAt: null, retiredBy: null, lastOperatingMonth: null, actions: allowed ? ['close'] : [] };
  const history = { retiredAt: site.retiredAt.toISOString(), retiredBy: site.retiredBy };
  const lastOperatingMonth = storedMonth(site.lastOperatingMonth);
  return lastOperatingMonth
    ? { ...history, state: 'closed', lastOperatingMonth, actions: allowed ? ['reopen'] : [] }
    : { ...history, state: 'confirmation_required', lastOperatingMonth: null, actions: allowed ? ['confirm', 'reopen'] : [] };
}

@Controller('locations')
export class LocationClosureController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Post(':id/close') @HttpCode(200)
  close(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: CloseBody) {
    return this.change(user, id, 'close', body.lastOperatingMonth);
  }

  @Post(':id/confirm-closure') @HttpCode(200)
  confirm(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: CloseBody) {
    return this.change(user, id, 'confirm', body.lastOperatingMonth);
  }

  @Post(':id/reopen') @HttpCode(200)
  reopen(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: ReopenBody) {
    return this.change(user, id, 'reopen', body.expectedLastOperatingMonth);
  }

  private async change(user: RequestUser, id: string, action: 'close' | 'confirm' | 'reopen',
    value: string | null): Promise<LocationClosureResult> {
    const organisationId = user.organisationId;
    if (!organisationId || !can(user.role, 'tree.restructure')) throw new ForbiddenException();
    return this.prisma.$transaction(async tx => {
      const actor = await lockAndReadActor(tx, user, organisationId, 'tree.restructure');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId}))`;
      const where = { id, subsidiaryId: { in: user.accessibleSubsidiaryIds }, subsidiary: { organisationId } };
      const observed = await tx.location.findFirst({ where, select: { subsidiaryId: true } });
      if (!observed) throw new ResourceNotFoundError('location_not_found');
      const { subsidiaryId } = observed;
      const year = value ? Number(value.slice(0, 4)) : null;
      // A cutoff can remove expectations in every later year. Lock in ascending order before site rows.
      if (year) {
        await lockReportingYear(tx, organisationId, year, REPORTING_YEAR_MAX);
      }
      await tx.$queryRaw`SELECT id FROM subsidiaries WHERE id = ${subsidiaryId}::uuid AND organisation_id = ${organisationId}::uuid FOR SHARE`;
      // A direct entry can already hold a shared site lock while waiting on the year.
      // Never wait on that site with the exclusive year lock held.
      const held = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM locations WHERE id = ${id}::uuid AND subsidiary_id = ${subsidiaryId}::uuid FOR UPDATE SKIP LOCKED`;
      if (!held.length) throw closureConflict();
      const site = await tx.location.findFirst({ where: { ...where, subsidiaryId }, include: { subsidiary: true } });
      if (!site) throw new ResourceNotFoundError('location_not_found');
      const parent = site.subsidiary;
      if (parent.retiredAt || parent.reportingStatus !== 'active' || !holdsRecords(parent)) throw closureConflict();
      const before = closureOf(site, false);
      if (action === 'close' ? before.state !== 'open' : action === 'confirm' ? before.state !== 'confirmation_required'
        : before.state === 'open' || before.lastOperatingMonth !== value) throw closureConflict();
      const now = new Date();
      if (value && action !== 'reopen' && (value < istanbulMonth(site.createdAt) || value > istanbulMonth(now)
        || (site.retiredAt && value > istanbulMonth(site.retiredAt)))) throw invalidMonth();
      if (year) {
        const closed = await tx.reportingYearClosure.findMany({
          where: { organisationId, reopenedAt: null, reportingYear: { gte: year }, OR: [{ subsidiaryId: null }, { subsidiaryId }] },
          select: { reportingYear: true },
        });
        const years = closed.map(c => c.reportingYear);
        if (years.includes(year) || (years.length && await tx.boundaryDeclarationEntity.findFirst({
          where: { organisationId, subsidiaryId, locationId: id, declaration: { reportingYear: { in: years } } },
        }))) throw new ReportingYearClosedError();
      }
      const data = action === 'reopen' ? { retiredAt: null, retiredBy: null, lastOperatingMonth: null }
        : { lastOperatingMonth: new Date(value + '-01T00:00:00Z'), ...(action === 'close' ? { retiredAt: now, retiredBy: actor.id } : {}) };
      const updated = await tx.location.update({ where: { id }, data });
      await this.audit.record(actor, { action: action === 'close' ? 'retire' : 'update', entity: 'location', entityId: id,
        diff: { transition: action, before, after: closureOf(updated, false) } }, tx);
      return { locationId: id, closure: closureOf(updated, true) };
    });
  }
}
