import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import { ApiError } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";

export const ChartFeedback = createContext<{ current: () => boolean; recheck: () => void } | null>(null);

export function useChartFeedback() {
  const scope = useContext(ChartFeedback);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = useCallback(() => mounted.current && !!scope?.current(), [scope]);
  const toast = useStableErrorToast();
  const showError = useCallback((error: unknown) => {
    if (!current()) return;
    toast(error);
    if (error instanceof ApiError && [401, 403].includes(error.status)) scope?.recheck();
  }, [scope, current, toast]);
  return { current, showError };
}
