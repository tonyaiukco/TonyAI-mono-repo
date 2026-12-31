import 'reflect-metadata';
import type { CallHandler } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { firstValueFrom, of } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from './auth.types';
import { readAuthoritySnapshot, type AuthoritySnapshot } from './company-authority';
import { AllowUnselected, Public, StaffOnly } from './public.decorator';
import { ScopeStandsInterceptor } from './scope-stands.interceptor';

/** DB-free; the same between a real guard and a real handler is in test/int/inherited-company.int.spec.ts. */

vi.mock('./company-authority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./company-authority')>()),
  readAuthoritySnapshot: vi.fn(),
}));

const [A, B, C] = ['a', 'b', 'c'].map((x) => `00000000-0000-4000-8000-00000000000${x}`) as [string, string, string];
class Routes {
  read() { /* a scoped route */ }
  @AllowUnselected() account() { /* the account's own */ }
  @Public() open() { /* no caller */ }
  @StaffOnly() staff() { /* no organisation */ }
}

const admin = {
  id: 'u', role: 'super_admin', organisationId: 'org', accessibleSubsidiaryIds: [A, B], categoryGrants: {},
  membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
} as unknown as RequestUser;
const enterer = {
  id: 'u', role: 'standard_user', organisationId: 'org', accessibleSubsidiaryIds: [A], categoryGrants: { [A]: ['Electricity', 'Water'] },
  membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
} as unknown as RequestUser;
const auditor = { id: 'u', role: 'auditor', organisationId: 'org', accessibleSubsidiaryIds: [A, B], membership: { kind: 'organisation', subsidiaryId: null } } as unknown as RequestUser;

const node = (id: string, parentId: string | null) => ({ id, parentId, nodeType: 'company', control: 'controlled', retiredAt: null }) as AuthoritySnapshot['nodes'][number];
const row = (role: 'super_admin' | 'standard_user', categories: string[] = [], reported: string[] = []) => ({ subsidiaryId: A, kind: 'assigned', role, categories, reported });
const read = vi.mocked(readAuthoritySnapshot);

async function answer(user: RequestUser | undefined, { method = 'GET', path = '/api/v1/subsidiaries', handler = 'read' as keyof Routes } = {}) {
  const context = new ExecutionContextHost([{ method, path, user }, {}], Routes, Routes.prototype[handler]);
  const next: CallHandler = { handle: () => of('answer') };
  return firstValueFrom(new ScopeStandsInterceptor(new Reflector(), {} as PrismaService).intercept(context, next));
}
const changed = { response: { code: 'access_changed' }, status: 409 };

beforeEach(() => { read.mockReset(); });

describe('a read answers only while its scope stands (Codex round 3, F26)', () => {
  it('answers when nothing changed, and when the scope only grew', async () => {
    read.mockResolvedValueOnce({ role: 'super_admin', nodes: [node(A, null), node(B, A)], access: [row('super_admin')] });
    expect(await answer(admin)).toBe('answer');
    read.mockResolvedValueOnce({ role: 'super_admin', nodes: [node(A, null), node(B, A), node(C, B)], access: [row('super_admin')] });
    expect(await answer(admin)).toBe('answer');
    read.mockResolvedValueOnce({ role: 'standard_user', nodes: [node(A, null)], access: [row('standard_user', ['Electricity', 'Fuel', 'Water'])] });
    expect(await answer(enterer)).toBe('answer');
  });

  it.each([
    ['a company left the branch', admin, { role: 'super_admin', nodes: [node(A, null), node(B, null)], access: [row('super_admin')] }],
    ['the assignment is another role', admin, { role: 'standard_user', nodes: [node(A, null)], access: [row('standard_user', ['Electricity'])] }],
    ['the assignment is withdrawn', admin, { role: 'super_admin', nodes: [], access: [] }],
    ['the membership is gone', auditor, { role: null, nodes: [], access: [] }],
    ['the account is no longer organisation-wide', auditor, { role: 'standard_user', nodes: [], access: [] }],
    ['a category was unticked', enterer, { role: 'standard_user', nodes: [node(A, null)], access: [row('standard_user', ['Electricity'])] }],
    ['a central reporter enters a category', enterer, { role: 'standard_user', nodes: [node(A, null)], access: [row('standard_user', ['Electricity', 'Water'], ['Water'])] }],
  ] as [string, RequestUser, AuthoritySnapshot][])('refuses when %s', async (_label, user, now) => {
    read.mockResolvedValueOnce(now);
    await expect(answer(user)).rejects.toMatchObject(changed);
  });

  it('a person with no company is let in by the membership alone: refused once it ended, and without an organisation there is none', async () => {
    const newcomer = { id: 'u', role: 'standard_user', organisationId: 'org', accessibleSubsidiaryIds: [], membership: null } as unknown as RequestUser;
    read.mockResolvedValueOnce({ role: 'standard_user', nodes: [], access: [] });
    expect(await answer(newcomer)).toBe('answer');
    read.mockResolvedValueOnce({ role: null, nodes: [], access: [] });
    await expect(answer(newcomer)).rejects.toMatchObject(changed);
    expect(await answer({ ...newcomer, organisationId: null } as RequestUser)).toBe('answer');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a company deleted under an organisation-wide role is no loss of scope', async () => {
    read.mockResolvedValueOnce({ role: 'auditor', nodes: [node(A, null)], access: [] });
    expect(await answer(auditor)).toBe('answer');
  });

  it('a failed query is passed on as it is, never as a changed access', async () => {
    const down = new Error('pool timeout');
    read.mockRejectedValueOnce(down);
    await expect(answer(admin)).rejects.toBe(down);
  });

  it('reads nothing again for a write, a bulk step, the account\'s own, a public or a staff route', async () => {
    for (const at of [
      { method: 'POST' }, { method: 'PATCH' }, { method: 'DELETE' }, { method: 'POST', path: '/api/v1/bulk-uploads/x/values' },
      { handler: 'account' as const }, { handler: 'open' as const }, { handler: 'staff' as const },
    ]) expect(await answer(admin, at)).toBe('answer');
    expect(await answer(undefined)).toBe('answer');
    expect(read).not.toHaveBeenCalled();
  });

  it('covers a read sent as a POST: the calculation preview', async () => {
    read.mockResolvedValueOnce({ role: 'super_admin', nodes: [], access: [] });
    await expect(answer(admin, { method: 'POST', path: '/api/v1/calculations/preview' })).rejects.toMatchObject(changed);
  });
});
