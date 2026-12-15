'use client';
import { useState, useEffect, useRef, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { api, ApiError } from '@/lib/api';
import { useRecordWords, useStableErrorToast } from '@/lib/i18n/hooks';
import {
  dashboardObligationKey,
  type DashboardCell,
  type DashboardDetails,
  type DashboardRow,
  type ReportingContext,
  type DashboardObligation,
} from '@/lib/types';
import { dashboardEntryLink } from '@/lib/dashboard-entry-link';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { LoadMoreButton } from '@/components/ui/load-more-button';
import { fraction } from '@/lib/dashboard-calendar';

export function AnnualSheet({
  row,
  cell,
  context,
  close,
  refresh,
}: {
  row: DashboardRow;
  cell: DashboardCell;
  context: ReportingContext;
  close: () => void;
  refresh: (silent?: boolean) => void;
}) {
  const t = useTranslations('dashboard.annual'),
    words = useRecordWords(),
    show = useStableErrorToast(),
    router = useRouter();
  const [reset, announce] = useState(false);
  const [page, set] = useState<DashboardDetails>();
  const [failed, fail] = useState(false),
    [busy, loading] = useState(false);
  const seq = useRef(0),
    lock = useRef(false);
  const load = useCallback(
    async (cursor?: string) => {
      if (lock.current) return;
      const id = ++seq.current;
      lock.current = true;
      loading(true);
      fail(false);
      try {
        const { data } = await api.dashboardDetails(context, {
          rowId: row.rowId,
          rowKind: row.rowKind,
          displayCategory: cell.displayCategory,
          cursor,
        });
        if (id === seq.current)
          set((prev) =>
            cursor && prev
              ? {
                  ...data,
                  missing: prev.missing.concat(data.missing),
                  pending: prev.pending.concat(data.pending),
                }
              : data,
          );
      } catch (e) {
        if (id !== seq.current) return;
        if (cursor && e instanceof ApiError && e.code === 'dashboard_cursor_stale') {
          set(undefined);
          announce(true);
          refresh(true);
          return;
        }
        if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          set(undefined);
          if (e.status === 401) router.push('/login');
        }
        fail(true);
        show(e);
      } finally {
        if (id === seq.current) {
          lock.current = false;
          loading(false);
        }
      }
    },
    [cell, context, row, refresh, router, show],
  );
  useEffect(() => {
    let active = true;
    set(undefined);
    void Promise.resolve().then(() => {
      if (active) void load();
    });
    return () => {
      active = false;
      seq.current += 1;
      lock.current = false;
    };
  }, [load]);
  function item(x: DashboardObligation, pending: boolean) {
    const text = [
      x.subsidiaryName,
      x.locationName,
      words.category(x.category),
      words.activity(x.category, x.activityType),
      x.reportingYear,
      words.period(x.period),
      pending ? (x.reason ? t('evidence') : '') : x.reason ? t(`reason.${x.reason}`) : '',
      'requiredInput' in x && x.requiredInput ? t(x.requiredInput) : '',
      !pending && x.entry !== 'eligible'
        ? t(x.entry === 'read_only' ? 'entry.readOnly' : 'entry.reopenRequired')
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <li key={dashboardObligationKey(x)} className="border-b py-3 wrap-anywhere">
        {!pending && x.entry === 'eligible' ? (
          <Link prefetch={false} className="text-primary underline" href={dashboardEntryLink(x)}>
            {text}
          </Link>
        ) : (
          text
        )}
      </li>
    );
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent
        className="flex w-full flex-col bg-white sm:max-w-lg"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <SheetHeader>
          <SheetTitle className="wrap-anywhere">
            {row.name} · {words.category(cell.displayCategory)}
          </SheetTitle>
          <SheetDescription>
            {context.year} · {t('year')} · {fraction(cell, true)}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 text-sm" aria-live="polite">
          {reset && <p role="status">{t('reset')}</p>}
          {page &&
            (['missing', 'pending'] as const).map((k) => (
              <section className="mb-5" key={k}>
                <h3 className="font-semibold">{t(k === 'pending' ? 'pending' : 'gaps')}</h3>
                <ul>{page[k].map((x) => item(x, k === 'pending'))}</ul>
                {!page[k].length && !page.nextCursor && t('none')}
              </section>
            ))}
          {busy && '…'}
          {failed && (
            <button onClick={() => load(page?.nextCursor ?? undefined)}>
              {t('error')} {t('retry')}
            </button>
          )}
        </div>
        <div className="p-3">
          <LoadMoreButton
            hasMore={!!page?.nextCursor && !failed}
            loading={busy}
            label={t('more')}
            onClick={() => load(page?.nextCursor ?? undefined)}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}
