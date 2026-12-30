import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCard,
  createDeck,
  parseBackup,
  planRestore,
  rehomeBackup,
  reviewCard,
  serializeBackup,
  softDelete,
} from '../dist/index.js';

const day = (n) => new Date(Date.UTC(2026, 0, n, 12));

const deck = createDeck({ id: 'd1', userId: 'u1', name: 'Spanish', language: 'es', now: day(1) });
const card = createCard({ id: 'c1', userId: 'u1', deckId: 'd1', front: 'hablar', back: 'to speak', language: 'es', now: day(1) });
const answer = {
  eventId: 'e1', cardId: 'c1', userId: 'u1', rating: 'good', interval: 1, easeFactor: 2.5,
  reviewedAt: day(2).toISOString(), syncStatus: 'synced',
};
const records = (overrides = {}) => ({ decks: [deck], cards: [card], reviewEvents: [answer], ...overrides });
const backup = (overrides) => parseBackup(serializeBackup('u1', records(overrides), day(3)));
const stamped = (record, at) => ({
  ...record, lastModified: at.toISOString(), contentModified: at.toISOString(), scheduleModified: at.toISOString(),
});
const code = (expected) => (error) => error.name === 'BackupError' && error.code === expected;

test('a backup leaves out what was deleted when it was made', () => {
  const saved = backup({
    decks: [deck, softDelete({ ...deck, id: 'd2' })],
    cards: [card, softDelete({ ...card, id: 'c2' }), { ...card, id: 'c3', deckId: 'd2' }],
  });
  assert.deepEqual(saved.decks.map((d) => [d.id, d.cardCount]), [['d1', 1]]);
  assert.deepEqual(saved.cards.map((c) => c.id), ['c1']);
  assert.deepEqual(saved.invalid, []);
});

test('a file that is not a whole backup is refused', () => {
  const whole = serializeBackup('u1', records());
  assert.throws(() => parseBackup(whole.slice(0, -20)), code('unreadable'));
  assert.throws(() => parseBackup('null'), code('unreadable'));
  assert.throws(() => parseBackup('{"decks":[]}'), code('unreadable'));
  assert.throws(() => parseBackup(JSON.stringify({ ...JSON.parse(whole), cards: undefined })), code('unreadable'));
  assert.throws(() => parseBackup(JSON.stringify({ ...JSON.parse(whole), version: 2 })), code('newer-version'));
});

test('records that would corrupt the scheduler are skipped and reported', () => {
  const saved = backup({ cards: [card, { ...card, id: 'c2', interval: 'soon' }, { ...card, id: 'c3', deckId: 'gone' }] });
  assert.deepEqual(saved.cards.map((c) => c.id), ['c1']);
  // c3 was left out when saving, since its deck does not exist.
  assert.deepEqual(saved.invalid.map((r) => r.id), ['c2']);
});

test('restoring what is already here changes nothing', () => {
  const plan = planRestore(backup(), records(), 'u1', day(4));
  assert.deepEqual([plan.decks, plan.cards, plan.reviewEvents], [[], [], []]);
});

test('a restored record is newer than its deletion, even when the clock is behind', () => {
  const gone = records({ decks: [softDelete(deck, day(9))], cards: [softDelete(card, day(9))] });
  const plan = planRestore(backup(), gone, 'u1', day(4));
  assert.deepEqual(plan.summary, { decksRestored: 1, cardsRestored: 1, updated: 0, reviewsRestored: 0 });
  for (const record of [...plan.decks, ...plan.cards]) {
    assert.ok(Date.parse(record.lastModified) > day(9).getTime());
    assert.equal(record.deleted, undefined);
    assert.equal(record.syncStatus, 'pending');
  }
});

test('a deleted card comes back with the reviews and edits made after the backup', () => {
  const later = stamped({ ...reviewCard(card, 'easy', { now: day(5) }), back: 'to talk' }, day(5));
  const plan = planRestore(backup(), records({ cards: [softDelete(later, day(6))] }), 'u1', day(7));
  assert.equal(plan.cards[0].back, 'to talk');
  assert.equal(plan.cards[0].repetitions, 1);
  assert.equal(plan.cards[0].nextReview, later.nextReview);
});

test('a deleted card without separate times keeps its latest schedule and the saved text', () => {
  const reviewed = { ...reviewCard(card, 'easy', { now: day(5) }), back: 'unknown age' };
  delete reviewed.contentModified;
  delete reviewed.scheduleModified;
  const plan = planRestore(backup(), records({ cards: [softDelete(reviewed, day(6))] }), 'u1', day(7));
  assert.equal(plan.cards[0].back, 'to speak');
  assert.equal(plan.cards[0].nextReview, reviewed.nextReview);
  assert.equal(plan.cards[0].lastReviewedAt, reviewed.lastReviewedAt);
});

test('a card moved to a deck that is gone returns to its deck in the backup', () => {
  const moved = stamped({ ...card, deckId: 'd2' }, day(5));
  const current = records({
    decks: [deck, softDelete({ ...deck, id: 'd2' }, day(6))],
    cards: [softDelete(moved, day(6))],
  });
  assert.equal(planRestore(backup(), current, 'u1', day(7)).cards[0].deckId, 'd1');
});

test('an answer undone in the backup is undone here, and never the other way round', () => {
  const undone = { ...answer, undone: true };
  assert.equal(planRestore(backup({ reviewEvents: [undone] }), records(), 'u1').reviewEvents.length, 1);
  assert.equal(planRestore(backup(), records({ reviewEvents: [undone] }), 'u1').reviewEvents.length, 0);
});

test('a backup moved to another account keeps its links, under the same ids each time', () => {
  const moved = rehomeBackup(backup(), 'u2');
  assert.notEqual(moved.decks[0].id, 'd1');
  assert.equal(moved.cards[0].deckId, moved.decks[0].id);
  assert.equal(moved.reviewEvents[0].cardId, moved.cards[0].id);
  assert.deepEqual(rehomeBackup(backup(), 'u2'), moved);
});
