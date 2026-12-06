"use client";

import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { peopleAt } from "@/lib/company-tree-view";
import type { CompanyTreeDTO, CompanyTreeNodeDTO, CompanyTreePersonDTO, MembershipState } from "@/lib/types";
import type { TreePersonActions } from "@/lib/users-view";
import { cn } from "@/lib/utils";

/**
 * The role panel's per-person actions (phase3-round2 PR2, items 22/26; spec
 * `organisation-hierarchy` "Role panel"), supplied by the Users screen, which
 * owns the role dialog and the access editor: what a person row offers
 * (`treePersonActions`), and what each action opens.
 */
export interface NodePeopleActions {
  actionsFor: (node: CompanyTreeNodeDTO, person: CompanyTreePersonDTO) => TreePersonActions;
  onChangeRole: (node: CompanyTreeNodeDTO, person: CompanyTreePersonDTO) => void;
  onEditAccess: (node: CompanyTreeNodeDTO, person: CompanyTreePersonDTO) => void;
  /** The person whose change is being read or saved: their buttons wait. */
  busyProfileId?: string | null;
}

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
export function NodePeople({ tree, node, actions }: { tree: CompanyTreeDTO; node: CompanyTreeNodeDTO; actions?: NodePeopleActions }) {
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
          {people.map((p) => {
            const offered = actions?.actionsFor(node, p);
            const busy = actions?.busyProfileId === p.profileId;
            const name = p.fullName || p.email;
            return (
              <li
                key={`${p.profileId}:${p.kind}:${p.role}`}
                className="space-y-2 rounded-lg border bg-background px-3 py-2"
                data-testid="tree-person"
                data-kind={p.kind}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{p.email}</span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    {/* A central reporter grant is named as such, never as a company role (review N6). */}
                    <span className="text-xs text-muted-foreground" data-testid="tree-person-role">
                      {p.kind === "central_reporter" ? tUsers("memberships.centralReporter") : tUsers(`roles.${p.role}`)}
                    </span>
                    <MembershipStateBadge state={p.state} />
                  </span>
                </div>
                {actions && offered && (offered.changeRole || offered.editAccess) && (
                  <div className="flex flex-wrap gap-1.5">
                    {offered.changeRole && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={busy}
                        aria-label={t("companyTree.changeRoleFor", { name, company: node.name })}
                        onClick={() => actions.onChangeRole(node, p)}
                        data-testid="tree-person-change-role"
                      >
                        {tUsers("actions.changeRole")}
                      </Button>
                    )}
                    {offered.editAccess && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={busy}
                        aria-label={t("companyTree.editAccessFor", { name, company: node.name })}
                        onClick={() => actions.onEditAccess(node, p)}
                        data-testid="tree-person-edit-access"
                      >
                        {tUsers("actions.editAccess")}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
