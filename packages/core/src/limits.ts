/**
 * How long a card's content may be.
 *
 * The sync server refuses a card beyond these, and the card form checks the
 * same numbers, so nobody can write a card that then cannot be uploaded.
 */
export const CARD_LIMITS = {
  /** Characters in the front, and in the back. */
  text: 4000,
  examples: { items: 10, length: 500 },
  grammarNotes: { items: 20, length: 300 },
  relatedWords: { items: 20, length: 120 },
  tags: { items: 20, length: 80 },
} as const;

export interface CardContentProblem {
  field: 'front' | 'back' | 'grammarNotes' | 'relatedWords' | 'tags';
  /** The text is too long, one entry of a list is, or the list has too many. */
  kind: 'text' | 'entry' | 'count';
  max: number;
}

/** The first thing about a card's content the server would refuse, or null. */
export function cardContentProblem(content: {
  front: string;
  back: string;
  grammarNotes: readonly string[];
  relatedWords: readonly string[];
  tags: readonly string[];
}): CardContentProblem | null {
  for (const field of ['front', 'back'] as const) {
    if (content[field].trim().length > CARD_LIMITS.text) return { field, kind: 'text', max: CARD_LIMITS.text };
  }
  for (const field of ['grammarNotes', 'relatedWords', 'tags'] as const) {
    const { items, length } = CARD_LIMITS[field];
    if (content[field].some((entry) => entry.trim().length > length)) return { field, kind: 'entry', max: length };
    if (content[field].length > items) return { field, kind: 'count', max: items };
  }
  return null;
}
