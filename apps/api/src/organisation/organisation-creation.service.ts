import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import {
  can,
  GEOGRAPHY_CODES,
  SUBSIDIARY_TEXT_MAX_LENGTH,
  type CreateOrganisationRequest,
  type CreateOrganisationResponse,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { triggerRaise } from '../common/trigger-raise';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { createDefaultSubsidiary } from '../subsidiaries/default-subsidiary';

/** A new organisation's reporting currency, from its country (the operator's and registration's defaults). */
const CURRENCY_BY_COUNTRY: Readonly<Record<string, string>> = { TR: 'TRY', GB: 'GBP' };

/** What a creation's audit rows name as their origin. */
const SOURCE = 'organisation.create';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * phase3-round2-access-tree-and-upload (item 23, task 3.2): a masterkey opens
 * an INDEPENDENT organisation — its own record-holding root company and the
 * creator's accepted masterkey membership — in one transaction. Nothing of
 * the selected organisation changes: its tree, people and data stay as they
 * are, and the new organisation sees none of them. The caller then selects
 * it (`X-TonyAI-Organisation`) and its setup wizard starts at step one
 * (`onboardingCompletedAt` is null). A retry with the same `requestId`
 * answers the same organisation; public registration is untouched.
 *
 * The audit rows are the new organisation's: who created it, its country,
 * geography and currency — never its name (D20).
 */
@Injectable()
export class OrganisationCreationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async create(actor: RequestUser, input: CreateOrganisationRequest): Promise<CreateOrganisationResponse> {
    if (!actor.organisationId || !can(actor.role, 'organisation.create')) {
      throw new ForbiddenException('Only a masterkey opens a new organisation.');
    }
    const selected = actor.organisationId;
    const legalName = input.legalName?.trim() ?? '';
    const tradingName = input.tradingName?.trim() || null;
    const country = input.country?.trim().toUpperCase() ?? '';
    const geographyCode = input.geographyCode?.trim().toUpperCase() ?? '';
    if (legalName.length < 2 || legalName.length > SUBSIDIARY_TEXT_MAX_LENGTH) throw new BadRequestException('A legal name of 2 to 200 characters is required.');
    if (tradingName && tradingName.length > SUBSIDIARY_TEXT_MAX_LENGTH) throw new BadRequestException('The trading name is too long.');
    if (!/^[A-Z]{2}$/.test(country)) throw new BadRequestException('The country is a two-letter ISO 3166 code.');
    if (!(GEOGRAPHY_CODES as readonly string[]).includes(geographyCode)) throw new BadRequestException('Unknown geography.');
    if (input.requestId !== undefined && !UUID_SHAPE.test(input.requestId)) throw new BadRequestException('The request id is a UUID.');
    const organisationId = (input.requestId ?? randomUUID()).toLowerCase();
    const reportingCurrency = CURRENCY_BY_COUNTRY[country] ?? 'EUR';
    try {
      return await this.prisma.$transaction(async (tx) => {
        // The creator acts as a masterkey of the selected organisation now.
        const admin = await lockAndReadActor(tx, actor, selected, 'organisation.create');
        const again = await this.existing(tx, organisationId, actor.id);
        if (again) return again;
        await tx.organisation.create({
          data: { id: organisationId, legalName, tradingName, country, geographyCode, reportingCurrency },
          select: { id: true },
        });
        await tx.organisationMembership.create({
          data: { profileId: actor.id, organisationId, role: 'masterkey', acceptedAt: new Date(), acceptance: 'direct' },
        });
        const inNew = { ...admin, organisationId, role: 'masterkey' as const };
        await this.audit.record(
          inNew,
          { action: 'create', entity: 'organisation', entityId: organisationId, diff: { source: SOURCE, country, geographyCode, reportingCurrency } },
          tx,
        );
        const root = await createDefaultSubsidiary(tx, this.audit, {
          organisationId,
          legalName,
          tradingName,
          geographyCode,
          source: { source: SOURCE },
        });
        return { organisationId, rootSubsidiaryId: root.id };
      });
    } catch (err) {
      if (triggerRaise(err, ['TA035'])) {
        const creation = await this.prisma.auditLog.findFirst({
          where: { organisationId, userId: actor.id, action: 'create', entity: 'organisation', entityId: organisationId },
          select: { id: true },
        });
        if (!creation) throw new ResourceNotFoundError('organisation_not_found');
        throw new ConflictException(errorBody('organisation_id_retired', 'This organisation was deleted. Start a new creation request.'));
      }
      // The same request committed by an overlapping retry: answer it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const again = await this.existing(this.prisma, organisationId, actor.id);
        if (again) return again;
        throw new ResourceNotFoundError('organisation_not_found');
      }
      throw err;
    }
  }

  /** An organisation of that id the actor already created (its masterkey), with its root; else null — another's is 404. */
  private async existing(db: Pick<Prisma.TransactionClient, 'organisation'>, id: string, actorId: string): Promise<CreateOrganisationResponse | null> {
    const found = await db.organisation.findUnique({
      where: { id },
      select: {
        memberships: { where: { profileId: actorId, role: 'masterkey', removedAt: null }, select: { profileId: true } },
        subsidiaries: { where: { parentId: null, nodeType: 'holding' }, select: { id: true }, take: 1 },
      },
    });
    if (!found) return null;
    if (found.memberships.length === 0 || found.subsidiaries.length === 0) throw new ResourceNotFoundError('organisation_not_found');
    return { organisationId: id, rootSubsidiaryId: found.subsidiaries[0]!.id };
  }
}
