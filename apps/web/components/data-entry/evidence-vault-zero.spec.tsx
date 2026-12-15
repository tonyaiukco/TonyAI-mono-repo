// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '@/messages';
import { evidenceCell } from '@/lib/records-table-view';
import { type ActivityRecordDTO, isTrueZero, needsEvidenceBeforeSubmit } from '@/lib/types';
import { EvidenceVault } from './evidence-vault';

vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: { listEvidencePage: vi.fn(async () => ({ items: [], nextCursor: null })) },
}));

it.each(['en', 'tr'] as const)(
  'keeps the saved vault, table and submission gate aligned in %s',
  async (locale) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (saved: ActivityRecordDTO | null) =>
      act(async () =>
        root.render(
          <IntlProvider locale={locale} messages={MESSAGES[locale]} timeZone="UTC">
            <EvidenceVault saved={saved} category={saved?.category ?? 'Electricity'} canManage />
          </IntlProvider>,
        ),
      );
    const note = () => host.querySelector('[data-testid="evidence-required-note"]') !== null;
    async function check(category: string, activityValue: number, parameters: unknown, zero: boolean) {
      const saved = {
        id: 'same',
        category,
        activityValue,
        parameters,
        status: 'draft',
        evidenceCount: 0,
      } as ActivityRecordDTO;
      await render(saved);
      expect(isTrueZero(saved)).toBe(zero);
      expect(needsEvidenceBeforeSubmit(saved)).toBe(!zero);
      expect(evidenceCell(saved).kind).toBe(zero ? 'count' : 'missing');
      expect(note()).toBe(!zero);
    }
    try {
      await render(null);
      expect(note()).toBe(true);
      await check('Electricity', 0, null, true);
      await check('Electricity', 0, { selfGeneratedKwh: 1 }, false);
      await check('Electricity', 1, null, false);
      for (const category of ['Refrigerants', 'Fire Suppression']) {
        // Saved zero inputs only. Positive capacity with zero refill remains unresolved.
        await check(category, 0, { equipment: [{ refillKg: 0 }, { refillKg: 0 }] }, true);
        await check(category, 0, { equipment: [{ refillKg: 0 }, { refillKg: 1 }] }, false);
        await check(category, 0, { equipment: [] }, false);
        await check(category, 0, { equipment: [{}] }, false);
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
