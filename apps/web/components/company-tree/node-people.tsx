"use client";

import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { peopleAt } from "@/lib/company-tree-view";
import type { CompanyTreeDTO, CompanyTreeNodeDTO, MembershipState } from "@/lib/types";
import { cn } from "@/lib/utils";

/** A person's state at a node, as a badge (`subsidiaries.companyTree.states`). */
export function MembershipStateBadge({ state }: { state: MembershipState }) {
  const t = useTranslations("subsidiaries");
  const tone: Record<MembershipState, string> = {
    active: "border-emerald-500/30 bg-emerald-500/15 text-emerald-700",
    invitation_pending: "border-amber-500/30 bg-amber-500/15 text-amber-700",
    invitation_expired: "border-red-500/30 bg-red-500/10 text-red-700",
    access_removed: "border-zinc-400/40 bg-zinc-500/10 text-zinc-600",
  };
  return (
    <Badge variant="outline" className={cn("text-[10px] font-medium", tone[state])} data-testid={`membership-state-${state}`}>
      {t(`companyTree.states.${state}`)}
    </Badge>
  );
}

/** The people held at a node, for the panel (Users variant). */
export function NodePeople({ tree, node }: { tree: CompanyTreeDTO; node: CompanyTreeNodeDTO }) {
  const t = useTranslations("subsidiaries");
  const tUsers = useTranslations("users");
  const people = peopleAt(tree, node);
  if (node.kind === "location") return null;
  return (
    <div className="space-y-2" data-testid="tree-node-people">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("companyTree.people")}</p>
      {people.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("companyTree.noPeople")}</p>
      ) : (
        <ul className="space-y-2">
          {people.map((p) => (
            <li key={`${p.profileId}:${p.role}`} className="flex items-start justify-between gap-2 rounded-lg border bg-background px-3 py-2">
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{p.fullName || p.email}</span>
                <span className="block truncate text-xs text-muted-foreground">{p.email}</span>
              </span>
              <span className="flex shrink-0 flex-col items-end gap-1">
                <span className="text-xs text-muted-foreground">{tUsers(`roles.${p.role}`)}</span>
                <MembershipStateBadge state={p.state} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
