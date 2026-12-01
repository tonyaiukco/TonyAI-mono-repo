"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Download, FileSpreadsheet, Loader2, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { api } from "@/lib/api";
import { sheetChoice } from "@/lib/bulk-flow-view";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { BULK_FILE_EXTENSIONS, BULK_FILE_MAX_ROWS, BULK_FILE_MAX_SIZE_BYTES, type BulkUploadDTO, type Locale } from "@/lib/types";

const SIZE_MB = Math.round(BULK_FILE_MAX_SIZE_BYTES / (1024 * 1024));

/**
 * Step 1 (spec "The file step reads a spreadsheet and finds its header"): the
 * file is stored once as a draft; the sheet and header row the reader found
 * are shown and can be changed, which re-reads the stored file — the file is
 * never chosen again.
 */
export function StepFile({
  category,
  upload,
  onUploaded,
  onChanged,
  onDiscarded,
  onNext,
  busy,
}: {
  category: string;
  upload: BulkUploadDTO | null;
  onUploaded: (upload: BulkUploadDTO) => void;
  onChanged: (upload: BulkUploadDTO) => void;
  onDiscarded: () => void;
  onNext: () => void;
  busy: boolean;
}) {
  const t = useTranslations("bulkFlow");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const input = useRef<HTMLInputElement>(null);
  const [working, setWorking] = useState<"reading" | "picking" | "discarding" | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  async function choose(file: File) {
    const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    if (!(BULK_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
      toast.error(t("file.wrongType"));
      return;
    }
    if (file.size > BULK_FILE_MAX_SIZE_BYTES) {
      toast.error(t("file.tooLarge", { sizeMb: String(SIZE_MB) }));
      return;
    }
    setWorking("reading");
    try {
      const created = await api.createBulkUpload(file, category);
      if (created.existingDraft) toast.info(t("file.existingDraft"));
      onUploaded(created);
    } catch (error) {
      showError(error);
    } finally {
      setWorking(null);
      if (input.current) input.current.value = "";
    }
  }

  async function pick(change: { sheetIndex?: number; headerRow?: number }) {
    if (!upload) return;
    setWorking("picking");
    try {
      onChanged(await api.updateBulkUpload(upload.id, change));
    } catch (error) {
      showError(error);
    } finally {
      setWorking(null);
    }
  }

  async function discard() {
    if (!upload) return;
    setWorking("discarding");
    try {
      await api.discardBulkUpload(upload.id);
      toast.success(t("file.discarded"));
      onDiscarded();
    } catch (error) {
      showError(error);
    } finally {
      setWorking(null);
      setConfirmDiscard(false);
    }
  }

  async function download() {
    if (!upload) return;
    try {
      const { url } = await api.bulkUploadFileUrl(upload.id);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      showError(error);
    }
  }

  const read = upload?.file ?? null;
  // Follows the draft's own sheet: right after the upload, the first sheet with data (a cover before it stays choosable).
  const sheets = sheetChoice(read);
  const disabled = busy || working !== null;

  return (
    <div className="space-y-4" data-testid="bulk-step-file">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed p-4">
        <FileSpreadsheet className="h-5 w-5 text-emerald-600" aria-hidden />
        <div className="min-w-0 flex-1">
          {upload ? (
            <p className="truncate text-sm font-medium" data-testid="bulk-file-name">{upload.fileName}</p>
          ) : (
            <p className="text-sm text-muted-foreground">{t("file.hint", { sizeMb: String(SIZE_MB), rows: formatNumber(BULK_FILE_MAX_ROWS, locale) })}</p>
          )}
          {read && (
            <p className="text-xs text-muted-foreground">
              {t("file.summary", { rows: formatNumber(read.dataRows, locale), columns: formatNumber(read.columns.length, locale) })}
            </p>
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept={BULK_FILE_EXTENSIONS.join(",")}
          className="hidden"
          data-testid="bulk-file-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void choose(file);
          }}
        />
        {!upload && (
          <Button type="button" className="gap-2" disabled={disabled} onClick={() => input.current?.click()}>
            {working === "reading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            {working === "reading" ? t("file.reading") : t("file.choose")}
          </Button>
        )}
        {upload && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="ghost" size="sm" className="gap-1.5" onClick={() => void download()}>
              <Download className="h-3.5 w-3.5" />
              {t("file.download")}
            </Button>
            {upload.mine && upload.state === "draft" && (
              <Button type="button" variant="ghost" size="sm" className="gap-1.5 text-destructive" disabled={disabled} onClick={() => setConfirmDiscard(true)}>
                <Trash2 className="h-3.5 w-3.5" />
                {t("file.discard")}
              </Button>
            )}
          </div>
        )}
      </div>

      {read && sheets && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("file.sheet")}</Label>
            <Select value={sheets.selected} disabled={disabled || !sheets.several} onValueChange={(v) => void pick({ sheetIndex: Number(v) })}>
              <SelectTrigger aria-label={t("file.sheet")} data-testid="bulk-sheet">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sheets.options.map((s) => (
                  <SelectItem key={s.value} value={s.value} disabled={!s.selectable}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t("file.headerRow")}</Label>
            <Select value={String(read.headerRow)} disabled={disabled} onValueChange={(v) => void pick({ headerRow: Number(v) })}>
              <SelectTrigger aria-label={t("file.headerRow")} data-testid="bulk-header-row">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {read.headerCandidates.map((c) => (
                  <SelectItem key={c.row} value={String(c.row)}>
                    {t("file.headerRowOption", {
                      row: String(c.row),
                      cells: c.cells.slice(0, 5).map((cell) => cell.value).join(" · ") + (c.cells.length > 5 ? " …" : ""),
                    })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {read.detectedHeaderRow === null && <p className="text-xs text-amber-700" role="status">{t("file.noHeaderFound")}</p>}
          </div>
        </div>
      )}

      {upload && (
        <div className="flex justify-end">
          <Button type="button" disabled={disabled || !read} onClick={onNext} data-testid="bulk-next">
            {working === "picking" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t("next")}
          </Button>
        </div>
      )}

      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("file.discardConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("file.discardConfirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void discard()}>{t("file.discard")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
