import { lockHierarchy } from '../auth/company-branch';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, type BulkMapping } from '@tonyai/db';
import {
  BULK_CATEGORY_DEFINITIONS,
  BULK_OUT_OF_SCOPE,
  MOBILE_COMBUSTION_BULK_USAGES,
  can,
  type BulkMappingDTO,
  type BulkMappingKind,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { AuditService } from '../audit/audit.service';
import { RecordChangedError } from '../activity-records/errors';
import { CategoryNotGrantedError, grantedCategories } from '../activity-records/record-scope';
import { PrismaService } from '../prisma/prisma.service';
import { currentReader } from './current-reader';
import { FUEL_ANSWERS, type UpdateBulkMappingDto } from './dto/bulk-upload.dto';
import { loadRegister, type EntityRegister } from './entities';
import { BulkMappingNotFoundError, bulkErrors } from './errors';
import { MOBILE_COMBUSTION_COLUMN_FIELDS } from './plan';
import { FUEL_FIELD_KEY, columnSetOf } from './saved-choices';

/**
 * Who manages the saved choices, and over what (`bulk_mapping.manage`;
 * bulk-upload spec "A masterkey and a central reporter manage the saved
 * choices"). A masterkey holds the capability: every bulk category, every
 * entity of the organisation. Under the central reporter membership the
 * guard's effective role is `standard_user`, which holds no capability, so
 * the membership is asked directly: a central reporter manages the bulk
 * categories its grant ticks. For an entity answer, the grant must cover the mapping
 * category at both the current and proposed target companies. Out of scope has no target.
 * Anyone else — a company role, an auditor — is refused.
 */
interface ManageScope {
  categories: string[];
  mayTarget: (company: string, category: string) => boolean;
}

export function manageScope(user: RequestUser): ManageScope {
  const categories = managedCategories(user);
  if (categories.length === 0) throw new ForbiddenException();
  if (can(user.role, 'bulk_mapping.manage')) return { categories, mayTarget: () => true };
  const grants = new Map(user.accessibleSubsidiaryIds.map(id => [id, new Set<string>(grantedCategories(user, id))]));
  return { categories, mayTarget: (id, category) => grants.get(id)?.has(category) === true };
}

/**
 * Whether the caller manages the saved choices of this bulk category — the
 * one rule `manageScope` and a send both read. Only such an uploader saves an
 * answer that leaves rows out of later uploads (out of scope, a fuel's skip
 * or not fuel; group B of the phase3 follow-ups, item 14, owner decision
 * 2026-12-02); from anyone else it applies to that upload only.
 */
export function managesSavedChoices(user: RequestUser, category: string): boolean {
  return managedCategories(user).includes(category);
}

/** The bulk categories whose saved choices the caller manages; none for anyone but a masterkey or a central reporter. */
function managedCategories(user: RequestUser): string[] {
  const bulkCategories = Object.keys(BULK_CATEGORY_DEFINITIONS);
  if (can(user.role, 'bulk_mapping.manage')) return bulkCategories;
  if (user.membership?.kind !== 'central_reporter') return [];
  const granted = new Set(user.accessibleSubsidiaryIds.flatMap((id) => grantedCategories(user, id) as string[]));
  return bulkCategories.filter((c) => granted.has(c));
}

@Injectable()
export class BulkMappingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The organisation's saved choices of the categories the caller manages (or
   * of one of them). For a company or location answer, the reporter's grant must
   * cover the mapping category at the target company, as in `assertMayTouch`.
   */
  async list(user: RequestUser, category?: string): Promise<BulkMappingDTO[]> {
    const scope = manageScope(user);
    let categories = scope.categories;
    if (category !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(BULK_CATEGORY_DEFINITIONS, category)) throw bulkErrors.categoryClosed(category);
      if (!categories.includes(category)) throw new CategoryNotGrantedError(category);
      categories = [category];
    }
    const rows = await this.prisma.bulkMapping.findMany({
      where: { organisationId: user.organisationId!, category: { in: categories } },
      orderBy: [{ category: 'asc' }, { kind: 'asc' }, { foldedKey: 'asc' }, { id: 'asc' }],
    });
    const register = await loadRegister(this.prisma, user.organisationId!);
    return rows.filter((row) => mayTouch(scope, row)).map((row) => toDTO(row, register));
  }

  /**
   * Corrects one saved choice: an entity answer's entity (or out of scope), a
   * field value's answer, a unit number's usage, or a column set's map. Its
   * key never changes. One audit row, the answer before and after.
   */
  async update(user: RequestUser, id: string, dto: UpdateBulkMappingDto): Promise<BulkMappingDTO> {
    const scope = manageScope(user);
    const seen = await this.find(this.prisma, user, scope, id);
    const register = await loadRegister(this.prisma, user.organisationId!);
    // Early answers on the read outside the transaction (no lock for a refusal).
    this.assertMayTouch(scope, seen);
    this.correction(scope, seen, dto, register);
    const updated = await this.prisma.$transaction(async (tx) => {
      // Judged again — the caller's authority and the row — as they stand,
      // each locked until the write commits (owner reviews of phase3, P2):
      // an access change or another manager's correction since the read
      // either committed first, and is judged here, or waits.
      const current = await this.currentScope(tx, user);
      const mapping = await this.lockCurrent(tx, user, current, seen);
      this.assertMayTouch(current, mapping);
      const data = this.correction(current, mapping, dto, register);
      await tx.bulkMapping.updateMany({
        where: { id: mapping.id, organisationId: mapping.organisationId },
        data: { ...data, updatedBy: user.id, updatedAt: new Date() },
      });
      const after = await tx.bulkMapping.findUniqueOrThrow({ where: { id: mapping.id } });
      await this.audit.record(
        user,
        { action: 'update', entity: 'bulk_mapping', entityId: mapping.id, diff: { before: auditView(mapping), after: auditView(after) } },
        tx,
      );
      return after;
    });
    return toDTO(updated, register);
  }

  /** Deletes one saved choice: the next upload asks again. One audit row. */
  async remove(user: RequestUser, id: string): Promise<{ id: string }> {
    const scope = manageScope(user);
    const seen = await this.find(this.prisma, user, scope, id);
    this.assertMayTouch(scope, seen);
    await this.prisma.$transaction(async (tx) => {
      // As for a correction: judged on the caller and the row as they stand,
      // and audited on the locked row.
      const current = await this.currentScope(tx, user);
      const mapping = await this.lockCurrent(tx, user, current, seen);
      this.assertMayTouch(current, mapping);
      await tx.bulkMapping.deleteMany({ where: { id: mapping.id, organisationId: mapping.organisationId } });
      await this.audit.record(user, { action: 'delete', entity: 'bulk_mapping', entityId: mapping.id, diff: { before: auditView(mapping) } }, tx);
    });
    return { id: seen.id };
  }

  /**
   * What the caller manages now (second owner review of phase3, P2): its
   * profile locked `FOR SHARE` — an access change locks it `FOR NO KEY
   * UPDATE` first (`findMember`), so one committed before this point is the
   * one read here, and one after waits for this write — then its membership
   * re-read as the guard builds it. A disabled or demoted account, or a
   * central reporter whose grant was withdrawn, is refused 403; a grant
   * narrowed meanwhile is judged on what is left of it. Taken before the
   * choice's own lock, as every access-guarded write takes the profile first.
   */
  private async currentScope(tx: Prisma.TransactionClient, user: RequestUser): Promise<ManageScope> {
    await tx.$queryRaw`SELECT 1 FROM profiles WHERE id = ${user.id}::uuid FOR SHARE`;
    // phase3-round2-foundation: and its membership of the organisation acted in,
    // so an end of that membership (the operator's offboarding) is waited for too.
    if (user.organisationId) {
      await tx.$queryRaw`SELECT 1 FROM organisation_memberships WHERE profile_id = ${user.id}::uuid AND organisation_id = ${user.organisationId}::uuid FOR SHARE`;
    }
    if (user.role === 'super_admin' && user.membership?.kind === 'company' && user.organisationId) await lockHierarchy(tx, user.organisationId);
    return manageScope(await currentReader(tx, user));
  }

  /**
   * The saved choice locked `FOR UPDATE` and read again: gone (or out of the
   * caller's organisation or categories) answers as unknown; changed since
   * the caller's read — another manager's correction — answers
   * `record_changed` (409): the answer the request was judged on is not the
   * one it would change.
   */
  private async lockCurrent(tx: Prisma.TransactionClient, user: RequestUser, scope: ManageScope, seen: BulkMapping): Promise<BulkMapping> {
    await tx.$queryRaw`SELECT 1 FROM bulk_mappings WHERE id = ${seen.id}::uuid FOR UPDATE`;
    const current = await this.find(tx, user, scope, seen.id);
    if (!sameAnswer(seen, current)) throw new RecordChangedError();
    return current;
  }

  /** A choice of the caller's organisation and of a category it manages; any other answers as unknown. */
  private async find(db: Pick<Prisma.TransactionClient, 'bulkMapping'>, user: RequestUser, scope: ManageScope, id: string): Promise<BulkMapping> {
    const mapping = await db.bulkMapping.findFirst({
      where: { id, organisationId: user.organisationId ?? '00000000-0000-0000-0000-000000000000', category: { in: scope.categories } },
    });
    if (!mapping) throw new BulkMappingNotFoundError();
    return mapping;
  }

  /** For a targeted entity answer, the reporter’s grant must cover the mapping category at the target company. */
  private assertMayTouch(scope: ManageScope, mapping: BulkMapping): void {
    if (!mayTouch(scope, mapping)) throw new ForbiddenException();
  }

  private correction(scope: ManageScope, mapping: BulkMapping, dto: UpdateBulkMappingDto, register: EntityRegister): Prisma.BulkMappingUncheckedUpdateManyInput {
    switch (mapping.kind as BulkMappingKind) {
      case 'entity': {
        if (dto.outOfScope === true && dto.entityKey === undefined) {
          return { subsidiaryId: null, locationId: null, value: BULK_OUT_OF_SCOPE };
        }
        if (dto.entityKey === undefined || dto.outOfScope === true) throw bulkErrors.mappingTargetInvalid();
        const entity = register.byKey.get(dto.entityKey);
        if (!entity || !scope.mayTarget(entity.subsidiaryId, mapping.category)) throw bulkErrors.mappingTargetInvalid();
        return { subsidiaryId: entity.subsidiaryId, locationId: entity.locationId, value: Prisma.DbNull };
      }
      case 'value': {
        if (mapping.fieldKey !== FUEL_FIELD_KEY || dto.value === undefined || !(FUEL_ANSWERS as readonly string[]).includes(dto.value)) {
          throw bulkErrors.mappingTargetInvalid();
        }
        return { value: dto.value };
      }
      case 'usage': {
        if (dto.value === undefined || !(MOBILE_COMBUSTION_BULK_USAGES as readonly string[]).includes(dto.value)) throw bulkErrors.mappingTargetInvalid();
        return { value: dto.value };
      }
      case 'column_set': {
        const map: Record<string, number> = {};
        for (const field of MOBILE_COMBUSTION_COLUMN_FIELDS) {
          const column = dto.columns?.[field];
          if (typeof column === 'number') map[field] = column;
        }
        const values = Object.values(map);
        if (values.length === 0 || new Set(values).size !== values.length || columnSetOf(map) === null) throw bulkErrors.mappingTargetInvalid();
        return { value: map };
      }
      default:
        throw bulkErrors.mappingTargetInvalid();
    }
  }
}

/**
 * Whether the manager may see and touch a saved choice: anything for a
 * masterkey. For a company or location answer, a central reporter’s grant
 * must cover the mapping category at the target company.
 */
function mayTouch(scope: ManageScope, mapping: Pick<BulkMapping, 'kind' | 'subsidiaryId' | 'category'>): boolean {
  if (mapping.kind !== 'entity' || mapping.subsidiaryId === null) return true;
  return scope.mayTarget(mapping.subsidiaryId, mapping.category);
}

/** Whether a saved choice still holds the answer it held when it was read. */
function sameAnswer(a: BulkMapping, b: BulkMapping): boolean {
  return (
    a.subsidiaryId === b.subsidiaryId &&
    a.locationId === b.locationId &&
    JSON.stringify(a.value ?? null) === JSON.stringify(b.value ?? null) &&
    (a.updatedAt?.getTime() ?? null) === (b.updatedAt?.getTime() ?? null)
  );
}

/** What an audit row keeps of a choice: never a unit number (D11), never a cell. */
function auditView(m: BulkMapping): Record<string, unknown> {
  return {
    category: m.category,
    kind: m.kind,
    fieldKey: m.fieldKey,
    ...(m.kind === 'usage' ? {} : { key: m.foldedKey }),
    value: m.value ?? null,
    subsidiaryId: m.subsidiaryId,
    locationId: m.locationId,
  };
}

function toDTO(m: BulkMapping, register: EntityRegister): BulkMappingDTO {
  const entity = m.subsidiaryId ? register.byKey.get(m.locationId ?? m.subsidiaryId) : undefined;
  const value = m.kind === 'entity' ? null : (m.value as string | Record<string, number> | null);
  return {
    id: m.id,
    category: m.category,
    kind: m.kind as BulkMappingKind,
    fieldKey: m.fieldKey,
    key: m.foldedKey,
    value,
    target:
      m.kind !== 'entity'
        ? null
        : m.subsidiaryId
          ? { subsidiaryId: m.subsidiaryId, locationId: m.locationId }
          : m.value === BULK_OUT_OF_SCOPE
            ? BULK_OUT_OF_SCOPE
            : null,
    targetName: entity?.label ?? null,
    savedBy: m.savedBy,
    savedAt: m.savedAt.toISOString(),
    updatedBy: m.updatedBy,
    updatedAt: m.updatedAt?.toISOString() ?? null,
  };
}
