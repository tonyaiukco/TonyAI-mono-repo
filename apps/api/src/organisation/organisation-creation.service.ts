import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import { randomUUID } from 'node:crypto';
import {
  isLocale,
  GEOGRAPHY_CODES,
  SUBSIDIARY_TEXT_MAX_LENGTH,
  type CreateOrganisationRequest,
  type CreateOrganisationResponse,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { normaliseEmail } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { triggerRaise } from '../common/trigger-raise';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { requireStaff, lockCustomerRecipient } from './staff-authority';
import { InvitationDeliveryService } from '../users/invitation-delivery.service';
import { markNextMembershipPending, openGeneration } from '../users/invitation-issuances';
import { createDefaultSubsidiary } from '../subsidiaries/default-subsidiary';

/** A new organisation's reporting currency, from its country (the operator's and registration's defaults). */
const CURRENCY_BY_COUNTRY: Readonly<Record<string, string>> = { TR: 'TRY', GB: 'GBP' };

/** What a creation's audit rows name as their origin. */
const SOURCE = 'organisation.create';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class OrganisationCreationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly delivery: InvitationDeliveryService,
  ) {}

  async create(actor: RequestUser, input: CreateOrganisationRequest): Promise<CreateOrganisationResponse> {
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
    const customer = input.firstCustomer;
    if (!customer?.fullName?.trim() || !isLocale(customer.language)) throw new BadRequestException('The first customer and invitation language are required.');
    const email = normaliseEmail(customer.email);
    const fullName = customer.fullName.trim();
    const create = () => this.prisma.$transaction(async tx => {
      await requireStaff(tx, actor.id);
      // Serialize retries before distinguishing a retired id from a live one.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organisationId}, 7))`;
      const previous = await tx.platformOrganisationEvent.findFirst({
        where: { organisationId, action: 'create' }, select: { actorId: true },
      });
      const original = previous ?? await tx.auditLog.findFirst({
        where: { organisationId, action: 'create', entity: 'organisation', entityId: organisationId,
          diff: { path: ['source'], equals: SOURCE } }, select: { userId: true },
      }).then(row => row && ({ actorId: row.userId }));
      const existing = await tx.organisation.findUnique({ where: { id: organisationId }, select: { id: true } });
      if (original || existing) {
        if (original?.actorId !== actor.id) throw new ResourceNotFoundError('organisation_not_found');
        if (!existing) throw new ConflictException(errorBody('organisation_id_retired', 'This organisation was deleted. Start a new creation request.'));
        // A root can be removed or replaced. Only its original creation row
        // identifies the second ID in the response to this request.
        const root = await tx.auditLog.findFirst({
          where: { organisationId, action: 'create', entity: 'subsidiary', diff: { path: ['source'], equals: SOURCE } },
          select: { entityId: true }, orderBy: { createdAt: 'asc' },
        });
        if (!root?.entityId) throw new ResourceNotFoundError('organisation_not_found');
        return { rootSubsidiaryId: root.entityId, generationId: null };
      }
      // Concurrent bootstrap requests for one new address must share one identity.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${email}, 8))`;
      const existingProfile = await lockCustomerRecipient(tx, email, actor.id);
      try {
        await tx.organisation.create({ data: { id: organisationId, legalName, tradingName, country, geographyCode, reportingCurrency } });
      } catch (err) {
        if (triggerRaise(err, ['TA035'])) throw new ResourceNotFoundError('organisation_not_found');
        throw err;
      }
      const root = await createDefaultSubsidiary(tx, this.audit, {
        organisationId, legalName, tradingName, geographyCode, personnelId: actor.id, source: { source: SOURCE },
      });
      const profileId = existingProfile ?? randomUUID();
      if (existingProfile) {
        await tx.organisationMembership.create({ data: { organisationId, profileId, role: 'masterkey' } });
      } else {
        await markNextMembershipPending(tx);
        await tx.profile.create({ data: { id: profileId, email, fullName, organisationId, role: 'masterkey', language: customer.language } });
      }
      const generation = await openGeneration(tx, {
        organisationId, profileId, recipientEmail: email, issuedBy: actor.id, audience: existingProfile ? 'existing_identity' : 'new_account',
        origin: 'invitation', isBootstrap: true, language: customer.language, invitedName: fullName,
      });
      await this.audit.recordPersonnel(actor.id, organisationId, {
        action: 'create', entity: 'organisation', entityId: organisationId, diff: { source: SOURCE, country, geographyCode, reportingCurrency },
      }, tx);
      await this.audit.recordPersonnel(actor.id, organisationId, {
        action: 'invite', entity: 'invitation', entityId: profileId, diff: { role: 'masterkey', language: customer.language, generationId: generation.id },
      }, tx);
      await tx.platformOrganisationEvent.create({ data: { actorId: actor.id, organisationId, organisationName: legalName, action: 'create' } });
      return { rootSubsidiaryId: root.id, generationId: generation.id };
    });
    const result = await create().catch(err => {
      const target = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? err.meta?.target : null;
      if (Array.isArray(target) && target.includes('email')) return create();
      throw err;
    });
    if (result.generationId) await this.delivery.deliver(this.prisma, result.generationId);
    return { organisationId, rootSubsidiaryId: result.rootSubsidiaryId };
  }
}
