"use client";

import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { categoryDescriptionLeaves, projectCategoryPresentation, type Category } from "@/lib/types";
import type { GroupKey } from "@/lib/category-presentation";

const focusableChoices = '[role="option"], [data-scope-label]';

function Hint({ children, description }: { children: React.ReactNode; description?: string }) {
  const anchor = useRef<HTMLDivElement>(null);
  const pointerInside = useRef(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touching = useRef(false);
  const longPress = useRef(false);
  function clear() {
    if (timer.current !== null) clearTimeout(timer.current);
  }
  function start(touch = false) {
    clear();
    timer.current = setTimeout(() => {
      const box = anchor.current?.getBoundingClientRect();
      if (!box) return;
      setPosition({
        left: Math.max(8, Math.min(box.left, window.innerWidth - 360)),
        top: box.bottom < window.innerHeight - 80 ? box.bottom + 4 : Math.max(8, box.top - 64),
      });
      longPress.current = touch || touching.current;
    }, 500);
  }
  function dismiss() {
    clear();
    setPosition(null);
  }
  useEffect(() => clear, []);
  if (!description) return <>{children}</>;
  function focusChoice(wrapper: HTMLElement) {
    wrapper.querySelector<HTMLElement>(focusableChoices)?.focus({ preventScroll: true });
  }
  return (
    <div ref={anchor}
      onPointerEnter={event => {
        pointerInside.current = true;
        if (event.pointerType === "touch") return;
        focusChoice(event.currentTarget);
        start();
      }}
      onPointerLeave={() => { pointerInside.current = false; dismiss(); }}
      onFocus={() => start()}
      onBlur={() => { if (!pointerInside.current) dismiss(); }}
      onPointerDownCapture={event => {
        touching.current = event.pointerType === "touch";
        longPress.current = false;
        if (touching.current) {
          focusChoice(event.currentTarget);
          start(true);
        }
      }}
      onPointerCancel={dismiss}
      onPointerUpCapture={event => {
        touching.current = false;
        clear();
        if (longPress.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClickCapture={event => {
        if (!longPress.current) return;
        event.preventDefault();
        event.stopPropagation();
        longPress.current = false;
        dismiss();
      }}
    >
      {children}
      {position && createPortal(
        <div role="tooltip" style={position}
          className="pointer-events-none fixed z-[100] max-w-[min(22rem,calc(100vw-1rem))] rounded-md bg-foreground px-3 py-2 text-xs text-background shadow-md">
          {description}
        </div>, document.body,
      )}
    </div>
  );
}

export function CategoryPicker({categories, category, pending, onGroup, onCategory, fuels}: {
  categories: readonly Category[];
  category: Category | null;
  pending: GroupKey | null;
  onGroup: (group: GroupKey) => void;
  onCategory: (category: Category) => void;
  fuels: readonly string[];
}) {
  const labels = useTranslations("dataEntry.presentation");
  const names = useTranslations("categories");
  const t = useTranslations("dataEntry");
  const scopes = projectCategoryPresentation(categories);
  const groups = scopes.flatMap(s => s.nodes).filter(n => n.kind === "group");
  const group = groups.find(g => pending ? g.key === pending : category && g.children.includes(category));
  const leaves = categoryDescriptionLeaves(categories);
  function choose(value: string) {
    const next = groups.find(g => g.key === value);
    if (next) onGroup(next.key);
    else if (leaves.includes(value as Category)) onCategory(value as Category);
  }
  const value = group?.key ?? (pending ? "" : category ?? "");
  return <div data-testid="entry-category-picker" className={group ? "grid gap-2 sm:grid-cols-2" : "w-full"}>
    <Select value={value} onValueChange={choose}>
      <SelectTrigger aria-label={t("category")}><SelectValue placeholder={t("chooseOne")}/></SelectTrigger>
      <SelectContent onKeyDownCapture={event => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(focusableChoices));
        const index = options.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
        event.preventDefault();
        event.stopPropagation();
        options[next]?.focus();
      }}>
        {scopes.map(({scope,nodes}) => <SelectGroup key={scope}>
          <Hint description={labels(`hint.scope${scope}`)}>
            <SelectLabel data-scope-label tabIndex={-1}>{labels("scope", { scope })}</SelectLabel>
          </Hint>
          {nodes.map(node => {
            if (node.kind === "disabled") return <Hint key={node.key} description={labels("hint.processEmissions")}>
              <div tabIndex={0} role="option" aria-disabled="true" aria-selected="false" className="px-2 py-1.5 text-sm text-muted-foreground">{labels(node.key)}</div>
            </Hint>;
            const key = node.kind === "group" ? node.key : node.category;
            const description = node.kind === "group"
              ? labels(`hint.${node.key}`, {types:leaves.filter(c => node.children.includes(c)).map(c => names(c)).join(", ")})
              : labels(`hint.${node.category}` as Parameters<typeof labels>[0]);
            return (
              <Hint key={key} description={description}>
                <SelectItem value={key}>{node.kind === "group" ? labels(node.key) : names(node.category)}</SelectItem>
              </Hint>
            );
          })}
        </SelectGroup>)}
      </SelectContent>
    </Select>
    {group && <div><span className="text-xs text-muted-foreground">{labels("type")}</span>
      <Select value={pending ? "" : category ?? ""} onValueChange={value => { if (group.children.includes(value as Category)) onCategory(value as Category); }}>
        <SelectTrigger aria-label={labels("type")}><SelectValue placeholder={t("chooseOne")}/></SelectTrigger>
        <SelectContent>{group.children.map(c => <Hint key={c} description={c === "Fuel" ? labels("hint.Fuel",{fuels:fuels.join(", ")}) : undefined}>
          <SelectItem value={c}>{names(c)}</SelectItem>
        </Hint>)}</SelectContent>
      </Select>
    </div>}
  </div>;
}
