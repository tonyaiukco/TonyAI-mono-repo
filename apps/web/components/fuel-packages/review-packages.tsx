"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { hasMoreBatches, nextCursors, shownOf, withPage, type PagedBatches } from "@/lib/fuel-batch-view";
import { reviewBatchFilters } from "@/lib/review-view";
import { FUEL_BATCH_PAGE, type AuthUser, type Locale, type ReviewQueue } from "@/lib/types";
import { PackageCard } from "./package-card";
import { PackageSheet } from "./package-sheet";

/**
 * The review queue's packages, each as its card (fuel-batch-review), longest
 * wait first. Opening one the viewer decides takes it into review.
 */
export function ReviewPackages({
  user,
  subsidiaryId,
  showAll,
  queue = "company",
  refreshKey,
  onChanged,
}: {
  user: AuthUser;
  subsidiaryId: string | null;
  showAll: boolean;
  /** phase3 (design D6): the company queue, or a masterkey's masterkey queue. */
  queue?: ReviewQueue;
  refreshKey: number;
  onChanged: () => void;
}) {
  const t = useTranslations("fuel");
  const locale = useLocale() as Locale;
  const showError = useStableErrorToast();
  const [paged, setPaged] = useState<PagedBatches | null>(null);
  const [more, setMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const seq = useRef(0);
  const viewer = useMemo(() => ({ id: user.id, role: user.role }), [user.id, user.role]);

  const filters = useMemo(() => reviewBatchFilters({ subsidiaryId, showAll, queue }), [subsidiaryId, showAll, queue]);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setRefreshing(true);
    try {
      const [lists, totals] = await Promise.all([
        Promise.all(filters.map((f) => api.listFuelBatches(f))),
        Promise.all(filters.map((f) => api.fuelBatchMetadata(f).then((m) => m.total))),
      ]);
      if (mine !== seq.current) return;
      setPaged({ lists, totals });
    } catch (error) {
      if (mine !== seq.current) return;
      setPaged({ lists: filters.map(() => []), totals: filters.map(() => 0) });
      showError(error);
    } finally {
      if (mine === seq.current) setRefreshing(false);
    }
  }, [filters, showError]);
  useEffect(() => void load(), [load, refreshKey]);

  /** The next page of each list that has more. */
  async function loadMore() {
    const base = paged;
    if (!base || refreshing) return;
    const mine = seq.current;
    setMore(true);
    try {
      const cursors = nextCursors(base);
      const pages = await Promise.all(filters.map((f, i) => (cursors[i] === null ? Promise.resolve(null) : api.listFuelBatches({ ...f, after: cursors[i]! }))));
      if (mine !== seq.current) return;
      // Appended only to the lists their cursors came from.
      setPaged((now) => (now === base ? pages.reduce((acc, page, i) => (acc && page ? withPage(acc, i, page, FUEL_BATCH_PAGE) : acc), now) : now));
    } catch (error) {
      showError(error);
    } finally {
      setMore(false);
    }
  }

  const batches = paged
    ? paged.lists.flat().sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? "") || a.id.localeCompare(b.id))
    : null;

  return (
    <div className="space-y-3" data-testid="review-packages">
      {batches === null ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : batches.length === 0 ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground" data-testid="review-batches-empty">{t("review.empty")}</CardContent>
        </Card>
      ) : (
        batches.map((b) => <PackageCard key={b.id} batch={b} viewer={viewer} onOpen={() => setOpen(b.id)} />)
      )}
      {paged && hasMoreBatches(paged) && (
        <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
          <span>{t("review.shownOf", { shown: formatNumber(shownOf(paged).shown, locale), total: formatNumber(shownOf(paged).total, locale) })}</span>
          <Button size="sm" variant="outline" disabled={more || refreshing} onClick={() => void loadMore()} data-testid="review-batches-more">
            {more && <Loader2 className="h-4 w-4 animate-spin" />}{t("review.loadMore")}
          </Button>
        </div>
      )}
      <PackageSheet
        batchId={open}
        viewer={viewer}
        takeIntoReview
        onClose={() => setOpen(null)}
        onChanged={() => {
          void load();
          onChanged();
        }}
      />
    </div>
  );
}

/** The Packages tab's count: the same filters as the list, summed. */
export async function reviewPackageCount(subsidiaryId: string | null, showAll: boolean, queue: ReviewQueue = "company"): Promise<number> {
  const counts = await Promise.all(reviewBatchFilters({ subsidiaryId, showAll, queue }).map((f) => api.fuelBatchMetadata(f)));
  return counts.reduce((sum, c) => sum + c.total, 0);
}
