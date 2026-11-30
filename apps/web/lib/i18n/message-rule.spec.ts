import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';

/**
 * The message rule (Phase 3, Bug Report v5 item 17; design D11; the
 * `user-messages` capability): a message a user reads says, in the product's
 * own words, what happened and what to do — never an internal term or an HTTP
 * status. Every value of the web's TR and EN catalogues is user-facing copy;
 * this fails on the whole words "mismatch" and "node", on "düğüm" in any
 * inflection, and on a bare HTTP status such as "422".
 */
const BANNED: readonly [string, RegExp][] = [
  ['mismatch', /\bmismatch(?:es|ed)?\b/i],
  ['node', /\bnodes?\b/i],
  ['düğüm', /düğüm/i],
  // The statuses an API answers, as a token: never a figure such as 100 %, a
  // phone number or 1.500 (a following full stop ends a sentence; a digit after
  // a separator makes it a number).
  ['an HTTP status', /(?<![\d.,:/-])\b(?:400|401|403|404|405|409|410|413|415|422|429|500|502|503|504)\b(?![\d%]|[.,]\d)/],
];

/** Every message of a catalogue, by its dotted key. */
function entries(tree: unknown, prefix = ''): [string, string][] {
  if (typeof tree === 'string') return [[prefix, tree]];
  if (tree === null || typeof tree !== 'object') return [];
  return Object.entries(tree as Record<string, unknown>).flatMap(([k, v]) => entries(v, prefix ? `${prefix}.${k}` : k));
}

/** The words a value carries as copy: its ICU arguments ({name}) are not text. */
const copyOf = (message: string) => message.replace(/\{[^{}]*\}/g, ' ');

export function ruleBreaks(catalogue: unknown): string[] {
  return entries(catalogue).flatMap(([key, message]) =>
    BANNED.filter(([, pattern]) => pattern.test(copyOf(message))).map(([word]) => `${key}: ${word}`),
  );
}

describe('the message rule (Phase 3; design D11)', () => {
  it.each(['en', 'tr'] as const)('no %s message carries "mismatch", "node", "düğüm" or a bare HTTP status', (locale) => {
    expect(ruleBreaks(MESSAGES[locale])).toEqual([]);
  });

  it('fails when one of the words is put back', () => {
    expect(ruleBreaks({ errors: { codes: { tree_cycle: 'A company cannot be moved under a node beneath it.' } } })).toEqual(['errors.codes.tree_cycle: node']);
    expect(ruleBreaks({ a: { b: 'Bu üst düğümün altına yerleştirilemez.' } })).toEqual(['a.b: düğüm']);
    expect(ruleBreaks({ a: 'The cells and sources mismatch.' })).toEqual(['a: mismatch']);
    expect(ruleBreaks({ a: 'Request failed with 422.' })).toEqual(['a: an HTTP status']);
  });

  it('reads whole words only, and no argument or figure as a status', () => {
    expect(ruleBreaks({ a: 'Nodes are fine as nodeType? no', b: 'Enter 1,500 kWh or 1.500 or 2026', c: 'at most {max} entries', d: '250 kWh', e: '0–100 %' })).toEqual(['a: node']);
  });
});
