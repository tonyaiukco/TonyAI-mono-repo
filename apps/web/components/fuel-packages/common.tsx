"use client";

import { useCallback } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Download, ExternalLink, FileText, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { formatDecimalText } from "@/lib/bulk-flow-view";
import { evidenceDownloadUrl } from "@/lib/fuel-batch-view";
import { formatLitres } from "@/lib/fuel-litres";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import type { Locale } from "@/lib/types";

/**
 * A quantity in its unit, as the package screens print it: litres as
 * "1,234.5 L" from the server's decimal text (every digit, never a float),
 * any other unit by its catalogue label.
 */
export function useQuantityText(): (quantity: string | null, unit: string) => string {
  const t = useTranslations("fuel");
  const tUnits = useTranslations("units");
  const locale = useLocale() as Locale;
  return useCallback(
    (quantity: string | null, unit: string) => {
      if (quantity === null) return t("unknownMeasure");
      if (unit === "litres") return t("litres", { litres: formatLitres(quantity, locale) });
      const label = tUnits.has(`label.${unit}` as never) ? tUnits(`label.${unit}` as never) : unit;
      return `${formatDecimalText(quantity, locale)} ${label}`;
    },
    [t, tUnits, locale],
  );
}

/** "1,483 rows" in the reader's language. */
export function useRowsText(): (rows: number | null) => string {
  const t = useTranslations("fuel");
  const locale = useLocale() as Locale;
  return useCallback((rows: number | null) => rows === null ? t("unknownMeasure") : t(rows === 1 ? "rowsOne" : "rowsMany", { count: formatNumber(rows, locale) }), [t, locale]);
}

/**
 * A package's evidence files, each opened in a new tab or downloaded under
 * its name through a short-lived signed URL. Only the files: nothing reads
 * them or compares them with the package's figures ("A package shows no
 * evidence-reading indicator").
 */
export function EvidenceFiles({
  files,
  onDetach,
  disabled = false,
  testId,
}: {
  files: ReadonlyArray<{ id: string; fileName: string }>;
  /** The uploader of an open package: take a file off. */
  onDetach?: (evidenceId: string) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const t = useTranslations("fuel");
  const showError = useErrorToast();

  async function open(id: string) {
    try {
      const { url } = await api.getEvidenceUrl(id);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      showError(error);
    }
  }

  async function download(id: string, fileName: string) {
    try {
      const { url } = await api.getEvidenceUrl(id);
      const link = document.createElement("a");
      link.href = evidenceDownloadUrl(url, fileName);
      link.download = fileName;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error) {
      showError(error);
    }
  }

  if (files.length === 0) return <p className="text-sm text-muted-foreground" data-testid={testId}>{t("card.noEvidence")}</p>;
  return (
    <ul className="space-y-1 text-sm" data-testid={testId}>
      {files.map((file) => (
        <li key={file.id} className="flex items-center gap-1" data-testid="package-evidence-file">
          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate" title={file.fileName}>{file.fileName}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0"
            aria-label={t("card.openFile", { name: file.fileName })}
            onClick={(event) => {
              event.stopPropagation();
              void open(file.id);
            }}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0"
            aria-label={t("card.downloadFile", { name: file.fileName })}
            onClick={(event) => {
              event.stopPropagation();
              void download(file.id, file.fileName);
            }}
          >
            <Download className="h-3.5 w-3.5" />
          </Button>
          {onDetach && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              disabled={disabled}
              aria-label={t("sheet.detach")}
              onClick={(event) => {
                event.stopPropagation();
                onDetach(file.id);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
