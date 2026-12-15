'use client';
import { useState, useRef, useEffect } from 'react';
import { useTranslations } from 'use-intl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useWriteIdentity } from '@/lib/use-write-identity';
import { useErrorToast } from '@/lib/i18n/hooks';
import { api, ApiError } from '@/lib/api';
import { DASHBOARD_REFRESH } from '@/lib/dashboard-navigation';
import { isOperatingMonth, type LocationClosure, type LocationDTO } from '@/lib/types';
import { operatingBounds } from '@/lib/location-closure';
type Action = LocationClosure['actions'][number];
export function LocationMenu({
  id,
  name,
  parent,
  closure,
  onChanged,
  onDelete,
  preview,
  canDelete = false,
  deletionDenied = false,
}: {
  id: string;
  name: string;
  parent: string;
  closure?: LocationClosure;
  onChanged: () => void;
  onDelete?: () => void;
  preview?: (open: boolean) => void;
  canDelete?: boolean;
  deletionDenied?: boolean;
}) {
  const t = useTranslations('subsidiaries.closure'),
    menu = useTranslations('companySelection');
  const trigger = useRef<HTMLButtonElement>(null);
  const [intent, set] = useState<{ action: Action; identity: () => boolean; site: LocationDTO }>();
  const [value, choose] = useState('');
  const [busy, loading] = useState(false);
  const lock = useRef(false),
    live = useRef(false);
  const current = useWriteIdentity(),
    show = useErrorToast();
  useEffect(() => {
    live.current = true;
    set(undefined);
    loading(false);
    return () => {
      live.current = false;
    };
  }, [current, id, parent]);
  if (!canDelete && !closure?.actions.length) return null;
  function dismiss() {
    set(undefined);
    trigger.current?.focus();
  }
  async function start(action: Action) {
    if (lock.current || !current()) return;
    lock.current = true;
    try {
      const sites = await api.listLocations(parent, { includeRetired: true });
      if (!live.current || !current()) return;
      const site = sites.find((s) => s.id === id && s.subsidiaryId === parent);
      if (
        !site?.closure ||
        !site.closure.actions.some((a) => a === action) ||
        site.closure.lastOperatingMonth !== closure?.lastOperatingMonth
      ) {
        show(
          new ApiError(
            'Location changed',
            site ? 409 : 404,
            site ? 'location_closure_conflict' : 'location_not_found',
          ),
        );
        onChanged();
        return;
      }
      choose('');
      set({ action, identity: current, site });
    } catch (e) {
      if (live.current && current()) {
        show(e);
        onChanged();
      }
    } finally {
      lock.current = false;
    }
  }
  const bounds = intent && operatingBounds(intent.site);
  const reopening = intent?.action === 'reopen';
  const valid =
    reopening || (bounds && isOperatingMonth(value) && value >= bounds.min && value <= bounds.max);
  async function apply() {
    if (
      lock.current ||
      !valid ||
      !intent ||
      !intent.identity() ||
      !closure?.actions.some((a) => a === intent.action)
    )
      return;
    lock.current = true;
    loading(true);
    try {
      if (reopening)
        await api.reopenLocation(id, { expectedLastOperatingMonth: intent.site.closure!.lastOperatingMonth });
      else if (intent.action === 'confirm')
        await api.confirmLocationClosure(id, { lastOperatingMonth: value });
      else await api.closeLocation(id, { lastOperatingMonth: value });
      if (live.current && current()) window.dispatchEvent(new Event(DASHBOARD_REFRESH));
    } catch (e) {
      if (live.current && current()) show(e);
    } finally {
      lock.current = false;
      if (live.current && current()) {
        loading(false);
        dismiss();
        onChanged();
      }
    }
  }
  return (
    <>
      <DropdownMenu onOpenChange={preview}>
        <DropdownMenuTrigger ref={trigger} aria-label={menu('visibility.actions', { name })} className="p-3">
          •••
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {closure?.actions.map((action) => (
            <DropdownMenuItem key={action} onSelect={() => void start(action)}>
              {t(action === 'reopen' ? 'reopen' : 'close')}
            </DropdownMenuItem>
          ))}
          {canDelete && !onDelete && !closure?.actions.length && (
            <DropdownMenuItem disabled>
              {menu(deletionDenied ? 'deletion.forbidden' : 'deletion.loading')}
            </DropdownMenuItem>
          )}
          {onDelete && <DropdownMenuItem onSelect={onDelete}>{menu('deletion.remove')}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {intent && intent.identity === current && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) dismiss();
          }}
        >
          <DialogContent
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              trigger.current?.focus();
            }}
          >
            <DialogTitle>{t(reopening ? 'reopen' : 'question')}</DialogTitle>
            <DialogDescription>{name}</DialogDescription>
            {!reopening && (
              <input
                className="rounded-md border p-2"
                type="month"
                aria-label={t('question')}
                {...bounds}
                value={value}
                onChange={(e) => choose(e.target.value)}
              />
            )}
            <Button disabled={busy || !valid} onClick={apply}>
              {t(reopening ? 'reopen' : 'close')}
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
