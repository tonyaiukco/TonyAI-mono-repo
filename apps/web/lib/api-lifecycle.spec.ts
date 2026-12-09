import { afterEach, expect, it, vi } from 'vitest';
import { api } from './api';

vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}));
afterEach(() => vi.unstubAllGlobals());

it('sends lifecycle operations and reads their responses', async () => {
  const company = { kind: 'company', organisationId: 'org', subsidiaryId: 'company' } as const;
  const prefs = { hidden: [company] };
  const org = { id: 'org', legalName: 'Holding', archivedAt: null };
  const preview = { target: company, creatorId: null, decision: { allowed: true },
    counts: { companies: 0, locations: 0, assignments: 2, invitations: 0 } };
  const deleted = { id: 'org', deleted: true };
  const create = { legalName: 'Holding', geographyCode: 'TR', country: 'TR' };
  const cases = [
    [() => api.listSelectorPreferences(), 'GET', '/me/selector-preferences', undefined, prefs],
    ...[true, false].map(hidden => [() => api.setSelectorVisibility(company, hidden), 'PUT', '/me/selector-preferences', { target: company, hidden }, prefs] as const),
    [() => api.listStaffOrganisations(), 'GET', '/staff/organisations', undefined, [org]],
    ...[true, false].map(archived => [() => api.setOrganisationArchive('org', archived), 'PUT', '/staff/organisations/org/archive', { archived }, org] as const),
    [() => api.previewOrganisationDeletion('org'), 'GET', '/staff/organisations/org/deletion-preview', undefined, { ...preview, target: { kind: 'organisation', organisationId: 'org' } }],
    [() => api.deleteOrganisation('org'), 'DELETE', '/staff/organisations/org', undefined, deleted],
    [() => api.previewSubsidiaryDeletion('company'), 'GET', '/subsidiaries/company/deletion-preview', undefined, preview],
    [() => api.previewLocationDeletion('loc'), 'GET', '/locations/loc/deletion-preview', undefined, { ...preview, target: { ...company, kind: 'location', locationId: 'loc' } }],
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
