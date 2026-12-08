"use client";

import { useEffect } from "react";

const DIRTY_CHECK = "tonyai:dashboard-dirty-check";
export const DASHBOARD_REFRESH = "tonyai:dashboard-refresh";

export function useDashboardDirtyForm(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const markDirty = (event: Event) => event.preventDefault();
    window.addEventListener(DIRTY_CHECK, markDirty);
    return () => window.removeEventListener(DIRTY_CHECK, markDirty);
  }, [dirty]);
}

export function mayLeaveForDashboard(message: string) {
  return window.dispatchEvent(new Event(DIRTY_CHECK, { cancelable: true })) || window.confirm(message);
}
