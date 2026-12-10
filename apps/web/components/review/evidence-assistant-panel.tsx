"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { CircleDashed, ScanSearch } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";
import { formatNumber } from "@/lib/i18n/number";
import {
  assistantLitres,
  fileText,
  latestOnly,
  lineChip,
  lineText,
  unreadWording,
  type AssistantKey,
} from "@/lib/evidence-assistant-view";
import type { EvidenceAssistantRecordDTO, Locale } from "@/lib/types";

type Answer = { kind: "loading" } | { kind: "failed" } | { kind: "answer"; dto: EvidenceAssistantRecordDTO };

/**
 * The evidence assistant on the record review sheet: a manual fuel record in
 * litres compared as a package of one (inc29-evidence-assistant, C6) — the
 * invoice's litres beside the record's, a soft state, and nothing that
 * decides. It asks on its own request, so the sheet's actions never wait for
 * it; a late answer for another record or an older set of files is dropped.
 *
 * Off by default (phase3, evidence-assistant "Switched off"): the API answers
 * `{ enabled: false }` and the panel is not shown — nor while it asks, so a
 * reviewer never sees it appear and go. A fuel package shows no reading mark
 * in this phase (fuel-batch-review), so no package renders this panel.
 *
 * `version` changes whenever the record's files or submission change, so the
 * comparison is asked again.
 */
export function EvidenceAssistantPanel({ recordId, version }: { recordId: string; version: string }) {
  const t = useTranslations("evidenceAssistant");
  const locale = useLocale() as Locale;
  const copy = useMemo(() => ({ t: t as unknown as (key: AssistantKey, values?: Record<string, string | number>) => string, locale }), [t, locale]);
  const guard = useMemo(() => latestOnly(), []);
  const [answer, setAnswer] = useState<Answer>({ kind: "loading" });

  useEffect(() => {
    const token = guard.next();
    setAnswer({ kind: "loading" });
    api
      .getRecordEvidenceAssistant(recordId)
      .then((dto) => guard.isLatest(token) && setAnswer({ kind: "answer", dto }))
      .catch(() => guard.isLatest(token) && setAnswer({ kind: "failed" }));
    return () => guard.cancel();
  }, [recordId, version, guard]);

  // Not shown while it asks, nor when the assistant is off.
  if (answer.kind === "loading" || (answer.kind === "answer" && !answer.dto.enabled)) return null;

  return (
    <section className="space-y-3 rounded-md border border-dashed p-3" data-testid="evidence-assistant">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium"><ScanSearch className="h-4 w-4" />{t("title")}</h3>
        {answer.kind === "answer" && answer.dto.enabled && (
          <span className="text-xs text-muted-foreground">{t("tolerance", { percent: formatNumber(answer.dto.tolerancePercent, locale) })}</span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("notADecision")}</p>
      <Body answer={answer} copy={copy} />
    </section>
  );
}

function Body({ answer, copy }: { answer: Exclude<Answer, { kind: "loading" }>; copy: { t: (key: AssistantKey, values?: Record<string, string | number>) => string; locale: Locale } }) {
  const t = useTranslations("evidenceAssistant");
  if (answer.kind === "failed" || !answer.dto.enabled || answer.dto.unread) {
    const reason = answer.kind === "failed" || !answer.dto.enabled ? "failed" : answer.dto.unread!.reason;
    const words = unreadWording(reason, copy);
    return (
      <div className="space-y-1 text-sm" data-testid="evidence-assistant-unread">
        <Badge variant="outline" className="gap-1 border-slate-400/50 text-slate-700"><CircleDashed className="h-3 w-3" />{words.title}</Badge>
        <p>{words.ask}</p>
        {words.detail && <p className="text-xs text-muted-foreground">{words.detail}</p>}
      </div>
    );
  }
  const dto = answer.dto;
  const { invoice } = dto;
  return (
    <div className="space-y-3 text-sm">
      <ul className="space-y-2">
        {dto.lines.map((line) => {
          const chip = lineChip(line, copy);
          return (
            <li key={line.fuel} className="space-y-1" data-testid={`evidence-assistant-line-${line.fuel}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="tabular-nums text-xs">{lineText(line, invoice, copy)}</span>
                <Badge
                  variant="outline"
                  className={chip.tone === "consistent" ? "border-emerald-500/40 text-emerald-700" : "border-amber-500/40 text-amber-700"}>
                  {chip.label}
                </Badge>
              </div>
            </li>
          );
        })}
      </ul>
      {dto.otherLines.length > 0 && (
        <div>
          <p className="text-xs text-muted-foreground">{t("otherLines")}</p>
          <ul className="text-xs">
            {dto.otherLines.map((l, i) => <li key={`${i}-${l.product}`}>{t("otherLine", { product: l.product, litres: assistantLitres(l.litres, copy.locale) })}</li>)}
          </ul>
        </div>
      )}
      {invoice.buyerName && (
        <p className="text-xs">
          {t("buyer", { name: invoice.buyerName })}
          {invoice.buyerTaxId && ` · ${t("buyerTaxId", { taxId: invoice.buyerTaxId })}`}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{fileText(invoice, copy)}</p>
    </div>
  );
}
