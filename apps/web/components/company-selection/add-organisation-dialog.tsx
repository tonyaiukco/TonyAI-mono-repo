"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import { EMPTY_ORGANISATION_FORM, organisationCreateBody, type OrganisationForm } from "@/lib/select-company-view";
import type { Locale } from "@/lib/types";
import { GEOGRAPHY_CODES } from "@/lib/types";

/** A fresh id for one creation; a retry of the same form sends it again. */
function newRequestId(): string {
  return crypto.randomUUID();
}

export function AddOrganisationDialog({ open, onOpenChange, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; onCreated: () => void;
}) {
  const t = useTranslations("companySelection");
  const tGeo = useTranslations("geography");
  const tCommon = useTranslations("common");
  const showError = useErrorToast();
  const [form, setForm] = useState<OrganisationForm>(EMPTY_ORGANISATION_FORM);
  const [customer, setCustomer] = useState({ fullName: "", email: "", language: "tr" as Locale });
  const [saving, setSaving] = useState(false);
  useDashboardDirtyForm(open && (!!customer.fullName || !!customer.email || JSON.stringify(form) !== JSON.stringify(EMPTY_ORGANISATION_FORM)));
  const requestId = useRef<string | null>(null);

  useEffect(() => {
    if (open && !requestId.current) requestId.current = newRequestId();
  }, [open]);

  async function submit() {
    const id = requestId.current ?? (requestId.current = newRequestId());
    const made = organisationCreateBody(form, id);
    if (made.refusal) {
      toast.error(t(`addCompany.${made.refusal}`));
      return;
    }
    setSaving(true);
    try {
      await api.createOrganisation({ ...made.body, firstCustomer: customer });
      requestId.current = null;
      toast.success(t("addCompany.created"));
      onOpenChange(false);
      onCreated();
    } catch (e) {
      showError(e);
    } finally {
      setSaving(false);
    }
  }

  const set = (patch: Partial<OrganisationForm>) => setForm((f) => ({ ...f, ...patch }));
  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg" data-testid="add-organisation-dialog">
        <DialogHeader>
          <DialogTitle>{t("addCompany.title")}</DialogTitle>
          <DialogDescription>{t("addCompany.description")}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="add-organisation-legal-name">{t("addCompany.legalName")}</Label>
            <Input
              id="add-organisation-legal-name"
              value={form.legalName}
              onChange={(e) => set({ legalName: e.target.value })}
              data-testid="add-organisation-legal-name"
              autoFocus
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="add-organisation-trading-name">{t("addCompany.tradingName")}</Label>
            <Input
              id="add-organisation-trading-name"
              value={form.tradingName}
              onChange={(e) => set({ tradingName: e.target.value })}
              placeholder={t("addCompany.optional")}
              data-testid="add-organisation-trading-name"
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="add-organisation-country">{t("addCompany.country")}</Label>
              <Input
                id="add-organisation-country"
                value={form.country}
                maxLength={2}
                onChange={(e) => set({ country: e.target.value.toUpperCase() })}
                placeholder={t("addCompany.countryPlaceholder")}
                className="font-mono uppercase"
                data-testid="add-organisation-country"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="add-organisation-geography">{t("addCompany.geography")}</Label>
              <Select value={form.geographyCode} onValueChange={(geographyCode) => set({ geographyCode })}>
                <SelectTrigger id="add-organisation-geography" data-testid="add-organisation-geography">
                  <SelectValue placeholder={t("addCompany.geographyPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {GEOGRAPHY_CODES.map((code) => (
                    <SelectItem key={code} value={code}>
                      {tGeo(code)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="first-customer-name">{t("staff.customerName")}</Label>
            <Input id="first-customer-name" value={customer.fullName} maxLength={200}
              onChange={e => setCustomer({ ...customer, fullName: e.target.value })} />
            <Label htmlFor="first-customer-email">{t("staff.customerEmail")}</Label>
            <Input id="first-customer-email" type="email" value={customer.email} maxLength={254}
              onChange={e => setCustomer({ ...customer, email: e.target.value })} />
            <Label htmlFor="first-customer-language">{t("staff.language")}</Label>
            <select id="first-customer-language" className="h-10 rounded-md border bg-background px-3" value={customer.language}
              onChange={e => setCustomer({ ...customer, language: e.target.value === "en" ? "en" : "tr" })}>
              <option value="tr">{t("staff.turkish")}</option><option value="en">{t("staff.english")}</option>
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            {tCommon("cancel")}
          </Button>
          <Button onClick={() => void submit()} disabled={saving || !customer.fullName.trim() || !customer.email.trim()} data-testid="add-organisation-submit">
            {saving ? tCommon("saving") : t("addCompany.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
