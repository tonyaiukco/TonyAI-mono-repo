"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { api } from "@/lib/api";
import {
  columnSetOf,
  columnSetUpdate,
  groupMappings,
  mappingAnswerValue,
  mappingAnswers,
  mappingEntityOptions,
  mappingUpdateFor,
} from "@/lib/bulk-mappings-view";
import type { BulkColumnChoice } from "@/lib/bulk-requests";
import { useErrorToast, useStableErrorToast } from "@/lib/i18n/hooks";
import {
  BULK_NOT_FUEL,
  BULK_OUT_OF_SCOPE,
  BULK_SKIP_ANSWER,
  LOCALE_FORMAT_TAGS,
  bulkDefinitionFor,
  type AuthUser,
  type BulkMappingDTO,
  type Locale,
} from "@/lib/types";
import type { useBulkEntities } from "./use-bulk-entities";

function without<V>(map: Record<string, V>, key: string): Record<string, V> {
  const next = { ...map };
  delete next[key];
  return next;
}

type FieldKey = "entity" | "plate" | "fuel" | "quantity" | "period" | "usage" | "recordNo" | "invoiceNo";

/**
 * "Kayıtlı eşleştirmeler" (spec `bulk-upload` "A masterkey and a central
 * reporter manage the saved choices"): the organisation's saved choices of
 * the category, each corrected or deleted in place. The API writes one audit
 * row per correction and deletion, and refuses anyone else.
 */
export function SavedMappings({
  open,
  onOpenChange,
  category,
  user,
  entities,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  category: string;
  user: Pick<AuthUser, "access" | "selectedMembership"> | null;
  /** The reader's companies and locations (`useBulkEntities`), the targets a saved name may be corrected to. */
  entities: Pick<ReturnType<typeof useBulkEntities>, "companies" | "locations">;
}) {
  const t = useTranslations("bulkFlow");
  const tCategories = useTranslations("categories");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const loadError = useStableErrorToast();
  const [mappings, setMappings] = useState<BulkMappingDTO[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [columnDrafts, setColumnDrafts] = useState<Record<string, Record<string, string>>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<BulkMappingDTO | null>(null);

  const load = useCallback(async () => {
    try {
      setMappings(await api.listBulkMappings(category));
    } catch (error) {
      loadError(error);
      setMappings([]);
    }
  }, [category, loadError]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const options = useMemo(
    () => mappingEntityOptions(entities.companies, entities.locations, user, category),
    [entities.companies, entities.locations, user, category],
  );
  const definition = bulkDefinitionFor(category);
  const columnFields = (definition?.fields ?? []).filter((f) => f.kind !== "automatic").map((f) => f.key);
  const date = new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], { dateStyle: "medium" });

  function replace(updated: BulkMappingDTO) {
    setMappings((list) => (list ?? []).map((m) => (m.id === updated.id ? updated : m)));
  }

  async function save(m: BulkMappingDTO) {
    let body;
    if (m.kind === "column_set") {
      const edited = columnDrafts[m.id] ?? {};
      const columns: BulkColumnChoice = { ...columnSetOf(m) };
      for (const [field, text] of Object.entries(edited)) columns[field] = text.trim() === "" ? null : Number(text);
      body = columnSetUpdate(columns);
      if (!body) {
        toast.error(t("mappings.columnInvalid"));
        return;
      }
    } else {
      body = mappingUpdateFor(m, drafts[m.id] ?? "");
      if (!body) return;
    }
    setSaving(m.id);
    try {
      replace(await api.updateBulkMapping(m.id, body));
      setDrafts((d) => without(d, m.id));
      setColumnDrafts((d) => without(d, m.id));
      toast.success(t("mappings.updated"));
    } catch (error) {
      showError(error);
    } finally {
      setSaving(null);
    }
  }

  async function remove(m: BulkMappingDTO) {
    setSaving(m.id);
    try {
      await api.deleteBulkMapping(m.id);
      setMappings((list) => (list ?? []).filter((x) => x.id !== m.id));
      toast.success(t("mappings.deleted"));
    } catch (error) {
      showError(error);
    } finally {
      setSaving(null);
      setDeleting(null);
    }
  }

  function answerLabel(m: BulkMappingDTO, value: string): string {
    if (m.kind === "usage") return t(`usages.${value as "on_road"}`);
    if (value === BULK_NOT_FUEL) return t("values.notFuel");
    if (value === BULK_SKIP_ANSWER) return t("values.skipRow");
    return t(`fuels.${value as "diesel"}`);
  }

  const nameOf = (m: BulkMappingDTO) => (m.kind === "column_set" ? t("mappings.columnSet", { hash: m.key.slice(0, 8) }) : m.key);

  function editor(m: BulkMappingDTO) {
    const busy = saving === m.id;
    if (m.kind === "column_set") {
      const current = columnSetOf(m);
      const edited = columnDrafts[m.id] ?? {};
      return (
        <div className="grid grid-cols-2 gap-2">
          {columnFields.map((field) => (
            <label key={field} className="space-y-0.5 text-xs">
              <span className="text-muted-foreground">{t(`fields.${field as FieldKey}`)}</span>
              <Input
                inputMode="numeric"
                className="h-8"
                value={edited[field] ?? (current[field] != null ? String(current[field]) : "")}
                disabled={busy}
                onChange={(e) => setColumnDrafts((d) => ({ ...d, [m.id]: { ...(d[m.id] ?? {}), [field]: e.target.value } }))}
              />
            </label>
          ))}
        </div>
      );
    }
    const value = drafts[m.id] ?? mappingAnswerValue(m);
    return (
      <Select value={value} disabled={busy} onValueChange={(v) => setDrafts((d) => ({ ...d, [m.id]: v }))}>
        <SelectTrigger className="h-8" aria-label={`${nameOf(m)} · ${t("mappings.answer")}`} data-testid="bulk-mapping-answer">
          <SelectValue placeholder={t("values.choose")} />
        </SelectTrigger>
        <SelectContent>
          {m.kind === "entity" ? (
            <>
              {options.map((o) => (
                <SelectItem key={o.key} value={`entity:${o.key}`}>
                  {o.label}
                </SelectItem>
              ))}
              {/* A target outside the reader's list stays shown as saved. */}
              {m.target && m.target !== BULK_OUT_OF_SCOPE && !options.some((o) => `entity:${o.key}` === mappingAnswerValue(m)) && (
                <SelectItem value={mappingAnswerValue(m)}>{m.targetName ?? t("unknownEntity")}</SelectItem>
              )}
              <SelectSeparator />
              <SelectItem value={BULK_OUT_OF_SCOPE}>{t("values.outOfScope")}</SelectItem>
            </>
          ) : (
            mappingAnswers(m).map((a) => (
              <SelectItem key={a} value={a}>
                {answerLabel(m, a)}
              </SelectItem>
            ))
          )}
        </SelectContent>
      </Select>
    );
  }

  const changed = (m: BulkMappingDTO) =>
    m.kind === "column_set" ? Object.entries(columnDrafts[m.id] ?? {}).some(([field, value]) => value !== String(columnSetOf(m)[field] ?? "")) : mappingUpdateFor(m, drafts[m.id] ?? "") !== null;

  useDashboardDirtyForm(open && !!mappings?.some(changed));

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl" data-testid="bulk-mappings-sheet">
        <SheetHeader>
          <SheetTitle>{t("mappings.title")}</SheetTitle>
          <SheetDescription>{t("mappings.description", { category: tCategories(category as "Mobile Combustion") })}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-6">
          {mappings === null ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : mappings.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("mappings.empty")}</p>
          ) : (
            groupMappings(mappings).map((g) => (
              <section key={g.kind} className="space-y-2">
                <h3 className="text-sm font-semibold">{t(`mappings.groups.${g.kind}`)}</h3>
                <div className="divide-y rounded-lg border">
                  {g.items.map((m) => (
                    <div key={m.id} className="space-y-2 p-3" data-testid="bulk-mapping">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-mono text-sm" title={m.key}>
                            {nameOf(m)}
                          </p>
                          <p className="text-xs text-muted-foreground">{t("mappings.savedAt", { date: date.format(new Date(m.updatedAt ?? m.savedAt)) })}</p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-destructive"
                          aria-label={t("mappings.deleteAria", { name: nameOf(m) })}
                          disabled={saving !== null}
                          onClick={() => setDeleting(m)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      <div className="flex items-end gap-2">
                        <div className="flex-1">{editor(m)}</div>
                        <Button type="button" size="sm" className="h-8" disabled={saving !== null || !changed(m)} onClick={() => void save(m)}>
                          {saving === m.id && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                          {t("mappings.save")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))
          )}
        </div>
      </SheetContent>

      <AlertDialog open={deleting !== null} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("mappings.deleteConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("mappings.deleteConfirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving !== null}>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={saving !== null} onClick={() => deleting && void remove(deleting)}>
              {t("mappings.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sheet>
  );
}
