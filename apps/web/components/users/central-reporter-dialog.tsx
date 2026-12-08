"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { AlertTriangle, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError } from "@/lib/api";
import {
  assignmentBlock,
  assignmentInvitation,
  assignmentPayload,
  eligibleCategories,
  toggleAssignmentPair,
  boundaryOffer,
  choosePerson,
  emptyDraft,
  grantPeople,
  offeredCategories,
  offeredCompanies,
  selectedCompanies,
  toggleAssignmentCategory,
  toggleAssignmentCompany,
  userByEmail,
  NO_OFFER,
  type AssignmentDraft,
  type BoundaryOffer,
} from "@/lib/central-reporter-assignment-view";
import { everyUser } from "@/lib/every-user";
import { useDescribeError, useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import {
  COMPANY_ROLES,
  SUPPORTED_LOCALES,
  type CompanyRole,
  type ControlKind,
  type Locale,
  type NodeType,
  type UserSummaryDTO,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { WithdrawAccessConfirm } from "@/components/users/membership-rows";

type Company = { id: string; nodeType: NodeType; control: ControlKind };

/**
 * The central reporter assignment (phase3 design D8; spec `central-reporting`):
 * four fields — the person (an account of the organisation, or an address
 * invited on the same screen: invited first, then the grant saved), the role,
 * the categories and the companies, both read from the reporting year's
 * inventory boundary. Shared by the users screen and the setup wizard's step
 * 7; only a masterkey is offered it (`central_reporter.grant`). A refusal
 * stays in the dialog, in the reader's language. Every decision is
 * `lib/central-reporter-assignment-view.ts`'s.
 */
async function readGrantOffer(year: number, companies: readonly Company[]): Promise<BoundaryOffer> {
  return boundaryOffer(await api.currentDeclaration(year), companies);
}

export function CentralReporterDialog({
  open,
  onOpenChange,
  person,
  companies,
  names,
  year,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The person the dialog opens on (a users-list row), or null to choose one. */
  person: UserSummaryDTO | null;
  /** The organisation's companies; those that hold records are offered. */
  companies: readonly Company[];
  names: ReadonlyMap<string, string>;
  /** The reporting year whose inventory boundary decides what is offered. */
  year: number;
  /** The person's account as the API answers it after the save (and after the invitation, when one was sent). */
  onSaved: (updated: UserSummaryDTO) => void;
}) {
  const t = useTranslations("users");
  const tCategory = useTranslations("categories");
  const locale = useLocale() as Locale;
  const describe = useDescribeError();
  const showError = useErrorToast();
  const [people, setPeople] = useState<UserSummaryDTO[] | null>(null);
  const [offer, setOffer] = useState<BoundaryOffer | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState<AssignmentDraft>(() => emptyDraft(locale));
  const [baseline, setBaseline] = useState<AssignmentDraft | null>(null);
  useDashboardDirtyForm(open && !!baseline && JSON.stringify(draft) !== JSON.stringify(baseline));
  const [refusal, setRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The withdrawal confirmation (phase3-round2 PR2, task 2.3): open before a save that removes pairs or the grant.
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  // Each opening is numbered: an answer read for an earlier one is dropped.
  const openSeq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setSaving(false);
    setConfirmWithdraw(false);
    const seq = ++openSeq.current;
    setPeople(null);
    setOffer(null);
    setLoadFailed(false);
    setRefusal(null);
    setBaseline(null);
    setDraft(emptyDraft(locale));
    (async () => {
      const [all, read] = await Promise.all([
        everyUser(),
        readGrantOffer(year, companies),
      ]);
      if (seq !== openSeq.current) return;
      setPeople(all);
      setOffer(read);
      const start = emptyDraft(locale);
      const chosen = person ? (all.find((u) => u.id === person.id) ?? person) : null;
      // Nobody to choose yet: the address field is the way in.
      const initial: AssignmentDraft = chosen ? choosePerson(start, chosen, read, companies) : grantPeople(all, locale).length === 0 ? { ...start, mode: "invite" } : start;
      setDraft(initial);
      setBaseline(initial);
    })().catch((e) => {
      if (seq !== openSeq.current) return;
      setLoadFailed(true);
      showError(e);
    });
    return () => { openSeq.current = seq + 1; };
    // The opening, the person, the year and the company list decide the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, person?.id, year, companies]);

  const ready = people !== null && offer !== null;
  const shownOffer = offer ?? NO_OFFER;
  const candidates = useMemo(() => grantPeople(people ?? [], locale), [people, locale]);
  const categories = offeredCategories(draft, shownOffer);
  const offered = offeredCompanies(draft, shownOffer, companies);
  const selected = new Set(selectedCompanies(draft, shownOffer, companies));
  const payload = assignmentPayload(draft, shownOffer, companies, year);
  const withdraws = ready && draft.mode === "existing" && draft.standing !== null && (payload.preview?.selectedRows.length ?? 0) === 0;
  const block = !ready ? "person" : assignmentBlock(draft, shownOffer, companies);
  const removedRows = (draft.standing?.rows ?? []).map(row => ({
    ...row, categories: row.categories.filter(category => !payload.preview?.selectedRows.some(
      selectedRow => selectedRow.subsidiaryId === row.subsidiaryId && selectedRow.categories.includes(category))),
  })).filter(row => row.categories.length);
  const nameOf = (id: string) => names.get(id) ?? "—";
  const update = (change: (d: AssignmentDraft) => AssignmentDraft) => {
    if (saving) return;
    setRefusal(null);
    setDraft(change);
  };

  async function save() {
    if (!ready || block !== null) return;
    setSaving(true);
    setRefusal(null);
    const seq = openSeq.current;
    let personId = draft.personId;
    try {
      if (draft.mode === "invite") {
        const known = userByEmail(people ?? [], draft.email);
        if (known) {
          if (known.access.some(row => row.kind === "central_reporter")) {
            setDraft(choosePerson(draft, known, shownOffer, companies));
            setRefusal(t("grantDialog.reviewExisting"));
            return;
          }
          personId = known.id;
        } else {
          const created = await api.inviteUser(assignmentInvitation(draft));
          if (seq !== openSeq.current) return;
          if (created.invitation?.status === "sent") toast.success(t("invited", { email: created.email }));
          else toast.warning(t("invitedNotDelivered", { email: created.email }));
          // The account exists now: a grant refused after this is retried on
          // it, never by a second invitation.
          personId = created.id;
          setPeople((list) => [created, ...(list ?? []).filter((u) => u.id !== created.id)]);
          setDraft((d) => ({ ...d, mode: "existing", personId: created.id }));
        }
      }
      if (personId === null) return;
      const updated = await api.setCentralReporterGrant(personId, payload);
      if (seq !== openSeq.current) return;
      toast.success(withdraws ? t("grantDialog.withdrawnToast") : t("grantDialog.saved"));
      onSaved(updated);
      onOpenChange(false);
    } catch (e) {
      if (seq !== openSeq.current) return;
      setRefusal(describe(e).title);
      if (e instanceof ApiError && e.code === "reporter_grant_review_required") {
        try {
          const fresh = await readGrantOffer(year, companies);
          if (seq !== openSeq.current) return;
          const excludedPairs = Object.fromEntries(companies.map(({ id }) => [
            id, draft.categories.filter(c => !payload.preview?.selectedRows.some(row => row.subsidiaryId === id && row.categories.includes(c))),
          ]));
          setOffer(fresh);
          setDraft(current => ({ ...current, excludedPairs }));
        } catch (refreshError) {
          if (seq !== openSeq.current) return;
          setOffer(null);
          setLoadFailed(true);
          showError(refreshError);
        }
      }
    } finally {
      if (seq === openSeq.current) setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!saving) onOpenChange(next); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="central-reporter-dialog">
        <DialogHeader>
          <DialogTitle>{person ? t("grantDialog.titleFor", { name: person.fullName }) : t("grantDialog.title")}</DialogTitle>
          <DialogDescription>{t("grantDialog.description")}</DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid="grant-load-failed">
            {t("grantDialog.loadFailed")}
          </p>
        ) : !ready ? (
          <div className="space-y-3">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <fieldset disabled={saving} className="space-y-5">
            {/* 1. The person */}
            <section className="space-y-2" data-testid="grant-person">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium">{t("grantDialog.person")}</p>
                {!person && (
                  <div className="inline-flex rounded-md border p-0.5" role="tablist" aria-label={t("grantDialog.person")}>
                    {(["existing", "invite"] as const).map((mode) => (
                      <Button
                        key={mode}
                        type="button"
                        role="tab"
                        size="sm"
                        aria-selected={draft.mode === mode}
                        variant={draft.mode === mode ? "default" : "ghost"}
                        className="h-7 px-2 text-xs"
                        data-testid={`grant-person-${mode}`}
                        onClick={() => update(d => d.mode === mode ? d : { ...emptyDraft(d.language), mode })}
                      >
                        {mode === "existing" ? t("grantDialog.existingPerson") : t("grantDialog.invitePerson")}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
              {person ? (
                <p className="text-sm">
                  {person.fullName} <span className="text-muted-foreground">· {person.email}</span>
                </p>
              ) : draft.mode === "existing" ? (
                <Select
                  value={draft.personId ?? ""}
                  onValueChange={(id) => {
                    const chosen = candidates.find((u) => u.id === id);
                    if (chosen) update((d) => choosePerson(d, chosen, shownOffer, companies));
                  }}
                >
                  <SelectTrigger aria-label={t("grantDialog.person")} data-testid="grant-person-select">
                    <SelectValue placeholder={t("grantDialog.choosePerson")} />
                  </SelectTrigger>
                  <SelectContent>
                    {candidates.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.fullName} · {u.email}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="grant-email">{t("inviteDialog.email")}</Label>
                    <Input
                      id="grant-email"
                      type="email"
                      maxLength={254}
                      value={draft.email}
                      onChange={(e) => update((d) => ({ ...d, email: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="grant-name">{t("inviteDialog.name")}</Label>
                    <Input
                      id="grant-name"
                      maxLength={200}
                      value={draft.fullName}
                      onChange={(e) => update((d) => ({ ...d, fullName: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t("inviteDialog.language")}</Label>
                    <Select value={draft.language} onValueChange={(v) => update((d) => ({ ...d, language: v as Locale }))}>
                      <SelectTrigger aria-label={t("inviteDialog.language")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SUPPORTED_LOCALES.map((l) => (
                          <SelectItem key={l} value={l}>
                            {t(`languages.${l}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <p className="text-xs text-muted-foreground sm:col-span-2">{t("grantDialog.inviteHelp")}</p>
                </div>
              )}
            </section>

            {/* 2. The role */}
            <section className="space-y-2">
              <Label>{t("grantDialog.role")}</Label>
              <Select value={draft.role} onValueChange={(v) => update((d) => ({ ...d, role: v as CompanyRole }))}>
                <SelectTrigger aria-label={t("grantDialog.role")} data-testid="grant-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COMPANY_ROLES.map((r) => (
                    <SelectItem key={r} value={r}>
                      {t(`roles.${r}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t("grantDialog.roleHelp")}</p>
            </section>

            {/* 3. The categories, from the year's boundary */}
            <section className="space-y-2">
              <p className="text-sm font-medium">{t("grantDialog.categoriesHeading")}</p>
              {categories.length === 0 ? (
                <p className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/60 p-3 text-sm text-amber-900" role="status" data-testid="grant-no-boundary">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  {t("grantDialog.noBoundary", { year: String(year) })}
                </p>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">{t("grantDialog.categoriesHelp", { year: String(year) })}</p>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1.5" data-testid="grant-categories">
                    {categories.map((c) => (
                      <label key={c} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={draft.categories.includes(c)}
                          onCheckedChange={(checked) => update((d) => toggleAssignmentCategory(d, c, checked === true))}
                        />
                        {tCategory(c)}
                      </label>
                    ))}
                  </div>
                </>
              )}
            </section>

            {/* 4. The companies a chosen category is ticked for, all selected */}
            {categories.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium">{t("grantDialog.companiesHeading")}</p>
                  {offered.length > 0 && (
                    <span className="text-xs text-muted-foreground" aria-live="polite" data-testid="grant-companies-count">
                      {t("picker.selectedCount", {
                        count: formatNumber(selected.size, locale),
                        total: formatNumber(offered.length, locale),
                      })}
                    </span>
                  )}
                </div>
                {offered.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("grantDialog.companiesNone")}</p>
                ) : (
                  <>
                    <p className="text-xs text-muted-foreground">{t("grantDialog.companiesHelp")}</p>
                    <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border p-3" data-testid="grant-companies">
                      {offered.map((id) => (
                        <div key={id}>
                          <label className="flex items-center gap-2 text-sm">
                            <Checkbox checked={selected.has(id)} onCheckedChange={checked =>
                              update(d => toggleAssignmentCompany(d, id, checked === true))} />
                            {nameOf(id)}
                          </label>
                          {selected.has(id) && (
                            <div className="ms-6 space-y-1" role="group" aria-label={nameOf(id)}>
                              {eligibleCategories(draft, shownOffer, id).map(category => (
                                <label key={category} className="flex items-center gap-2 text-xs">
                                  <Checkbox checked={!draft.excludedPairs[id]?.includes(category)} onCheckedChange={checked =>
                                    update(d => toggleAssignmentPair(d, id, category, checked === true))} />
                                  {tCategory(category)}
                                </label>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}

            {removedRows.length > 0 && (
              <div className="text-xs text-amber-700">
                <p>{t("grantDialog.pairsRemoved")}</p>
                <ul>{removedRows.map(row => <li key={row.subsidiaryId}>
                  {nameOf(row.subsidiaryId)} · {row.categories.map(category => tCategory(category)).join(", ")}
                </li>)}</ul>
              </div>
            )}
            {withdraws && (
              <p className="flex items-start gap-2 text-xs text-amber-700" role="status" data-testid="grant-withdraw-note">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("grantDialog.withdrawNote")}
              </p>
            )}
            {block !== null && block !== "person" && (
              <p className="text-xs text-muted-foreground" data-testid="grant-block">
                {t(`grantDialog.block.${block}`)}
              </p>
            )}
          </fieldset>
        )}

        {refusal && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid="grant-refusal">
            {refusal}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            {t("grantDialog.cancel")}
          </Button>
          <Button
            disabled={saving || !ready || block !== null}
            onClick={() => {
              // A save that takes access away is confirmed first; the dialog lists what goes.
              if (draft.mode === "existing" && (withdraws || removedRows.length > 0)) setConfirmWithdraw(true);
              else void save();
            }}
            className={cn(withdraws && "bg-destructive text-white hover:bg-destructive/90")}
          >
            {saving
              ? t("grantDialog.submitting")
              : withdraws
                ? t("grantDialog.withdraw")
                : draft.mode === "invite"
                  ? t("grantDialog.submitInvite")
                  : t("grantDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
      <WithdrawAccessConfirm
        open={confirmWithdraw}
        grant
        name={people?.find((u) => u.id === draft.personId)?.fullName ?? person?.fullName ?? ""}
        companies={withdraws ? (draft.standing?.rows ?? []).map((row) => nameOf(row.subsidiaryId)) : removedRows.map((row) => nameOf(row.subsidiaryId))}
        onCancel={() => setConfirmWithdraw(false)}
        onConfirm={() => {
          setConfirmWithdraw(false);
          void save();
        }}
      />
    </Dialog>
  );
}
