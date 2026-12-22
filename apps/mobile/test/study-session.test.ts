import { createCard, reviewCard, type Card } from '@fluentflow/core';
import { continueQueue } from '../src/state/study-session';

/** The order of a session after each answer. */

const NOW = new Date(2026, 5, 10, 12);
const MINUTE = 60_000;

function make(id: string, changes: Partial<Card> = {}): Card {
  return {
    ...createCard({ userId: 'u1', deckId: 'd1', front: id, back: id, language: 'es', id, now: NOW }),
    ...changes,
  };
}
const step = (id: string, minutes: number) =>
  make(id, { phase: 'learning', nextReview: new Date(NOW.getTime() + minutes * MINUTE).toISOString() });
const ids = (cards: Card[]) => cards.map((card) => card.id);

describe('continueQueue', () => {
  it('shows a card rated again as soon as its minute is up, not at the end of the session', () => {
    const again = reviewCard(make('again'), 'again', { now: NOW });
    const rest = continueQueue([make('a'), make('b'), make('c')], again, NOW);
    expect(ids(rest)).toEqual(['a', 'b', 'c', 'again']);

    const later = new Date(NOW.getTime() + MINUTE);
    const answered = reviewCard(rest[0]!, 'easy', { now: later });
    expect(ids(continueQueue(rest.slice(1), answered, later))).toEqual(['again', 'b', 'c']);
  });

  it('leaves out an answered card that is done for the day', () => {
    const done = reviewCard(make('done'), 'easy', { now: NOW });
    expect(ids(continueQueue([make('a')], done, NOW))).toEqual(['a']);
  });

  it('keeps running steps for the end, soonest first, without repeating the card just answered', () => {
    expect(ids(continueQueue([step('ten', 10), make('a')], step('six', 6), NOW))).toEqual(['a', 'six', 'ten']);
    expect(ids(continueQueue([step('five', 5)], step('again', 1), NOW))).toEqual(['five', 'again']);
    expect(ids(continueQueue([], step('again', 1), NOW))).toEqual(['again']);
  });
});
