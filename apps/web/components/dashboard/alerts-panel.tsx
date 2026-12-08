'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DASHBOARD_REFRESH } from '@/lib/dashboard-navigation';
import { api } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import { mayUseReviewQueue } from '@/lib/record-lifecycle-view';
import { reviewRecordFilters } from '@/lib/review-view';
import { PENDING_REVIEW_STATUSES } from '@/lib/types';
import { reviewPackageCount } from '@/components/fuel-packages/review-packages';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export function AlertsPanel({ companyId }: { companyId: string | null }) {
  const user = useAuthStore(s => s.user);
  const t = useTranslations('dashboard.alerts');
  const [work, setWork] = useState<{ key: string; href: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const reload = () => setRefresh(value => value + 1);
    window.addEventListener(DASHBOARD_REFRESH, reload);
    return () => window.removeEventListener(DASHBOARD_REFRESH, reload);
  }, []);
  const key = user && mayUseReviewQueue(user)
    ? JSON.stringify([user.id, user.organisationId, user.selectedMembership, companyId]) : null;
  useEffect(() => {
    let active = true;
    setWork(null);
    if (key) {
      const filters = reviewRecordFilters({ statuses: PENDING_REVIEW_STATUSES, subsidiaryId: companyId, showAll: false, queue: 'company' });
      Promise.all([api.activityRecordMetadata(filters), reviewPackageCount(companyId, false)])
        .then(([records, packages]) => {
          if (!active || records.total + packages === 0) return;
          const params = new URLSearchParams({ tab: records.total > 0 ? 'records' : 'batches' });
          if (companyId) params.set('subsidiaryId', companyId);
          setWork({ key, href: '/review?' + params.toString() });
        })
        .catch(() => {});
    }
    return () => { active = false; };
  }, [key, companyId, refresh]);

  if (!key || work?.key !== key) return null;
  return <Card>
    <CardHeader><CardTitle>{t('title')}</CardTitle></CardHeader>
    <CardContent><Link href={work.href} className="underline">{t('reviewPending')}</Link></CardContent>
  </Card>;
}
