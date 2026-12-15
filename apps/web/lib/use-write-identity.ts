import { useMemo } from 'react';
import { useAuthStore, useReportingContextStore } from './store';
import { viewedCompanyId } from './select-company-view';
import type { AuthUser } from './types';

// On a hard navigation the gate can know the account before /me populates the store.
export function useWriteIdentity(gate?: AuthUser | null) {
  const membership = useReportingContextStore((s) => s.membership);
  const userId = useAuthStore((s) => (s.user ?? (!s.loaded ? gate : null))?.id);
  const viewedId = useAuthStore((s) => viewedCompanyId(s.user ?? (!s.loaded ? gate : null)));
  return useMemo(
    () => () => {
      const state = useAuthStore.getState();
      const user = state.user ?? (!state.loaded ? gate : null);
      return (
        !!userId &&
        useReportingContextStore.getState().membership === membership &&
        user?.id === userId &&
        viewedCompanyId(user) === viewedId
      );
    },
    [membership, userId, viewedId, gate],
  );
}
