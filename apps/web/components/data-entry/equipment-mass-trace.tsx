"use client";

import { useLocale, useTranslations } from "use-intl";
import { isProvenanceSnapshot, type ActivityCalculationSnapshot, type Locale } from "@/lib/types";
import { formatReadAmount } from "@/lib/i18n/number";

export function EquipmentMassTrace({ calculation }: { calculation: ActivityCalculationSnapshot | null }) {
  const locale = useLocale() as Locale;
  const t = useTranslations("dataEntry");
  if (!isProvenanceSnapshot(calculation) || calculation.snapshotSchema !== 3) return null;
  return calculation.refrigerantTerms?.map((term, index) => (
    <div key={index} className="text-sm">
      {(["capacity", "refill"] as const).map(field => {
        const entered = term[`${field}Entered`];
        if (!entered) return null;
        return <p key={field}>{t(`equipmentTypes.${term.equipmentType}` as "equipmentTypes.chiller")} · {t(`inputs.fireSuppression.${field}`)}: {formatReadAmount(entered.value, locale)} {entered.unit}
          {entered.unit === "g" && ` = ${formatReadAmount(term[`${field}Kg`], locale)} kg`}</p>;
      })}
    </div>
  ));
}
