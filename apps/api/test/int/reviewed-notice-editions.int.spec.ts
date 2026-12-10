import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { currentNotices, recordNotice, requireNotices } from '../../src/auth/reviewed-notices';
import { connect, connectOwner, createTenant, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect();
const audit = new AuditService(runtime);
let other: Tenant;
let tenant: Tenant;
beforeAll(async () => { tenant = await createTenant(); other = await createTenant(); });
afterAll(async () => { await other?.cleanup(); await tenant?.cleanup(); await owner.$disconnect(); await runtime.$disconnect(); });

it('gates an auditor by edition, preserves an independent receipt on revision and audits a retry once', async () => {
  const actor = tenant.users.auditor;
  const rollback = new Error('roll back test editions and receipts');
  await expect(owner.$transaction(async tx => {
    const publish = (kind: string, version: string, publishedAt: Date) => tx.reviewedNotice.create({
      data: { kind, version, publishedAt, tr: 'Test metni', en: 'Test notice' },
    });
    const rlsActor = tenant.users.masterkey;
    await tx.hiddenCompany.create({ data: { userId: rlsActor.id, organisationId: tenant.organisationId, subsidiaryId: tenant.subsidiaryId } });
    await tx.hiddenOrganisation.create({ data: { userId: rlsActor.id, organisationId: tenant.organisationId } });
    const visible = async () => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${rlsActor.id}, true),
        set_config('request.jwt.claims', ${JSON.stringify({ sub: rlsActor.id, role: 'authenticated' })}, true)`;
      const rows = await tx.subsidiary.findMany({ where: { id: tenant.subsidiaryId }, select: { id: true } });
      expect(await tx.hiddenCompany.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(rows.length);
      expect(await tx.hiddenOrganisation.count({ where: { organisationId: tenant.organisationId } })).toBe(rows.length);
      expect(await tx.$queryRaw`SELECT public.can_read_selector_preference(${tenant.organisationId}::uuid, ${tenant.subsidiaryId}::uuid) AS allowed`).toEqual([{ allowed: rows.length > 0 }]);
      await tx.$executeRawUnsafe('RESET ROLE');
      return rows.length;
    };
    expect(await visible()).toBe(1);
    await tx.organisationMembership.create({ data: { organisationId: other.organisationId, profileId: actor.id,
      role: 'standard_user', acceptedAt: new Date(), acceptance: 'direct' } });
    const when = Date.now() - 60_000;
    await publish('kvkk_disclosure', 'test-v1', new Date(when));
    await publish('kvkk_explicit_consent', 'test-consent', new Date(when));
    const disclosure = { kind: 'kvkk_disclosure', version: 'test-v1', accepted: true, language: 'tr' } as const;
    const consent = { ...disclosure, kind: 'kvkk_explicit_consent', version: 'test-consent' } as const;
    await expect(requireNotices(tx, actor.id)).rejects.toMatchObject({ status: 403 });
    expect(await visible()).toBe(0);
    const first = await recordNotice(tx, audit, { ...actor, organisationId: null }, disclosure);
    expect(await recordNotice(tx, audit, actor, disclosure)).toEqual(first);
    await expect(requireNotices(tx, actor.id)).rejects.toMatchObject({ status: 403 });
    await recordNotice(tx, audit, actor, consent);
    await requireNotices(tx, actor.id);
    await recordNotice(tx, audit, rlsActor, disclosure);
    expect(await visible()).toBe(0);
    await recordNotice(tx, audit, rlsActor, consent);
    expect(await visible()).toBe(1);
    const logged = await tx.auditLog.findMany({ where: { entity: 'consent', entityId: actor.id } });
    expect(logged).toHaveLength(4);
    for (const [organisationId, role] of [[tenant.organisationId, 'auditor'], [other.organisationId, 'standard_user']]) {
      const rows = logged.filter(r => r.organisationId === organisationId);
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual(expect.objectContaining({ userId: actor.id, role, diff: {
        kind: disclosure.kind, purpose: first.purpose, textVersion: first.version, language: first.language, acceptedAt: first.acceptedAt,
      } }));
    }
    await publish('kvkk_disclosure', 'test-v2', new Date(when + 1));
    await expect(recordNotice(tx, audit, actor, disclosure)).rejects.toMatchObject({ status: 409 });
    expect((await currentNotices(tx, actor.id)).filter(n => n.pending).map(n => n.version)).toEqual(['test-v2']);
    expect(await visible()).toBe(0);
    throw rollback;
  })).rejects.toBe(rollback);
});
