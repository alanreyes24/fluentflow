import test from 'node:test';
import assert from 'node:assert/strict';
import type { Card } from '@fluentflow/core';
import { MemoryStore } from '../src/store/memory.ts';
import { missingClips, preparePass, type SpeechPreparerDeps } from '../src/speech-prepare.ts';

const card = (id: string, overrides: Partial<Card> = {}): Card => ({
  id,
  deckId: 'deck-1',
  userId: 'u',
  front: id,
  back: '',
  language: 'bs',
  examples: [],
  grammarNotes: [],
  relatedWords: [],
  interval: 1,
  easeFactor: 2.5,
  repetitions: 1,
  phase: 'review',
  lapses: 0,
  learningStep: 0,
  nextReview: '2026-12-20T00:00:00.000Z',
  status: 'learning',
  lastModified: '2026-12-01T00:00:00.000Z',
  syncStatus: 'synced',
  ...overrides,
});

const seed = (store: MemoryStore, userId: string, cards: Card[]) =>
  store.seed(userId, { decks: [], cards: cards.map((c) => ({ ...c, userId })), reviewEvents: [] });

function deps(store: MemoryStore, make: (text: string) => Promise<void> = async () => undefined): SpeechPreparerDeps & { made: string[] } {
  const made: string[] = [];
  return {
    made,
    store,
    languages: ['bs'],
    address: async () => 'https://gpu.example',
    clipKey: (text, language) => `clip:${language}:${text}`,
    recordingKey: (userId, text, language) => `rec:${userId}:${language}:${text}`,
    make: async (text, language) => {
      await make(text);
      made.push(text);
      await store.putSpeechClip(`clip:${language}:${text}`, new Uint8Array([1]));
    },
  };
}

test('only missing Bosnian fronts are made, soonest due first, once per text', async () => {
  const store = new MemoryStore();
  await seed(store, 'tia', [
    card('Kasnije.', { nextReview: '2026-12-30T00:00:00.000Z' }),
    card('Odmah.', { nextReview: '2026-12-18T00:00:00.000Z' }),
    card('Suspendovana.', { suspended: true, nextReview: '2026-12-01T00:00:00.000Z' }),
    card('Obrisana.', { deleted: true }),
    card('ahora', { language: 'es' }),
    card('Već ima.'),
  ]);
  // The same deck in a second account: each text is still made once.
  await seed(store, 'alan', [card('Odmah.', { id: 'x1' }), card('Kasnije.', { id: 'x2' })]);
  await store.putSpeechClip('clip:bs:Već ima.', new Uint8Array([1]));

  const d = deps(store);
  assert.deepEqual(
    (await missingClips(d)).map((item) => item.text),
    ['Odmah.', 'Kasnije.', 'Suspendovana.'],
  );
  const pass = await preparePass(d, 1);
  assert.deepEqual(pass, { missing: 3, made: 3, failed: 0 });
  assert.deepEqual(d.made, ['Odmah.', 'Kasnije.', 'Suspendovana.']);
  assert.deepEqual(await missingClips(d), []);
});

test('a text every owner has a deck recording of is skipped', async () => {
  const store = new MemoryStore();
  await seed(store, 'tia', [card('Snimljena.'), card('Pola.')]);
  await seed(store, 'alan', [card('Snimljena.'), card('Pola.')]);
  await store.putSpeechClip('rec:tia:bs:Snimljena.', new Uint8Array([1]));
  await store.putSpeechClip('rec:alan:bs:Snimljena.', new Uint8Array([1]));
  // Only one of the two accounts has a recording of this one, so it is made.
  await store.putSpeechClip('rec:tia:bs:Pola.', new Uint8Array([1]));
  assert.deepEqual((await missingClips(deps(store))).map((item) => item.text), ['Pola.']);
});

test('a pass stops when OmniVoice is paused, and keeps going past one rejected clip', async () => {
  const store = new MemoryStore();
  await seed(store, 'tia', ['Jedan.', 'Dva.', 'Tri.', 'Četiri.'].map((front, i) =>
    card(front, { nextReview: `2026-12-1${i}T00:00:00.000Z` })));
  const d = deps(store, async (text) => {
    if (text === 'Dva.') throw Object.assign(new Error('OmniVoice made a silent clip 3 times.'), { status: 422 });
    if (text === 'Četiri.') throw Object.assign(new Error('OmniVoice is paused: quiet hours.'), { status: 503 });
  });
  const pass = await preparePass(d, 1);
  assert.equal(pass.made, 2);
  assert.equal(pass.failed, 1);
  assert.match(pass.stopped ?? '', /paused/);
});

test('nothing is attempted while OmniVoice is not connected', async () => {
  const store = new MemoryStore();
  await seed(store, 'tia', [card('Jedan.')]);
  const d = { ...deps(store), address: async () => null };
  const pass = await preparePass(d);
  assert.equal(pass.made, 0);
  assert.match(pass.stopped ?? '', /not connected/);
});

test('with shared recordings, one account\'s recording is enough to skip a text', async () => {
  const store = new MemoryStore();
  await seed(store, 'tia', [card('Snimljena.'), card('Nesnimljena.')]);
  await seed(store, 'alan', [card('Snimljena.'), card('Nesnimljena.')]);
  await store.putSpeechClip('rec:alan:bs:Snimljena.', new Uint8Array([1]));
  const d = { ...deps(store), sharedRecordings: true };
  assert.deepEqual((await missingClips(d)).map((item) => item.text), ['Nesnimljena.']);
});
