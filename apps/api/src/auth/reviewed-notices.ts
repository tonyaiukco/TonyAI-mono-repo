import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@tonyai/db';
import {
  NOTICE_KIND_PURPOSE, REGISTRATION_CONSENT_VERSION, type Locale, type AcceptNoticeRequest, type PublishedNoticeDTO, type NoticeReceiptDTO,
} from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import type { AuditService } from '../audit/audit.service';
import { activeMemberships } from './organisation-membership';
import type { RequestUser } from './auth.types';

export const pendingNoticeError = () => new ForbiddenException(errorBody('notice_acknowledgement_required', 'A reviewed notice is awaiting acknowledgement.'));
export const changedNoticeError = () => new ConflictException(errorBody('notice_version_changed', 'Read the current notice before accepting.'));

type Reader = Pick<Prisma.TransactionClient, 'reviewedNotice' | 'consent'>;

export async function currentNotices(db: Reader, profileId?: string): Promise<PublishedNoticeDTO[]> {
  const editions = await db.reviewedNotice.findMany({
    orderBy: [{ kind: 'asc' }, { publishedAt: 'desc' }], distinct: ['kind'],
  });
  if (!editions.length) return [];
  const receipts = profileId ? await db.consent.findMany({
    where: { profileId, OR: editions.map(n => ({ kind: n.kind, textVersion: n.version })) },
    select: { kind: true, textVersion: true },
  }) : [];
  return editions.map(n => {
    const kind = n.kind as PublishedNoticeDTO['kind'];
    return { kind, version: n.version, purpose: NOTICE_KIND_PURPOSE[kind],
      text: { en: n.en, tr: n.tr }, publishedAt: n.publishedAt.toISOString(),
      pending: !receipts.some(r => r.kind === kind && r.textVersion === n.version) };
  });
}

export async function requireNotices(db: Reader, profileId: string): Promise<void> {
  if ((await currentNotices(db, profileId)).some(n => n.pending)) {
    throw pendingNoticeError();
  }
}

export function assertRegistrationNotices(editions: PublishedNoticeDTO[], input: {
  consentVersion: string; language: Locale; notices?: AcceptNoticeRequest[];
}): void {
  const disclosure = editions.find(n => n.kind === 'kvkk_disclosure');
  if (!disclosure && input.consentVersion !== REGISTRATION_CONSENT_VERSION) {
    throw new BadRequestException(errorBody('validation_failed', 'Unknown registration notice version.'));
  }
  const answers = input.notices ?? [];
  if (input.consentVersion !== (disclosure?.version ?? REGISTRATION_CONSENT_VERSION) ||
      answers.length !== editions.length || editions.some(n => !answers.some(a =>
        a.accepted === true && a.kind === n.kind && a.version === n.version && a.language === input.language))) {
    throw changedNoticeError();
  }
}

export async function lockNoticeEditions(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.notice.publication'), 0)`;
}

export async function recordNotice(
  tx: Prisma.TransactionClient, audit: AuditService, user: RequestUser, input: AcceptNoticeRequest,
): Promise<NoticeReceiptDTO> {
  await lockNoticeEditions(tx);
  const current = (await currentNotices(tx)).find(n => n.kind === input.kind);
  if (!current || current.version !== input.version || input.accepted !== true) {
    throw changedNoticeError();
  }
  return recordAcceptedEdition(tx, audit, user, input, current);
}

/** Registration calls this with the server-validated edition admitted before its 202. */
export async function recordAcceptedEdition(
  tx: Prisma.TransactionClient, audit: AuditService, user: RequestUser, input: AcceptNoticeRequest,
  current: Pick<PublishedNoticeDTO, 'kind' | 'version' | 'purpose'>, registration?: { origin: boolean },
): Promise<NoticeReceiptDTO> {
  const key = { profileId: user.id, kind: current.kind, textVersion: current.version };
  const inserted = await tx.consent.createMany({ data: [{ ...key, language: input.language, registrationOrigin: registration?.origin ?? false }], skipDuplicates: true });
  const row = await tx.consent.findUniqueOrThrow({ where: { profileId_kind_textVersion: key } });
  if (inserted.count) {
    // Registration owns the new organisation even while its first membership is pending.
    const memberships = registration ? [user] : await activeMemberships(tx, user.id);
    const diff = { kind: current.kind, purpose: current.purpose, textVersion: current.version,
      language: row.language, acceptedAt: row.acceptedAt.toISOString() };
    for (const membership of memberships.length ? memberships : [{ organisationId: null, role: user.role }]) {
      await audit.record({ ...user, ...membership }, { action: 'create', entity: 'consent', entityId: user.id, diff }, tx);
    }
  }
  return { kind: current.kind, version: current.version, purpose: current.purpose,
    language: row.language as NoticeReceiptDTO['language'], acceptedAt: row.acceptedAt.toISOString() };
}
