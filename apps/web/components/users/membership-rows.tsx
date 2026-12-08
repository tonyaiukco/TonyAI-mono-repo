"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Filter, MoreHorizontal, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, ApiError } from "@/lib/api";
import { isStaleCursor } from "@/lib/cursor-pages";
import { useErrorToast } from "@/lib/i18n/hooks";
import {
  appendMembershipRows,
  chooseNoCategory,
  chooseRestoreKind,
  chooseRestoreRole,
  filterMembershipRows,
  initialRestoreDraft,
  membershipNote,
  membershipRowActions,
  membershipRowKey,
  replacePersonRows,
  restoreForm,
  restoreRequest,
  toggleRestoreCategory,
  type MembershipFilter,
  type MembershipReader,
  type RestoreDraft,
} from "@/lib/membership-rows-view";
import {
  CATEGORIES,
  LOCALE_FORMAT_TAGS,
  type CompanyRole,
  type GrantKind,
  type Locale,
  type MembershipRowDTO,
  type MembershipState,
  type UserSummaryDTO,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { WarningLine } from "@/components/users/invite-dialog";

const STATE_STYLES: Record<MembershipState, string> = {
  active: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  invitation_pending: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  invitation_expired: "bg-amber-500/15 text-amber-800 border-amber-500/30",
  access_removed: "bg-slate-500/15 text-slate-600 border-slate-500/30",
};

/**
 * The Users screen's membership rows (phase3-round2 PR2, task 2.3): one row
 * per person and node the reader administers (`GET /users/memberships`), with
 * its state, the invitation's real expiry and only the actions that state
 * allows — re-send and cancel an invitation, restore removed access in one
 * click or through a small form asking what the removal did not record. Every
 * decision is `lib/membership-rows-view.ts`'s; this renders. A 403 is the
 * page's forbidden card (`onForbidden`).
 */
export function MembershipRowsPanel({
  reader,
  names,
  onChanged,
  onForbidden,
  filter = null,
  onClearFilter,
}: {
  reader: MembershipReader | null;
  names: ReadonlyMap<string, string>;
  /** "Manage people" at a tree node: that node's rows alone, with a chip to show every row again (items 22/26). */
  filter?: MembershipFilter | null;
  onClearFilter?: () => void;
  /** A person's access or invitation changed: the people view reads them again. */
  onChanged: () => void;
  onForbidden: () => void;
}) {
  const t = useTranslations("users");
  const locale = useLocale() as Locale;
  const errorToast = useErrorToast();
  const [rows, setRows] = useState<MembershipRowDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<MembershipRowDTO | null>(null);
  const [cancelTarget, setCancelTarget] = useState<MembershipRowDTO | null>(null);
  const loadSeq = useRef(0);

  const formatDate = useMemo(
    () => new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );
  const companyOf = (row: Pick<MembershipRowDTO, "subsidiaryId">) =>
    row.subsidiaryId === null ? t("memberships.organisation") : (names.get(row.subsidiaryId) ?? "—");

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const page = await api.listMembershipsPage();
      if (seq !== loadSeq.current) return;
      setRows(page.items);
      setNextCursor(page.nextCursor);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      if (e instanceof ApiError && e.status === 403) onForbidden();
      else errorToast(e);
      setRows([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [errorToast, onForbidden]);

  useEffect(() => {
    void load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await api.listMembershipsPage({ cursor: nextCursor });
      setRows((list) => appendMembershipRows(list, page.items));
      setNextCursor(page.nextCursor);
    } catch (e) {
      errorToast(e);
      if (isStaleCursor(e)) void load();
    } finally {
      setLoadingMore(false);
    }
  }

  /** Re-send or cancel: the list is read again, as the invitation's row changes state. */
  async function invitationAction(row: MembershipRowDTO, call: () => Promise<UserSummaryDTO>, done: (updated: UserSummaryDTO) => void) {
    setBusyKey(membershipRowKey(row));
    try {
      done(await call());
      onChanged();
      await load();
    } catch (e) {
      errorToast(e);
      // An invitation closed meanwhile (accepted, cancelled elsewhere): show it as it stands.
      if (e instanceof ApiError && (e.code === "invitation_closed" || e.status === 404)) void load();
    } finally {
      setBusyKey(null);
    }
  }

  async function restore(row: MembershipRowDTO, draft: RestoreDraft | null): Promise<boolean> {
    if (!row.removal) return false;
    setBusyKey(membershipRowKey(row));
    try {
      const body = draft ? restoreRequest(reader, row.removal, draft) : { removalId: row.removal.id };
      const updated = await api.restoreAccess(row.profileId, body);
      setRows((list) => replacePersonRows(list, row.profileId, updated));
      toast.success(t("memberships.restored", { name: row.fullName, company: companyOf(row) }));
      onChanged();
      return true;
    } catch (e) {
      errorToast(e);
      // Held again, or restored elsewhere: the person's rows as they stand now.
      if (e instanceof ApiError && (e.code === "membership_exists" || e.status === 404)) void load();
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  const shown = filterMembershipRows(rows, filter);
  const filterName = filter ? (filter.subsidiaryId === null ? t("memberships.organisation") : filter.name) : "";

  return (
    <>
      {filter && (
        <div className="flex flex-wrap items-center gap-2" data-testid="membership-filter">
          <Badge variant="outline" className="gap-1.5 border-primary/30 bg-primary/10 py-1 pl-2 pr-1 text-sm font-medium text-foreground">
            <Filter className="h-3.5 w-3.5 text-primary" aria-hidden />
            <span data-testid="membership-filter-name">{t("memberships.filter.showing", { company: filterName })}</span>
            {onClearFilter && (
              <button
                type="button"
                onClick={onClearFilter}
                className="ml-0.5 rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={t("memberships.filter.clear")}
                data-testid="membership-filter-clear"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </Badge>
        </div>
      )}
      <Card>
        <CardContent className="p-0">
          <Table data-testid="membership-rows">
            <TableHeader>
              <TableRow>
                <TableHead>{t("memberships.columns.person")}</TableHead>
                <TableHead>{t("memberships.columns.company")}</TableHead>
                <TableHead>{t("memberships.columns.role")}</TableHead>
                <TableHead>{t("memberships.columns.state")}</TableHead>
                <TableHead className="w-16 text-right">{t("memberships.columns.actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <TableRow key={i}>
                    <TableCell colSpan={5}>
                      <Skeleton className="h-6 w-full" />
                    </TableCell>
                  </TableRow>
                ))
              ) : shown.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground" data-testid="membership-rows-empty">
                    {filter && rows.length > 0 ? t("memberships.filter.empty", { company: filterName }) : t("memberships.empty")}
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((row) => {
                  const key = membershipRowKey(row);
                  const note = membershipNote(row);
                  const actions = membershipRowActions(reader, row);
                  const noCompany = row.state === "active" && row.subsidiaryId === null && (row.role === "standard_user" || row.role === "super_admin");
                  const company = noCompany ? t("noAccess") : companyOf(row);
                  return (
                    <TableRow key={key} className={cn(row.state === "access_removed" && "opacity-80")} data-testid="membership-row">
                      <TableCell>
                        <div className="font-medium">{row.fullName}</div>
                        <div className="text-xs text-muted-foreground">{row.email}</div>
                      </TableCell>
                      <TableCell className="text-sm">
                        <div>{company}</div>
                        {row.kind === "central_reporter" && (
                          <div className="text-xs text-muted-foreground">{t("memberships.centralReporter")}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">{row.role ? t(`roles.${row.role}`) : t("roleUnknown")}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={STATE_STYLES[row.state]} data-testid="membership-state">
                          {noCompany ? t("noAccess") : t(`memberships.state.${row.state}`)}
                        </Badge>
                        {note && (
                          <div
                            className={cn("mt-1 text-xs", row.state === "invitation_expired" ? "text-amber-700" : "text-muted-foreground")}
                            data-testid="membership-note"
                          >
                            {note.key === "memberships.legacyLink" ? t(note.key) : t(note.key, { date: formatDate.format(new Date(note.date)) })}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {actions.menu && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={busyKey === key}
                                aria-label={t("memberships.actionsFor", { name: row.fullName, company })}
                              >
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {actions.resend && (
                                <DropdownMenuItem
                                  onSelect={() =>
                                    void invitationAction(row, () => api.resendInvitation(row.profileId), (u) => {
                                      if (u.invitation?.status === "sent") toast.success(t("resent", { email: u.email }));
                                      else toast.warning(t("invitedNotDelivered", { email: u.email }));
                                    })
                                  }
                                >
                                  {t("memberships.resend")}
                                </DropdownMenuItem>
                              )}
                              {actions.cancel && (
                                <DropdownMenuItem className="text-destructive" onSelect={() => setCancelTarget(row)}>
                                  {t("memberships.cancel")}
                                </DropdownMenuItem>
                              )}
                              {actions.restoreOneClick && (
                                <DropdownMenuItem onSelect={() => void restore(row, null)} data-testid="membership-restore">
                                  {t("memberships.restore")}
                                </DropdownMenuItem>
                              )}
                              {actions.restore && (
                                <>
                                  {actions.restoreOneClick && <DropdownMenuSeparator />}
                                  <DropdownMenuItem onSelect={() => setRestoreTarget(row)} data-testid="membership-restore-form">
                                    {actions.restoreOneClick ? t("memberships.restoreWithChoices") : t("memberships.restore")}
                                  </DropdownMenuItem>
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {nextCursor && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
            {t("loadMore")}
          </Button>
        </div>
      )}

      <RestoreDialog
        target={restoreTarget}
        reader={reader}
        company={restoreTarget ? companyOf(restoreTarget) : ""}
        onClose={() => setRestoreTarget(null)}
        onRestore={async (row, draft) => {
          if (await restore(row, draft)) setRestoreTarget(null);
        }}
      />

      <AlertDialog open={cancelTarget !== null} onOpenChange={(open) => !open && setCancelTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("memberships.cancelDialog.title", { email: cancelTarget?.email ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("memberships.cancelDialog.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("memberships.cancelDialog.keep")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                const row = cancelTarget;
                setCancelTarget(null);
                if (row) {
                  void invitationAction(row, () => api.cancelInvitation(row.profileId), () =>
                    toast.success(t("memberships.cancelled", { email: row.email })),
                  );
                }
              }}
            >
              {t("memberships.cancelDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * The restore form: the kind, role and categories the removal did not record,
 * asked exactly; the recorded role preselected and replaceable by another the
 * reader may assign; "No category" an explicit choice for a company row.
 */
export function RestoreDialog({
  target,
  reader,
  company,
  onClose,
  onRestore,
}: {
  target: MembershipRowDTO | null;
  reader: MembershipReader | null;
  company: string;
  onClose: () => void;
  onRestore: (row: MembershipRowDTO, draft: RestoreDraft) => Promise<void>;
}) {
  const t = useTranslations("users");
  const tCategory = useTranslations("categories");
  const removal = target?.removal ?? null;
  const [draft, setDraft] = useState<RestoreDraft>({ kind: null, role: null, categories: null });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (removal) setDraft(initialRestoreDraft(reader, removal));
    setSaving(false);
  }, [removal, reader]);

  const form = removal ? restoreForm(reader, removal, draft) : null;
  useDashboardDirtyForm(!!removal && JSON.stringify(draft) !== JSON.stringify(initialRestoreDraft(reader, removal)));
  const missing = removal?.plan && !removal.plan.ready;

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="restore-dialog">
        <DialogHeader>
          <DialogTitle>{t("restoreDialog.title", { name: target?.fullName ?? "" })}</DialogTitle>
          <DialogDescription>{t("restoreDialog.description", { company })}</DialogDescription>
        </DialogHeader>
        {removal && form && (
          <div className="space-y-4">
            {missing && <WarningLine testId="restore-missing">{t("restoreDialog.missing")}</WarningLine>}

            {form.askKind && (
              <div className="space-y-1.5">
                <Label>{t("restoreDialog.kind")}</Label>
                <Select
                  value={draft.kind ?? ""}
                  onValueChange={(v) => setDraft((d) => chooseRestoreKind(removal, d, v as GrantKind))}
                  disabled={saving}
                >
                  <SelectTrigger aria-label={t("restoreDialog.kind")} data-testid="restore-kind">
                    <SelectValue placeholder={t("restoreDialog.kindPlaceholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    {form.kindOptions.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(`restoreDialog.kinds.${k}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="space-y-1.5">
              <Label>{t("restoreDialog.role")}</Label>
              <Select
                value={draft.role ?? ""}
                onValueChange={(v) => setDraft((d) => chooseRestoreRole(removal, d, v as CompanyRole))}
                disabled={saving || form.roleOptions.length === 0}
              >
                <SelectTrigger aria-label={t("restoreDialog.role")} data-testid="restore-role">
                  <SelectValue placeholder={t("restoreDialog.rolePlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {form.roleOptions.map((r) => (
                    <SelectItem key={r} value={r}>
                      {t(`roles.${r}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!form.roleMissing && <p className="text-xs text-muted-foreground">{t("restoreDialog.roleHelp")}</p>}
            </div>

            {form.askCategories && (
              <fieldset className="space-y-2" data-testid="restore-categories">
                <legend className="text-sm font-medium">{t("restoreDialog.categories")}</legend>
                <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                  {CATEGORIES.map((c) => (
                    <label key={c} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={draft.categories?.includes(c) ?? false}
                        disabled={saving}
                        onCheckedChange={(checked) => setDraft((d) => toggleRestoreCategory(d, c, checked === true))}
                      />
                      {tCategory(c)}
                    </label>
                  ))}
                </div>
                {form.noneAllowed && (
                  <label className="flex items-center gap-2 border-t pt-2 text-sm">
                    <Checkbox
                      checked={draft.categories !== null && draft.categories.length === 0}
                      disabled={saving}
                      onCheckedChange={(checked) =>
                        setDraft((d) => (checked === true ? chooseNoCategory(d) : { ...d, categories: null }))
                      }
                      data-testid="restore-no-category"
                    />
                    {t("restoreDialog.noCategory")}
                  </label>
                )}
              </fieldset>
            )}

            {form.block !== null && (
              <p className="text-xs text-muted-foreground" data-testid="restore-block">
                {form.block === "categories" && !form.noneAllowed
                  ? t("restoreDialog.block.grantCategories")
                  : t(`restoreDialog.block.${form.block}`)}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {t("restoreDialog.cancel")}
          </Button>
          <Button
            disabled={saving || !target || form === null || form.block !== null}
            onClick={async () => {
              if (!target) return;
              setSaving(true);
              await onRestore(target, draft);
              setSaving(false);
            }}
            data-testid="restore-submit"
          >
            {saving ? t("restoreDialog.submitting") : t("restoreDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The confirmation before an access or grant withdrawal (task 2.3): the
 * person loses access to the named companies; their records and history stay,
 * and the access can be restored from Users.
 */
export function WithdrawAccessConfirm({
  open,
  name,
  companies,
  grant = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  name: string;
  /** The companies named, already in display form; empty for a grant whose rows the dialog lists. */
  companies: string[];
  grant?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("users");
  const locale = useLocale() as Locale;
  const list = useMemo(() => new Intl.ListFormat(locale, { style: "long", type: "conjunction" }), [locale]);
  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && onCancel()}>
      <AlertDialogContent data-testid="withdraw-confirm">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("withdrawConfirm.title")}</AlertDialogTitle>
          {companies.length > 0 && (
            <AlertDialogDescription>{t("withdrawConfirm.companies", { name, companies: list.format(companies) })}</AlertDialogDescription>
          )}
          <AlertDialogDescription>{grant ? t("withdrawConfirm.grantBody") : t("withdrawConfirm.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("withdrawConfirm.cancel")}</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={onConfirm}>
            {t("withdrawConfirm.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
