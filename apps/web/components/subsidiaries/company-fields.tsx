import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SubsidiaryDTO } from "@/lib/types";
import { geographyLabel } from "@/lib/vocabulary";
import { LOGO_ACCEPT } from "@/lib/company-logo-view";
import type { CompanyFormValues, SectorChoice } from "@/lib/company-form";

export function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

/**
 * The company form (Phase 3, Bug Report v5 item 08; design D6): legal name,
 * short name, sector, parent company, geography from those the factor library
 * prices, an optional NACE code and an optional logo. No type, status, share
 * percent or associate: `companyCreateBody` derives the node's type and place.
 * Used by the company register's dialog and the setup wizard's companies step;
 * the caller validates and writes.
 */
export function CompanyFields({
  form,
  onChange,
  sectors,
  parents,
  geographyChoices,
  geographyFailed,
  logoFile,
  onLogoFile,
  idPrefix = "company",
  rootCompany = false,
}: {
  form: CompanyFormValues;
  onChange: (form: CompanyFormValues) => void;
  sectors: readonly SectorChoice[];
  /** The parent companies offered (`parentCompanyChoices`). */
  parents: readonly Pick<SubsidiaryDTO, "id" | "legalName" | "tradingName" | "geographyCode">[];
  geographyChoices: (preferred?: string) => readonly string[];
  geographyFailed: boolean;
  /** The logo chosen before the company exists, uploaded once it is created. */
  logoFile?: File | null;
  onLogoFile?: (file: File | null) => void;
  idPrefix?: string;
  rootCompany?: boolean;
}) {
  const t = useTranslations("subsidiaries");
  const tGeography = useTranslations("geography");
  const parent = parents.find((p) => p.id === form.parentId);
  return (
    <div className="space-y-4" data-testid="company-form">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("form.legalName")} htmlFor={`${idPrefix}-legal-name`}>
          <Input
            data-testid={`${idPrefix}-legal-name`}
            id={`${idPrefix}-legal-name`}
            value={form.legalName}
            onChange={(e) => onChange({ ...form, legalName: e.target.value })}
            placeholder={t("create.legalNamePlaceholder")}
          />
        </Field>
        <Field label={t("form.tradingName")} htmlFor={`${idPrefix}-short-name`}>
          <Input
            data-testid={`${idPrefix}-short-name`}
            id={`${idPrefix}-short-name`}
            value={form.tradingName}
            onChange={(e) => onChange({ ...form, tradingName: e.target.value })}
          />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("form.sector")}>
          <Select value={form.sector} onValueChange={(v) => onChange({ ...form, sector: v })}>
            <SelectTrigger aria-label={t("form.sector")}>
              <SelectValue placeholder={t("form.sectorPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {sectors.map((s) => (
                <SelectItem key={s.value} value={s.value}>
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {!rootCompany && <Field label={t("form.parent")}>
          <Select value={form.parentId} onValueChange={(v) => onChange({ ...form, parentId: v })}>
            <SelectTrigger aria-label={t("form.parent")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {parents.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.legalName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("form.geography")}>
          <Select value={form.geographyCode} onValueChange={(v) => onChange({ ...form, geographyCode: v })}>
            <SelectTrigger aria-label={t("form.geography")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/* Only geographies the factor library prices (user-messages:
                  what can be prevented is not offered). */}
              {geographyChoices(parent?.geographyCode).map((g) => (
                <SelectItem key={g} value={g}>
                  {geographyLabel(g, tGeography)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {geographyFailed && <p className="pt-1 text-xs text-destructive">{t("fields.geographyUnavailable")}</p>}
        </Field>
        <Field label={t("form.nace")} htmlFor={`${idPrefix}-nace`}>
          <Input
            id={`${idPrefix}-nace`}
            value={form.naceCode}
            onChange={(e) => onChange({ ...form, naceCode: e.target.value })}
            placeholder={t("form.naceHint")}
          />
        </Field>
      </div>
      <Field label={t("fields.businessArea")} htmlFor={`${idPrefix}-business-area`}>
        <Input id={`${idPrefix}-business-area`} value={form.businessArea}
          onChange={(e) => onChange({ ...form, businessArea: e.target.value })} />
      </Field>
      {onLogoFile && (
        <Field label={t("form.logo")} htmlFor={`${idPrefix}-logo`}>
          <Input
            id={`${idPrefix}-logo`}
            type="file"
            accept={LOGO_ACCEPT}
            onChange={(e) => onLogoFile(e.target.files?.[0] ?? null)}
            data-testid="company-form-logo"
          />
          <p className="text-xs text-muted-foreground">{logoFile ? logoFile.name : t("logo.hint")}</p>
        </Field>
      )}
    </div>
  );
}
