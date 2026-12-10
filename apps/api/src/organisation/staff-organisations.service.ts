import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import { type StaffOrganisationDTO } from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { triggerRaise } from '../common/trigger-raise';
import { InvitationClosedError } from '../auth/access-errors';
import { AuditService } from '../audit/audit.service';
import { invitationState } from '../users/users-query.service';
import { InvitationDeliveryService } from '../users/invitation-delivery.service';
import { organisationDeletionPreview, protectedDecision } from './organisation-deletion-preview';
import { reissue } from '../users/invitation-issuances';
import { lockCustomerRecipient, requireStaff } from './staff-authority';

function concurrentChange(error: unknown) {
  return triggerRaise(error, ['40001']) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034');
}

function retryConflict() {
  return new ConflictException(errorBody('record_changed', 'The organisation changed. Refresh and try again.'));
}

const listing = {
  id: true, legalName: true, archivedAt: true,
  memberships: {
    where: { invitationIssuances: { some: { isBootstrap: true } } },
    take: 1,
    include: { invitationIssuances: true },
  },
} satisfies Prisma.OrganisationSelect;

type StaffOrganisationRow = Prisma.OrganisationGetPayload<{ select: typeof listing }>;

function originalInvitation(row: StaffOrganisationRow) {
  const member = row.memberships[0];
  if (!member) return undefined;
  const generations = member.invitationIssuances;
  const original = generations.find(issue => issue.isBootstrap);
  if (!original) return undefined;
  const successors = new Map(generations.map(issue => [issue.supersedesId, issue]));
  let current = original;
  while (successors.has(current.id)) current = successors.get(current.id)!;
  return { member, issue: current };
}

function dto(row: StaffOrganisationRow): StaffOrganisationDTO {
  const original = originalInvitation(row);
  const invitation = invitationState(original && { ...original.member, acceptedAt: original.issue.usedAt, invitationIssuances: [original.issue] });
  if (invitation && original?.member.removedAt) invitation.status = 'revoked';
  return { id: row.id, legalName: row.legalName, archivedAt: row.archivedAt?.toISOString() ?? null,
    firstCustomerInvitation: invitation };
}

@Injectable()
export class StaffOrganisationsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly delivery: InvitationDeliveryService) {}

  async list(actor: string): Promise<StaffOrganisationDTO[]> {
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      return (await tx.organisation.findMany({ select: listing, orderBy: [{ legalName: 'asc' }, { id: 'asc' }] })).map(dto);
    });
  }

  async preview(actor: string, id: string) {
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      return organisationDeletionPreview(tx, id);
    }, { isolationLevel: 'RepeatableRead' });
  }

  async remove(actor: string, id: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.db.$transaction(async tx => {
          await requireStaff(tx, actor);
          if (await protectedDecision(tx, id)) {
            throw new ConflictException(errorBody('deletion_has_inventory', 'This organisation has retained review decisions.'));
          }
          await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${id}::uuid)`;
        }, { isolationLevel: 'ReadCommitted' });
        return { id, deleted: true as const };
      } catch (err) {
        const refusal = triggerRaise(err, ['P0001'])?.message;
        if (refusal === 'organisation_not_found') throw new ResourceNotFoundError('organisation_not_found');
        if (refusal === 'deletion_has_inventory') throw new ConflictException(errorBody('deletion_has_inventory', 'This organisation has protected inventory.'));
        if (!concurrentChange(err)) throw err;
        if (attempt >= 3) throw retryConflict();
      }
    }
  }

  async archive(actor: string, id: string, archived: boolean): Promise<StaffOrganisationDTO> {
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      try {
        await tx.$executeRaw`SELECT public.set_organisation_archive(${actor}::uuid, ${id}::uuid, ${archived})`;
      } catch (err) {
        if (triggerRaise(err, ['P0001'])?.message === 'organisation_not_found') throw new ResourceNotFoundError('organisation_not_found');
        if (concurrentChange(err)) throw retryConflict();
        throw err;
      }
      return dto(await tx.organisation.findUniqueOrThrow({ where: { id }, select: listing }));
    }).catch(error => {
      if (concurrentChange(error)) throw retryConflict();
      throw error;
    });
  }

  async resend(actor: string, id: string): Promise<StaffOrganisationDTO> {
    const generation = await this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      const org = await tx.organisation.findUnique({ where: { id }, select: listing });
      if (!org) throw new ResourceNotFoundError('organisation_not_found');
      if (org.archivedAt) throw new ConflictException(errorBody('organisation_archived', 'This organisation is archived.'));
      const original = originalInvitation(org);
      if (!original || !original.issue.openKey) throw new InvitationClosedError();
      const { member, issue: latest } = original;
      if (await lockCustomerRecipient(tx, latest.recipientEmail) !== member.profileId) throw new InvitationClosedError();
      const [standing] = await tx.$queryRaw<{ pending: boolean }[]>`
        SELECT role = 'masterkey' AND accepted_at IS NULL AND removed_at IS NULL AS pending FROM organisation_memberships
        WHERE profile_id = ${member.profileId}::uuid AND organisation_id = ${id}::uuid FOR UPDATE`;
      if (!standing?.pending) throw new InvitationClosedError();
      const locked = await tx.invitationIssuance.findUnique({ where: { id: latest.id } });
      if (!locked?.openKey) throw new InvitationClosedError();
      const next = await reissue(tx, { organisationId: id, profileId: member.profileId, issuedBy: actor,
        recipientEmail: latest.recipientEmail, audience: latest.audience === 'new_account' ? 'new_account' : 'existing_identity',
        language: latest.language ?? 'en', invitedName: latest.invitedName });
      await this.audit.recordPersonnel(actor, id, { action: 'invite', entity: 'invitation', entityId: member.profileId,
        diff: { resend: true, generationId: next.id, supersedes: next.supersededId } }, tx);
      return next.id;
    });
    await this.delivery.deliver(this.db, generation);
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      const org = await tx.organisation.findUnique({ where: { id }, select: listing });
      if (!org) throw new ResourceNotFoundError('organisation_not_found');
      return dto(org);
    });
  }
}
