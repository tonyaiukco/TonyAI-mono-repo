"use client";

import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import type { LocationDTO, SubsidiaryDTO } from "@/lib/types";

/**
 * The companies and locations the reader may see, read once for the bulk
 * upload's names: a package's entity, an overlap note's company, a saved
 * name's target. The API answers each reader its own scope (a masterkey the
 * organisation, a central reporter its grant, a company role its company).
 */
export function useBulkEntities() {
  const showError = useStableErrorToast();
  const [companies, setCompanies] = useState<SubsidiaryDTO[]>([]);
  const [locations, setLocations] = useState<LocationDTO[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let live = true;
    // Retired ones too: an earlier package still names them; a picker for a
    // new target drops them (`mappingEntityOptions`).
    Promise.all([api.listSubsidiaries(), api.listLocations(undefined, { includeRetired: true })])
      .then(([subs, locs]) => {
        if (!live) return;
        setCompanies(subs);
        setLocations(locs);
      })
      .catch((error) => {
        if (live) showError(error);
      })
      .finally(() => {
        if (live) setLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [showError]);

  const nameOf = useMemo(() => {
    const company = new Map(companies.map((c) => [c.id, c.tradingName ?? c.legalName]));
    const location = new Map(locations.map((l) => [l.id, l.name]));
    return (subsidiaryId: string, locationId: string | null = null): string | null => {
      const c = company.get(subsidiaryId);
      if (!c) return null;
      if (!locationId) return c;
      const l = location.get(locationId);
      return l ? `${c} / ${l}` : c;
    };
  }, [companies, locations]);

  return { companies, locations, loaded, nameOf };
}
