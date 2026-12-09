import type { ChartCompany } from "@/lib/company-tree-view";

export const CARD_WIDTH = 200;
export const CARD_HEIGHT = 106;
const GAP = 24;
const LEVEL = 156;

export function chartLayout(roots: ChartCompany[], folded: ReadonlySet<string>) {
  const positions = new Map<string, { company: ChartCompany; x: number; y: number }>();
  let cursor = 0;
  let height = 0;
  function place(company: ChartCompany, depth: number): number {
    const children = folded.has(company.node.id) ? [] : company.children;
    const centers = children.map(child => place(child, depth + 1));
    const center = centers.length ? (centers[0] + centers[centers.length - 1]) / 2 : cursor + CARD_WIDTH / 2;
    if (!centers.length) cursor += CARD_WIDTH + GAP;
    positions.set(company.node.id, { company, x: center - CARD_WIDTH / 2, y: depth * LEVEL });
    height = Math.max(height, depth * LEVEL + CARD_HEIGHT);
    return center;
  }
  roots.forEach(root => place(root, 0));
  return { positions, width: Math.max(CARD_WIDTH, cursor - GAP), height };
}
