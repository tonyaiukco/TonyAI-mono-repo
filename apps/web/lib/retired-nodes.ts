/**
 * Retired companies and locations (phase3-round2 PR2, spec
 * `organisation-hierarchy` "Retire with history"): future entry omits the
 * node, while history and reports keep it. `GET /subsidiaries` still answers
 * a retired company and `GET /locations` omits a retired location unless
 * history asks for it, so every picker for NEW entry drops them here as well,
 * and a history or report filter labels them inactive. Tested in
 * `retired-nodes.spec.ts`.
 */

/** A company or location as these helpers read it (`retiredAt` absent: an older answer, read as active). */
export interface RetirableNode {
  id: string;
  retiredAt?: string | null;
}

/** Whether a masterkey retired the node from future selection and entry. */
export function isRetired(node: Pick<RetirableNode, "retiredAt">): boolean {
  return typeof node.retiredAt === "string";
}

/**
 * The nodes a picker for NEW entry offers: the active ones. `keep` names the
 * node an opened record already stands on (an edit, never a copy or a new
 * record), which stays listed so its picker is not left blank.
 */
export function entryNodes<N extends RetirableNode>(nodes: readonly N[], keep: string | null = null): N[] {
  return nodes.filter((n) => !isRetired(n) || (keep !== null && n.id === keep));
}

/** The catalogue key a history or report filter appends to a retired node's name. */
export const INACTIVE_LABEL_KEY = "inactive" as const;

/**
 * A node's name in a history or report filter: retired ones keep their place
 * and carry the "(inactive)" suffix, already in the reader's language.
 */
export function historyNodeLabel(name: string, node: Pick<RetirableNode, "retiredAt">, inactive: string): string {
  return isRetired(node) ? `${name} ${inactive}` : name;
}
