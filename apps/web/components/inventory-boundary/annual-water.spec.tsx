// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api';
import { useAuthStore, useReportingContextStore } from '@/lib/store';
import type { AuthUser } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { AnnualWater } from './annual-water';

vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: { setAnnualWater: vi.fn(), currentDeclaration: vi.fn() },
}));
vi.mock('@/lib/i18n/hooks', () => ({ useErrorToast: () => vi.fn() }));

it('does not reuse consent across memberships, retry a refusal or create a declaration', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const guard = { current: false };
  const store = useReportingContextStore.getState();
  const write = vi.mocked(api.setAnnualWater);
  const render = async (id: string, expected?: boolean) =>
    act(async () =>
      root.render(
        <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
          <AnnualWater
            key={id}
            name={id}
            id={id}
            year={2025}
            guard={guard}
            blocked={false}
            expected={expected}
            update={vi.fn()}
          />
        </IntlProvider>,
      ),
    );
  const exclude = async () =>
    act(async () => {
      const select = host.querySelector('select')!;
      select.value = 'false';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  try {
    useAuthStore.setState({ user: { id: 'reader' } as AuthUser, loaded: true });
    store.selectMembership('reader', 'A', 'org');
    await render('missing');
    expect(host.textContent).toContain('Declaration unavailable');
    expect(host.querySelector('select')).toBeNull();
    write.mockResolvedValueOnce({
      subsidiaryId: 'A',
      reportingYear: 2025,
      status: 'confirmation_required',
      selected: false,
      affectedRecords: 2,
    });
    await render('A', true);
    await exclude();
    expect(write).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Records affected: 2');
    await act(async () => store.selectMembership('reader', 'B', 'org'));
    expect(host.querySelector('[role=alert]')).toBeNull();
    const switchView = (userId: string, companyId: string) => act(async () => {
      const user = {
        id: userId, selectedMembership: companyId,
        memberships: [{ key: companyId, kind: 'company', subsidiaryId: companyId, role: 'standard_user' }],
      } as AuthUser;
      useAuthStore.setState({ user, loaded: true });
    });
    for (const [userId, companyId] of [['reader', 'C'], ['other', 'C']]) {
      write.mockResolvedValueOnce({
        subsidiaryId: 'A', reportingYear: 2025, status: 'confirmation_required', selected: false, affectedRecords: 3,
      });
      await exclude();
      expect(host.querySelector('[role=alert]')).not.toBeNull();
      await switchView(userId, companyId);
      expect(host.querySelector('[role=alert]')).toBeNull();
    }
    for (const [code, message] of [
      ['boundary_not_found', 'Declaration unavailable'],
      ['subsidiary_not_found', 'Company unavailable'],
    ] as const) {
      write.mockRejectedValueOnce(new ApiError(code, 404, code));
      await render(code, true);
      await exclude();
      expect(host.textContent).toContain(message);
      expect(host.querySelector('select')).toBeNull();
    }
    expect(write).toHaveBeenCalledTimes(5);
    expect(api.currentDeclaration).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    store.clear();
    useAuthStore.getState().clear();
    vi.unstubAllGlobals();
  }
});
