import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DISABLED_PATH, api, ApiError, apiError } from './api';

const signOut = vi.fn(async () => ({ error: null }));
vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'test-token' } } }),
      signOut: (...args: unknown[]) => signOut(...(args as [])),
    },
  }),
}));

const fetchMock = vi.fn();
const assign = vi.fn();
// A fresh Response per call: a body is read once.
const respond = (body: unknown, status = 200) => {
  fetchMock.mockImplementation(async () => new Response(body === undefined ? null : JSON.stringify(body), { status }));
};
const call = (i = 0) => ({ url: new URL(fetchMock.mock.calls[i][0]), init: fetchMock.mock.calls[i][1] as RequestInit });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('LP4-01 user management calls', () => {
  it('pages users through the bounded-access contract', async () => {
    respond({ items: [], limit: 50, nextCursor: null });
    await api.listUsersPage({ cursor: 'abc' });
    expect(call().url.pathname).toBe('/api/v1/users');
    expect(Object.fromEntries(call().url.searchParams)).toEqual({ cursor: 'abc' });
  });

  it('refuses an array where a page was promised (an older API)', async () => {
    respond([]);
    await expect(api.listUsersPage()).rejects.toMatchObject({ status: 502 });
  });

  it('sends each action to its route and method', async () => {
    respond({ id: 'u' });
    await api.inviteUser({
      email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'tr',
      access: [{ subsidiaryId: 's', categories: ['Electricity'] }],
    });
    await api.resendInvitation('u');
    await api.setUserRole('u', { role: 'auditor' });
    await api.replaceUserAccess('u', { access: [{ subsidiaryId: 's', categories: [] }] });
    await api.disableUser('u');
    await api.enableUser('u');
    expect(fetchMock.mock.calls.map((_, i) => `${call(i).init.method} ${call(i).url.pathname}`)).toEqual([
      'POST /api/v1/users/invitations',
      'POST /api/v1/users/u/invitation/resend',
      'PATCH /api/v1/users/u/role',
      'PUT /api/v1/users/u/access',
      'POST /api/v1/users/u/disable',
      'POST /api/v1/users/u/enable',
    ]);
    expect(JSON.parse(call(0).init.body as string)).toEqual({
      email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'tr',
      access: [{ subsidiaryId: 's', categories: ['Electricity'] }],
    });
    expect(JSON.parse(call(2).init.body as string)).toEqual({ role: 'auditor' });
    expect(JSON.parse(call(3).init.body as string)).toEqual({ access: [{ subsidiaryId: 's', categories: [] }] });
  });

  it('sends an auditor invitation with no access field', async () => {
    respond({ id: 'u' });
    await api.inviteUser({ email: 'a@b.test', fullName: 'A', role: 'auditor', language: 'en' });
    expect(JSON.parse(call().init.body as string)).toEqual({ email: 'a@b.test', fullName: 'A', role: 'auditor', language: 'en' });
  });

  it('surfaces a role already held in the company as membership_role_conflict (409) with the role', async () => {
    respond({ statusCode: 409, code: 'membership_role_conflict', message: 'held', params: { role: 'super_admin' } }, 409);
    await expect(
      api.inviteUser({ email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'en', access: [{ subsidiaryId: 'a', categories: [] }] }),
    ).rejects.toMatchObject({ status: 409, code: 'membership_role_conflict', params: { role: 'super_admin' } });
  });

  it('surfaces the same role already held as membership_exists (409) with the role', async () => {
    respond({ statusCode: 409, code: 'membership_exists', message: 'held', params: { role: 'standard_user' } }, 409);
    await expect(
      api.inviteUser({ email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'en', access: [{ subsidiaryId: 'a', categories: [] }] }),
    ).rejects.toMatchObject({ status: 409, code: 'membership_exists', params: { role: 'standard_user' } });
  });

  it("sends a masterkey's confirmed replacement as replaceRole: true (phase3 design D5)", async () => {
    respond({ id: 'u' });
    await api.inviteUser({
      email: 'a@b.test', fullName: 'A', role: 'super_admin', language: 'en', access: [{ subsidiaryId: 'a', categories: [] }], replaceRole: true,
    });
    expect(JSON.parse(call().init.body as string)).toEqual({
      email: 'a@b.test', fullName: 'A', role: 'super_admin', language: 'en', access: [{ subsidiaryId: 'a', categories: [] }], replaceRole: true,
    });
  });

  it('sends a company role per access row, and the central reporter grant with its role', async () => {
    respond({ id: 'u' });
    await api.replaceUserAccess('u', { access: [{ subsidiaryId: 'a', role: 'super_admin', categories: [] }, { subsidiaryId: 'b', role: 'standard_user', categories: ['Water'] }] });
    await api.setCentralReporterGrant('u', { role: 'super_admin', subsidiaryIds: ['a'], categories: ['Mobile Combustion'] });
    expect(`${call(0).init.method} ${call(0).url.pathname}`).toBe('PUT /api/v1/users/u/access');
    expect(JSON.parse(call(0).init.body as string)).toEqual({
      access: [{ subsidiaryId: 'a', role: 'super_admin', categories: [] }, { subsidiaryId: 'b', role: 'standard_user', categories: ['Water'] }],
    });
    expect(`${call(1).init.method} ${call(1).url.pathname}`).toBe('PUT /api/v1/users/u/central-reporter-grant');
    expect(JSON.parse(call(1).init.body as string)).toEqual({ role: 'super_admin', subsidiaryIds: ['a'], categories: ['Mobile Combustion'] });
  });

  it('sends the reviewed year and exact eligible rows', async () => {
    respond({ id: 'u' });
    const categories = ['Electricity', 'Mobile Combustion'] as const;
    const rows = [
      { subsidiaryId: 'a', categories: [...categories] },
      { subsidiaryId: 'b', categories: [categories[1]] },
    ];
    const grant = {
      role: 'standard_user' as const, subsidiaryIds: ['a', 'b'], categories: [...categories],
      preview: {
        reportingYear: 2026,
        eligibleRows: rows.map(row => ({ ...row, categories: [...categories] })),
        selectedRows: rows,
      },
    };
    await api.setCentralReporterGrant('u', grant);
    expect(JSON.parse(call().init.body as string)).toEqual(grant);
  });

  it('withdraws the entire grant without a boundary', async () => {
    respond({ id: 'u' });
    const grant = { role: 'standard_user' as const, subsidiaryIds: [], categories: [] };
    await api.setCentralReporterGrant('u', grant);
    expect(JSON.parse(call().init.body as string)).toEqual(grant);
  });

  it.each([undefined, { reportingYear: 2026, eligibleRows: [{ subsidiaryId: 'a', categories: ['Electricity' as const] }], selectedRows: [] }])(
    'preserves the review refusal for missing context or a changed declaration',
    async (preview) => {
      respond({ statusCode: 409, code: 'reporter_grant_review_required', message: 'Review assignment' }, 409);
      await expect(api.setCentralReporterGrant('u', {
        role: 'standard_user', subsidiaryIds: ['a'], categories: ['Electricity'], preview,
      })).rejects.toMatchObject({ status: 409, code: 'reporter_grant_review_required' });
    },
  );

  it('asks the fuel batches of the masterkey queue with queue=masterkey; the company queue sends no queue', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([]), { status: 200 }));
    await api.listFuelBatches({ queue: 'masterkey', awaitingMyDecision: true });
    await api.listFuelBatches({ queue: 'company', awaitingMyDecision: true });
    expect(Object.fromEntries(call(0).url.searchParams)).toEqual({ queue: 'masterkey', awaitingMyDecision: 'true' });
    expect(Object.fromEntries(call(1).url.searchParams)).toEqual({ awaitingMyDecision: 'true' });
  });

  it('accepts an invitation with the token it is given, not the session read again (204, no body)', async () => {
    respond(undefined, 204);
    await expect(api.acceptInvitation('checked-token')).resolves.toBeUndefined();
    expect(call().url.pathname).toBe('/api/v1/invitations/accept');
    expect((call().init.headers as Record<string, string>).Authorization).toBe('Bearer checked-token');
  });

  it('requests a reset without a session header and reads no body from the 202', async () => {
    respond(undefined, 202);
    await expect(api.requestPasswordReset({ email: 'a@b.test' })).resolves.toBeUndefined();
    expect(call().url.pathname).toBe('/api/v1/auth/password-reset');
    expect(call().init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('surfaces a reset refused by the quota as rate_limited', async () => {
    respond({ statusCode: 429, code: 'rate_limited', message: 'slow down' }, 429);
    await expect(api.requestPasswordReset({ email: 'a@b.test' })).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });
});

describe('self-service registration calls — public, no session header', () => {
  const REQUEST = {
    firstName: 'Ada',
    lastName: 'Yilmaz',
    companyName: 'Example Holding',
    jobTitle: 'Sustainability Manager',
    email: 'ada@example.test',
    registrationCode: 'aB3x9',
    consent: true as const,
    consentVersion: 'placeholder-1',
    language: 'tr' as const,
  };

  it('reads the status while registration is enabled', async () => {
    respond({ consentVersion: 'placeholder-1', consentIsPlaceholder: true });
    await expect(api.getRegistrationStatus()).resolves.toEqual({ consentVersion: 'placeholder-1', consentIsPlaceholder: true });
    expect(call().url.pathname).toBe('/api/v1/auth/registration');
    expect(call().init.headers).toEqual({ Accept: 'application/json' });
  });

  it('reads a switched-off registration as null, and throws any other failure', async () => {
    respond({ statusCode: 404, code: 'registration_unavailable', message: 'Registration is not available' }, 404);
    await expect(api.getRegistrationStatus()).resolves.toBeNull();
    // A 404 of another kind (a proxy, an older API) is not "switched off".
    respond({ statusCode: 404, code: 'not_found', message: 'Cannot GET' }, 404);
    await expect(api.getRegistrationStatus()).rejects.toMatchObject({ status: 404 });
    respond({ statusCode: 429, code: 'rate_limited', message: 'slow down' }, 429);
    await expect(api.getRegistrationStatus()).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('submits a registration without a session header and reads no body from the 202', async () => {
    respond(undefined, 202);
    await expect(api.register(REQUEST)).resolves.toBeUndefined();
    expect(`${call().init.method} ${call().url.pathname}`).toBe('POST /api/v1/auth/registration');
    expect(call().init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(call().init.body as string)).toEqual(REQUEST);
  });

  it('surfaces a wrong code and the quota by their codes', async () => {
    respond({ statusCode: 403, code: 'registration_code_invalid', message: 'The registration code is not valid.' }, 403);
    await expect(api.register(REQUEST)).rejects.toMatchObject({ status: 403, code: 'registration_code_invalid' });
    respond({ statusCode: 429, code: 'rate_limited', message: 'slow down' }, 429);
    await expect(api.register(REQUEST)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });
});

// Order matters below: the session ends once per page load.
describe('a disabled account (D19) — the one place the session ends', () => {
  beforeEach(() => vi.stubGlobal('window', { location: { assign } }));

  it('leaves an ordinary 401 to the screen — an expired session is not a disabled account', async () => {
    const error = await apiError(new Response(JSON.stringify({ code: 'unauthorized', message: 'x' }), { status: 401 }));
    await flush();
    expect(error).toBeInstanceOf(ApiError);
    expect(signOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('signs out locally and goes to the sign-in page, once however many calls fail', async () => {
    respond({ statusCode: 401, code: 'account_disabled', message: 'disabled' }, 401);
    const results = await Promise.allSettled([api.me(), api.listUsersPage()]);
    await flush();
    for (const r of results) expect(r).toMatchObject({ status: 'rejected', reason: { status: 401, code: 'account_disabled' } });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(ACCOUNT_DISABLED_PATH);
  });
});

describe('work handover client', () => {
  it('preserves the item revision and cursor for a pending package', async () => {
    const item = { id: 'item', revision: 3, target: { kind: 'package', id: 'batch' }, assigneeId: null };
    respond({ items: [item], limit: 1, nextCursor: 'next' });
    expect(await api.pendingHandovers({ limit: 1 })).toEqual({ items: [item], limit: 1, nextCursor: 'next' });
    expect(call().url.pathname).toBe('/api/v1/work-handovers/pending');
  });

  it.each([{}, { handover: { scopes: [], assignments: [] } }])('reads both user response shapes', async extra => {
    const user = { id: 'user', ...extra };
    respond(user);
    expect(await api.disableUser('user')).toEqual(user);
  });

  it.each(['handover_revision_conflict', 'handover_recipient_ineligible'])('preserves %s', async (code) => {
    respond({ code, message: 'Assignment refused' }, 409);
    await expect(api.assignHandover('item', { revision: 2, recipientId: 'recipient' }))
      .rejects.toMatchObject({ code, status: 409 });
  });

  it('pages the transferable items and posts a reasoned transfer as sent', async () => {
    const item = { target: { kind: 'record', id: 'rec' }, completion: 'coverage_only', status: 'approved', categories: ['Electricity'] };
    respond({ items: [item], limit: 1, nextCursor: null });
    expect(await api.transferableHandovers({ limit: 1 })).toEqual({ items: [item], limit: 1, nextCursor: null });
    expect(call().url.pathname).toBe('/api/v1/work-handovers/transferable');
    respond({ target: item.target, generation: 3, itemId: null }, 201);
    expect(await api.transferHandover({ target: { kind: 'record', id: 'rec' }, reason: 'Author left' }))
      .toEqual({ target: item.target, generation: 3, itemId: null });
    expect(call(1).url.pathname).toBe('/api/v1/work-handovers/transfers');
    expect(call(1).init?.method).toBe('POST');
    expect(JSON.parse(String(call(1).init?.body))).toEqual({ target: { kind: 'record', id: 'rec' }, reason: 'Author left' });
  });

  it.each([
    { action: 'disable' as const },
    { action: 'replace_grant' as const, grant: { subsidiaryIds: ['co'], categories: ['Electricity' as const], role: 'standard_user' as const } },
  ])('posts the impact preview as sent ($action) and returns it', async (body) => {
    const impact = { items: [{ target: { kind: 'record', id: 'rec' } }], scopes: [{ subsidiaryId: 'co', category: 'Electricity', outcome: 'transferred' }] };
    respond(impact);
    expect(await api.handoverImpact('user', body)).toEqual(impact);
    expect(call().url.pathname).toBe('/api/v1/users/user/handover-impact');
    expect(call().init?.method).toBe('POST');
    expect(JSON.parse(String(call().init?.body))).toEqual(body);
  });

  it('pages the caller\'s assigned work, narrowed to a company, and drops unknown keys', async () => {
    const item = { id: 'item', revision: 2, target: { kind: 'record', id: 'rec' }, assigneeId: 'me', status: 'rejected', reviewNote: 'Fix the unit' };
    respond({ items: [item], limit: 10, nextCursor: null });
    const params = { limit: 10, cursor: 'c1', subsidiaryId: 'co', status: 'draft' } as Parameters<typeof api.assignedHandovers>[0];
    expect(await api.assignedHandovers(params)).toEqual({ items: [item], limit: 10, nextCursor: null });
    expect(call().url.pathname).toBe('/api/v1/work-handovers/assigned');
    expect(Object.fromEntries(call().url.searchParams)).toEqual({ limit: '10', cursor: 'c1', subsidiaryId: 'co' });
  });

  it('pages an item\'s eligible recipients without a company filter', async () => {
    const recipient = { id: 'u2', displayName: 'Operator Two' };
    respond({ items: [recipient], limit: 5, nextCursor: 'n' });
    const params = { limit: 5, subsidiaryId: 'co' } as Parameters<typeof api.handoverRecipients>[1];
    expect(await api.handoverRecipients('item', params)).toEqual({ items: [recipient], limit: 5, nextCursor: 'n' });
    expect(call().url.pathname).toBe('/api/v1/work-handovers/item/recipients');
    expect(Object.fromEntries(call().url.searchParams)).toEqual({ limit: '5' });
  });

  it('keeps the current revision of a revision conflict when the API sends it, and none when it does not', async () => {
    respond({ statusCode: 409, code: 'handover_revision_conflict', message: 'Changed', params: { currentRevision: 7 } }, 409);
    await expect(api.assignHandover('item', { revision: 6, recipientId: 'r' }))
      .rejects.toMatchObject({ code: 'handover_revision_conflict', status: 409, params: { currentRevision: 7 } });
    respond({ statusCode: 409, code: 'handover_revision_conflict', message: 'Changed' }, 409);
    const error = await api.assignHandover('item', { revision: 6, recipientId: 'r' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'handover_revision_conflict', status: 409 });
    expect((error as ApiError).params).toBeUndefined();
  });

  it('preserves handover_transfer_refused and its cause', async () => {
    respond({ code: 'handover_transfer_refused', message: 'Refused', params: { cause: 'central_grant_remains' } }, 409);
    await expect(api.transferHandover({ target: { kind: 'package', id: 'batch' }, reason: 'x' }))
      .rejects.toMatchObject({ code: 'handover_transfer_refused', status: 409, params: { cause: 'central_grant_remains' } });
  });
});
