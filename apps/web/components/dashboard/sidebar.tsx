'use client';

import { cn } from '@/lib/utils';
import { ArrowLeftRight, BarChart3, Building2, ChevronLeft, ChevronRight, ClipboardEdit, FileText, LayoutDashboard, Leaf, ScrollText, Stamp, Users, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { LanguageSwitcher } from '@/components/i18n/language-switcher';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import Link from 'next/link';
import { DASHBOARD_REFRESH, mayLeaveForDashboard } from '@/lib/dashboard-navigation';
import { usePathname, useRouter } from 'next/navigation';
import { useGateAccount } from '@/components/auth/onboarding-gate';
import { maySwitchCompany, selectedMembershipOf, SELECT_COMPANY_PATH } from '@/lib/select-company-view';
import { mayBrowseTree } from '@/lib/company-tree-view';
import { useAuthStore } from '@/lib/store';

const navItems = [
  { id: 'overview', label: 'dashboard', icon: LayoutDashboard, href: '/' },
  { id: 'data-entry', label: 'dataEntry', icon: ClipboardEdit, href: '/data-entry' },
  { id: 'subsidiaries', label: 'subsidiaries', icon: Building2, href: '/subsidiaries' },
  { id: 'emissions', label: 'emissions', icon: BarChart3, href: '/emissions' },
  // Sits next to Emissions because that is where the records it decides live.
  // Shown to every role for the same reason as the audit item below: the page
  // explains who may review, which a missing nav entry cannot.
  { id: 'review', label: 'review', icon: Stamp, href: '/review' },
  { id: 'reports', label: 'reports', icon: FileText, href: '/reports' },
  // LP4-03 PR C: every role reads the year's boundary; only masterkey writes,
  // and the page says so rather than hiding.
  { id: 'boundary', label: 'boundary', icon: Waypoints, href: '/inventory-boundary' },
  // masterkey-only: the API 403s every other role, and the page says so
  // rather than hiding — a missing nav item reads as a bug to a tester.
  { id: 'audit', label: 'audit', icon: ScrollText, href: '/audit' },
  // LP4-01, masterkey-only like the audit trail, and shown for the same reason.
  { id: 'users', label: 'users', icon: Users, href: '/users' },
] as const;

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const pathname = usePathname();
  const t = useTranslations('nav');
  const router = useRouter();
  const tCompany = useTranslations('companySelection');
  const stored = useAuthStore((s) => s.user);
  const gateAccount = useGateAccount();
  const account = stored ?? gateAccount;
  // "Şirket değiştir" (phase3 design D4): whenever the picker offers a choice
  // (several memberships or organisations, or "Add company" for a masterkey).
  const switchable = maySwitchCompany(account);
  // Companies opens on the company tree (phase3-round2 task 3.3): a standard
  // user and the central reporter hold no tree, so no entry leads to it.
  const shown = navItems.filter((item) => item.id !== 'subsidiaries' || !account || mayBrowseTree(account));
  const selected = selectedMembershipOf(account);
  const selectedName = selected
    ? selected.kind === 'central_reporter' ? tCompany('centralReporter') : (selected.shortName ?? '—')
    : null;

  return (
    <TooltipProvider delayDuration={0}>
      <aside
        className={cn(
          'fixed left-0 top-0 z-40 flex h-screen flex-col border-r border-[#D8D8DC] bg-[#EBEBF0] transition-all duration-300',
          collapsed ? 'w-16' : 'w-[280px]'
        )}
      >
        {/* Logo */}
        <button type="button" aria-label={t('dashboard')} data-testid="dashboard-brand" onClick={() => {
          if (!mayLeaveForDashboard(t('leaveUnsaved'))) return;
          if (pathname === '/') window.dispatchEvent(new Event(DASHBOARD_REFRESH));
          else router.push('/');
        }} className="flex h-16 w-full items-center gap-3 border-b border-[#D8D8DC] px-5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1B5E3B] shadow-sm">
            <Leaf className="h-5 w-5 text-white" />
          </div>
          {!collapsed && (
            <div className="flex flex-col">
              <span className="text-lg font-bold text-[#1D1D1F]">TonyAI</span>
              <span className="text-xs font-medium text-[#6E6E73]">{t('platform')}</span>
            </div>
          )}
        </button>

        {/* Navigation */}
        <nav className="flex-1 space-y-1 px-3 py-5">
          {shown.map((item) => {
            const Icon = item.icon;
            const isActive = pathname === item.href || (item.href !== '/' && pathname.startsWith(item.href));
            
            const linkContent = (
              <Link
                key={item.id}
                href={item.href}
                className={cn(
                  'flex w-full items-center gap-3 rounded-xl px-4 py-3 text-sm font-semibold transition-all duration-200',
                  isActive
                    ? 'bg-[#1B5E3B] text-white'
                    : 'text-[#1D1D1F] hover:bg-[#E0E0E5]'
                )}
              >
                <Icon className={cn(
                  'h-5 w-5 shrink-0',
                  isActive ? 'text-white' : 'text-[#6E6E73]'
                )} />
                {!collapsed && <span>{t(item.label)}</span>}
              </Link>
            );

            if (collapsed) {
              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger asChild>{linkContent}</TooltipTrigger>
                  <TooltipContent side="right" className="bg-[#1D1D1F] text-white border-0 font-semibold shadow-lg">
                    {t(item.label)}
                  </TooltipContent>
                </Tooltip>
              );
            }

            return linkContent;
          })}
        </nav>

        {/* Language & Collapse. The language switcher replaces a Settings
            button that had no handler (LP3-01). */}
        <div className="border-t border-[#D8D8DC] p-3">
          {switchable && (
            <SwitchCompany collapsed={collapsed} label={t('switchCompany')} current={selectedName ? t('workingIn', { company: selectedName }) : null} />
          )}
          <LanguageSwitcher collapsed={collapsed} />

          <Button
            variant="ghost"
            size="sm"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? t('expand') : t('collapse')}
            className="mt-2 w-full justify-center text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-[#E0E0E5] font-semibold"
          >
            {collapsed ? <ChevronRight className="h-5 w-5" /> : <ChevronLeft className="h-5 w-5" />}
          </Button>
        </div>
      </aside>
    </TooltipProvider>
  );
}

/** The selected company and "Şirket değiştir", which opens the picker. */
function SwitchCompany({
  collapsed,
  label,
  current,
}: {
  collapsed: boolean;
  label: string;
  /** "Working in: <company>", or null before a company is selected. */
  current: string | null;
}) {
  const link = (
    <Link
      href={SELECT_COMPANY_PATH}
      data-testid="switch-company"
      aria-label={collapsed ? label : undefined}
      className={cn(
        'mb-2 flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm font-semibold text-[#1D1D1F] transition-colors hover:bg-[#E0E0E5]',
        collapsed && 'justify-center px-0',
      )}
    >
      <ArrowLeftRight className="h-5 w-5 shrink-0 text-[#6E6E73]" />
      {!collapsed && (
        <span className="min-w-0 flex-1">
          {current && (
            <span className="block truncate text-xs font-medium text-[#6E6E73]" data-testid="current-company">
              {current}
            </span>
          )}
          <span className="block">{label}</span>
        </span>
      )}
    </Link>
  );
  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right" className="bg-[#1D1D1F] text-white border-0 font-semibold shadow-lg">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
