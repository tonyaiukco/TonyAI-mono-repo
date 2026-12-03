"use client";

import { useLocale, useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ShieldAlert } from "lucide-react";
import { Sidebar } from "@/components/dashboard/sidebar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api, ApiError } from "@/lib/api";
import { actorLabel, auditActionLabel, summariseBatch, type AuditActorWords, type AuditBatchKey } from "@/lib/audit-view";
import { RecordTrail } from "@/components/record-trail";
import { formatNumber } from "@/lib/i18n/number";
import { useRecordWords, useStableErrorToast } from "@/lib/i18n/hooks";
import type { ViewCopy } from "@/lib/i18n/view-translator";
import type { RecordWords } from "@/lib/vocabulary";
import { useAuthStore } from "@/lib/store";
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITIES,
  isUserRole,
  LEGACY_ROLES,
  LOCALE_FORMAT_TAGS,
  type AuditAction,
  type DisplayRole,
  type AuditLogDTO,
  type Locale,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useSignOut } from "@/lib/use-sign-out";

const PAGE_SIZE = 25;

const ANY = "__any__";

/** Colour by consequence, not by entity: a reader scanning the trail is looking
 * for the destructive and the decisive, not for which table changed. */
const ACTION_COLORS: Record<AuditAction, string> = {
  create: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  update: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  delete: "bg-red-500/15 text-red-700 border-red-500/30",
  submit: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  review: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  approve: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  reject: "bg-red-500/15 text-red-700 border-red-500/30",
  lock: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  unlock: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Red, with `delete`. This map colours by CONSEQUENCE, and a void removes a
  // reviewed figure from the reported inventory — the most destructive thing
  // that can happen to a number in this product, even though the row survives.
  void: "bg-red-500/15 text-red-700 border-red-500/30",
  // Slate, with `update`: the FIGURE did not change, only the system's
  // judgement about it, and colouring a re-score like an approval or a
  // withdrawal would overstate what happened. These rows carry no actor —
  // `pnpm anomaly:recompute` performed them, not a person — which the trail
  // already renders, since a deleted profile produces the same shape.
  rescore: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  reprice: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  generate: "bg-violet-500/15 text-violet-700 border-violet-500/30",
  // Violet, with `generate`: a batch act whose row summarises a file, not a
  // figure — the figures are the per-record `create` rows beside it.
  bulk_import: "bg-violet-500/15 text-violet-700 border-violet-500/30",
  // Blue, with `submit`: the same consequence, for many records at once.
  bulk_submit: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  // Amber, with `unlock`: a submission taken back out of the review queue by
  // its author (BUG-R2-03) — the figure did not change, its standing did.
  recall: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Amber: an evidence file taken off one record while it still backs others.
  // Less than a `delete` (the file survives), more than an `update`.
  detach: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // LP4-01, the user lifecycle. Emerald: someone joins or comes back.
  invite: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  accept: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  enable: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  // Red: access withdrawn from a person, or from a whole organisation.
  disable: "bg-red-500/15 text-red-700 border-red-500/30",
  // inc28-fuel-bulk. Violet, with `generate`: a fuel file read and shown,
  // nothing stored.
  preview: "bg-violet-500/15 text-violet-700 border-violet-500/30",
  // Slate, with `update`: a file put on a batch's records, no figure changed.
  attach: "bg-slate-500/15 text-slate-700 border-slate-500/30",
  // Amber, with `recall`: rows that are in no batch change holder, their
  // figures do not.
  take_over: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Red, with `void`: a file's rows or a batch taken out of the inventory.
  retract: "bg-red-500/15 text-red-700 border-red-500/30",
  offboard: "bg-red-500/15 text-red-700 border-red-500/30",
  // Amber: a reset was requested for the account (no person is the actor) — worth a look.
  password_reset: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Amber too (pre-g5-security-hardening): an invitation refused because the
  // address already has an account — a probe is worth a look.
  invite_refused: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Amber: a password set from an email link — the account's credential changed.
  password_set: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Emerald, with `approve`: LP3-04's boundary confirmation — decisive, and
  // what makes a final report possible.
  confirm: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30",
  // Amber, with `lock`: LP3-04 PR C — a capture froze an open boundary version
  // unconfirmed; it can no longer change, and only a copy can be confirmed.
  freeze: "bg-amber-500/15 text-amber-700 border-amber-500/30",
  // Violet, with `generate`: a report dataset captured and retained.
  capture: "bg-violet-500/15 text-violet-700 border-violet-500/30",
  // Violet too: LP3-04 PR D — a retained dataset issued as a retained PDF.
  issue: "bg-violet-500/15 text-violet-700 border-violet-500/30",
  // Fuchsia, its own (inc26-roles-approval-chain): an approval whose approver
  // is the author. Decisive like `approve`, and the one approval an auditor
  // looks for, so it is never emerald — the trail's self-approved colour.
  self_approve: "bg-fuchsia-500/15 text-fuchsia-700 border-fuchsia-500/30",
  // Sky: the carry-over to the four-role model, written once per account with
  // no actor. Not a person's act and not a change of access in use; a reader
  // looks for it only to date the roles shown before it.
  role_model_change: "bg-sky-500/15 text-sky-700 border-sky-500/30",
  // Slate, the neutral: the evidence assistant read a file at its first
  // comparison (inc29). Not an act on the inventory: no record, row or status.
  read: "bg-slate-500/15 text-slate-700 border-slate-500/30",
};

const NEUTRAL_ACTION = "bg-slate-500/15 text-slate-700 border-slate-500/30";

function formatDateTime(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** Space underscores in a stored action or entity code. */
function humanise(value: string): string {
  return value.replace(/_/g, " ");
}

/**
 * One line describing what a row changed, derived from the diff. Deliberately
 * conservative: the diff shape varies per entity, so anything not recognised
 * falls back to nothing rather than guessing and misreporting a change.
 */
function summarise(
  row: AuditLogDTO,
  copy: ViewCopy<AuditBatchKey | "transition" | "handover_opened" | "handover_assignment" | "handover_authority" | "unassigned" | "central_reporter" | "company_user">,
  words: RecordWords,
): string | null {
  const diff = row.diff;
  if (!diff) return null;
  const transition = diff.transition as { from?: string; to?: string } | undefined;
  if (transition?.from && transition?.to) {
    return copy.t("transition", { from: words.status(transition.from), to: words.status(transition.to) });
  }
  if (diff.operation === "handover_opened") return copy.t("handover_opened");
  if (diff.operation === "handover_assignment" || diff.operation === "handover_authority") {
    const field = diff.operation === "handover_authority" ? "entryParty" : "assigneeId";
    const state = (snapshot: unknown) => {
      const value = (snapshot as Record<string, unknown> | null)?.[field];
      if (value === "central_reporter" || value === "company_user") return copy.t(value);
      return typeof value === "string" ? value : copy.t("unassigned");
    };
    return copy.t(diff.operation, { before: state(diff.before), after: state(diff.after) });
  }
  if (row.entity === "report") {
    const parts = [diff.template, diff.exportType, diff.year].filter(Boolean);
    return parts.length ? parts.join(" · ") : null;
  }
  if (diff.bulk === true) return summariseBatch(diff, copy);
  const after = diff.after as Record<string, unknown> | undefined;
  const before = diff.before as Record<string, unknown> | undefined;
  const name = (after?.legalName ?? after?.name ?? before?.legalName ?? before?.name) as
    | string
    | undefined;
  return name ?? null;
}

export default function AuditPage() {
  const tRoles = useTranslations("users");
  const t = useTranslations("audit");
  const tCommon = useTranslations("common");
  const actionLabels = {
    reprice: t("actions.reprice"),
    reject: t("actions.reject"),
    self_approve: t("actions.self_approve"),
    role_model_change: t("actions.role_model_change"),
    read: t("actions.read"),
  };
  const displayAction = (action: string) => auditActionLabel(action, actionLabels, humanise(action));
  const locale = useLocale();
  const recordWords = useRecordWords();
  const showStableError = useStableErrorToast();
  const actorWords: AuditActorWords = { system: t("system"), deleted: tCommon("actor.deleted") };
  /** A role as history names it (design Decision 10): today's four, the
   *  earlier model's `super_admin` and the three retired names by their labels;
   *  any other text as stored. */
  const roleName = (role: string) =>
    isUserRole(role) || (LEGACY_ROLES as readonly string[]).includes(role)
      ? tRoles(`roles.${role as DisplayRole}`)
      : role;
  const signOut = useSignOut();
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const [rows, setRows] = useState<AuditLogDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [entity, setEntity] = useState<string>(ANY);
  const [action, setAction] = useState<string>(ANY);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<AuditLogDTO | null>(null);
  // An activity record's row opens that record's history with the row marked
  // (WP5); a record since deleted falls back to the row's stored content.
  const [trailRow, setTrailRow] = useState<AuditLogDTO | null>(null);
  const openRow = (row: AuditLogDTO) => {
    if (row.entity === "activity_record" && row.entityId) setTrailRow(row);
    else setSelected(row);
  };
  /**
   * Offset paging over a table that grows AT THE HEAD shifts every page down as
   * new rows land mid-session — page 2 would silently re-show what was page 1.
   * Freezing an upper bound on first load turns the browse into a stable
   * snapshot (and stops `total` moving under the reader). `to` is exclusive.
   */
  const [readWindow] = useState(() => new Date().toISOString());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const page = await api.listAudit({
        limit: PAGE_SIZE,
        offset,
        to: readWindow,
        ...(entity !== ANY ? { entity: entity as never } : {}),
        ...(action !== ANY ? { action: action as never } : {}),
      });
      setRows(page.items);
      setTotal(page.total);
      setForbidden(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setForbidden(true);
        setRows([]);
        setTotal(0);
      } else {
        // A 401 reads "Your session has expired" from the catalogue, as before.
        showStableError(e);
      }
    } finally {
      setLoading(false);
    }
  }, [entity, action, offset, readWindow, showStableError]);

  useEffect(() => {
    void load();
  }, [load]);

  // The store is in-memory, so a hard load of /audit has no user until this
  // runs — without it the header renders "· ()" and the forbidden card says
  // "Your role is ⟨blank⟩". Every other page does the same bootstrap.
  useEffect(() => {
    api.me().then(setUser).catch(() => {
      /* the proxy already redirects an unauthenticated visitor to /login */
    });
  }, [setUser]);

  async function handleLogout() {
    await signOut();
  }

  // Client-side narrowing on top of the server filters: the server already
  // bounded the page, this just helps scan it.
  const searchTerm = search.trim().toLowerCase();
  const visible = searchTerm
    ? rows.filter((row) =>
        [
          row.userEmail,
          row.userFullName,
          row.entityId,
          row.entity,
          row.action,
          displayAction(row.action),
        ].some((value) => value?.toLowerCase().includes(searchTerm)),
      )
    : rows;

  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="pl-[280px]">
        <div className="p-8 space-y-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1 className="text-2xl font-semibold">{t("title")}</h1>
              <p className="text-sm text-muted-foreground">
                {/* Precise on purpose: this records mutations that go through
                    the API's audited paths. It is not a claim that nothing else
                    can ever change — user management, when it lands, must be
                    audited too or this line becomes false. */}
                {user
                  ? t("subtitleUser", { name: user.fullName ?? user.email, role: tRoles(`roles.${user.role}`) })
                  : t("subtitle")}
              </p>
            </div>
            <SignOutButton onClick={handleLogout} />
          </div>

          {forbidden ? (
            <Card>
              <CardContent className="flex items-start gap-3 py-8">
                <ShieldAlert className="h-5 w-5 text-amber-500 shrink-0" />
                <div className="space-y-1">
                  <p className="font-medium">{t("forbidden.title")}</p>
                  <p className="text-sm text-muted-foreground">
                    {t("forbidden.body", { role: user ? tRoles(`roles.${user.role}`) : "" })}
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                {/* Deliberately labelled as page-scoped. It filters the rows
                    already loaded, NOT the trail: an auditor who typed an email
                    here and saw "no matches" would otherwise conclude that
                    person never acted. Entity/action below are server-side. */}
                <Input
                  placeholder={t("filterPlaceholder")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="max-w-xs"
                />
                <Select
                  value={entity}
                  onValueChange={(v) => {
                    setEntity(v);
                    setOffset(0);
                  }}
                >
                  <SelectTrigger className="w-[200px]">
                    <SelectValue placeholder={t("allEntities")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY}>{t("allEntities")}</SelectItem>
                    {AUDIT_ENTITIES.map((e) => (
                      <SelectItem key={e} value={e}>
                        {humanise(e)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={action}
                  onValueChange={(v) => {
                    setAction(v);
                    setOffset(0);
                  }}
                >
                  <SelectTrigger className="w-[180px]">
                    <SelectValue placeholder={t("allActions")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY}>{t("allActions")}</SelectItem>
                    {AUDIT_ACTIONS.map((a) => (
                      <SelectItem key={a} value={a}>
                        {displayAction(a)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-sm text-muted-foreground ml-auto">
                  {t(total === 1 ? "entriesOne" : "entriesMany", { count: formatNumber(total, locale) })}
                </span>
              </div>

              <Card>
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t("columns.when")}</TableHead>
                        <TableHead>{t("columns.actor")}</TableHead>
                        <TableHead>{t("columns.role")}</TableHead>
                        <TableHead>{t("columns.action")}</TableHead>
                        <TableHead>{t("columns.entity")}</TableHead>
                        <TableHead>{t("columns.change")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {loading ? (
                        [...Array(6)].map((_, i) => (
                          <TableRow key={i}>
                            <TableCell colSpan={6}>
                              <Skeleton className="h-6 w-full" />
                            </TableCell>
                          </TableRow>
                        ))
                      ) : visible.length === 0 ? (
                        <TableRow>
                          <TableCell
                            colSpan={6}
                            className="text-center py-8 text-muted-foreground"
                          >
                            {search.trim() ? t("emptySearch") : t("empty")}
                          </TableCell>
                        </TableRow>
                      ) : (
                        visible.map((row) => (
                          <TableRow
                            key={row.id}
                            className="cursor-pointer"
                            onClick={() => openRow(row)}
                          >
                            <TableCell className="text-sm whitespace-nowrap">
                              {formatDateTime(row.createdAt, locale)}
                            </TableCell>
                            <TableCell className="text-sm">
                              {(() => {
                                const actor = actorLabel(row, actorWords);
                                return actor.muted ? (
                                  <span className="text-muted-foreground italic">
                                    {actor.text}
                                  </span>
                                ) : (
                                  actor.text
                                );
                              })()}
                            </TableCell>
                            <TableCell className="text-sm">
                              {row.role ? (
                                <span className="text-xs">{roleName(row.role)}</span>
                              ) : (
                                // Pre-WP7 rows have no role. Saying so is more
                                // honest than rendering today's role, which
                                // would misstate who was allowed to do what.
                                <span className="text-muted-foreground text-xs">
                                  {t("notRecorded")}
                                </span>
                              )}
                            </TableCell>
                            <TableCell>
                              <Badge
                                className={cn(
                                  "text-xs",
                                  // Typed map so a new action fails to compile;
                                  // tolerant lookup so a RETIRED one still
                                  // renders instead of crashing the page.
                                  ACTION_COLORS[row.action] ?? NEUTRAL_ACTION,
                                )}
                              >
                                {displayAction(row.action)}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-sm">{humanise(row.entity)}</TableCell>
                            <TableCell className="text-sm text-muted-foreground">
                              {summarise(row, { t, locale }, recordWords) ?? "—"}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">
                  {t("page", { page: formatNumber(page, locale), pages: formatNumber(pages, locale) })}
                </span>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={offset === 0 || loading}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                  >
                    <ChevronLeft className="h-4 w-4" /> {t("previous")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={offset + PAGE_SIZE >= total || loading}
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                  >
                    {t("next")} <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      <RecordTrail
        recordId={trailRow?.entityId ?? null}
        open={!!trailRow}
        onOpenChange={(open) => !open && setTrailRow(null)}
        markedEventId={trailRow?.id ?? null}
        onNotFound={() => {
          setSelected(trailRow);
          setTrailRow(null);
        }}
        onShowStored={() => {
          setSelected(trailRow);
          setTrailRow(null);
        }}
      />
      <Sheet open={!!selected} onOpenChange={(open) => !open && setSelected(null)}>
        <SheetContent className="w-full sm:max-w-lg overflow-y-auto">
          <SheetHeader>
            <SheetTitle>
              {selected ? t("sheet.title", {
                action: auditActionLabel(selected.action, actionLabels),
                entity: humanise(selected.entity),
              }) : ""}
            </SheetTitle>
          </SheetHeader>
          {selected && (
            <div className="space-y-4 mt-4 text-sm">
              <div className="grid grid-cols-3 gap-2">
                <span className="text-muted-foreground">{t("sheet.when")}</span>
                <span className="col-span-2">{formatDateTime(selected.createdAt, locale)}</span>
                <span className="text-muted-foreground">{t("sheet.actor")}</span>
                <span className="col-span-2">
                  {actorLabel(selected, actorWords).text}
                </span>
                <span className="text-muted-foreground">{t("sheet.role")}</span>
                <span className="col-span-2 text-xs">
                  {selected.role ? roleName(selected.role) : t("notRecorded")}
                </span>
                <span className="text-muted-foreground">{t("sheet.entityId")}</span>
                <span className="col-span-2 font-mono text-xs break-all">
                  {selected.entityId ?? "—"}
                </span>
              </div>
              <div>
                <p className="text-muted-foreground mb-1">{t("sheet.change")}</p>
                <pre className="rounded-lg bg-muted/60 p-3 text-xs overflow-x-auto">
                  {JSON.stringify(selected.diff, null, 2) ?? "—"}
                </pre>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
