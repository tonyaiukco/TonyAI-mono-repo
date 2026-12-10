import { afterEach, expect, it, vi } from 'vitest';
import type { DeletionPreviewDTO, StaffOrganisationDTO } from './types';
import { api } from './api';

vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}));
afterEach(() => vi.unstubAllGlobals());

it('sends lifecycle operations and reads their responses', async () => {
  const company = { kind: 'company', organisationId: 'org', subsidiaryId: 'company' } as const;
  const prefs = { hidden: [company] };
  const org: StaffOrganisationDTO = {
    id: 'org', legalName: 'Holding', archivedAt: null,
    firstCustomerInvitation: {
      status: 'pending', language: 'tr', attempts: 1, lastErrorStep: 'email', lastErrorCode: 'smtp_failed',
      lastAttemptAt: '2026-12-10T09:00:00Z', sentAt: null, acceptedAt: null,
    },
  };
  const legacyOrg = { ...org, id: 'legacy', firstCustomerInvitation: null };
  const resent = { ...org, firstCustomerInvitation: { ...org.firstCustomerInvitation, status: 'sent', attempts: 2,
    lastAttemptAt: '2026-12-10T10:00:00Z', sentAt: '2026-12-10T10:00:00Z', lastErrorStep: null, lastErrorCode: null } };
  const preview = { target: company, creatorId: null, decision: { allowed: true },
    counts: { companies: 0, locations: 0, assignments: 2, invitations: 0, reductionTargets: 0, intensityDenominators: 0, periodLocks: 0, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 } } satisfies DeletionPreviewDTO;
  const deleted = { id: 'org', deleted: true };
  const create = { legalName: 'Holding', geographyCode: 'TR', country: 'TR' };
  const firstCustomer = { fullName: 'First Customer', email: 'customer@example.test', language: 'tr' } as const;
  const staffCreate = { ...create, requestId: 'cbdf4b4e-a43c-427a-ad96-0c32c2ee6ed8', firstCustomer };
  const cases = [
    [() => api.listSelectorPreferences(), 'GET', '/me/selector-preferences', undefined, prefs],
    ...[true, false].map(hidden => [() => api.setSelectorVisibility(company, hidden), 'PUT', '/me/selector-preferences', { target: company, hidden }, prefs] as const),
    [() => api.listStaffOrganisations(), 'GET', '/staff/organisations', undefined, [org, legacyOrg]],
    [() => api.resendFirstCustomerInvitation('org'), 'POST', '/staff/organisations/org/first-customer-invitation/resend', undefined, resent],
    ...[true, false].map(archived => [() => api.setOrganisationArchive('org', archived), 'PUT', '/staff/organisations/org/archive', { archived }, org] as const),
    [() => api.previewOrganisationDeletion('org'), 'GET', '/staff/organisations/org/deletion-preview', undefined, { ...preview, target: { kind: 'organisation', organisationId: 'org' } }],
    [() => api.deleteOrganisation('org'), 'DELETE', '/staff/organisations/org', undefined, deleted],
    [() => api.previewSubsidiaryDeletion('company'), 'GET', '/subsidiaries/company/deletion-preview', undefined, preview],
    [() => api.previewLocationDeletion('loc'), 'GET', '/locations/loc/deletion-preview', undefined, { ...preview, target: { ...company, kind: 'location', locationId: 'loc' } }],
    [() => api.createOrganisation(staffCreate), 'POST', '/organisations', staffCreate, { organisationId: staffCreate.requestId, rootSubsidiaryId: 'root' }],
    [() => api.createOrganisation(create), 'POST', '/organisations', create, { organisationId: 'org', rootSubsidiaryId: 'root' }],
  ] as const;
  for (const [invoke, method, path, body, response] of cases) {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json(response));
    vi.stubGlobal('fetch', fetcher);
    expect(await invoke()).toEqual(response);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url.endsWith(path)).toBe(true);
    expect(init.method ?? 'GET').toBe(method);
    expect(init.body).toBe(JSON.stringify(body));
  }
});
