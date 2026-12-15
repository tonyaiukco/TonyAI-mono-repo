"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuthStore } from "@/lib/store";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import { LocationMenu } from "./location-menu";
import { can, type LocationClosure } from "@/lib/types";
import type { DeletionPreviewDTO, DeletionTarget } from "@/lib/types";

function preview(target: DeletionTarget) {
  if (target.kind === "organisation") return api.previewOrganisationDeletion(target.organisationId);
  if (target.kind === "company") return api.previewSubsidiaryDeletion(target.subsidiaryId);
  return api.previewLocationDeletion(target.locationId);
}

export function DeletionDialog({ target, name, onClose, onDeleted }: {
  target: DeletionTarget;
  name: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const t = useTranslations("companySelection.deletion");
  const showError = useErrorToast();
  const [data, setData] = useState<DeletionPreviewDTO | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    preview(target).then(value => { if (active) setData(value); }, err => {
      if (active) { setFailed(true); showError(err); }
    });
    return () => { active = false; };
  }, [target, revision, showError]);

  async function remove() {
    if (!data?.decision.allowed || busy) return;
    setBusy(true);
    try {
      if (target.kind === "organisation") await api.deleteOrganisation(target.organisationId);
      else if (target.kind === "company") await api.deleteSubsidiary(target.subsidiaryId);
      else await api.deleteLocation(target.locationId);
      onDeleted();
    } catch (err) {
      showError(err);
      setData(null);
      setRevision(value => value + 1);
    } finally { setBusy(false); }
  }

  const counts = ["companies", "locations", "assignments", "invitations", "reductionTargets", "intensityDenominators", "periodLocks", "boundaryRows", "networkGasCompositions", "bulkMappings"] as const;
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t("title", { name })}</DialogTitle>
        <DialogDescription>{!data ? t(failed ? "unavailable" : "loading") : data.decision.allowed ? t("confirmation")
          : data.decision.reason === "deletion_has_children" ? t("children", { companies: data.counts.companies, locations: data.counts.locations })
          : data.decision.reason === "deletion_has_inventory" ? t(target.kind === "location" ? "closeLocation" : "inventory") + " " + data.decision.protected.map(kind => t(`kinds.${kind}`)).join(", ") : t("forbidden")}</DialogDescription>
      </DialogHeader>
      {data?.decision.allowed && <dl className="space-y-1">{counts.map(key => <div key={key} className="flex justify-between gap-4">
        <dt>{t(key)}</dt><dd>{data.counts[key]}</dd>
      </div>)}</dl>}
      <DialogFooter>
        {failed && <Button variant="outline" onClick={() => { setFailed(false); setRevision(n => n + 1); }}>{t("retry")}</Button>}
        <Button variant="outline" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
        {data?.decision.allowed && <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{t("remove")}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The server checks current scope and authorship before presenting the action. */
export function NodeDeletionMenu({ closure, onChanged, subsidiaryId, locationId, name, onDeleted }: {
  closure?: LocationClosure;
  onChanged?: () => void;
  subsidiaryId: string;
  locationId?: string;
  name: string;
  onDeleted: () => void;
}) {
  const user = useAuthStore(state => state.user);
  const t = useTranslations("companySelection");
  const showError = useErrorToast();
  const [open, setOpen] = useState(false);
  const [permitted, setPermitted] = useState<boolean>();
  const [confirmation, setConfirmation] = useState<DeletionTarget | null>(null);
  const organisationId = user?.selectedOrganisationId ?? user?.organisationId;
  const mayDelete = can(user?.role, "organisation_node.delete");
  useEffect(() => {
    if (!open || !organisationId || !mayDelete) return;
    let active = true;
    const result = locationId ? api.previewLocationDeletion(locationId) : api.previewSubsidiaryDeletion(subsidiaryId);
    result.then(({ decision }) => {
      if (active) setPermitted(decision.allowed || decision.reason !== "deletion_forbidden");
    }, error => { if (active) showError(error); });
    return () => { active = false; };
  }, [open, mayDelete, organisationId, locationId, subsidiaryId, showError]);
  if (!organisationId || !user || (!mayDelete && !closure?.actions.length)) return null;
  return (
    <>
      {locationId ? (
        <LocationMenu
          id={locationId}
          name={name}
          parent={subsidiaryId}
          closure={closure}
          canDelete={mayDelete}
          deletionDenied={permitted === false}
          onChanged={onChanged ?? onDeleted}
          preview={(value) => {
            setOpen(value);
            setPermitted(undefined);
          }}
          onDelete={
            mayDelete && permitted
              ? () => setConfirmation({ kind: "location", organisationId, subsidiaryId, locationId })
              : undefined
          }
        />
      ) : (
        <details
          onToggle={(event) => {
            setPermitted(undefined);
            setOpen(event.currentTarget.open);
          }}
        >
          <summary aria-label={t("visibility.actions", { name })} className="cursor-pointer p-2">
            •••
          </summary>
          {permitted && (
            <Button
              variant="ghost"
              onClick={() => setConfirmation({ kind: "company", organisationId, subsidiaryId })}
            >
              {t("deletion.remove")}
            </Button>
          )}
        </details>
      )}
      {confirmation && (
        <DeletionDialog
          target={confirmation}
          name={name}
          onClose={() => setConfirmation(null)}
          onDeleted={() => {
            setConfirmation(null);
            onDeleted();
          }}
        />
      )}
    </>
  );
}
