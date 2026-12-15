import { useRef, useState, useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { ApiError } from './api';
import { useStableErrorToast } from './i18n/hooks';

// Each read owns its request sequence so a slow chart cannot delay the annual table.
export function useDashboardRead<T>(read: () => Promise<T>) {
  const [result, set] = useState<{ source: typeof read; data?: T; error?: boolean }>();
  const show = useStableErrorToast();
  const router = useRouter();
  const seq = useRef(0);
  const busy = useRef(false);
  const load = useCallback(
    (silent = false) => {
      if (silent && busy.current) return;
      const id = ++seq.current;
      busy.current = true;
      if (!silent) set(undefined);
      void read()
        .then((data) => {
          if (id === seq.current) set({ source: read, data });
        })
        .catch((e) => {
          if (id !== seq.current) return;
          set({ source: read, error: true });
          if (e instanceof ApiError && e.status === 401) router.push('/login');
          else show(e);
        })
        .finally(() => {
          if (id === seq.current) busy.current = false;
        });
    },
    [read, router, show],
  );
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) load();
    });
    return () => {
      active = false;
      seq.current += 1;
      busy.current = false;
    };
  }, [load]);
  return { load, ...(result?.source === read ? result : {}) };
}
