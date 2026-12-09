"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { AlertTriangle, Loader2, Lock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError } from "@/lib/api";
import {
  companyChart,
  nodeById,
  treeIsReadOnly,
} from "@/lib/company-tree-view";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { useAuthStore, useReportingContextStore } from "@/lib/store";
import type { CompanyTreeDTO, CompanyTreeNodeDTO } from "@/lib/types";
import { ChartFeedback } from "./chart-feedback";
import { ChartViewport } from "./chart-viewport";
import { TreeNodePanel } from "./tree-node-panel";
import type { NodePeopleActions } from "./node-people";

export interface CompanyTreeProps {
  /** `companies`: the tree and its edit panel. `people`: the Users tree — each
   *  node also lists the people and roles held there, with their state. */
  variant?: "companies" | "people";
  /** "Add company" under a company (or at the organisation: `null`). Companies
   *  opens its own create dialog; without it the action leads to Companies. */
  onAddCompany?: (parentId: string | null) => void;
  /** "Manage people" at a node. Users selects the node's people in place;
   *  without it the action leads to Users with the node selected. */
  onManagePeople?: (node: CompanyTreeNodeDTO) => void;
  /** The node selected when the tree opens (Users: `?node=`). */
  initialNodeId?: string | null;
  /** Bumped by the host after a change of its own (a company it created). */
  refreshKey?: number;
  /** Called with every tree read or answered, for a host that shows counts. */
  onTree?: (tree: CompanyTreeDTO) => void;
  /** Users: the role panel's Change role and Edit access per person (items 22/26). */
  peopleActions?: NodePeopleActions;
}

type Status = "loading" | "ready" | "failed" | "forbidden" | "unauthorized";

/**
 * The organisation → companies → locations tree shared by Companies and Users
 * (phase3-round2 tasks 3.3, 3.4; spec `organisation-hierarchy`), read from
 * `GET /company-tree` in the selected organisation. A side panel per node
 * offers exactly the node's `actions`; an auditor reads only. An answer read
 * in an organisation the tab has since left is dropped.
 */
export function CompanyTree(props: CompanyTreeProps) {
  const generation = useReportingContextStore(state => state.generation);
  const membership = useReportingContextStore(state => state.membership?.key);
  const role = useAuthStore(state => state.user?.role);
  return <ScopedCompanyTree key={JSON.stringify([generation, membership, role])} {...props} />;
}

function ScopedCompanyTree({ variant = "companies", onAddCompany, onManagePeople, initialNodeId = null, refreshKey = 0, onTree, peopleActions }: CompanyTreeProps) {
  const t = useTranslations("subsidiaries");
  const errors = useTranslations("errors.codes");
  const showError = useStableErrorToast();
  const [tree, setTree] = useState<CompanyTreeDTO | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [highlight, setHighlight] = useState<{ id: string }>();
  const origin = useRef<HTMLElement | null>(null);
  const panelHeading = useRef<HTMLButtonElement>(null);
  const [{ membership, generation }] = useState(() => useReportingContextStore.getState());
  const [selectedId, setSelectedId] = useState<string | null>(initialNodeId);
  const [attempt, setAttempt] = useState(0);
  // The host's callback, held so a new function each render reads nothing again.
  const onTreeRef = useRef(onTree);
  useEffect(() => {
    onTreeRef.current = onTree;
  }, [onTree]);

  const epoch = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = useCallback(() => {
    const scope = useReportingContextStore.getState();
    return mounted.current && scope.generation === generation && scope.membership?.key === membership?.key;
  }, [generation, membership?.key]);
  const accept = useCallback((next: CompanyTreeDTO) => {
    if (!current()) return false;
    setTree(next);
    setStatus("ready");
    onTreeRef.current?.(next);
    return true;
  }, [current]);

  useEffect(() => {
    const request = ++epoch.current;
    api.getCompanyTree().then(
      (next) => {
        if (request === epoch.current) accept(next);
      },
      (error: unknown) => {
        if (request !== epoch.current || !current()) return;
        setTree(null);
        setSelectedId(null);
        setStatus(error instanceof ApiError && error.status === 401 ? "unauthorized" : error instanceof ApiError && error.status === 403 ? "forbidden" : "failed");
        showError(error);
      },
    );
  }, [accept, current, showError, refreshKey, attempt]);

  // An answer from a move or a retirement is the tree itself.
  const answered = useCallback((next: CompanyTreeDTO) => {
    ++epoch.current;
    accept(next);
  }, [accept]);
  const reload = useCallback(() => {
    if (current()) setAttempt(n => n + 1);
  }, [current]);

  const feedback = useMemo(() => ({ current, recheck: () => {
    ++epoch.current;
    setTree(null);
    setSelectedId(null);
    setStatus("loading");
    reload();
  } }), [current, reload]);
  const chart = useMemo(() => tree && companyChart(tree), [tree]);
  const organisation = tree?.nodes.find(n => n.kind === "organisation" && (n.actions.length || tree.people.some(p => p.subsidiaryId === null)));
  const allowed = selectedId && (chart?.authorised.has(selectedId) || selectedId === organisation?.id);
  const selected = tree && allowed ? nodeById(tree, selectedId) : null;
  const readOnly = tree ? treeIsReadOnly(tree) : false;

  if (status === "loading" && !tree) {
    return (
      <Card>
        <CardContent className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground" data-testid="company-tree-loading">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("companyTree.loading")}
        </CardContent>
      </Card>
    );
  }
  if (status === "unauthorized" || status === "forbidden" || status === "failed") {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-12 text-center" data-testid={`company-tree-${status}`}>
          <AlertTriangle className="h-6 w-6 text-amber-500" />
          <p className="text-sm text-muted-foreground">{status === "unauthorized" ? errors("unauthorized") : t(status === "forbidden" ? "companyTree.forbidden" : "companyTree.failed")}</p>
          {status === "failed" && (
            <Button variant="outline" size="sm" onClick={reload}>
              {t("companyTree.retry")}
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }
  if (!tree || !chart || (!chart.roots.length && !organisation)) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground" data-testid="company-tree-empty">
          {t("companyTree.empty")}
        </CardContent>
      </Card>
    );
  }

  function select(id: string, location?: string) {
    if (!selected || !panelHeading.current?.parentElement?.contains(document.activeElement)) origin.current = document.activeElement as HTMLElement;
    setSelectedId(id);
    setHighlight(location ? { id: location } : undefined);
    requestAnimationFrame(() => panelHeading.current?.focus({ preventScroll: window.matchMedia("(min-width: 1024px)").matches }));
  }
  function closePanel() {
    setSelectedId(null);
    setHighlight(undefined);
    const card = chart?.companies.get(selectedId ?? "")?.node.id;
    const target = origin.current?.isConnected && origin.current !== document.body ? origin.current : card && document.getElementById(`chart-card-${card}`);
    if (target) target.focus();
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]" data-testid="company-tree">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
          <CardTitle className="text-base">{t("companyTree.title")}</CardTitle>
          {readOnly && (
            <Badge variant="outline" className="gap-1 font-medium text-muted-foreground" data-testid="company-tree-read-only">
              <Lock className="h-3 w-3" />
              {t("companyTree.readOnlyBadge")}
            </Badge>
          )}
        </CardHeader>
        <CardContent className="pt-0">
          {organisation && <Button variant="link" data-testid={`tree-node-${organisation.id}`} onClick={() => select(organisation.id)}>{organisation.name}</Button>}
          {chart.roots.length ? <ChartViewport chart={chart} selected={selectedId} onSelect={select} /> : <p>{t("companyTree.empty")}</p>}
        </CardContent>
      </Card>
      <div className="min-w-0 lg:sticky lg:top-6 lg:self-start">
        <ChartFeedback.Provider value={feedback}>
        {selected && <Button ref={panelHeading} variant="ghost" size="sm" onClick={closePanel}>{t("chart.close")}</Button>}
        <TreeNodePanel
          key={selected?.id}
          chart={chart}
          highlight={highlight}
          onSelect={select}
          tree={tree}
          node={selected}
          variant={variant}
          readOnly={readOnly}
          onAnswered={answered}
          onChanged={reload}
          onAddCompany={onAddCompany}
          onManagePeople={onManagePeople}
          peopleActions={peopleActions}
        />
        </ChartFeedback.Provider>
      </div>
    </div>
  );
}
