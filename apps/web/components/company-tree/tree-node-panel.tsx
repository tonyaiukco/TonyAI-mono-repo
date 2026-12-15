"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LocationMenu } from "@/components/company-selection/location-menu";
import { closureLabel } from "@/lib/location-closure";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { ArrowRightLeft, Archive, Building2, Loader2, MapPin, MousePointerClick, Pencil, Plus, Users } from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LocationsPanel } from "@/components/subsidiaries/locations-panel";
import { api } from "@/lib/api";
import {
  companyChart,
  affectedLocationCount,
  managePeopleHref,
  moveRequest,
  moveTargets,
  nodeById,
  nodeStatus,
  panelActions,
  retireRequest,
} from "@/lib/company-tree-view";
import { useChartFeedback } from "./chart-feedback";
import { allowedChildTypes, can } from "@/lib/types";
import { useAuthStore } from "@/lib/store";
import type { CompanyTreeDTO, CompanyTreeNodeDTO, LocationDTO, SubsidiaryDTO, TreeAction } from "@/lib/types";
import { NodePeople, type NodePeopleActions } from "./node-people";

const ACTION_ICON: Record<TreeAction, typeof Plus> = {
  add_company: Building2,
  add_location: MapPin,
  rename: Pencil,
  move: ArrowRightLeft,
  retire: Archive,
  manage_people: Users,
};

type Open = "rename" | "move" | "retire" | "locations" | null;

/**
 * The side panel of the company tree: the selected node, the people held
 * there (Users), and exactly the actions the API lists for it. A move names
 * the new parent and the locations it carries in one confirmation; a
 * retirement asks once. Refusals (`node_move_blocked`, `tree_cycle`,
 * `node_placement_invalid`, 403) are the API's codes, worded by the catalogue.
 */
export function TreeNodePanel({
  tree,
  node,
  chart, highlight, onSelect,
  variant,
  readOnly,
  onAnswered,
  onChanged,
  onAddCompany,
  onManagePeople,
  peopleActions,
}: {
  tree: CompanyTreeDTO;
  node: CompanyTreeNodeDTO | null;
  chart: ReturnType<typeof companyChart>;
  highlight?: { id: string };
  onSelect: (id: string) => void;
  variant: "companies" | "people";
  readOnly: boolean;
  /** A move's or retirement's answer: the tree as it now stands. */
  onAnswered: (tree: CompanyTreeDTO) => void;
  /** Any other change: read the tree again. */
  onChanged: () => void;
  onAddCompany?: (parentId: string | null) => void;
  onManagePeople?: (node: CompanyTreeNodeDTO) => void;
  /** Users: Change role and Edit access on each person of the selected company. */
  peopleActions?: NodePeopleActions;
}) {
  const locale = useLocale();
  const t = useTranslations("subsidiaries");
  const [open, setOpen] = useState<Open>(null);
  const canCreateCompany = useAuthStore(state => can(state.user?.role, "company.write"));
  const close = useCallback(() => setOpen(null), []);

  useEffect(() => {
    if (highlight) document.getElementById(`chart-panel-${highlight.id}`)?.scrollIntoView({ block: "nearest" });
  }, [highlight]);
  if (!node) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground" data-testid="tree-panel-empty">
          <MousePointerClick className="h-5 w-5" />
          {t("companyTree.selectPrompt")}
          {readOnly && <span className="text-xs">{t("companyTree.readOnly")}</span>}
        </CardContent>
      </Card>
    );
  }

  const actions = panelActions(node).filter(action => {
    if (action === "retire" && node.kind === "location") return false;
    if (action === "add_location") return node.nodeType !== "sector_group";
    if (action === "add_company" && !canCreateCompany) {
      return node.nodeType !== null && allowedChildTypes(node.nodeType).includes("child_company");
    }
    return true;
  });
  const parent = nodeById(tree, node.parentId);
  const run = (action: TreeAction) => {
    if (action === "add_company") onAddCompany?.(node.kind === "organisation" ? null : node.id);
    else if (action === "manage_people") onManagePeople?.(node);
    else if (action === "add_location") setOpen("locations");
    else setOpen(action);
  };

  return (
    <Card data-testid="tree-panel">
      <CardHeader className="space-y-1 pb-3">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t(`companyTree.kinds.${node.kind}`)}
          {node.kind === "company" && node.nodeType ? ` · ${t(`tree.types.${node.nodeType}`)}` : ""}
        </p>
        <CardTitle className="text-lg leading-snug" data-testid="tree-panel-name">{node.name}</CardTitle>
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <Badge
            variant="outline"
            className={node.active ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-700" : "border-zinc-400/40 bg-zinc-500/10 text-zinc-600"}
          >
            {node.kind === "location" && !node.active
              ? closureLabel(t("closure.closed"), node.closure?.lastOperatingMonth, locale)
              : t(`companyTree.${nodeStatus(node)}`)}
          </Badge>
          {node.holdsRecords && node.kind !== "organisation" && (
            <Badge variant="outline" className="font-normal text-muted-foreground">{t("companyTree.holdsRecords")}</Badge>
          )}
        </div>
        {parent && node.kind !== "organisation" && (
          <p className="text-xs text-muted-foreground">{t("companyTree.under", { parent: parent.name })}</p>
        )}
      </CardHeader>
      <CardContent className="space-y-5">
        {([
          ["locationsTitle", chart.companies.get(node.id)?.locations ?? []],
          ["children", chart.companies.get(node.id)?.children.map(c => c.node) ?? []],
          ["groups", (chart.direct.get(node.id) ?? []).filter(n => n.nodeType === "sector_group" && chart.authorised.has(n.id))],
        ] as const).map(([key, list]) => list.length > 0 && <section key={key}>
          <h3 className="text-xs font-semibold uppercase">{key === "locationsTitle" ? t("companyTree.locationsTitle", { name: node.name }) : t(`chart.${key}`)}</h3>
          <ul className="max-h-56 overflow-y-auto overscroll-contain">
            {list.map(child => (
              <li className="flex items-center" key={child.id}>
                <button
                  type="button"
                  id={`chart-panel-${child.id}`}
                  aria-current={highlight?.id === child.id ? true : undefined}
                  data-testid={`panel-node-${child.id}`}
                  className={`w-full rounded px-2 py-1 text-left text-sm hover:bg-muted ${highlight?.id === child.id ? "bg-primary/15 ring-1 ring-primary" : ""}`}
                  onClick={() => onSelect(child.id)}
                >
                  {child.name}
                  {child.kind === "location" && !child.active &&
                    " · " + closureLabel(t("closure.closed"), child.closure?.lastOperatingMonth, locale)}
                </button>
                {variant === "companies" && child.kind === "location" && (
                  <LocationMenu parent={node.id} name={child.name} id={child.id} closure={child.closure} onChanged={onChanged} />
                )}
              </li>
            ))}
          </ul>
        </section>)}
        {variant === "companies" && node.kind === "location" && node.parentId && (
          <LocationMenu parent={node.parentId} name={node.name} id={node.id} closure={node.closure} onChanged={onChanged} />
        )}
        <NodePeople tree={tree} node={node} actions={variant === "people" ? peopleActions : undefined} />
        {(node.nodeType === "holding" || node.nodeType === "sub_holding") && node.actions.includes("rename") && node.actions.includes("add_company") && <CreateSectorGroup parentId={node.id} onChanged={onChanged} />}
        {actions.length > 0 ? (
          <div className="grid gap-2" data-testid="tree-panel-actions">
            {actions.map((action) => {
              const Icon = ACTION_ICON[action];
              const label = t(`companyTree.actions.${action}`);
              const className = "w-full justify-start gap-2";
              // Without a host handler, adding a company and managing people lead to their screens.
              if (action === "add_company" && !onAddCompany) {
                const href = node.kind === "organisation" ? "/subsidiaries?add=root" : `/subsidiaries?add=${encodeURIComponent(node.id)}`;
                return (
                  <Button key={action} asChild variant="outline" className={className} data-testid={`tree-action-${action}`}>
                    <Link href={href}><Icon className="h-4 w-4" />{label}</Link>
                  </Button>
                );
              }
              if (action === "manage_people" && !onManagePeople) {
                return (
                  <Button key={action} asChild variant="outline" className={className} data-testid={`tree-action-${action}`}>
                    <Link href={managePeopleHref(node)}><Icon className="h-4 w-4" />{label}</Link>
                  </Button>
                );
              }
              return (
                <Button
                  key={action}
                  variant="outline"
                  className={action === "retire" ? `${className} text-destructive hover:text-destructive` : className}
                  onClick={() => run(action)}
                  data-testid={`tree-action-${action}`}
                >
                  <Icon className="h-4 w-4" />
                  {label}
                </Button>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="tree-panel-no-actions">
            {readOnly ? t("companyTree.readOnly") : t("companyTree.noActions")}
          </p>
        )}
      </CardContent>

      {open === "rename" && <RenameDialog node={node} onClose={close} onDone={onChanged} />}
      {open === "move" && <MoveDialog tree={tree} node={node} onClose={close} onDone={onAnswered} />}
      {open === "retire" && <RetireDialog node={node} onClose={close} onDone={onAnswered} />}
      {open === "locations" && node.kind === "company" && (
        <LocationsDialog enableLocationClosure={variant === "companies"} companyId={node.id} name={node.name} onClose={close} onDone={onChanged} />
      )}
    </Card>
  );
}

function CreateSectorGroup({ parentId, onChanged }: { parentId: string; onChanged: () => void }) {
  const t = useTranslations("subsidiaries");
  const { current, showError } = useChartFeedback();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  return <form className="space-y-2" onSubmit={async event => {
    event.preventDefault();
    if (busy || name.trim().length < 2) return;
    setBusy(true);
    try {
      await api.createSubsidiary({ legalName: name.trim(), nodeType: "sector_group", parentId, locations: [] });
      onChanged();
      if (current()) setName("");
    } catch (error) {
      showError(error);
    } finally {
      if (current()) setBusy(false);
    }
  }}>
    <Label htmlFor="chart-group-name">{t("chart.groupName")}</Label>
    <Input id="chart-group-name" value={name} onChange={event => setName(event.target.value)} />
    <Button type="submit" variant="outline" disabled={busy || name.trim().length < 2}>{t("chart.addGroup")}</Button>
  </form>;
}

/** Rename: a company's legal and short names, or a location's name (a masterkey's, `company.write`). */
function RenameDialog({ node, onClose, onDone }: { node: CompanyTreeNodeDTO; onClose: () => void; onDone: () => void }) {
  const t = useTranslations("subsidiaries");
  const tCommon = useTranslations("common");
  const { current, showError } = useChartFeedback();
  const [company, setCompany] = useState<SubsidiaryDTO | null>(null);
  const [legalName, setLegalName] = useState("");
  const [tradingName, setTradingName] = useState("");
  const [name, setName] = useState(node.name);
  const [saving, setSaving] = useState(false);
  const isCompany = node.kind === "company";
  useDashboardDirtyForm(isCompany ? !!company && (legalName !== company.legalName || tradingName !== (company.tradingName ?? "")) : name !== node.name);

  useEffect(() => {
    if (!isCompany) return;
    let live = true;
    api.getSubsidiary(node.id).then(
      (s) => {
        if (!live) return;
        setCompany(s);
        setLegalName(s.legalName);
        setTradingName(s.tradingName ?? "");
      },
      (e: unknown) => {
        if (!live) return;
        showError(e);
        onClose();
      },
    );
    return () => {
      live = false;
    };
  }, [isCompany, node.id, showError, onClose]);

  async function save() {
    setSaving(true);
    try {
      if (isCompany) {
        if (!company) return;
        if (legalName.trim().length < 2) {
          toast.error(t("fields.legalNameRequired"));
          return;
        }
        const changes: { legalName?: string; tradingName?: string | null } = {};
        if (legalName.trim() !== company.legalName) changes.legalName = legalName.trim();
        if ((tradingName.trim() || null) !== company.tradingName) changes.tradingName = tradingName.trim() || null;
        if (Object.keys(changes).length) await api.updateSubsidiary(node.id, changes);
      } else {
        if (!name.trim()) {
          toast.error(t("locations.nameRequired"));
          return;
        }
        if (name.trim() !== node.name) await api.updateLocation(node.id, { name: name.trim() });
      }
      if (!current()) return;
      toast.success(t("companyTree.rename.saved"));
      onDone();
      onClose();
    } catch (e) {
      showError(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="tree-rename-dialog">
        <DialogHeader>
          <DialogTitle>{t("companyTree.rename.title", { name: node.name })}</DialogTitle>
        </DialogHeader>
        {isCompany && !company ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {tCommon("loading")}
          </p>
        ) : isCompany ? (
          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="tree-rename-legal">{t("fields.legalName")}</Label>
              <Input id="tree-rename-legal" value={legalName} onChange={(e) => setLegalName(e.target.value)} autoFocus />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="tree-rename-trading">{t("fields.tradingName")}</Label>
              <Input id="tree-rename-trading" value={tradingName} onChange={(e) => setTradingName(e.target.value)} />
            </div>
          </div>
        ) : (
          <div className="grid gap-1.5">
            <Label htmlFor="tree-rename-name">{t("locations.name")}</Label>
            <Input id="tree-rename-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>{tCommon("cancel")}</Button>
          <Button onClick={() => void save()} disabled={saving || (isCompany && !company)} data-testid="tree-rename-submit">
            {saving ? tCommon("saving") : t("companyTree.rename.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Move: choose the new parent, then one confirmation naming it and the locations that move along. */
function MoveDialog({
  tree,
  node,
  onClose,
  onDone,
}: {
  tree: CompanyTreeDTO;
  node: CompanyTreeNodeDTO;
  onClose: () => void;
  onDone: (tree: CompanyTreeDTO) => void;
}) {
  const t = useTranslations("subsidiaries");
  const tCommon = useTranslations("common");
  const { current, showError } = useChartFeedback();
  const targets = useMemo(() => moveTargets(tree, node), [tree, node]);
  const [parentId, setParentId] = useState("");
  useDashboardDirtyForm(parentId !== "");
  const [saving, setSaving] = useState(false);
  const parent = targets.find((c) => c.id === parentId) ?? null;
  const count = affectedLocationCount(tree, node);

  async function move() {
    const body = parent ? moveRequest(node, parent.id) : null;
    if (!body) return;
    setSaving(true);
    try {
      const next = await api.moveTreeNode(body);
      if (!current()) return;
      toast.success(t("companyTree.move.moved", { name: node.name, parent: parent!.name }));
      onDone(next);
      onClose();
    } catch (e) {
      showError(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="tree-move-dialog">
        <DialogHeader>
          <DialogTitle>{t("companyTree.move.title", { name: node.name })}</DialogTitle>
          <DialogDescription>{t("companyTree.move.description")}</DialogDescription>
        </DialogHeader>
        {targets.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="tree-move-none">
            {t("companyTree.move.none")}
          </p>
        ) : (
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="tree-move-parent">{t("companyTree.move.newParent")}</Label>
              <Select value={parentId} onValueChange={setParentId}>
                <SelectTrigger id="tree-move-parent" data-testid="tree-move-parent">
                  <SelectValue placeholder={t("companyTree.move.choose")} />
                </SelectTrigger>
                <SelectContent>
                  {targets.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {parent && (
              <p
                className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm"
                data-testid="tree-move-confirmation"
              >
                {t("companyTree.move.confirm", { name: node.name, parent: parent.name, count })}
              </p>
            )}
            {node.holdsRecords && (
              <p className="text-xs text-amber-700" data-testid="tree-move-holds-records">
                {t(node.kind === "location" ? "closure.move" : "companyTree.move.holdsRecords")}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon("cancel")}
          </Button>
          <Button onClick={() => void move()} disabled={saving || !parent} data-testid="tree-move-submit">
            {saving ? tCommon("saving") : t("companyTree.move.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Retire: one confirmation; nothing is deleted and the records keep the company or location. */
function RetireDialog({ node, onClose, onDone }: { node: CompanyTreeNodeDTO; onClose: () => void; onDone: (tree: CompanyTreeDTO) => void }) {
  const t = useTranslations("subsidiaries");
  const tCommon = useTranslations("common");
  const { current, showError } = useChartFeedback();
  const [saving, setSaving] = useState(false);

  async function retire() {
    const body = retireRequest(node);
    if (!body) return;
    setSaving(true);
    try {
      const next = await api.retireTreeNode(body);
      if (!current()) return;
      toast.success(t("companyTree.retire.done", { name: node.name }));
      onDone(next);
      onClose();
    } catch (e) {
      showError(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <AlertDialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <AlertDialogContent data-testid="tree-retire-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("companyTree.retire.title", { name: node.name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("companyTree.retire.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>{tCommon("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault();
              void retire();
            }}
            disabled={saving}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            data-testid="tree-retire-submit"
          >
            {saving ? tCommon("saving") : t("companyTree.retire.submit")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Add location: the company's own locations panel (the company page's), in a dialog. */
function LocationsDialog({
  enableLocationClosure,
  companyId,
  name,
  onClose,
  onDone,
}: {
  enableLocationClosure: boolean;
  companyId: string;
  name: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("subsidiaries");
  const tCommon = useTranslations("common");
  const { current, showError } = useChartFeedback();
  const [company, setCompany] = useState<SubsidiaryDTO | null>(null);
  const [locations, setLocations] = useState<LocationDTO[]>([]);

  useEffect(() => {
    let live = true;
    Promise.all([api.getSubsidiary(companyId), api.listLocations(companyId, { includeRetired: true })]).then(
      ([s, l]) => {
        if (!live) return;
        setCompany(s);
        setLocations(l);
      },
      (e: unknown) => {
        if (!live) return;
        showError(e);
        onClose();
      },
    );
    return () => {
      live = false;
    };
  }, [companyId, showError, onClose]);

  async function changed() {
    try {
      setLocations(await api.listLocations(companyId, { includeRetired: true }));
    } catch (e) {
      showError(e);
    }
    if (current()) onDone();
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="tree-locations-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("companyTree.locationsTitle", { name })}</DialogTitle>
        </DialogHeader>
        {company ? (
          <LocationsPanel
            enableLocationClosure={enableLocationClosure}
            subsidiary={company}
            locations={locations}
            canManage
            onChanged={changed}
            feedback={{ current, showError }}
          />
        ) : (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {tCommon("loading")}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
