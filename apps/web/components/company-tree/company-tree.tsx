"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { AlertTriangle, Building2, ChevronDown, ChevronRight, Landmark, Loader2, Lock, MapPin, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError } from "@/lib/api";
import {
  initiallyExpanded,
  nodeById,
  nodeStatus,
  peopleCount,
  treeIsReadOnly,
  treeOf,
  type TreeItem,
} from "@/lib/company-tree-view";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { isCurrentOrganisationGeneration, organisationGeneration } from "@/lib/store";
import type { CompanyTreeDTO, CompanyTreeNodeDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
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

type Status = "loading" | "ready" | "failed" | "forbidden";

/**
 * The organisation → companies → locations tree shared by Companies and Users
 * (phase3-round2 tasks 3.3, 3.4; spec `organisation-hierarchy`), read from
 * `GET /company-tree` in the selected organisation. A side panel per node
 * offers exactly the node's `actions`; an auditor reads only. An answer read
 * in an organisation the tab has since left is dropped.
 */
export function CompanyTree({ variant = "companies", onAddCompany, onManagePeople, initialNodeId = null, refreshKey = 0, onTree, peopleActions }: CompanyTreeProps) {
  const t = useTranslations("subsidiaries");
  const showError = useStableErrorToast();
  const [tree, setTree] = useState<CompanyTreeDTO | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(initialNodeId);
  const [attempt, setAttempt] = useState(0);
  // The host's callback, held so a new function each render reads nothing again.
  const onTreeRef = useRef(onTree);
  useEffect(() => {
    onTreeRef.current = onTree;
  }, [onTree]);

  const accept = useCallback((next: CompanyTreeDTO, generation: number) => {
    if (!isCurrentOrganisationGeneration(generation)) return false;
    setTree(next);
    setStatus("ready");
    onTreeRef.current?.(next);
    return true;
  }, []);

  useEffect(() => {
    let live = true;
    const generation = organisationGeneration();
    api.getCompanyTree().then(
      (next) => {
        if (!live || !accept(next, generation)) return;
        // Open every company once, keeping what the reader opened or closed since.
        setExpanded((open) => (open.size === 0 ? initiallyExpanded(next) : open));
      },
      (error: unknown) => {
        if (!live || !isCurrentOrganisationGeneration(generation)) return;
        setStatus(error instanceof ApiError && error.status === 403 ? "forbidden" : "failed");
        showError(error);
      },
    );
    return () => {
      live = false;
    };
  }, [accept, showError, refreshKey, attempt]);

  // An answer from a move or a retirement is the tree itself.
  const answered = useCallback((next: CompanyTreeDTO) => accept(next, organisationGeneration()), [accept]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const root = useMemo(() => (tree ? treeOf(tree) : null), [tree]);
  const selected = tree ? nodeById(tree, selectedId) : null;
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
  if (status === "forbidden" || status === "failed") {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-12 text-center" data-testid={`company-tree-${status}`}>
          <AlertTriangle className="h-6 w-6 text-amber-500" />
          <p className="text-sm text-muted-foreground">{t(status === "forbidden" ? "companyTree.forbidden" : "companyTree.failed")}</p>
          {status === "failed" && (
            <Button variant="outline" size="sm" onClick={reload}>
              {t("companyTree.retry")}
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }
  if (!tree || !root) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground" data-testid="company-tree-empty">
          {t("companyTree.empty")}
        </CardContent>
      </Card>
    );
  }

  const toggle = (id: string) =>
    setExpanded((open) => {
      const next = new Set(open);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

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
          <ul role="tree" aria-label={t("companyTree.title")} className="space-y-0.5">
            <TreeRow
              item={root}
              tree={tree}
              variant={variant}
              expanded={expanded}
              selectedId={selectedId}
              onToggle={toggle}
              onSelect={setSelectedId}
            />
          </ul>
        </CardContent>
      </Card>
      <div className="lg:sticky lg:top-6 lg:self-start">
        <TreeNodePanel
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
      </div>
    </div>
  );
}

const KIND_ICON = { organisation: Landmark, company: Building2, location: MapPin } as const;

function TreeRow({
  item,
  tree,
  variant,
  expanded,
  selectedId,
  onToggle,
  onSelect,
}: {
  item: TreeItem;
  tree: CompanyTreeDTO;
  variant: "companies" | "people";
  expanded: Set<string>;
  selectedId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
}) {
  const t = useTranslations("subsidiaries");
  const { node, children, depth } = item;
  const Icon = KIND_ICON[node.kind];
  const open = expanded.has(node.id);
  const selected = node.id === selectedId;
  const people = variant === "people" && node.kind !== "location" ? peopleCount(tree, node) : null;
  return (
    <li role="treeitem" aria-expanded={children.length ? open : undefined} aria-selected={selected}>
      <div
        className={cn(
          "group flex items-center gap-1.5 rounded-lg py-1.5 pr-2 text-sm transition-colors",
          selected ? "bg-primary/10 text-foreground ring-1 ring-primary/30" : "hover:bg-muted",
          !node.active && "text-muted-foreground",
        )}
        style={{ paddingLeft: `${depth * 20 + 4}px` }}
      >
        {children.length ? (
          <button
            type="button"
            onClick={() => onToggle(node.id)}
            aria-label={t(open ? "companyTree.collapse" : "companyTree.expand", { name: node.name })}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
          >
            {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        ) : (
          <span className="h-6 w-6 shrink-0" />
        )}
        <button
          type="button"
          onClick={() => onSelect(node.id)}
          data-testid={`tree-node-${node.id}`}
          className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
        >
          <Icon className={cn("h-4 w-4 shrink-0", node.kind === "organisation" ? "text-primary" : "text-muted-foreground")} />
          <span className={cn("truncate", node.kind === "organisation" ? "font-semibold" : node.kind === "company" ? "font-medium" : "")}>
            {node.name}
          </span>
          {node.nodeType && node.kind === "company" && (
            <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{t(`tree.types.${node.nodeType}`)}</span>
          )}
          {!node.active && (
            <Badge variant="outline" className="shrink-0 border-zinc-400/40 bg-zinc-500/10 text-[10px] text-zinc-600" data-testid={`tree-node-${nodeStatus(node)}`}>
              {t(`companyTree.${nodeStatus(node)}`)}
            </Badge>
          )}
        </button>
        {people !== null && people > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title={t("companyTree.peopleCount", { count: people })}>
            <Users className="h-3.5 w-3.5" />
            <span className="font-mono tabular-nums">{people}</span>
          </span>
        )}
      </div>
      {children.length > 0 && open && (
        <ul role="group" className="space-y-0.5">
          {children.map((child) => (
            <TreeRow
              key={child.node.id}
              item={child}
              tree={tree}
              variant={variant}
              expanded={expanded}
              selectedId={selectedId}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
