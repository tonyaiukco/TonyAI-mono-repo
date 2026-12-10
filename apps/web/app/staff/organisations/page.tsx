"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "use-intl";
import { DeletionDialog } from "@/components/company-selection/deletion-dialog";
import { AddOrganisationDialog } from "@/components/company-selection/add-organisation-dialog";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import type { DeletionTarget, StaffOrganisationDTO } from "@/lib/types";

export default function StaffOrganisationsPage() {
  const t = useTranslations("companySelection");
  const showError = useErrorToast();
  const [rows, setRows] = useState<StaffOrganisationDTO[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [deleting, setDeleting] = useState<{ target: DeletionTarget; name: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    api.listStaffOrganisations().then(value => { if (current) setRows(value); }, err => {
      if (current) { setRows(null); showError(err); }
    });
    return () => { current = false; };
  }, [revision, showError]);

  async function update(id: string, action: () => Promise<StaffOrganisationDTO>) {
    setBusy(id);
    try {
      const changed = await action();
      setRows(list => list?.map(row => row.id === id ? changed : row) ?? null);
    } catch (error) {
      showError(error);
    } finally { setBusy(null); }
  }

  return <main className="mx-auto max-w-5xl space-y-6 px-8 py-12">
    <Link href="/select-company" className="text-sm underline">{t("staff.back")}</Link>
    <header className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-2xl font-semibold">{t("staff.title")}</h1>
      {rows && <Button onClick={() => setAdding(true)}>{t("addCompany.title")}</Button>}
    </header>
    {rows?.length === 0 && <p>{t("staff.empty")}</p>}
    <ul className="divide-y rounded-lg border">
      {rows?.map(row => {
        const invite = row.firstCustomerInvitation;
        return <li key={row.id} className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div><h2 className="font-semibold">{row.legalName}</h2>
            <p className="text-sm text-muted-foreground">{t(row.archivedAt ? "staff.archived" : "staff.active")}
              {invite && <> · {t(invite.status === "accepted" ? "staff.accepted" : invite.status === "revoked" ? "staff.revoked" : invite.issuanceState === "expired" ? "staff.expired" : invite.lastErrorCode ? "staff.failed" : invite.status === "sent" ? "staff.sent" : "staff.pending")}</>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="destructive" disabled={!!busy} onClick={() => setDeleting({ target: { kind: "organisation", organisationId: row.id }, name: row.legalName })}>{t("deletion.remove")}</Button>
            {!row.archivedAt && invite && invite.status !== "accepted" && invite.status !== "revoked" && <Button variant="outline" disabled={!!busy}
              onClick={() => void update(row.id, () => api.resendFirstCustomerInvitation(row.id))}>{t("staff.resend")}</Button>}
            <Button variant="outline" disabled={!!busy}
              onClick={() => void update(row.id, () => api.setOrganisationArchive(row.id, !row.archivedAt))}>
              {t(row.archivedAt ? "staff.restore" : "staff.archive")}</Button>
          </div>
        </li>;
      })}
    </ul>
    {deleting && <DeletionDialog {...deleting} onClose={() => setDeleting(null)} onDeleted={() => { setDeleting(null); setRevision(n => n + 1); }} />}
    {adding && <AddOrganisationDialog open onOpenChange={setAdding} onCreated={() => setRevision(n => n + 1)} />}
  </main>;
}
