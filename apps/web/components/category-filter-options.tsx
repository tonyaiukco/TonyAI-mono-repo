"use client";

import { useTranslations } from "use-intl";
import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";
import { projectCategoryPresentation, type Category } from "@/lib/types";

/** History and report filters still select one canonical record category. */
export function CategoryFilterOptions({ categories }: { categories: readonly Category[] }) {
  const labels = useTranslations("dataEntry.presentation");
  const names = useTranslations("categories");
  return projectCategoryPresentation(categories).map(({ scope, nodes }) => {
    if (nodes.every(node => node.kind === "disabled")) return null;
    return <SelectGroup key={scope}>
      <SelectLabel>{labels("scope", {scope})}</SelectLabel>
      {nodes.map(node => {
        if (node.kind === "disabled") return null;
        if (node.kind === "leaf") return <SelectItem key={node.category} value={node.category}>{names(node.category)}</SelectItem>;
        return <SelectGroup key={node.key}>
          <SelectLabel>{labels(node.key)}</SelectLabel>
          {node.children.map(c => <SelectItem key={c} value={c}>{names(c)}</SelectItem>)}
        </SelectGroup>;
      })}
    </SelectGroup>;
  });
}
