"use client";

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
import { api } from "@/lib/api";
import {
  assignmentBlock,
  assignmentInvitation,
  assignmentPayload,
  assignmentWithdraws,
  boundaryOffer,
  choosePerson,
  emptyDraft,
  grantBoundaryVersion,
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
  type InventoryBoundarySnapshot,
  type Locale,
  type NodeType,
  type UserSummaryDTO,
} from "@/lib/types";
import { cn } from "@/lib/utils";

import { HandoverImpact } from "./work-handovers";
import type { ImmediateHandoverAssignment } from "@/lib/types";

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
  const [refusal, setRefusal] = useState<string | null>(null);
  const [choices, setChoices] = useState<ImmediateHandoverAssignment[]>([]);
  const [saving, setSaving] = useState(false);
  // Each opening is numbered: an answer read for an earlier one is dropped.
  const openSeq = useRef(0);

  useEffect(() => {
    if (!open) return;
    const seq = ++openSeq.current;
    setPeople(null);
    setOffer(null);
    setLoadFailed(false);
    setRefusal(null);
    setChoices([]);
    setDraft(emptyDraft(locale));
    (async () => {
      const [all, boundary] = await Promise.all([
        everyUser(),
        api.listInventoryBoundaries(year).then(async (versions): Promise<InventoryBoundarySnapshot | null> => {
          const version = grantBoundaryVersion(versions);
          return version ? (await api.getInventoryBoundary(version.id)).boundary : null;
        }),
      ]);
      if (seq !== openSeq.current) return;
      const read = boundaryOffer(boundary, companies);
      setPeople(all);
      setOffer(read);
      const start = emptyDraft(locale);
      const chosen = person ? (all.find((u) => u.id === person.id) ?? person) : null;
      // Nobody to choose yet: the address field is the way in.
      if (chosen) setDraft(choosePerson(start, chosen, read, companies));
      else setDraft(grantPeople(all, locale).length === 0 ? { ...start, mode: "invite" } : start);
    })().catch((e) => {
      if (seq !== openSeq.current) return;
      setLoadFailed(true);
      showError(e);
    });
    // The opening, the person, the year and the company list decide the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, person?.id, year, companies]);

  const ready = people !== null && offer !== null;
  const shownOffer = offer ?? NO_OFFER;
  const candidates = useMemo(() => grantPeople(people ?? [], locale), [people, locale]);
  const categories = offeredCategories(draft, shownOffer);
  const offered = offeredCompanies(draft, shownOffer, companies);
  const selected = new Set(selectedCompanies(draft, shownOffer, companies));
  const block = ready ? assignmentBlock(draft, shownOffer, companies) : "person";
  const withdraws = ready && assignmentWithdraws(draft, shownOffer, companies);
  const nameOf = (id: string) => names.get(id) ?? "—";
  const update = (change: (d: AssignmentDraft) => AssignmentDraft) => {
    setRefusal(null);
    setChoices([]);
    setDraft(change);
  };

  async function save() {
    if (!ready || block !== null) return;
    setSaving(true);
    setRefusal(null);
    let personId = draft.personId;
    try {
      if (draft.mode === "invite") {
        const known = userByEmail(people ?? [], draft.email);
        if (known) {
          personId = known.id;
        } else {
          let created: UserSummaryDTO;
          try {
            created = await api.inviteUser(assignmentInvitation(draft));
          } catch (e) {
            // A registered address the list does not hold (`membership_exists`)
            // or any other refusal: nothing was written, the dialog stays.
            setRefusal(describe(e).title);
            return;
          }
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
      const updated = await api.setCentralReporterGrant(personId, { ...assignmentPayload(draft, shownOffer, companies), ...(choices.length ? { assignments: choices } : {}) });
      toast.success(withdraws ? t("grantDialog.withdrawnToast") : t("grantDialog.saved"));
      if (updated.handover?.assignments.some(a => a.outcome === "awaiting_assignment")) toast.info(t("handover.deferred"));
      onSaved(updated);
      onOpenChange(false);
    } catch (e) {
      setRefusal(describe(e).title);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
          <div className="space-y-5">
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
                        onClick={() => update((d) => ({ ...d, mode }))}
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
                        <label key={id} className="flex items-center gap-2 text-sm">
                          <Checkbox
                            checked={selected.has(id)}
                            onCheckedChange={(checked) => update((d) => toggleAssignmentCompany(d, id, checked === true))}
                          />
                          {nameOf(id)}
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}

            {open && draft.mode === "existing" && draft.personId && !block && <HandoverImpact id={draft.personId} names={names} request={{ action: "replace_grant", grant: assignmentPayload(draft, shownOffer, companies) }} onChange={setChoices} />}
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
          </div>
        )}

        {refusal && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid="grant-refusal">
            {refusal}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("grantDialog.cancel")}
          </Button>
          <Button disabled={saving || !ready || block !== null} onClick={() => void save()} className={cn(withdraws && "bg-destructive text-white hover:bg-destructive/90")}>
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
    </Dialog>
  );
}
