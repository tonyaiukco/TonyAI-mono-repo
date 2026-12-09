"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { AlertTriangle, MoreHorizontal, Plus, ShieldAlert, UserCog, UserPlus, X } from "lucide-react";
import { Sidebar } from "@/components/dashboard/sidebar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, ApiError } from "@/lib/api";
import { isStaleCursor } from "@/lib/cursor-pages";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { rememberedContextFor, useAuthStore, useReportingContextStore } from "@/lib/store";
import {
  CATEGORIES,
  DEFAULT_REPORTING_YEAR,
  LOCALE_FORMAT_TAGS,
  can,
  type CompanyRole,
  type CompanyTreeNodeDTO,
  type CompanyTreePersonDTO,
  type Locale,
  type SubsidiaryDTO,
  type UserRole,
  type UserSummaryDTO,
} from "@/lib/types";
import {
  grantRowsOf,
  accessSummary,
  appendPage,
  assignableHere,
  companyRoleIn,
  companyRoleLines,
  companyRolesPayload,
  editableRoles,
  expectedAccessOf,
  focusedAccessPayload,
  isAccessChanged,
  initialCompanyRoles,
  invitableRoles,
  invitationNote,
  mayEditGrantsHere,
  readerViewedCompanyId,
  companiesToAdd,
  addCompanyToDraft,
  removeCompanyRole,
  roleChangeFollowUp,
  roleChangeOptions,
  roleSummary,
  rolesReadable,
  initialRoleChoice,
  rowActions,
  disableWithdrawsGrant,
  setCompanyRole,
  toggleRowCategory,
  treePersonActions,
  type CompanyRolesDraft,
  type FocusedAccessEdit,
  type Reader,
  reloadAfterAccessSave,
} from "@/lib/users-view";
import { USERS_VIEWS, isUsersView, membershipFilterFor, withdrawnCompanies, type MembershipFilter, type UsersView } from "@/lib/membership-rows-view";
import { mayBrowseTree } from "@/lib/company-tree-view";
import { CompanyTree, type NodePeopleActions } from "@/components/company-tree";
import { cn } from "@/lib/utils";
import { CentralReporterDialog } from "@/components/users/central-reporter-dialog";
import type { ListedUserDTO, MembershipRowDTO } from "@/lib/types";
import { membershipRowActions, restoreRequest } from "@/lib/membership-rows-view";
import { RestoreDialog, MembershipRowsPanel, WithdrawAccessConfirm } from "@/components/users/membership-rows";
import { InviteDialog, WarningLine, useUsersErrorToast } from "@/components/users/invite-dialog";
import { useSignOut } from "@/lib/use-sign-out";

const STATUS_STYLES: Record<ListedUserDTO["accessState"], string> = {
  no_access: "text-muted-foreground",
  access_removed: "bg-slate-500/15 text-slate-600 border-slate-500/30",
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
  const [users, setUsers] = useState<ListedUserDTO[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [subsidiaries, setSubsidiaries] = useState<SubsidiaryDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<MembershipRowDTO | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [roleTarget, setRoleTarget] = useState<UserSummaryDTO | null>(null);
  const [accessTarget, setAccessTarget] = useState<UserSummaryDTO | null>(null);
  // The tree's role panel (items 22/26): the access editor shows this company
  // alone, and a role is changed in one company (`companyRoleTarget`).
  const [accessFocus, setAccessFocus] = useState<string | null>(null);
  const [companyRoleTarget, setCompanyRoleTarget] = useState<{ member: UserSummaryDTO; subsidiaryId: string; company: string } | null>(null);
  const [panelBusy, setPanelBusy] = useState<string | null>(null);
  // Bumped after a committed change, so the tree's panel reads the people again.
  const [treeRefresh, setTreeRefresh] = useState(0);
  // "Manage people" at a node: Access by company shows that node's rows alone.
  const [membershipFilter, setMembershipFilter] = useState<MembershipFilter | null>(null);
  // The central reporter assignment: open, and the row it was opened from (null: the header's button).
  const [grantOpen, setGrantOpen] = useState(false);
  const [grantTarget, setGrantTarget] = useState<UserSummaryDTO | null>(null);
  const remembered = useReportingContextStore((s) => s.remembered);
  const grantYear = rememberedContextFor(remembered, user?.id)?.year ?? DEFAULT_REPORTING_YEAR;
  const [disableTarget, setDisableTarget] = useState<UserSummaryDTO | null>(null);
  // The screen's views (phase3-round2 PR2): people, one row each; or access by
  // company, one row per person and node. The company tree joins USERS_VIEWS.
  const [view, setView] = useState<UsersView>("people");
  // `?view=tree&node=<id>`: the Companies tree's "Manage people" opens here.
  const [treeNode, setTreeNode] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const asked = params.get("view");
    if (asked && isUsersView(asked)) setView(asked);
    setTreeNode(params.get("node"));
  }, []);
  const markForbidden = useCallback(() => setForbidden(true), []);

  const formatDate = useMemo(
    () => new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );
  const subsidiaryNames = useMemo(() => new Map(subsidiaries.map((s) => [s.id, s.legalName])), [subsidiaries]);
  const usersErrorToast = useUsersErrorToast();
  const tCategory = useTranslations("categories");
  const categoryList = useMemo(() => new Intl.ListFormat(locale, { style: "short", type: "conjunction" }), [locale]);
  // With one company selected, that company alone (second owner review).
  const assignable = useMemo(() => assignableHere(user, subsidiaries), [user, subsidiaries]);
  const inviteRoles = invitableRoles(user);
  const showsTree = mayBrowseTree(user);
  const knownIds = useMemo(() => new Set(users.map((u) => u.id)), [users]);
  const mayAssignReporter = can(user?.role, "central_reporter.grant");
  // With one company selected a grant is read-only: it spans companies (owner decision 2026-12-01).
  const grantsEditableHere = mayEditGrantsHere(user);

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
      await resolveMember(updated.id);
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

  /**
   * The listed account behind a person of the tree: from the pages read so
   * far, else the next pages until it is found (the users list is the only
   * read of an account's access). Null when the list does not hold it.
   */
  async function resolveMember(profileId: string): Promise<UserSummaryDTO | null> {
    // Read afresh from the first page, never from what was loaded earlier:
    // the access editor saves every company row it was given, so a stale copy
    // could bring back a grant another administrator withdrew meanwhile
    // (security re-review S2).
    let cursor: string | undefined;
    do {
      const page = await api.listUsersPage(cursor ? { cursor } : {});
      const found = page.items.find((u) => u.id === profileId);
      if (found) {
        setUsers((list) => list.map((u) => (u.id === profileId ? found : u)));
        return found;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return null;
  }

  /**
   * Saves a change made at ONE company from the tree's panel (review N1): the
   * person is read again first, and every other company row is sent as it
   * now stands — never as the dialog read it, which another administrator may
   * have changed meanwhile. When the focused company's row itself changed
   * under the dialog, or the person is gone, nothing is written: the dialog
   * closes and asks to be reopened.
   */
  async function saveFocusedAccess(
    opened: UserSummaryDTO,
    focusId: string,
    edit: FocusedAccessEdit,
    close: () => void,
    done: (updated: UserSummaryDTO) => void,
  ) {
    setBusyId(opened.id);
    try {
      const fresh = await resolveMember(opened.id);
      const name = opened.fullName || opened.email;
      if (!fresh) {
        close();
        setTreeRefresh((n) => n + 1);
        toast.error(t("panelPersonMissing", { name }));
        return;
      }
      const body = focusedAccessPayload({ opened, fresh, focusId, edit, viewedId: readerViewedCompanyId(user) });
      if (!body) {
        close();
        setTreeRefresh((n) => n + 1);
        toast.error(t("panelChangedMeanwhile", { name }));
        return;
      }
      // `expectedAccess`: the rows just read; changed again before the write, nothing is written (409 access_changed).
      const updated = await api.replaceUserAccess(opened.id, body);
      await resolveMember(updated.id);
      done(updated);
    } catch (e) {
      if (isAccessChanged(e)) {
        close();
        setTreeRefresh((n) => n + 1);
      }
      usersErrorToast(e);
    } finally {
      setBusyId(null);
    }
  }

  /**
   * Saves the People view's access editor: every row as the dialog left it,
   * with the rows it opened with as `expectedAccess` (review P1). When another
   * administrator changed them meanwhile the API writes nothing (409
   * `access_changed`): the dialog closes, the list and the tree are read
   * again, and the refusal is worded by the catalogue.
   */
  async function saveAccess(
    opened: UserSummaryDTO,
    draft: CompanyRolesDraft,
    close: () => void,
    done: (updated: UserSummaryDTO) => void,
  ) {
    const viewedId = readerViewedCompanyId(user);
    const expectedAccess = expectedAccessOf(opened, viewedId) ?? undefined;
    setBusyId(opened.id);
    try {
      const updated = await api.replaceUserAccess(opened.id, { access: companyRolesPayload(draft, viewedId), expectedAccess });
      await resolveMember(updated.id);
      done(updated);
    } catch (e) {
      if (isAccessChanged(e)) {
        close();
        setTreeRefresh((n) => n + 1);
        void load();
      }
      usersErrorToast(e);
    } finally {
      setBusyId(null);
    }
  }

  /** Opens a role panel action on the person's listed account. */
  async function openFromPanel(person: CompanyTreePersonDTO, open: (member: UserSummaryDTO) => void) {
    setPanelBusy(person.profileId);
    try {
      const member = await resolveMember(person.profileId);
      if (member) open(member);
      else toast.error(t("panelPersonMissing", { name: person.fullName || person.email }));
    } catch (e) {
      usersErrorToast(e);
    } finally {
      setPanelBusy(null);
    }
  }

  const peopleActions: NodePeopleActions = {
    actionsFor: (node: CompanyTreeNodeDTO, person: CompanyTreePersonDTO) => treePersonActions(user, node, person),
    onChangeRole: (node, person) =>
      void openFromPanel(person, (member) => setCompanyRoleTarget({ member, subsidiaryId: node.id, company: node.name })),
    onEditAccess: (node, person) =>
      void openFromPanel(person, (member) => {
        setAccessFocus(node.id);
        setAccessTarget(member);
      }),
    busyProfileId: panelBusy ?? busyId,
  };
  const companyRoleOptions = useMemo(
    () => (companyRoleTarget ? editableRoles(user, companyRoleIn(companyRoleTarget.member, companyRoleTarget.subsidiaryId)) : []),
    [user, companyRoleTarget],
  );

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
              {!forbidden && mayAssignReporter && !grantsEditableHere && (
                <p className="self-center text-xs text-muted-foreground" data-testid="central-reporter-root-only">
                  {t("grantRootOnly")}
                </p>
              )}
              {!forbidden && grantsEditableHere && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setGrantTarget(null);
                    setGrantOpen(true);
                  }}
                  className="gap-2"
                  disabled={loading}
                  data-testid="assign-central-reporter"
                >
                  <UserCog className="h-4 w-4" />
                  {t("assignCentralReporter")}
                </Button>
              )}
              {!forbidden && inviteRoles.length > 0 && (
                <Button onClick={() => setInviteOpen(true)} className="gap-2" disabled={loading}>
                  <UserPlus className="h-4 w-4" />
                  {t("invite")}
                </Button>
              )}
              <SignOutButton onClick={handleLogout} />
            </div>
          </div>

          {!forbidden && (
            <Tabs
              value={view}
              onValueChange={(v) => {
                if (!isUsersView(v)) return;
                // A tab chosen by hand shows every row again.
                setMembershipFilter(null);
                setView(v);
              }}
            >
              <TabsList aria-label={t("views.label")}>
                {USERS_VIEWS.filter((v) => v !== "tree" || showsTree).map((v) => (
                  <TabsTrigger key={v} value={v} data-testid={`users-view-${v}`}>
                    {t(`views.${v}`)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}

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
          ) : view === "memberships" ? (
            <MembershipRowsPanel
              reader={user}
              names={subsidiaryNames}
              onChanged={() => void load()}
              onForbidden={markForbidden}
              filter={membershipFilter}
              onClearFilter={() => setMembershipFilter(null)}
            />
          ) : view === "tree" && showsTree ? (
            <CompanyTree
              variant="people"
              initialNodeId={treeNode}
              refreshKey={treeRefresh}
              onManagePeople={(node) => {
                // The node's rows alone (items 22/26), with a chip to show every row again.
                setMembershipFilter(membershipFilterFor(node));
                setView("memberships");
              }}
              peopleActions={peopleActions}
            />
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
                        const lines = companyRoleLines(member, subsidiaryNames, LOCALE_FORMAT_TAGS[locale]);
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
                            <TableCell data-testid="user-roles">{roleSummary(member).map((r) => t(`roles.${r}`)).join(", ")}</TableCell>
                            <TableCell>
                              {member.accessState === "no_access" ? <span className="text-muted-foreground" data-testid="user-access-none">{t("noAccess")}</span> : <Badge variant="outline" className={STATUS_STYLES[member.accessState]}>
                                {member.accessState === "access_removed" ? t("memberships.state.access_removed") : t(`status.${member.accessState}`)}
                              </Badge>}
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
                                {access.key === "named" && lines.shown.length + lines.overflow > 0 ? (
                                  <span className="flex min-w-0 max-w-sm flex-col gap-0.5" title={access.all.join(", ") || undefined}>
                                    <span className="sr-only" data-testid="user-access-names">
                                      {access.names.join(", ")}
                                    </span>
                                    {lines.shown.map((line) => (
                                      <span key={line.subsidiaryId} className="flex min-w-0 items-baseline gap-1.5" data-testid="user-company-role">
                                        <span className="truncate text-foreground">{line.name}</span>
                                        <span className="shrink-0 text-xs text-muted-foreground">
                                          {line.role ? t(`roles.${line.role}`) : t("roleUnknown")}
                                        </span>
                                        {line.categories.length > 0 && (
                                          <span className="truncate text-xs text-muted-foreground">
                                            · {categoryList.format(line.categories.map((c) => tCategory(c)))}
                                          </span>
                                        )}
                                      </span>
                                    ))}
                                    {lines.overflow > 0 && (
                                      <span className="text-xs text-muted-foreground">
                                        {t("accessMore", { count: formatNumber(lines.overflow, locale) })}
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
                                {access.key === "named" || (access.key === "noAccess" && member.accessState === "no_access") ? null : access.key === "noAccess" ? (
                                  <span className="text-muted-foreground" data-testid="user-access-none">
                                    {t("noAccess")}
                                  </span>
                                ) : (
                                  <span className="text-muted-foreground">{t("wholeOrganisation")}</span>
                                )}
                                {member.withdrawals.map((removal) => {
                                  const row: MembershipRowDTO = {
                                    profileId: member.id, fullName: member.fullName, email: member.email,
                                    subsidiaryId: removal.subsidiaryId, kind: removal.kind, role: removal.role,
                                    state: "access_removed", removal, invitation: null,
                                  };
                                  if (!membershipRowActions(user, row, member.status).restore) return null;
                                  return (
                                    <Button key={removal.id} variant="outline" size="sm" onClick={() => setRestoreTarget(row)}>
                                      {t("memberships.restore")} · {subsidiaryNames.get(removal.subsidiaryId) ?? "—"}
                                    </Button>
                                  );
                                })}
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
                                        onSelect={() => {
                                          setGrantTarget(member);
                                          setGrantOpen(true);
                                        }}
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

          {nextCursor && !forbidden && view === "people" && (
            <div className="flex justify-center">
              <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
                {t("loadMore")}
              </Button>
            </div>
          )}
        </div>
      </main>

      <RestoreDialog target={restoreTarget} reader={user}
        company={subsidiaryNames.get(restoreTarget?.subsidiaryId ?? "") ?? ""}
        onClose={() => setRestoreTarget(null)}
        onRestore={async (row, draft) => {
          if (!row.removal) return;
          try {
            await api.restoreAccess(row.profileId, restoreRequest(user, row.removal, draft));
            toast.success(t("memberships.restored", {
              name: row.fullName,
              company: subsidiaryNames.get(row.subsidiaryId ?? "") ?? "—",
            }));
          } catch (e) {
            errorToast(e);
            if (!(e instanceof ApiError && (e.status === 404 || e.status === 409))) return;
          }
          setRestoreTarget(null);
          await load();
        }}
      />
      <InviteDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        reader={user}
        roles={inviteRoles}
        assignable={assignable}
        names={subsidiaryNames}
        defaultLanguage={locale}
        knownIds={knownIds}
        onInvited={(created, outcome, role) => {
          void load();
          // A registered address got the role added: no invitation went out (phase3 design D5).
          if (outcome === "added") toast.success(t("added", { email: created.email, role: t(`roles.${role}`) }));
          else afterDelivery(created, "invited");
        }}
      />
      <RoleDialog
        target={roleTarget}
        options={roleChangeOptions(user, roleTarget)}
        onClose={() => setRoleTarget(null)}
        onSave={(target, role) =>
          act(target, () => api.setUserRole(target.id, { role }), (updated) => {
            setRoleTarget(null);
            setTreeRefresh((n) => n + 1);
            const next = roleChangeFollowUp(user, target.role, updated);
            toast.success(t("roleChanged"));
            // A new super_admin or standard user holds no grant: go straight to choosing their access.
            if (next === "openAccessEditor") setAccessTarget(updated);
          })
        }
      />
      {/* The tree's role panel: the role held in ONE company, every other company row kept as it is. */}
      <RoleDialog
        target={companyRoleTarget?.member ?? null}
        current={companyRoleTarget ? companyRoleIn(companyRoleTarget.member, companyRoleTarget.subsidiaryId) : null}
        description={
          companyRoleTarget
            ? t("roleDialog.companyDescription", { name: companyRoleTarget.member.fullName, company: companyRoleTarget.company })
            : undefined
        }
        options={companyRoleOptions}
        onClose={() => setCompanyRoleTarget(null)}
        onSave={(target, role) => {
          const scope = companyRoleTarget;
          if (!scope) return Promise.resolve();
          const close = () => setCompanyRoleTarget(null);
          return saveFocusedAccess(target, scope.subsidiaryId, { kind: "role", role: role as CompanyRole }, close, (updated) => {
            close();
            setTreeRefresh((n) => n + 1);
            toast.success(t("roleChanged"));
            // A new standard user there holds no category yet: straight to choosing them.
            if (role === "standard_user") {
              setAccessFocus(scope.subsidiaryId);
              setAccessTarget(updated);
            }
          });
        }}
      />
      <AccessDialog
        target={accessTarget}
        reader={user}
        assignable={assignable}
        names={subsidiaryNames}
        focusCompanyId={accessFocus}
        onClose={() => {
          setAccessTarget(null);
          setAccessFocus(null);
        }}
        onSave={(target, draft) => {
          const close = () => {
            setAccessTarget(null);
            setAccessFocus(null);
          };
          const saved = (updated: UserSummaryDTO) => {
            close();
            setTreeRefresh((n) => n + 1);
            toast.success(t("accessSaved"));
            // The last grant this super_admin could see is gone, or the person
            // holds no role in the viewed company any more: the API, not the
            // row, says whether the account is still listed.
            if (reloadAfterAccessSave(user, target, updated)) void load();
          };
          // From the tree's panel: that company's row, every other one as it now stands (review N1).
          if (accessFocus !== null) {
            const row = draft.find((g) => g.subsidiaryId === accessFocus) ?? null;
            return saveFocusedAccess(target, accessFocus, { kind: "row", row }, close, saved);
          }
          return saveAccess(target, draft, close, saved);
        }}
      />
      {mayAssignReporter && (
        <CentralReporterDialog
          open={grantOpen}
          onOpenChange={(open) => {
            setGrantOpen(open);
            if (!open) setGrantTarget(null);
          }}
          person={grantTarget}
          companies={subsidiaries}
          names={subsidiaryNames}
          year={grantYear}
          onSaved={() => void load()}
        />
      )}
      <AlertDialog open={disableTarget !== null} onOpenChange={(open) => !open && setDisableTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("disableDialog.title", { name: disableTarget?.fullName ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("disableDialog.description")}</AlertDialogDescription>
            {disableTarget && disableWithdrawsGrant(disableTarget) && (
              <AlertDialogDescription data-testid="disable-grant-withdrawn">{t("disableDialog.grantWithdrawn")}</AlertDialogDescription>
            )}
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
  current,
  description,
}: {
  target: UserSummaryDTO | null;
  options: readonly UserRole[];
  onClose: () => void;
  onSave: (target: UserSummaryDTO, role: UserRole) => Promise<void>;
  /** The role held where it is changed (the tree's panel: in one company); the account's own by default. */
  current?: UserRole | null;
  /** What the change does there; the account-wide sentence by default. */
  description?: string;
}) {
  const t = useTranslations("users");
  const [role, setRole] = useState<UserRole | null>(null);
  const [saving, setSaving] = useState(false);
  const held = current === undefined ? (target?.role ?? null) : current;
  useEffect(() => {
    if (target) setRole(held !== null ? initialRoleChoice({ role: held }, options) : null);
  }, [target, options, held]);

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("roleDialog.title", { name: target?.fullName ?? "" })}</DialogTitle>
          <DialogDescription>{description ?? t("roleDialog.description")}</DialogDescription>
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
            disabled={saving || !target || !role || role === held}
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

/**
 * The access editor (phase3 design D1): one row per company the person holds
 * a role in, as the reader sees them — a masterkey sets the role in each
 * (Super Admin or Standard User), a super_admin a standard user's categories
 * in its own company; a row the reader may not change is shown read-only and
 * saved as it is. A central reporter grant's rows are never part of it.
 */
function AccessDialog({
  target,
  reader,
  assignable,
  names,
  onClose,
  onSave,
  focusCompanyId = null,
}: {
  target: UserSummaryDTO | null;
  reader: Reader | null;
  assignable: SubsidiaryDTO[];
  names: ReadonlyMap<string, string>;
  onClose: () => void;
  onSave: (target: UserSummaryDTO, draft: CompanyRolesDraft) => Promise<void>;
  /**
   * The tree's role panel (items 22/26): this company's row alone is shown
   * and edited; the person's other company rows stay in the draft and are
   * saved as they are. No company is added from here.
   */
  focusCompanyId?: string | null;
}) {
  const t = useTranslations("users");
  const tCategory = useTranslations("categories");
  // With one company selected the editor shows, offers and saves that company alone (second owner review).
  const viewedId = readerViewedCompanyId(reader);
  const initial = useMemo(() => (target ? initialCompanyRoles(target, viewedId) : []), [target, viewedId]);
  const heldRoles = useMemo(() => new Map(initial.map((g) => [g.subsidiaryId, g.role])), [initial]);
  const grantRows = useMemo(() => (target ? grantRowsOf(target) : []), [target]);
  const readable = target ? rolesReadable(target) : true;
  const [draft, setDraft] = useState<CompanyRolesDraft>([]);
  const [adding, setAdding] = useState("");
  const [saving, setSaving] = useState(false);
  // The companies a save withdraws, while their confirmation is open (task 2.3).
  const [confirming, setConfirming] = useState<string[] | null>(null);
  useEffect(() => {
    setDraft(initial);
    setAdding("");
    setConfirming(null);
  }, [initial]);

  async function save() {
    if (!target) return;
    setSaving(true);
    await onSave(target, draft);
    setSaving(false);
  }

  const newRoles = editableRoles(reader, null);
  const addable = companiesToAdd(reader, assignable, draft);
  const shownRows = focusCompanyId === null ? draft : draft.filter((row) => row.subsidiaryId === focusCompanyId);
  const shownGrantRows = focusCompanyId === null ? grantRows : grantRows.filter((g) => g.subsidiaryId === focusCompanyId);
  const nameOf = (id: string) => names.get(id) ?? "—";
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("accessDialog.title", { name: target?.fullName ?? "" })}</DialogTitle>
          <DialogDescription>{t("accessDialog.description")}</DialogDescription>
        </DialogHeader>
        {!readable ? (
          <WarningLine testId="access-roles-unreadable">{t("accessDialog.rolesUnreadable")}</WarningLine>
        ) : (
          <div className="space-y-3" data-testid="company-roles-editor">
            {shownRows.length === 0 && <p className="text-sm text-muted-foreground">{t("accessDialog.noCompanies")}</p>}
            {shownRows.map((row) => {
              const name = nameOf(row.subsidiaryId);
              const roles = editableRoles(reader, heldRoles.get(row.subsidiaryId) ?? null);
              const locked = roles.length === 0;
              return (
                <div key={row.subsidiaryId} className="space-y-2 rounded-md border p-3" data-testid="company-role-row">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{name}</span>
                    <div className="flex shrink-0 items-center gap-1">
                      {locked || roles.length < 2 ? (
                        <span className="text-xs text-muted-foreground">{t(`roles.${row.role}`)}</span>
                      ) : (
                        <Select value={row.role} onValueChange={(v) => setDraft((d) => setCompanyRole(d, row.subsidiaryId, v as CompanyRole))}>
                          <SelectTrigger className="h-8 w-[160px]" aria-label={t("accessDialog.companyRole", { name })}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {roles.map((r) => (
                              <SelectItem key={r} value={r}>
                                {t(`roles.${r}`)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {!locked && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive"
                          aria-label={t("accessDialog.removeFor", { name })}
                          onClick={() => setDraft((d) => removeCompanyRole(d, row.subsidiaryId))}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      )}
                    </div>
                  </div>
                  {locked && <p className="text-xs text-muted-foreground">{t("accessDialog.readOnlyRole")}</p>}
                  {!locked && row.role === "standard_user" && (
                    <>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5" data-testid="category-picker">
                        {CATEGORIES.map((c) => (
                          <label key={c} className="flex items-center gap-2 text-sm">
                            <Checkbox
                              checked={row.categories.includes(c)}
                              onCheckedChange={(checked) => setDraft((d) => toggleRowCategory(d, row.subsidiaryId, c, checked === true))}
                            />
                            {tCategory(c)}
                          </label>
                        ))}
                      </div>
                      {row.categories.length === 0 && (
                        <WarningLine testId="category-picker-empty">{t("picker.noCategoryWarning", { name })}</WarningLine>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            {focusCompanyId === null && newRoles.length > 0 && addable.length > 0 && (
              <div className="flex items-center gap-2">
                <Select value={adding} onValueChange={setAdding}>
                  <SelectTrigger className="h-9 flex-1" aria-label={t("accessDialog.addCompany")}>
                    <SelectValue placeholder={t("accessDialog.addCompanyPlaceholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    {addable.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.legalName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  className="gap-1"
                  disabled={!adding}
                  onClick={() => {
                    // A company held when the editor opened comes back as held; a new one starts as a standard user's, with nothing ticked.
                    setDraft((d) => addCompanyToDraft(d, initial, adding, newRoles));
                    setAdding("");
                  }}
                >
                  <Plus className="h-4 w-4" />
                  {t("accessDialog.addCompany")}
                </Button>
              </div>
            )}
          </div>
        )}
        {shownGrantRows.length > 0 && (
          <section className="space-y-2 rounded-md border bg-muted/30 p-3" data-testid="access-grant-rows">
            <p className="text-sm font-medium">{t("accessDialog.grantHeading")}</p>
            <ul className="space-y-1 text-sm">
              {shownGrantRows.map((g) => (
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
            disabled={saving || !target || !readable}
            onClick={() => {
              if (!target) return;
              // A withdrawal is confirmed first: the person loses access there.
              const withdrawn = withdrawnCompanies(initial, draft);
              if (withdrawn.length > 0) setConfirming(withdrawn.map(nameOf));
              else void save();
            }}
          >
            {saving ? t("accessDialog.submitting") : t("accessDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
      <WithdrawAccessConfirm
        open={confirming !== null}
        name={target?.fullName ?? ""}
        companies={confirming ?? []}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          setConfirming(null);
          void save();
        }}
      />
    </Dialog>
  );
}
