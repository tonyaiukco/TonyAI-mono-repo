'use client';

import { useAuthStore } from "@/lib/store";
import { can } from "@/lib/types";
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { OFFERED_LOCATION_TYPES, type OfferedLocationType } from '@/lib/types';
import { useTranslations } from 'use-intl';
import { historyNodeLabel } from '@/lib/retired-nodes';
import { useErrorToast } from '@/lib/i18n/hooks';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { LocationDTO, SubsidiaryDTO } from '@/lib/types';
import { locationFormPayload, type LocationForm } from '@/lib/locations-view';

interface LocationsPanelProps {
  /** Non-null here, unlike the drawer: the panel only renders inside a chosen
   *  subsidiary. The drawer keeps the nullable prop as its open/closed signal. */
  subsidiary: SubsidiaryDTO;
  locations: LocationDTO[];
  /** A masterkey, or a super_admin of the company, adds, edits and deletes. */
  canManage: boolean;
  feedback?: { current: () => boolean; showError: (error: unknown) => void };
  /** Called after any successful mutation so the parent can refetch. */
  onChanged: () => Promise<void> | void;
}

const emptyForm: LocationForm = { name: '', locationType: '', city: '' };

/**
 * A company's locations (Phase 3, Bug Report v5 item 09): the list, and a form
 * of name, type and an optional city. A new location takes its company's
 * geography on the server, so the form asks for none; a location stored
 * without a type is saved without choosing one. Shared by the company page and
 * the setup wizard's location step — one body, one set of tests.
 */
export function LocationsPanel({
  subsidiary,
  locations,
  canManage,
  onChanged,
  feedback,
}: LocationsPanelProps) {
  const t = useTranslations('subsidiaries');
  const tCommon = useTranslations('common');
  const defaultError = useErrorToast();
  const showError = feedback?.showError ?? defaultError;
  const canRename = useAuthStore((state) => can(state.user?.role, 'tree.restructure'));
  const [form, setForm] = useState<LocationForm>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Reset the form whenever the panel targets another company.
  useEffect(() => {
    setForm(emptyForm);
    setEditingId(null);
  }, [subsidiary.id]);

  function startEdit(loc: LocationDTO) {
    setEditingId(loc.id);
    setForm({ name: loc.name, locationType: loc.locationType ?? '', city: loc.city ?? '' });
  }

  function cancelEdit() {
    setEditingId(null);
    setForm(emptyForm);
  }

  async function persist() {
    const editing = editingId ? locations.find((l) => l.id === editingId) ?? null : null;
    const payload = locationFormPayload(form, editing);
    if (payload.refusal) {
      toast.error(t(`locations.${payload.refusal}`));
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.updateLocation(editing.id, payload.update);
      } else {
        await api.createLocation({ subsidiaryId: subsidiary.id, ...payload.create });
      }
      if (feedback && !feedback.current()) return;
      toast.success(t(editing ? 'locations.updated' : 'locations.added'));
      cancelEdit();
      await onChanged();
    } catch (e) {
      showError(e);
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deletingId) return;
    try {
      await api.deleteLocation(deletingId);
      if (feedback && !feedback.current()) return;
      toast.success(t('locations.deleted'));
      if (editingId === deletingId) cancelEdit();
      await onChanged();
    } catch (e) {
      showError(e);
    } finally {
      setDeletingId(null);
    }
  }

  // A stored location without a type keeps "no type" until one is chosen; a
  // stored earlier type stays shown as stored and is not offered again.
  const editingType = editingId ? locations.find((l) => l.id === editingId)?.locationType ?? null : null;
  const retiredType = editingType && !(OFFERED_LOCATION_TYPES as readonly string[]).includes(editingType) ? editingType : null;

  return (
    <>
      <div className="mt-6 space-y-6" data-testid="locations-panel">
        <h3 className="text-sm font-semibold text-foreground">{t('locations.heading')}</h3>
        {locations.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t('locations.empty')}
          </p>
        ) : (
          <div className="space-y-2">
            {locations.map((loc) => (
              <div
                key={loc.id}
                data-testid="location-row"
                className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card p-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {/* A retired location keeps its history here, marked inactive (phase3-round2 PR2). */}
                    {historyNodeLabel(loc.name, loc, tCommon('inactive'))}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[loc.locationType ? t(`locations.types.${loc.locationType}`) : null, loc.city]
                      .filter((part): part is string => !!part)
                      .join(' · ')}
                  </p>
                </div>
                {canManage && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => startEdit(loc)}
                      aria-label={t('locations.edit')}
                    >
                      <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => setDeletingId(loc.id)}
                      aria-label={t('locations.delete')}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Never for a sector group, which holds no location (TA021). */}
        {subsidiary.nodeType === 'sector_group' ? (
          <p className="border-t border-border pt-4 text-xs text-muted-foreground" data-testid="sector-group-no-facility">
            {t('tree.noFacilitySectorGroup')}
          </p>
        ) : canManage ? (
          <div className="space-y-4 border-t border-border pt-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-medium">
                {editingId ? t('locations.editTitle') : t('locations.addTitle')}
              </h4>
              {editingId && (
                <Button variant="ghost" size="sm" onClick={cancelEdit} className="h-7 gap-1 px-2 text-xs">
                  <X className="h-3 w-3" />
                  {t('locations.cancelEdit')}
                </Button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor={`location-name-${subsidiary.id}`}>{t('locations.name')}</Label>
                <Input
                  id={`location-name-${subsidiary.id}`}
                  readOnly={editingId !== null && !canRename}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={t('locations.namePlaceholder')}
                />
              </div>
              <div className="space-y-2">
                <Label>{t('locations.type')}</Label>
                <Select
                  value={form.locationType}
                  onValueChange={(v) => setForm({ ...form, locationType: v as OfferedLocationType })}
                >
                  <SelectTrigger aria-label={t('locations.type')}>
                    <SelectValue placeholder={t('locations.typePlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {retiredType && (
                      <SelectItem value={retiredType} disabled>
                        {t(`locations.types.${retiredType}`)}
                      </SelectItem>
                    )}
                    {OFFERED_LOCATION_TYPES.map((type) => (
                      <SelectItem key={type} value={type}>
                        {t(`locations.types.${type}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`location-city-${subsidiary.id}`}>{t('locations.city')}</Label>
                <Input
                  id={`location-city-${subsidiary.id}`}
                  value={form.city}
                  onChange={(e) => setForm({ ...form, city: e.target.value })}
                  placeholder={t('locations.cityPlaceholder')}
                />
              </div>
            </div>
            <Button onClick={persist} disabled={saving} variant="outline" className="gap-2">
              <Plus className="h-4 w-4" />
              {saving ? tCommon('saving') : editingId ? t('locations.save') : t('locations.add')}
            </Button>
          </div>
        ) : (
          <p className="border-t border-border pt-4 text-xs text-muted-foreground">
            {t('locations.readOnly')}
          </p>
        )}
      </div>

      <AlertDialog open={!!deletingId} onOpenChange={() => setDeletingId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('locations.deleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('locations.deleteBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t('locations.deleteConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
