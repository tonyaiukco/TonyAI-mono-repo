"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { ArrowRight, Radio } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { formatComputedAmount } from "@/lib/i18n/number";
import { batchActions, cardFacts, type LegacyCardFacts, type PackageCardFacts, type Viewer } from "@/lib/fuel-batch-view";
import { waitingLabel } from "@/lib/review-view";
import { LOCALE_FORMAT_TAGS, type FuelBatchDTO, type Locale } from "@/lib/types";
import { EvidenceFiles, useQuantityText, useRowsText } from "./common";

function Fact({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

/**
 * A package in the review queue ("The package card states what a reviewer
 * needs", fuel-batch-review): what it covers is read without opening it,
 * because opening a package the viewer decides takes it into review. A
 * provider batch formed before phase3 is shown by its invoice and account.
 * No evidence-reading mark: the files are listed to open or download only.
 */
export function PackageCard({ batch, viewer, onOpen }: { batch: FuelBatchDTO; viewer: Viewer; onOpen: () => void }) {
  const t = useTranslations("fuel");
  const tReview = useTranslations("review");
  const locale = useLocale() as Locale;
  const facts = cardFacts(batch, LOCALE_FORMAT_TAGS[locale]);
  const decides = batchActions(batch, viewer).decide;

  return (
    <Card className="gap-0 py-0" data-testid="review-package-card" data-package-id={batch.id}>
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate font-medium" data-testid="review-package-entity">
              {facts.kind === "package" ? facts.entity : facts.title}
            </h3>
            <p className="text-xs text-muted-foreground">
              {facts.kind === "package"
                ? [facts.company, facts.fileName].filter(Boolean).join(" · ")
                : [facts.company, t("card.legacy")].join(" · ")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline">{t(`status.${facts.status}`)}</Badge>
            {facts.revised && <Badge className="bg-amber-500/15 text-amber-700">{t("card.revised")}</Badge>}
            {facts.kind === "package" && facts.centralReporter && (
              <Badge variant="outline" className="gap-1 border-primary/40 text-primary" data-testid="review-package-central-reporter">
                <Radio className="h-3 w-3" aria-hidden />
                {t("card.centralReporter")}
              </Badge>
            )}
          </div>
        </div>

        {facts.kind === "package" ? <PackageFacts facts={facts} /> : <LegacyFacts facts={facts} />}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm">
          <div className="space-x-3 text-muted-foreground">
            <span data-testid="review-package-waiting">{t("card.waiting")}: {waitingLabel(batch.submittedAt, { t: tReview, locale })}</span>
            <span>
              {t("card.decidedBy")}: {facts.approver ? t(`card.approver.${facts.approver}`) : "—"}
            </span>
            {!decides && <span className="text-xs">{t("review.notYours")}</span>}
          </div>
          <Button size="sm" variant={decides ? "default" : "outline"} className="gap-1" onClick={onOpen} data-testid="review-package-open">
            {t("review.open")}
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function PackageFacts({ facts }: { facts: PackageCardFacts }) {
  const t = useTranslations("fuel");
  const locale = useLocale() as Locale;
  const quantity = useQuantityText();
  const rows = useRowsText();
  const count = (total: PackageCardFacts["skipped"]) => t("card.uploadCount", { rows: total.rows === null ? "—" : rows(total.rows), quantity: total.quantity === null ? "—" : quantity(total.quantity, facts.unit) });

  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
      <Fact label={t("card.periods")}>
        <span data-testid="review-package-periods">
          {facts.periods === null ? "—" : facts.periods.last === null ? facts.periods.first : t("card.periodRange", { first: facts.periods.first, last: facts.periods.last })}
        </span>
      </Fact>
      <Fact label={t("card.rows")}>
        <span className="tabular-nums" data-testid="review-package-rows">{rows(facts.rows)}</span>
      </Fact>
      <Fact label={t("card.totals")}>
        <ul className="tabular-nums" data-testid="review-package-totals">
          {facts.totalsByFuel.length === 0 ? (
            <li>—</li>
          ) : (
            facts.totalsByFuel.map((total) => (
              <li key={total.fuel} data-fuel={total.fuel}>
                {t(`fuels.${total.fuel}`)}: {quantity(total.quantity, facts.unit)}
              </li>
            ))
          )}
        </ul>
      </Fact>
      <Fact label={t("sheet.total")}>
        <span className="tabular-nums" data-testid="review-package-tco2e">
          {facts.tCo2e === null ? "—" : `${formatComputedAmount(facts.tCo2e, locale)} tCO₂e`}
        </span>
      </Fact>
      <Fact label={t("card.uploader")}>
        <span data-testid="review-package-uploader">{facts.uploader ?? "—"}</span>
      </Fact>
      <Fact label={t("card.upload")} className="sm:col-span-1 lg:col-span-1">
        <div className="space-y-0.5 text-xs tabular-nums" data-testid="review-package-upload">
          <div>{t("card.outOfScope")}: {count(facts.outOfScope)}</div>
          <div>{t("card.skipped")}: {count(facts.skipped)}</div>
        </div>
      </Fact>
      <Fact label={t("card.evidence")} className="sm:col-span-2">
        <EvidenceFiles files={facts.evidence} testId="review-package-evidence" />
      </Fact>
    </dl>
  );
}

function LegacyFacts({ facts }: { facts: LegacyCardFacts }) {
  const t = useTranslations("fuel");
  const locale = useLocale() as Locale;
  const quantity = useQuantityText();
  const rows = useRowsText();
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
      <Fact label={t("card.months")}>{facts.months || "—"}</Fact>
      <Fact label={t("card.rows")}>
        <span className="tabular-nums">{rows(facts.rows)} · {quantity(facts.litres, "litres")}</span>
      </Fact>
      <Fact label={t("sheet.total")}>
        <span className="tabular-nums">{facts.tCo2e === null ? "—" : `${formatComputedAmount(facts.tCo2e, locale)} tCO₂e`}</span>
      </Fact>
      <Fact label={t("card.author")}>{facts.author ?? "—"}</Fact>
      <Fact label={t("sheet.usage")}>{facts.usage ? t(`usages.${facts.usage}`) : "—"}</Fact>
      <Fact label={t("card.account")} className="sm:col-span-3">
        <span className="font-mono text-xs">{facts.account || "—"}</span>
      </Fact>
    </dl>
  );
}
