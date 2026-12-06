import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { currentNotices, recordNotice, requireNotices } from '../../src/auth/reviewed-notices';
import { connect, connectOwner, createTenant, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect();
const audit = new AuditService(runtime);
let tenant: Tenant;
beforeAll(async () => { tenant = await createTenant(); });
afterAll(async () => { await tenant?.cleanup(); await owner.$disconnect(); await runtime.$disconnect(); });

it('gates an auditor by edition, preserves an independent receipt on revision and audits a retry once', async () => {
  const actor = tenant.users.auditor;
  const rollback = new Error('roll back test editions and receipts');
  await expect(owner.$transaction(async tx => {
    const publish = (kind: string, version: string, publishedAt: Date) => tx.reviewedNotice.create({
      data: { kind, version, publishedAt, tr: 'Test metni', en: 'Test notice' },
    });
    const when = Date.now() - 60_000;
    await publish('kvkk_disclosure', 'test-v1', new Date(when));
    await publish('kvkk_explicit_consent', 'test-consent', new Date(when));
    await tx.$executeRawUnsafe('SET LOCAL ROLE tonyai_runtime');
    const disclosure = { kind: 'kvkk_disclosure', version: 'test-v1', accepted: true, language: 'tr' } as const;
    const consent = { ...disclosure, kind: 'kvkk_explicit_consent', version: 'test-consent' } as const;
    await expect(requireNotices(tx, actor.id)).rejects.toMatchObject({ status: 403 });
    const first = await recordNotice(tx, audit, actor, disclosure);
    expect(await recordNotice(tx, audit, actor, disclosure)).toEqual(first);
    await expect(requireNotices(tx, actor.id)).rejects.toMatchObject({ status: 403 });
    await recordNotice(tx, audit, actor, consent);
    await requireNotices(tx, actor.id);
    expect(await tx.auditLog.count({ where: { entity: 'consent', entityId: actor.id } })).toBe(2);
    await tx.$executeRawUnsafe('RESET ROLE');
    await publish('kvkk_disclosure', 'test-v2', new Date(when + 1));
    await tx.$executeRawUnsafe('SET LOCAL ROLE tonyai_runtime');
    await expect(recordNotice(tx, audit, actor, disclosure)).rejects.toMatchObject({ status: 409 });
    expect((await currentNotices(tx, actor.id)).filter(n => n.pending).map(n => n.version)).toEqual(['test-v2']);
    expect((await currentNotices(tx, tenant.users.masterkey.id)).filter(n => n.pending)).toHaveLength(2);
    throw rollback;
  })).rejects.toBe(rollback);
});
