import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@tonyai/db';
import { can, type SubsidiaryLogoUrlDTO } from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { lockAndReadActor } from '../auth/access-admin.service';
import { ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { COMPANY_LOGOS_BUCKET } from '../storage/buckets';
import { StorageObjectMissingError, StorageService, uploadRefusal } from '../storage/storage.service';
import { StorageIntentsService, type ObjectRef } from '../storage/storage-intents.service';
import { checkCompanyLogo } from './company-logo-file';

/** How long a logo's signed URL stays valid; the screen asks again on its next read. */
export const LOGO_URL_TTL_SECONDS = 300;

type StoredLogo = { storagePath: string; fileName: string; mimeType: string; sizeBytes: number; sha256: string };

/** What the audit trail keeps of a logo — never the object key. */
const auditView = (logo: StoredLogo | null) =>
  logo ? { fileName: logo.fileName, mimeType: logo.mimeType, sizeBytes: logo.sizeBytes, sha256: logo.sha256 } : null;

/**
 * A company's logo (Phase 3, Bug Report v5 item 08; design D12, the
 * `supabase-storage` skill). Bytes in the private `company-logos` bucket, one
 * `subsidiary_logos` row per company. Written by an account that may edit the
 * company (`company.write`: a masterkey), read by anyone who may read the
 * company, through a short-lived signed URL. A company outside the caller's
 * reach answers exactly as one that does not exist. Every Storage write and
 * removal goes through `StorageIntentsService`.
 */
@Injectable()
export class CompanyLogosService {
  private readonly logger = new Logger(CompanyLogosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly intents: StorageIntentsService,
  ) {}

  /** The company as the caller may read it, or `subsidiary_not_found`. */
  private async readable(user: RequestUser, subsidiaryId: string): Promise<{ id: string; organisationId: string }> {
    if (!user.organisationId || !user.accessibleSubsidiaryIds.includes(subsidiaryId)) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    const company = await this.prisma.subsidiary.findFirst({
      where: { id: subsidiaryId, organisationId: user.organisationId },
      select: { id: true, organisationId: true },
    });
    if (!company) throw new ResourceNotFoundError('subsidiary_not_found');
    return company;
  }

  private assertMayWrite(user: RequestUser): void {
    if (!can(user.role, 'company.write')) throw new ForbiddenException('Only a masterkey may modify subsidiaries');
  }

  /**
   * In the write's transaction: the actor as it stands, under the
   * organisation's administrative lock, then the company FOR NO KEY UPDATE in
   * the actor's organisation — two replacements of one logo are serialised,
   * and a company deleted meanwhile answers as unknown.
   */
  private async lockCompany(tx: Prisma.TransactionClient, user: RequestUser, subsidiaryId: string): Promise<void> {
    const organisationId = user.organisationId as string;
    await lockAndReadActor(tx, user, organisationId, 'company.write');
    const [held] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM subsidiaries WHERE id = ${subsidiaryId}::uuid AND organisation_id = ${organisationId}::uuid FOR NO KEY UPDATE`;
    if (!held) throw new ResourceNotFoundError('subsidiary_not_found');
  }

  /** The signed URL of the company's logo, or `{ url: null }` when it has none. */
  async signedUrl(user: RequestUser, subsidiaryId: string): Promise<SubsidiaryLogoUrlDTO> {
    await this.readable(user, subsidiaryId);
    const logo = await this.prisma.subsidiaryLogo.findUnique({ where: { subsidiaryId }, select: { storagePath: true } });
    if (!logo) return { url: null, expiresIn: 0 };
    try {
      const url = await this.storage.createSignedUrl(COMPANY_LOGOS_BUCKET, logo.storagePath, LOGO_URL_TTL_SECONDS);
      return { url, expiresIn: LOGO_URL_TTL_SECONDS };
    } catch (error) {
      if (!(error instanceof StorageObjectMissingError)) throw error;
      // The row outlived its bytes: reported, and shown as no logo (the
      // initials), never as a broken image. `storage:reconcile` names it.
      this.logger.error(`company logo bytes missing for subsidiary ${subsidiaryId}`);
      return { url: null, expiresIn: 0 };
    }
  }

  /** Sets or replaces the logo: the new bytes first, then one transaction that adopts them and retires the old. */
  async upload(user: RequestUser, subsidiaryId: string, file: Express.Multer.File | undefined): Promise<SubsidiaryLogoUrlDTO> {
    this.assertMayWrite(user);
    const company = await this.readable(user, subsidiaryId);
    const checked = checkCompanyLogo(file);
    const ref: ObjectRef = {
      bucket: COMPANY_LOGOS_BUCKET,
      path: `${company.organisationId}/${company.id}/${randomUUID()}${checked.extension}`,
    };
    const origin = { organisationId: company.organisationId, subsidiaryId: company.id };
    const intentId = await this.intents.beginUpload(ref, { reason: 'logo.upload', ...origin });
    try {
      await this.storage.upload(ref.bucket, ref.path, file!.buffer, checked.mimeType);
    } catch (error) {
      await this.intents.abandonUnadoptedUpload(intentId, ref, origin);
      throw uploadRefusal(error, this.logger);
    }
    let retired: ObjectRef[];
    try {
      retired = await this.prisma.$transaction(async (tx) => {
        await this.intents.adoptUpload(tx, intentId);
        await this.lockCompany(tx, user, company.id);
        const before = await tx.subsidiaryLogo.findUnique({ where: { subsidiaryId: company.id } });
        const old: ObjectRef[] = before ? [{ bucket: COMPANY_LOGOS_BUCKET, path: before.storagePath }] : [];
        if (before) {
          await tx.subsidiaryLogo.delete({ where: { subsidiaryId: company.id } });
          await this.intents.enqueueDeletes(tx, old, { reason: 'logo.replace', ...origin });
        }
        const after = await tx.subsidiaryLogo.create({
          data: {
            subsidiaryId: company.id,
            storagePath: ref.path,
            fileName: checked.fileName,
            mimeType: checked.mimeType,
            sizeBytes: checked.sizeBytes,
            sha256: checked.sha256,
            uploadedBy: user.id,
          },
        });
        await this.audit.record(
          user,
          {
            action: before ? 'update' : 'create',
            entity: 'subsidiary_logo',
            entityId: company.id,
            diff: { before: auditView(before), after: auditView(after) },
          },
          tx,
        );
        return old;
      });
    } catch (error) {
      await this.intents.abandonUpload(intentId, ref, error, origin);
      throw error;
    }
    if (retired.length) await this.intents.runNow(retired);
    return this.signedUrl(user, company.id);
  }

  /** Removes the logo: the row, its audit row and the object's delete intent in one transaction. Idempotent. */
  async remove(user: RequestUser, subsidiaryId: string): Promise<void> {
    this.assertMayWrite(user);
    const company = await this.readable(user, subsidiaryId);
    const origin = { organisationId: company.organisationId, subsidiaryId: company.id };
    const removed = await this.prisma.$transaction(async (tx) => {
      await this.lockCompany(tx, user, company.id);
      const before = await tx.subsidiaryLogo.findUnique({ where: { subsidiaryId: company.id } });
      if (!before) return [];
      const refs: ObjectRef[] = [{ bucket: COMPANY_LOGOS_BUCKET, path: before.storagePath }];
      await tx.subsidiaryLogo.delete({ where: { subsidiaryId: company.id } });
      await this.audit.record(
        user,
        { action: 'delete', entity: 'subsidiary_logo', entityId: company.id, diff: { before: auditView(before), after: null } },
        tx,
      );
      await this.intents.enqueueDeletes(tx, refs, { reason: 'logo.delete', ...origin });
      return refs;
    });
    if (removed.length) await this.intents.runNow(removed);
  }
}
