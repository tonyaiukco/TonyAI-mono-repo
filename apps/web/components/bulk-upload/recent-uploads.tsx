"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Download, Play, RotateCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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
import { packageStatusCounts, recentUploadActions, recentUploadsInOrder, withOpenUploadsPage } from "@/lib/bulk-flow-view";
import { isStaleCursor } from "@/lib/cursor-pages";
import { useErrorToast, useStableErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { LOCALE_FORMAT_TAGS, type BulkRecentUploadDTO, type Locale } from "@/lib/types";
import { cn } from "@/lib/utils";

const STATUS_STYLE: Record<BulkRecentUploadDTO["status"], string> = {
  draft: "border-slate-300 text-slate-700",
  unfinished: "border-amber-300 bg-amber-50 text-amber-800",
  completed: "border-emerald-300 bg-emerald-50 text-emerald-800",
};

/**
 * "Son yüklemeler" (spec "Recent uploads are listed under the box"): the
 * uploads of the category the reader may read, the reader's own draft and
 * unfinished ones first, then newest first, as many as the API answers
 * (`recentUploadsInOrder`), each with its
 * file, date, uploader, packages and status. Its uploader continues or
 * discards a draft and resumes an unfinished send. The caller's open uploads
 * beyond the first page come with "Load more open uploads", page by page.
 */
export function RecentUploads({
  category,
  refreshKey,
  onContinue,
  onResume,
  onDiscarded,
}: {
  category: string;
  refreshKey: number;
  onContinue: (uploadId: string) => void;
  onResume: (uploadId: string) => void;
  onDiscarded: (uploadId: string) => void;
}) {
  const t = useTranslations("bulkFlow");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const loadError = useStableErrorToast();
  const [uploads, setUploads] = useState<BulkRecentUploadDTO[] | null>(null);
  const [discarding, setDiscarding] = useState<BulkRecentUploadDTO | null>(null);
  const [busy, setBusy] = useState(false);
  // Where the caller's open uploads continue: the list's `openNextCursor`, then each page's `nextCursor`.
  const [openCursor, setOpenCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(async () => {
    try {
      const answer = await api.listBulkUploads(category);
      setUploads(recentUploadsInOrder(answer.items));
      setOpenCursor(answer.openNextCursor);
    } catch (error) {
      loadError(error);
      setUploads((prev) => prev ?? []);
    }
  }, [category, loadError]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function loadMoreOpen() {
    if (!openCursor) return;
    setLoadingMore(true);
    try {
      const page = await api.listOpenBulkUploads(category, openCursor);
      setUploads((shown) => withOpenUploadsPage(shown ?? [], page.items));
      setOpenCursor(page.nextCursor);
    } catch (error) {
      showError(error);
      // A cursor the API no longer accepts: start the list again.
      if (isStaleCursor(error)) void load();
    } finally {
      setLoadingMore(false);
    }
  }

  async function download(id: string) {
    try {
      const { url } = await api.bulkUploadFileUrl(id);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      showError(error);
    }
  }

  async function discard(upload: BulkRecentUploadDTO) {
    setBusy(true);
    try {
      await api.discardBulkUpload(upload.id);
      toast.success(t("file.discarded"));
      onDiscarded(upload.id);
      await load();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
      setDiscarding(null);
    }
  }

  const date = new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS[locale], { dateStyle: "medium", timeStyle: "short" });

  return (
    <section className="space-y-2" data-testid="bulk-recent-uploads">
      <h3 className="text-sm font-semibold">{t("recent.title")}</h3>
      {uploads === null ? (
        <div className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : uploads.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("recent.empty")}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("recent.file")}</TableHead>
              <TableHead>{t("recent.date")}</TableHead>
              <TableHead>{t("recent.uploader")}</TableHead>
              <TableHead>{t("recent.packages")}</TableHead>
              <TableHead>{t("recent.status")}</TableHead>
              <TableHead className="text-right">{t("recent.actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {uploads.map((u) => {
              const counts = packageStatusCounts(u);
              const actions = recentUploadActions(u);
              return (
                <TableRow key={u.id} data-testid="bulk-recent-upload">
                  <TableCell className="max-w-[220px] truncate font-medium" title={u.fileName}>
                    {u.fileName}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{date.format(new Date(u.createdAt))}</TableCell>
                  <TableCell className="text-sm">{u.uploaderName}</TableCell>
                  <TableCell className="text-xs">
                    {counts.length === 0 ? (
                      <span className="text-muted-foreground">{t("recent.noPackages")}</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {counts.map((c) => (
                          <Badge key={c.status} variant="outline">
                            {t("recent.packageCount", { count: formatNumber(c.count, locale), status: t(`packageStatus.${c.status}`) })}
                          </Badge>
                        ))}
                      </div>
                    )}
                    {u.stagedRows > 0 && (
                      <p className="mt-1 text-amber-700">{t("recent.staged", { count: formatNumber(u.stagedRows, locale) })}</p>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={cn(STATUS_STYLE[u.status])} data-testid="bulk-recent-status">
                      {t(`recent.statuses.${u.status}`)}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      {actions.includes("continue") && (
                        <Button type="button" size="sm" variant="outline" className="h-7 gap-1" onClick={() => onContinue(u.id)}>
                          <Play className="h-3 w-3" />
                          {t("recent.continue")}
                        </Button>
                      )}
                      {actions.includes("resume") && (
                        <Button type="button" size="sm" className="h-7 gap-1" onClick={() => onResume(u.id)} data-testid="bulk-recent-resume">
                          <RotateCw className="h-3 w-3" />
                          {t("recent.resume")}
                        </Button>
                      )}
                      {actions.includes("download") && (
                        <Button type="button" size="sm" variant="ghost" className="h-7 gap-1" onClick={() => void download(u.id)}>
                          <Download className="h-3 w-3" />
                          {t("recent.download")}
                        </Button>
                      )}
                      {actions.includes("discard") && (
                        <Button type="button" size="sm" variant="ghost" className="h-7 gap-1 text-destructive" disabled={busy} onClick={() => setDiscarding(u)}>
                          <Trash2 className="h-3 w-3" />
                          {t("recent.discard")}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {uploads !== null && openCursor && (
        <div className="flex justify-center">
          <Button type="button" size="sm" variant="outline" onClick={() => void loadMoreOpen()} disabled={loadingMore} data-testid="bulk-recent-load-more-open">
            {t("recent.loadMoreOpen")}
          </Button>
        </div>
      )}

      <AlertDialog open={discarding !== null} onOpenChange={(open) => !open && setDiscarding(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("file.discardConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("file.discardConfirmBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => discarding && void discard(discarding)}>
              {t("recent.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
