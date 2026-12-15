'use client';
import { useRef, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { api, ApiError } from '@/lib/api';
import { useWriteIdentity } from '@/lib/use-write-identity';
import { useErrorToast } from '@/lib/i18n/hooks';
import { DASHBOARD_REFRESH } from '@/lib/dashboard-navigation';
import { Button } from '@/components/ui/button';
import type { BoundaryDeclarationDTO } from '@/lib/types';

export function AnnualWater({
  id,
  name,
  year,
  expected,
  blocked,
  guard,
  update,
}: {
  id: string;
  name: string;
  year: number;
  expected: boolean | null | undefined;
  blocked: boolean;
  guard: { current: boolean };
  update: (d: BoundaryDeclarationDTO) => void;
}) {
  const t = useTranslations('boundary.water'),
    show = useErrorToast(),
    current = useWriteIdentity();
  const [prompt, confirm] = useState<{ identity: typeof current; count: number }>();
  const count = prompt?.identity === current ? prompt.count : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'missing' | 'unavailable'>();
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    setBusy(false);
    confirm(undefined);
    setError(undefined);
    return () => {
      live.current = false;
    };
  }, [current, expected, id, year]);
  async function write(selected: boolean, consent?: number) {
    if (guard.current || blocked || !current() || expected === undefined || error) return;
    guard.current = true;
    setBusy(true);
    confirm(undefined);
    try {
      const result = await api.setAnnualWater(year, id, {
        selected,
        expectedSelected: expected,
        ...(consent ? { confirmAffectedRecords: consent } : {}),
      });
      if (!live.current || !current()) return;
      if (result.status === 'confirmation_required') {
        confirm({ identity: current, count: result.affectedRecords });
        return;
      }
      window.dispatchEvent(new Event(DASHBOARD_REFRESH));
      const d = await api.currentDeclaration(year);
      if (live.current && current()) update(d);
    } catch (e) {
      if (!live.current || !current()) return;
      show(e);
      if (e instanceof ApiError && e.code === 'subsidiary_not_found') setError('unavailable');
      else if (e instanceof ApiError && e.code === 'boundary_not_found') setError('missing');
      else
        try {
          const d = await api.currentDeclaration(year);
          if (live.current && current()) update(d);
        } catch (reason) {
          if (live.current && current()) {
            setError('unavailable');
            show(reason);
          }
        }
    } finally {
      guard.current = false;
      if (live.current && current()) setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>
        {name} · {t('title')}
      </span>
      {error || expected === undefined ? (
        <span role="status">{t(error ?? 'missing')}</span>
      ) : (
        <>
          <select
            className="rounded-md border p-2"
            aria-label={name + ' · ' + t('title')}
            value={expected === null ? '' : String(expected)}
            onChange={(e) => write(e.target.value === 'true')}
            disabled={busy || blocked || !!count}
          >
            <option disabled value="">
              {t('unset')}
            </option>
            <option value="true">{t('include')}</option>
            <option value="false">{t('exclude')}</option>
          </select>
          {count && (
            <div role="alert" className="flex flex-wrap gap-2">
              {t('confirm', { name, year: String(year), count })}
              <Button disabled={busy || blocked} onClick={() => write(false, count)}>
                {t('exclude')}
              </Button>
              <Button variant="outline" onClick={() => confirm(undefined)}>
                {t('cancel')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
