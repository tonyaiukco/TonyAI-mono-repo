"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { api } from "@/lib/api";

import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";

import {
  CATEGORIES,
  SUPPORTED_LOCALES,
  type Locale,
  type SubsidiaryDTO,
  type UserAccessGrantDTO,
  type UserRole,
  type UserSummaryDTO,
} from "@/lib/types";
import {
  accessWarnings,
  categorySelection,
  chooseCompany,
  clearCategories,
  companySelection,
  invitePayload,
  inviteSendable,
  isCarriedOver,
  pickerKind,
  restoreCompany,
  initialInviteRole,
  inviteConflict,
  inviteOutcome,
  selectAllCategories,
  selectAllCompanies,
  toggleCategory,
  toggleCompany,
  withdrawCompany,
  type AccessDraft,
  type InviteConflict,
  type InviteDrafts,
  type Reader,
} from "@/lib/users-view";
import { cn } from "@/lib/utils";

/**
 * The invitation dialog and the access picker of the users screen (moved out
 * of `app/users/page.tsx` unchanged so the setup wizard's users step reuses
 * them — Phase 3, Bug Report v5 items 02 and 07).
 */

/**
 * The users screen's refusal toast. Every refusal it meets has its own code
 * and is worded by the shared error catalogue (the role in
 * `membership_role_conflict` and `membership_exists` by its label).
 */
export function useUsersErrorToast(): (error: unknown) => void {
  return useErrorToast();
}

export function WarningLine({ children, testId }: { children: React.ReactNode; testId: string }) {
  return (
    <p className="flex items-start gap-1.5 text-xs text-amber-700" role="status" data-testid={testId}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      {children}
    </p>
  );
}

/** Two small text buttons: select all and clear. */
export function SelectAllClear({
  onSelectAll,
  onClear,
  selectAllDisabled,
  clearDisabled,
  selectAllLabel,
  clearLabel,
}: {
  onSelectAll: () => void;
  onClear: () => void;
  selectAllDisabled: boolean;
  clearDisabled: boolean;
  selectAllLabel?: string;
  clearLabel?: string;
}) {
  const t = useTranslations("users");
  return (
    <div className="flex gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2"
        disabled={selectAllDisabled}
        aria-label={selectAllLabel}
        onClick={onSelectAll}
      >
        {t("picker.selectAll")}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2"
        disabled={clearDisabled}
        aria-label={clearLabel}
        onClick={onClear}
      >
        {t("picker.clear")}
      </Button>
    </div>
  );
}

/** One company's category checklist, with its own count, select all and clear; nothing is ticked for a newly chosen company. */
export function CategoryChecklist({
  grant,
  name,
  onChange,
}: {
  grant: UserAccessGrantDTO;
  name: string;
  onChange: (change: (draft: AccessDraft) => AccessDraft) => void;
}) {
  const t = useTranslations("users");
  const tCategory = useTranslations("categories");
  const locale = useLocale() as Locale;
  const state = categorySelection(grant);
  const id = grant.subsidiaryId;
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3" data-testid="category-picker">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium">{t("picker.categoriesHeading", { name })}</span>
        <SelectAllClear
          onSelectAll={() => onChange((d) => selectAllCategories(d, id))}
          onClear={() => onChange((d) => clearCategories(d, id))}
          selectAllDisabled={state.allSelected}
          clearDisabled={state.noneSelected}
          selectAllLabel={t("picker.selectAllCategoriesFor", { name })}
          clearLabel={t("picker.clearCategoriesFor", { name })}
        />
      </div>
      <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="category-picker-count">
        {t("picker.categoriesCount", { count: formatNumber(state.count, locale), total: formatNumber(state.total, locale) })}
      </p>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        {CATEGORIES.map((c) => (
          <label key={c} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={grant.categories.includes(c)}
              onCheckedChange={(checked) => onChange((d) => toggleCategory(d, id, c, checked === true))}
            />
            {tCategory(c)}
          </label>
        ))}
      </div>
      {state.noneSelected && (
        <WarningLine testId="category-picker-empty">{t("picker.noCategoryWarning", { name })}</WarningLine>
      )}
    </div>
  );
}

/**
 * The one access picker (invite and access dialogs). Lists only the companies
 * the reader may assign. A super_admin's: several companies, "n of m
 * selected", select all and clear. A standard user's: one company and its
 * category checklist; a carried-over account's several companies are shown
 * as held and removable, with none addable. Empty selections are warned,
 * never refused.
 */
export function AccessPicker({
  role,
  initial,
  draft,
  onChange,
  assignable,
  names,
  help,
}: {
  role: UserRole;
  /** The account's grants when the dialog opened (none for an invitation). */
  initial: readonly UserAccessGrantDTO[];
  draft: AccessDraft;
  onChange: (change: (draft: AccessDraft) => AccessDraft) => void;
  assignable: SubsidiaryDTO[];
  names: ReadonlyMap<string, string>;
  help?: string;
}) {
  const t = useTranslations("users");
  const locale = useLocale() as Locale;
  const kind = pickerKind(role);
  const warnings = accessWarnings(role, draft, assignable);
  const carriedOver = isCarriedOver(role, initial);
  const nameOf = (id: string) => names.get(id) ?? "";

  const none = (
    <p className="rounded-md border p-3 text-sm text-muted-foreground" data-testid="subsidiary-picker-none">
      {t("picker.noneAssignable")}
    </p>
  );

  let body: React.ReactNode;
  if (kind === "companies") {
    const state = companySelection(draft, assignable);
    const ticked = new Set(draft.map((g) => g.subsidiaryId));
    body = (
      <>
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground" aria-live="polite" data-testid="subsidiary-picker-count">
            {t("picker.selectedCount", { count: formatNumber(state.count, locale), total: formatNumber(state.total, locale) })}
          </span>
          <SelectAllClear
            onSelectAll={() => onChange((d) => selectAllCompanies(d, assignable))}
            onClear={() => onChange(() => [])}
            selectAllDisabled={state.total === 0 || state.allSelected}
            clearDisabled={draft.length === 0}
          />
        </div>
        {warnings.noneAssignable ? (
          none
        ) : (
          <div className="max-h-48 space-y-2 overflow-y-auto rounded-md border p-3">
            {assignable.map((s) => (
              <label key={s.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={ticked.has(s.id)}
                  onCheckedChange={(checked) => onChange((d) => toggleCompany(d, s.id, checked === true))}
                />
                {s.legalName}
              </label>
            ))}
          </div>
        )}
      </>
    );
  } else if (carriedOver) {
    const current = new Map(draft.map((g) => [g.subsidiaryId, g]));
    body = (
      <>
        <p className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-xs" data-testid="held-companies-note">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          {t("picker.heldNote")}
        </p>
        <div className="max-h-[22rem] space-y-3 overflow-y-auto">
          {initial.map((held) => {
            const name = nameOf(held.subsidiaryId);
            const grant = current.get(held.subsidiaryId);
            return (
              <div key={held.subsidiaryId} className="space-y-2" data-testid="held-company">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className={cn("font-medium", !grant && "text-muted-foreground line-through")}>{name}</span>
                  {grant ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-destructive"
                      aria-label={t("picker.withdrawFor", { name })}
                      onClick={() => onChange((d) => withdrawCompany(d, held.subsidiaryId))}
                    >
                      {t("picker.withdraw")}
                    </Button>
                  ) : (
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      {t("picker.withdrawn")}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2"
                        aria-label={t("picker.restoreFor", { name })}
                        onClick={() => onChange((d) => restoreCompany(d, initial, held.subsidiaryId))}
                      >
                        {t("picker.restore")}
                      </Button>
                    </span>
                  )}
                </div>
                {grant && <CategoryChecklist grant={grant} name={name} onChange={onChange} />}
              </div>
            );
          })}
        </div>
      </>
    );
  } else {
    const chosen = draft[0];
    const state = companySelection(draft, assignable);
    body = (
      <>
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground" aria-live="polite" data-testid="subsidiary-picker-count">
            {t("picker.selectedCount", { count: formatNumber(state.count, locale), total: formatNumber(state.total, locale) })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={draft.length === 0}
            aria-label={t("picker.clearCompany")}
            onClick={() => onChange(() => [])}
          >
            {t("picker.clear")}
          </Button>
        </div>
        {warnings.noneAssignable ? (
          none
        ) : (
          <RadioGroup
            value={chosen?.subsidiaryId ?? ""}
            onValueChange={(id) => onChange((d) => chooseCompany(d, id))}
            className="max-h-40 gap-2 overflow-y-auto rounded-md border p-3"
            aria-label={t("picker.singleHeading")}
          >
            {assignable.map((s) => (
              <label key={s.id} className="flex items-center gap-2 text-sm">
                <RadioGroupItem value={s.id} />
                {s.legalName}
              </label>
            ))}
          </RadioGroup>
        )}
        {chosen && <CategoryChecklist grant={chosen} name={nameOf(chosen.subsidiaryId)} onChange={onChange} />}
      </>
    );
  }

  const heading = kind === "companies" ? t("picker.heading") : carriedOver ? t("picker.heldHeading") : t("picker.singleHeading");
  return (
    <fieldset className="space-y-2" data-testid="subsidiary-picker">
      <legend className="text-sm font-medium leading-none">{heading}</legend>
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
      {body}
      {/* Shown with no subsidiary at all too: an invitation sent before any exists still leaves the user unable to work. */}
      {warnings.noCompany && <WarningLine testId="subsidiary-picker-empty">{t("picker.emptyWarning")}</WarningLine>}
    </fieldset>
  );
}

export function InviteDialog({
  open,
  onOpenChange,
  reader,
  roles,
  assignable,
  names,
  defaultLanguage,
  knownIds,
  onInvited,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Who sends it: decides whether a role conflict is offered for replacement. */
  reader: Reader | null;
  roles: readonly UserRole[];
  assignable: SubsidiaryDTO[];
  names: ReadonlyMap<string, string>;
  defaultLanguage: Locale;
  /** The accounts the screen already lists: an answer naming one added a role, it invited no one. */
  knownIds?: ReadonlySet<string>;
  /** The member as they now stand, and whether an invitation went out or a company role was added. */
  onInvited: (created: UserSummaryDTO, outcome: "invited" | "added", role: UserRole) => void;
}) {
  const t = useTranslations("users");
  const usersErrorToast = useUsersErrorToast();
  // phase3 (design D5): the registered-address branch's 409, said in the dialog.
  const [conflict, setConflict] = useState<InviteConflict | null>(null);
  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [role, setRole] = useState<UserRole | null>(initialInviteRole(roles));
  const [language, setLanguage] = useState<Locale>(defaultLanguage);
  const [drafts, setDrafts] = useState<InviteDrafts>({});
  const [sending, setSending] = useState(false);
  const firstRole = initialInviteRole(roles);
  useDashboardDirtyForm(open && (email !== "" || fullName !== "" || role !== firstRole || language !== defaultLanguage ||
    Object.values(drafts).some(grants => grants.length > 0)));

  useEffect(() => {
    if (!open) return;
    setEmail("");
    setFullName("");
    setRole(firstRole);
    setLanguage(defaultLanguage);
    setDrafts({});
    setConflict(null);
  }, [open, defaultLanguage, firstRole]);

  // Any change to the request asks the question afresh.
  useEffect(() => setConflict(null), [email, role, drafts]);

  async function send(replaceRole: boolean) {
    if (!role) return;
    setSending(true);
    const sentAt = Date.now();
    try {
      const body = invitePayload({ email, fullName, role, language, drafts });
      const created = await api.inviteUser(replaceRole ? { ...body, replaceRole: true } : body);
      onOpenChange(false);
      onInvited(created, inviteOutcome(created, knownIds ?? new Set(), sentAt), role);
    } catch (error) {
      const found = inviteConflict(reader, error, role);
      if (found) setConflict(found);
      // An organisation past its bound of refused invitations answers its own
      // code, `invite_refusals_exhausted`, worded by the errors catalogue.
      else usersErrorToast(error);
    } finally {
      setSending(false);
    }
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    void send(false);
  }

  const kind = role ? pickerKind(role) : "wholeOrganisation";
  // The API refuses a super_admin's invitation, or a confirmed replacement to
  // a company role, that names no company (D2); the picker's warning says why.
  const sendable = role !== null && inviteSendable(reader, { role, drafts }, "send");
  const confirmable = role !== null && inviteSendable(reader, { role, drafts }, "confirm");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <form onSubmit={onSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t("inviteDialog.title")}</DialogTitle>
            <DialogDescription>{t("inviteDialog.description")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="invite-email">{t("inviteDialog.email")}</Label>
            <Input id="invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="invite-name">{t("inviteDialog.name")}</Label>
            <Input id="invite-name" value={fullName} onChange={(e) => setFullName(e.target.value)} required maxLength={200} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label>{t("inviteDialog.role")}</Label>
              <Select value={role ?? undefined} onValueChange={(v) => setRole(v as UserRole)} disabled={roles.length < 2}>
                <SelectTrigger aria-label={t("inviteDialog.role")}>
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
            </div>
            <div className="space-y-2">
              <Label>{t("inviteDialog.language")}</Label>
              <Select value={language} onValueChange={(v) => setLanguage(v as Locale)}>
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
          </div>
          {role && kind !== "wholeOrganisation" ? (
            <AccessPicker
              role={role}
              initial={[]}
              draft={drafts[role] ?? []}
              onChange={(change) => setDrafts((all) => ({ ...all, [role]: change(all[role] ?? []) }))}
              assignable={assignable}
              names={names}
              help={kind === "companies" ? t("inviteDialog.superAdminHelp") : t("inviteDialog.standardUserHelp")}
            />
          ) : role ? (
            <p className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-sm" data-testid="invite-role-access-note">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              {t(role === "masterkey" ? "roleAccessNote.masterkey" : "roleAccessNote.auditor")}
            </p>
          ) : null}
          {conflict && (
            <ConflictNote conflict={conflict} sending={sending} confirmable={confirmable} onConfirm={() => void send(true)} onKeep={() => setConflict(null)} />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("inviteDialog.cancel")}
            </Button>
            <Button type="submit" disabled={sending || !sendable || conflict !== null} data-testid="invite-submit">
              {sending ? t("inviteDialog.submitting") : t("inviteDialog.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * What the invitation's 409 says, in the dialog (phase3 design D5): a
 * masterkey is asked whether to replace the role held there; a super_admin is
 * told the person holds it and a masterkey changes it; an identical role says
 * the person already holds it. Nothing was written in any of them.
 */
function ConflictNote({
  conflict,
  sending,
  confirmable,
  onConfirm,
  onKeep,
}: {
  conflict: InviteConflict;
  sending: boolean;
  /** A replacement to a company role names a company before it is confirmed (D2). */
  confirmable: boolean;
  onConfirm: () => void;
  onKeep: () => void;
}) {
  const t = useTranslations("users");
  const role = (r: UserRole) => t(`roles.${r}`);
  if (conflict.kind === "confirmReplace") {
    return (
      <div role="alertdialog" aria-live="assertive" className="space-y-3 rounded-md border border-amber-300 bg-amber-50/60 p-3 text-sm text-amber-900" data-testid="invite-conflict">
        <p className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          {t("inviteConflict.confirmReplace", { role: role(conflict.held), newRole: role(conflict.wanted) })}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onKeep} disabled={sending} data-testid="invite-conflict-keep">
            {t("inviteConflict.keep")}
          </Button>
          <Button type="button" size="sm" onClick={onConfirm} disabled={sending || !confirmable} data-testid="invite-conflict-confirm">
            {t("inviteConflict.confirm")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <p role="status" className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-sm" data-testid="invite-conflict">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      {conflict.kind === "exists"
        ? t("inviteConflict.exists", { role: role(conflict.role) })
        : t("inviteConflict.heldMasterkeyChanges", { role: role(conflict.held) })}
    </p>
  );
}
