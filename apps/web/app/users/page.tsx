"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { AlertTriangle, MoreHorizontal, ShieldAlert, UserPlus } from "lucide-react";
import { Sidebar } from "@/components/dashboard/sidebar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, ApiError } from "@/lib/api";
import { isStaleCursor } from "@/lib/cursor-pages";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { useAuthStore } from "@/lib/store";
import {
  LOCALE_FORMAT_TAGS,
  type Locale,
  type SubsidiaryDTO,
  type UserRole,
  type UserSummaryDTO,
} from "@/lib/types";
import {
  grantRowsOf,
  accessPayload,
  accessSummary,
  appendPage,
  assignableCompanies,
  initialDraft,
  invitableRoles,
  invitationNote,
  pickerKind,
  replaceUser,
  roleChangeFollowUp,
  roleChangeOptions,
  initialRoleChoice,
  rowActions,
  type AccessDraft,
  reloadAfterAccessSave,
} from "@/lib/users-view";
import { cn } from "@/lib/utils";
import { CentralReporterDialog } from "@/components/users/central-reporter-dialog";
import { AccessPicker, InviteDialog, useUsersErrorToast } from "@/components/users/invite-dialog";
import { useSignOut } from "@/lib/use-sign-out";

const STATUS_STYLES: Record<UserSummaryDTO["status"], string> = {
  active: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  invited: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  disabled: "bg-slate-500/15 text-slate-600 border-slate-500/30",
};

/** Toasts a refusal: the users screen's own sentence for a code it words, the shared one otherwise. */

/**
 * User and access management (LP4-01; the four roles of
 * inc26-roles-approval-chain). A masterkey administers super_admins and
 * auditors across the organisation; a super_admin the standard users of its
 * own companies. Every change goes through the API, which answers the member
 * as they now stand; the row is replaced with that answer, so a step that did
 * not go through (an undelivered invitation, a pending sign-in block) shows at
 * once. Other roles see why they cannot use it rather than a missing page.
 * Every decision is `lib/users-view.ts`'s; this file renders.
 */
export default function UsersPage() {
  const t = useTranslations("users");
  const locale = useLocale() as Locale;
  const signOut = useSignOut();
  const errorToast = useErrorToast();
  const { user, setUser } = useAuthStore();
  const [users, setUsers] = useState<UserSummaryDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [subsidiaries, setSubsidiaries] = useState<SubsidiaryDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [roleTarget, setRoleTarget] = useState<UserSummaryDTO | null>(null);
  const [accessTarget, setAccessTarget] = useState<UserSummaryDTO | null>(null);
  const [grantTarget, setGrantTarget] = useState<UserSummaryDTO | null>(null);
  const [disableTarget, setDisableTarget] = useState<UserSummaryDTO | null>(null);

  const formatDate = useMemo(
    () => new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );
  const subsidiaryNames = useMemo(() => new Map(subsidiaries.map((s) => [s.id, s.legalName])), [subsidiaries]);
  const usersErrorToast = useUsersErrorToast(subsidiaryNames);
  const tCategory = useTranslations("categories");
  const categoryList = useMemo(() => new Intl.ListFormat(locale, { style: "short", type: "conjunction" }), [locale]);
  const assignable = useMemo(() => assignableCompanies(user, subsidiaries), [user, subsidiaries]);
  const inviteRoles = invitableRoles(user);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const page = await api.listUsersPage();
      setUsers(page.items);
      setNextCursor(page.nextCursor);
      setForbidden(false);
      setSubsidiaries(await api.listSubsidiaries());
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setForbidden(true);
        setUsers([]);
      } else {
        errorToast(e);
      }
    } finally {
      setLoading(false);
    }
  }, [errorToast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.me().then(setUser).catch(() => {
      /* the proxy sends a visitor without a session to /login */
    });
  }, [setUser]);

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await api.listUsersPage({ cursor: nextCursor });
      setUsers((list) => appendPage(list, page.items));
      setNextCursor(page.nextCursor);
    } catch (e) {
      errorToast(e);
      // A cursor from before a release (the users list's version 1): start again.
      if (isStaleCursor(e)) void load();
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleLogout() {
    await signOut();
  }

  /** Runs one action on a member and puts the API's answer in its row. */
  async function act(target: UserSummaryDTO, call: () => Promise<UserSummaryDTO>, done: (updated: UserSummaryDTO) => void) {
    setBusyId(target.id);
    try {
      const updated = await call();
      setUsers((list) => replaceUser(list, updated));
      done(updated);
    } catch (e) {
      usersErrorToast(e);
    } finally {
      setBusyId(null);
    }
  }

  function afterDelivery(updated: UserSummaryDTO, sentKey: "invited" | "resent") {
    if (updated.invitation?.status === "sent") toast.success(t(sentKey, { email: updated.email }));
    else toast.warning(t("invitedNotDelivered", { email: updated.email }));
  }

  function afterEnabledChange(updated: UserSummaryDTO, key: "disabledToast" | "enabledToast") {
    toast.success(t(key, { name: updated.fullName }), updated.authSyncPending ? { description: t("authSyncWarning") } : undefined);
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="pl-[280px]">
        <div className="p-8 space-y-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1 className="text-2xl font-semibold">{t("title")}</h1>
              <p className="text-sm text-muted-foreground">
                {t("subtitle")}
                {user ? ` · ${user.fullName || user.email} (${t(`roles.${user.role}`)})` : ""}
              </p>
            </div>
            <div className="flex gap-2">
              {!forbidden && inviteRoles.length > 0 && (
                <Button onClick={() => setInviteOpen(true)} className="gap-2" disabled={loading}>
                  <UserPlus className="h-4 w-4" />
                  {t("invite")}
                </Button>
              )}
              <SignOutButton onClick={handleLogout} />
            </div>
          </div>

          {forbidden ? (
            <Card>
              <CardContent className="flex items-start gap-3 py-8">
                <ShieldAlert className="h-5 w-5 shrink-0 text-amber-500" />
                <div className="space-y-1">
                  <p className="font-medium">{t("forbiddenTitle")}</p>
                  <p className="text-sm text-muted-foreground">
                    {t("forbidden", { role: user ? t(`roles.${user.role}`) : "—" })}
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("columns.name")}</TableHead>
                      <TableHead>{t("columns.role")}</TableHead>
                      <TableHead>{t("columns.status")}</TableHead>
                      <TableHead>{t("columns.access")}</TableHead>
                      <TableHead className="w-16 text-right">{t("columns.actions")}</TableHead>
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
                    ) : users.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground">
                          {t("empty")}
                        </TableCell>
                      </TableRow>
                    ) : (
                      users.map((member) => {
                        const note = invitationNote(member);
                        const access = accessSummary(member, subsidiaryNames, LOCALE_FORMAT_TAGS[locale]);
                        const actions = rowActions(user, member);
                        const self = member.id === user?.id;
                        return (
                          <TableRow key={member.id} className={cn(member.status === "disabled" && "opacity-70")}>
                            <TableCell>
                              <div className="font-medium">
                                {member.fullName}
                                {self && <span className="ml-1 text-xs text-muted-foreground">({t("you")})</span>}
                              </div>
                              <div className="text-xs text-muted-foreground">{member.email}</div>
                            </TableCell>
                            <TableCell>{t(`roles.${member.role}`)}</TableCell>
                            <TableCell>
                              <Badge variant="outline" className={STATUS_STYLES[member.status]}>
                                {t(`status.${member.status}`)}
                              </Badge>
                              {note && (
                                <div
                                  className={cn(
                                    "mt-1 text-xs",
                                    note.key === "deliveryFailed" ? "text-amber-700" : "text-muted-foreground",
                                  )}
                                >
                                  {note.key === "invitationSent"
                                    ? t("invitationSent", { date: formatDate.format(new Date(note.values.date)) })
                                    : t(note.key)}
                                </div>
                              )}
                              {member.authSyncPending && (
                                <div className="mt-1 flex items-center gap-1 text-xs text-amber-700">
                                  <AlertTriangle className="h-3 w-3" />
                                  {t("authSyncPending")}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-sm">
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                {access.key === "named" && access.all.length + access.overflow > 0 ? (
                                  <span
                                    className="flex min-w-0 max-w-xs items-baseline gap-1"
                                    title={access.all.join(", ") || undefined}
                                  >
                                    <span className="truncate text-foreground" data-testid="user-access-names">
                                      {access.names.join(", ")}
                                    </span>
                                    {access.overflow > 0 && (
                                      <span className="shrink-0 text-muted-foreground">
                                        {t("accessMore", { count: formatNumber(access.overflow, locale) })}
                                      </span>
                                    )}
                                  </span>
                                ) : null}
                                {access.key === "named" && access.grant && (
                                  <span
                                    className="flex min-w-0 max-w-xs items-baseline gap-1 text-muted-foreground"
                                    title={access.grant.all.join(", ") || undefined}
                                    data-testid="user-access-grant"
                                  >
                                    <span className="truncate">
                                      {t("grantSummary", { companies: access.grant.names.join(", ") })}
                                      {" · "}
                                      {categoryList.format(access.grant.categories.map((c) => tCategory(c)))}
                                    </span>
                                    {access.grant.overflow > 0 && (
                                      <span className="shrink-0">{t("accessMore", { count: formatNumber(access.grant.overflow, locale) })}</span>
                                    )}
                                  </span>
                                )}
                                {access.key === "named" ? null : access.key === "noAccess" ? (
                                  <span className="flex items-center gap-1 text-amber-700" data-testid="user-access-none">
                                    <AlertTriangle className="h-3.5 w-3.5" />
                                    {t("noAccess")}
                                  </span>
                                ) : (
                                  <span className="text-muted-foreground">{t("wholeOrganisation")}</span>
                                )}
                                {actions.editAccess && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7"
                                    disabled={busyId === member.id}
                                    aria-label={t("actions.editAccessFor", { name: member.fullName })}
                                    onClick={() => setAccessTarget(member)}
                                  >
                                    {t("actions.editAccess")}
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="text-right">
                              {actions.menu && (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      disabled={busyId === member.id}
                                      aria-label={t("actions.menu", { name: member.fullName })}
                                    >
                                      <MoreHorizontal className="h-4 w-4" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    {actions.changeRole && (
                                      <DropdownMenuItem onSelect={() => setRoleTarget(member)}>
                                        {t("actions.changeRole")}
                                      </DropdownMenuItem>
                                    )}
                                    {actions.editAccess && (
                                      <DropdownMenuItem onSelect={() => setAccessTarget(member)}>
                                        {t("actions.editAccess")}
                                      </DropdownMenuItem>
                                    )}
                                    {actions.centralReporter && (
                                      <DropdownMenuItem
                                        onSelect={() => setGrantTarget(member)}
                                        aria-label={t("actions.centralReporterFor", { name: member.fullName })}
                                      >
                                        {t("actions.centralReporter")}
                                      </DropdownMenuItem>
                                    )}
                                    {actions.resend && (
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          void act(member, () => api.resendInvitation(member.id), (u) => afterDelivery(u, "resent"))
                                        }
                                      >
                                        {t("actions.resend")}
                                      </DropdownMenuItem>
                                    )}
                                    {actions.toggleEnabled && (
                                      <>
                                        <DropdownMenuSeparator />
                                        {member.status === "disabled" ? (
                                          <DropdownMenuItem
                                            onSelect={() =>
                                              void act(member, () => api.enableUser(member.id), (u) =>
                                                afterEnabledChange(u, "enabledToast"),
                                              )
                                            }
                                          >
                                            {t("actions.enable")}
                                          </DropdownMenuItem>
                                        ) : (
                                          <DropdownMenuItem className="text-destructive" onSelect={() => setDisableTarget(member)}>
                                            {t("actions.disable")}
                                          </DropdownMenuItem>
                                        )}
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
          )}

          {nextCursor && !forbidden && (
            <div className="flex justify-center">
              <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
                {t("loadMore")}
              </Button>
            </div>
          )}
        </div>
      </main>

      <InviteDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        roles={inviteRoles}
        assignable={assignable}
        names={subsidiaryNames}
        defaultLanguage={locale}
        onInvited={(created) => {
          setUsers((list) => [created, ...list.filter((u) => u.id !== created.id)]);
          afterDelivery(created, "invited");
        }}
      />
      <RoleDialog
        target={roleTarget}
        options={roleChangeOptions(user)}
        onClose={() => setRoleTarget(null)}
        onSave={(target, role) =>
          act(target, () => api.setUserRole(target.id, { role }), (updated) => {
            setRoleTarget(null);
            const next = roleChangeFollowUp(user, target.role, updated);
            toast.success(t("roleChanged"));
            // A new super_admin or standard user holds no grant: go straight to choosing their access.
            if (next === "openAccessEditor") setAccessTarget(updated);
          })
        }
      />
      <AccessDialog
        target={accessTarget}
        assignable={assignable}
        names={subsidiaryNames}
        onClose={() => setAccessTarget(null)}
        onSave={(target, draft) =>
          act(target, () => api.replaceUserAccess(target.id, { access: accessPayload(target.role, draft) }), (updated) => {
            setAccessTarget(null);
            toast.success(t("accessSaved"));
            // The last grant this super_admin could see is gone: the API, not
            // the row, says whether the account is still listed.
            if (reloadAfterAccessSave(user, target, updated)) void load();
          })
        }
      />
      <CentralReporterDialog
        target={grantTarget}
        companies={subsidiaries}
        names={subsidiaryNames}
        onClose={() => setGrantTarget(null)}
        onSaved={(updated) => {
          setUsers((list) => replaceUser(list, updated));
          setGrantTarget(null);
        }}
      />
      <AlertDialog open={disableTarget !== null} onOpenChange={(open) => !open && setDisableTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("disableDialog.title", { name: disableTarget?.fullName ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("disableDialog.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("disableDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                const target = disableTarget;
                setDisableTarget(null);
                if (target) void act(target, () => api.disableUser(target.id), (u) => afterEnabledChange(u, "disabledToast"));
              }}
            >
              {t("disableDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function RoleDialog({
  target,
  options,
  onClose,
  onSave,
}: {
  target: UserSummaryDTO | null;
  options: readonly UserRole[];
  onClose: () => void;
  onSave: (target: UserSummaryDTO, role: UserRole) => Promise<void>;
}) {
  const t = useTranslations("users");
  const [role, setRole] = useState<UserRole | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (target) setRole(initialRoleChoice(target, options));
  }, [target, options]);

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("roleDialog.title", { name: target?.fullName ?? "" })}</DialogTitle>
          <DialogDescription>{t("roleDialog.description")}</DialogDescription>
        </DialogHeader>
        <Select value={role ?? ""} onValueChange={(v) => setRole(v as UserRole)}>
          <SelectTrigger aria-label={t("columns.role")}>
            <SelectValue placeholder={t("roleDialog.placeholder")} />
          </SelectTrigger>
          <SelectContent>
            {options.map((r) => (
              <SelectItem key={r} value={r}>
                {t(`roles.${r}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("roleDialog.cancel")}
          </Button>
          <Button
            disabled={saving || !target || !role || role === target.role}
            onClick={async () => {
              if (!target || !role) return;
              setSaving(true);
              await onSave(target, role);
              setSaving(false);
            }}
          >
            {saving ? t("roleDialog.submitting") : t("roleDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccessDialog({
  target,
  assignable,
  names,
  onClose,
  onSave,
}: {
  target: UserSummaryDTO | null;
  assignable: SubsidiaryDTO[];
  names: ReadonlyMap<string, string>;
  onClose: () => void;
  onSave: (target: UserSummaryDTO, draft: AccessDraft) => Promise<void>;
}) {
  const t = useTranslations("users");
  const tCategory = useTranslations("categories");
  const initial = useMemo(() => (target ? initialDraft(target) : []), [target]);
  const grantRows = useMemo(() => (target ? grantRowsOf(target) : []), [target]);
  const [draft, setDraft] = useState<AccessDraft>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setDraft(initial);
  }, [initial]);

  const kind = target ? pickerKind(target.role) : "companies";
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("accessDialog.title", { name: target?.fullName ?? "" })}</DialogTitle>
          <DialogDescription>
            {kind === "singleCompany" ? t("accessDialog.standardUserDescription") : t("accessDialog.superAdminDescription")}
          </DialogDescription>
        </DialogHeader>
        {target && (
          <AccessPicker
            role={target.role}
            initial={initial}
            draft={draft}
            onChange={(change) => setDraft((d) => change(d))}
            assignable={assignable}
            names={names}
          />
        )}
        {grantRows.length > 0 && (
          <section className="space-y-2 rounded-md border bg-muted/30 p-3" data-testid="access-grant-rows">
            <p className="text-sm font-medium">{t("accessDialog.grantHeading")}</p>
            <ul className="space-y-1 text-sm">
              {grantRows.map((g) => (
                <li key={g.subsidiaryId} className="flex flex-wrap gap-x-2">
                  <span className="font-medium">{names.get(g.subsidiaryId) ?? "—"}</span>
                  <span className="text-muted-foreground">{g.categories.map((c) => tCategory(c)).join(", ")}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">{t("accessDialog.grantNote")}</p>
          </section>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("accessDialog.cancel")}
          </Button>
          <Button
            disabled={saving || !target}
            onClick={async () => {
              if (!target) return;
              setSaving(true);
              await onSave(target, draft);
              setSaving(false);
            }}
          >
            {saving ? t("accessDialog.submitting") : t("accessDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
