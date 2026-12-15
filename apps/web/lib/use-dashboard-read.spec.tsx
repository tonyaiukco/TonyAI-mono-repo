// @vitest-environment jsdom
import { act, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useDashboardRead } from './use-dashboard-read';

const router = { push: vi.fn() };
const show = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('./i18n/hooks', () => ({ useStableErrorToast: () => show }));

it('clears results and ignores late responses even when switching back to the first selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const answers: Array<(data: string) => void> = [];
  function Read({ selection }: { selection: string }) {
    const read = useCallback(
      () =>
        new Promise<string>((resolve) => {
          answers.push((data) => resolve(selection + data));
        }),
      [selection],
    );
    const { data } = useDashboardRead(read);
    return <span>{data}</span>;
  }
  const select = (selection: string) => act(async () => root.render(<Read selection={selection} />));
  try {
    await select('A');
    await select('B');
    await select('A');
    await act(async () => answers[2](' current'));
    await act(async () => {
      answers[1](' previous');
      answers[0](' previous');
    });
    expect(host.textContent).toBe('A current');
    await select('C');
    expect(host.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
