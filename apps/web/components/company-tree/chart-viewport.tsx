"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Maximize, Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cardSector, chartLabelKey, chartLegend, chartPalette, companyChart, nodeStatus, type ChartCompany } from "@/lib/company-tree-view";
import { CARD_HEIGHT, CARD_WIDTH, chartLayout } from "./chart-layout";

interface Props {
  chart: ReturnType<typeof companyChart>;
  selected: string | null;
  onSelect: (id: string, highlight?: string) => void;
}

export function ChartViewport({ chart, selected, onSelect }: Props) {
  const t = useTranslations("subsidiaries");
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [camera, setCamera] = useState({ x: 0, y: 0, scale: 1 });
  const layout = useMemo(() => chartLayout(chart.roots, folded), [chart, folded]);
  const visible = useMemo(() => [...layout.positions.values()].sort((a, b) => a.y - b.y || a.x - b.x), [layout]);
  const legend = useMemo(() => chartLegend(visible.map(p => p.company)), [visible]);

  const fit = useCallback(() => {
    const box = viewport.current;
    if (!box || !box.clientWidth || !layout.height) return;
    const scale = Math.min(1, (box.clientWidth - 24) / layout.width, (box.clientHeight - 24) / layout.height);
    setCamera({ scale, x: (box.clientWidth - layout.width * scale) / 2, y: (box.clientHeight - layout.height * scale) / 2 });
  }, [layout]);

  useLayoutEffect(() => {
    fit();
    const box = viewport.current;
    let width = box?.clientWidth;
    let height = box?.clientHeight;
    const observer = new ResizeObserver(() => {
      if (box?.clientWidth === width && box?.clientHeight === height) return;
      width = box?.clientWidth;
      height = box?.clientHeight;
      fit();
    });
    if (viewport.current) observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [fit]);

  const zoom = useCallback((factor: number, x: number, y: number) => setCamera(old => {
    const scale = Math.max(0.005, Math.min(4, old.scale * factor));
    return { scale, x: x - (x - old.x) * scale / old.scale, y: y - (y - old.y) * scale / old.scale };
  }), []);
  useEffect(() => {
    const box = viewport.current;
    if (!box) return;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      const rect = box!.getBoundingClientRect();
      zoom(event.deltaY < 0 ? 1.16 : 1 / 1.16, event.clientX - rect.left, event.clientY - rect.top);
    }
    box.addEventListener("wheel", wheel, { passive: false });
    return () => box.removeEventListener("wheel", wheel);
  }, [zoom]);

  const needle = chartLabelKey(query);
  const matches = useMemo(() => needle ? [...chart.companies.values()].flatMap(owner =>
    [owner.node, ...owner.locations].filter(node => chartLabelKey(node.name).includes(needle)).map(node => ({ node, owner }))
  ) : [], [chart, needle]);
  const [centerId, setCenterId] = useState<string | null>(null);
  useLayoutEffect(() => {
    const box = viewport.current;
    const point = centerId && layout.positions.get(centerId);
    if (!box || !point) return;
    setCamera({ scale: 1, x: box.clientWidth / 2 - point.x - CARD_WIDTH / 2, y: box.clientHeight / 2 - point.y - CARD_HEIGHT / 2 });
    setCenterId(null);
  }, [centerId, layout]);
  function reveal(owner: ChartCompany, location?: string) {
    const next = new Set(folded);
    for (let parent = owner.parent; parent; parent = parent.parent) next.delete(parent.node.id);
    setFolded(next);
    setCenterId(owner.node.id);
    setQuery("");
    onSelect(owner.node.id, location);
  }
  function toggle(id: string) {
    const next = new Set(folded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFolded(next);
  }
  return <div className="space-y-3">
    <Input type="search" aria-label={t("chart.search")} placeholder={t("chart.search")} value={query} onChange={e => setQuery(e.target.value)} />
    {needle && <ul className="max-h-48 overflow-y-auto rounded border p-2">
      {matches.map(({ node, owner }) => <li key={node.id}><button type="button" className="w-full px-2 py-1 text-left hover:bg-muted" onClick={() => reveal(owner, node.kind === "location" ? node.id : undefined)}>
        {node.name} <small>{node.kind === "location" ? owner.node.name : owner.parent?.node.name ?? owner.ancestors.join(" / ")}</small>
      </button></li>)}
      {!matches.length && <li role="status">{t("chart.noResults")}</li>}
    </ul>}
    <div className="flex gap-2">
      <Button variant="outline" size="sm" onClick={fit}><Maximize />{t("chart.fit")}</Button>
      {([["zoomIn", Plus, 1.25], ["zoomOut", Minus, 0.8]] as const).map(([label, Icon, factor]) =>
        <Button key={label} variant="outline" size="sm" aria-label={t(`chart.${label}`)} onClick={() => zoom(factor, viewport.current!.clientWidth / 2, viewport.current!.clientHeight / 2)}><Icon /></Button>)}
    </div>
    {chart.roots.filter(root => root.ancestors.length).map(root => <p key={root.node.id} className="text-xs text-muted-foreground">{[...root.ancestors, root.node.name].join(" / ")}</p>)}
    <div ref={viewport} data-testid="chart-viewport" className="relative h-[52vh] min-h-72 touch-none overflow-clip rounded-lg border bg-muted/30"
      onFocusCapture={event => {
        const card = event.target.closest("[data-card]");
        if (!card || !event.target.matches(":focus-visible")) return;
        const box = event.currentTarget.getBoundingClientRect();
        const rect = card.getBoundingClientRect();
        if (rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom) return;
        setCamera(old => ({
          ...old,
          x: old.x + (box.left + box.right - rect.left - rect.right) / 2,
          y: old.y + (box.top + box.bottom - rect.top - rect.bottom) / 2,
        }));
      }}
      onPointerDown={event => {
        if (event.button !== 0 || (event.target as Element).closest("[data-card]")) return;
        drag.current = { x: event.clientX, y: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!drag.current) return;
        const dx = event.clientX - drag.current.x, dy = event.clientY - drag.current.y;
        drag.current = { x: event.clientX, y: event.clientY };
        setCamera(old => ({ ...old, x: old.x + dx, y: old.y + dy }));
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <div className="absolute origin-top-left" style={{ width: layout.width, height: layout.height, transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.scale})` }}>
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0" width={layout.width} height={layout.height}>
          {visible.map(({ company, x, y }) => {
            const parent = company.parent && layout.positions.get(company.parent.node.id);
            if (!parent) return null;
            const bottom = parent.y + CARD_HEIGHT;
            return <path key={company.node.id} d={`M ${parent.x + CARD_WIDTH / 2} ${bottom} V ${(bottom + y) / 2} H ${x + CARD_WIDTH / 2} V ${y}`} fill="none" stroke="currentColor" className="text-muted-foreground/60" strokeWidth={2}/>;
          })}
        </svg>
        {visible.map(({ company, x, y }) => {
          const { node } = company;
          const sector = cardSector(node);
          return <div data-card key={node.id} className={`absolute flex flex-col rounded-lg border bg-card shadow-sm ${selected === node.id ? "ring-2 ring-primary" : ""}`}
            style={{ left: x, top: y, width: CARD_WIDTH, height: CARD_HEIGHT, backgroundColor: sector && chartPalette[sector.paletteSlot] || undefined, color: sector ? "#172525" : undefined }}>
            <button type="button" aria-description={company.parent ? t("companyTree.under", { parent: company.parent.node.name }) : undefined} id={`chart-card-${node.id}`} data-testid={`tree-node-${node.id}`} className="flex min-h-0 flex-1 flex-col justify-center px-3 text-left" onClick={() => onSelect(node.id)}>
              <span className="line-clamp-2 text-sm font-semibold leading-tight" title={node.name}>{node.name}</span>
              <small className="truncate">{sector?.label ?? (node.nodeType && t(`tree.types.${node.nodeType}`))}</small>
              <small>{t("chart.locations", { count: company.locations.length })}</small>
              {!node.active && <small data-testid={`tree-node-${nodeStatus(node)}`}>{t(`companyTree.${nodeStatus(node)}`)}</small>}
            </button>
            {!!company.descendants && <button type="button" className="border-t text-xs" aria-expanded={!folded.has(node.id)} aria-label={t(folded.has(node.id) ? "companyTree.expand" : "companyTree.collapse", { name: node.name })} onClick={() => toggle(node.id)}>
              {folded.has(node.id) ? t("chart.hidden", { count: company.descendants }) : "−"}
            </button>}
          </div>;
        })}
      </div>
    </div>
    <ul data-testid="chart-legend" className="flex flex-wrap gap-3">{legend.map(s => <li key={s.label} className="flex items-center gap-1 text-xs"><span className="size-3 rounded-sm border" style={{ backgroundColor: chartPalette[s.paletteSlot] }} />{s.label}</li>)}</ul>
  </div>;
}
