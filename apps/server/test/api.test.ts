import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { MemoryStore } from '../src/store/memory.ts';
// The Anki fixture builder lives with the core tests; reusing it keeps the
// server exercising the exact archives the importer is tested against.
import { buildApkg, spanishNotes } from '../../../packages/core/test/helpers/anki-fixture.js';

let server: Server;
let baseUrl: string;
const store = new MemoryStore();

before(async () => {
  const config = loadConfig({ FLUENTFLOW_MODE: 'local', PORT: '0' } as NodeJS.ProcessEnv);
  const app = createApp({ config, store });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await store.close();
});

function call(path: string, init: RequestInit & { user?: string } = {}) {
  const { user = 'alice', headers, ...rest } = init;
  return fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: {
      ...(user ? { authorization: `Bearer local:${user}` } : {}),
      ...(headers ?? {}),
    },
  });
}

function json(path: string, body: unknown, init: RequestInit & { user?: string } = {}) {
  return call(path, {
    ...init,
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    body: JSON.stringify(body),
  });
}

const deck = (overrides: Record<string, unknown> = {}) => ({
  id: 'deck-1',
  userId: 'alice',
  name: 'Spanish Verbs',
  language: 'es',
  cardCount: 1,
  createdAt: '2024-09-01T00:00:00.000Z',
  lastModified: '2024-09-03T10:00:00.000Z',
  syncStatus: 'pending',
  ...overrides,
});

const card = (overrides: Record<string, unknown> = {}) => ({
  id: 'card-1',
  deckId: 'deck-1',
  userId: 'alice',
  front: 'hablar',
  back: 'to speak',
  language: 'es',
  examples: ['Ella habla español.'],
  interval: 1,
  easeFactor: 2.5,
  repetitions: 1,
  nextReview: '2024-09-04T10:00:00.000Z',
  status: 'learning',
  lastModified: '2024-09-03T10:00:00.000Z',
  syncStatus: 'pending',
  ...overrides,
});

const review = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'event-1',
  cardId: 'card-1',
  userId: 'alice',
  rating: 'good',
  interval: 1,
  easeFactor: 2.5,
  reviewedAt: '2024-09-03T10:00:00.000Z',
  syncStatus: 'pending',
  ...overrides,
});

test('health does not require a token', async () => {
  const response = await call('/health', { user: '' });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.mode, 'local');
  assert.equal(body.database, 'ok');
});

test('local API permits the development UI origins', async () => {
  for (const origin of ['http://localhost:8081', 'http://127.0.0.1:8081', 'app://fluentflow']) {
    const response = await call('/api/ai/status', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
  }
});

test('local API does not grant browser access to an unrelated website', async () => {
  const response = await call('/api/ai/chat', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://untrusted.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('the sync endpoints reject an unauthenticated caller', async () => {
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  const cases: [string, RequestInit][] = [
    ['/api/sync/state', { method: 'GET' }],
    ['/api/sync/pull', { method: 'GET' }],
    ['/api/sync/push', post],
    ['/api/sync/seed', post],
    ['/api/import/apkg', { method: 'POST', body: Buffer.from('x') }],
  ];

  for (const [path, init] of cases) {
    const response = await call(path, { ...init, user: '' });
    assert.equal(response.status, 401, `${init.method} ${path}`);
  }
});

test('a malformed authorization header is rejected', async () => {
  for (const header of ['', 'Bearer', 'Bearer   ', 'Basic abc', 'local:alice']) {
    const response = await call('/api/sync/state', { user: '', headers: { authorization: header } });
    assert.equal(response.status, 401, JSON.stringify(header));
  }
});

// --- sync -------------------------------------------------------------------

async function seed(user: string, body: Record<string, unknown> = {}): Promise<string> {
  const response = await json('/api/sync/seed', body, { user });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).epoch;
}

async function pull(user: string, epoch: string, since?: string) {
  const query = new URLSearchParams({ epoch, ...(since ? { since } : {}) });
  return call(`/api/sync/pull?${query}`, { user });
}

test('a collection starts unseeded, and the seed becomes what every pull returns', async () => {
  const state = await (await call('/api/sync/state', { user: 'sam' })).json();
  assert.equal(state.epoch, null);

  const epoch = await seed('sam', {
    decks: [deck()],
    cards: [card()],
    reviewEvents: [review()],
  });
  assert.equal((await (await call('/api/sync/state', { user: 'sam' })).json()).epoch, epoch);

  const pulled = await (await pull('sam', epoch)).json();
  assert.equal(pulled.decks.length, 1);
  assert.equal(pulled.cards[0].front, 'hablar');
  assert.equal(pulled.reviewEvents[0].eventId, 'event-1');
  // The client-only queue flag is never persisted as "pending".
  assert.equal(pulled.cards[0].syncStatus, 'synced');
});

test('a second seed is refused unless it names the epoch it replaces', async () => {
  const first = await seed('tess', { cards: [card({ id: 'first' })] });

  const refused = await json('/api/sync/seed', { cards: [card({ id: 'second' })] }, { user: 'tess' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).epoch, first);

  const second = await seed('tess', { cards: [card({ id: 'second' })], replaceEpoch: first });
  assert.notEqual(second, first);
  const pulled = await (await pull('tess', second)).json();
  assert.deepEqual(pulled.cards.map((c: { id: string }) => c.id), ['second'], 'a seed replaces everything');
});

test('push and pull from a device on an old epoch answer 409 with the current one', async () => {
  const first = await seed('uma');
  const second = await seed('uma', { replaceEpoch: first });

  const pushed = await json('/api/sync/push', { epoch: first, cards: [card()] }, { user: 'uma' });
  assert.equal(pushed.status, 409);
  assert.equal((await pushed.json()).epoch, second);

  const pulled = await pull('uma', first);
  assert.equal(pulled.status, 409);
  assert.equal((await pulled.json()).error, 'epoch_mismatch');
});

test('pushing before anything was seeded answers 409 with no epoch', async () => {
  const response = await json('/api/sync/push', { epoch: 'whatever', cards: [card()] }, { user: 'vic' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).epoch, null);
});

test('a pushed change comes back on an incremental pull, and nothing else does', async () => {
  const epoch = await seed('wes', { cards: [card({ id: 'seeded' })] });
  const { cursor } = await (await pull('wes', epoch)).json();

  const pushed = await json('/api/sync/push', {
    epoch,
    cards: [card({ id: 'reviewed', lastModified: '2024-09-05T00:00:00.000Z' })],
    reviewEvents: [review({ eventId: 'event-wes', cardId: 'reviewed' })],
  }, { user: 'wes' });
  assert.equal(pushed.status, 200);

  const changes = await (await pull('wes', epoch, cursor)).json();
  assert.deepEqual(changes.cards.map((c: { id: string }) => c.id), ['reviewed']);
  assert.deepEqual(changes.reviewEvents.map((e: { eventId: string }) => e.eventId), ['event-wes']);
});

test('FSRS memory state and deck scheduling survive a push and pull', async () => {
  const epoch = await seed('fern', {
    decks: [deck({ id: 'fsrs-deck', scheduler: 'sm2', desiredRetention: 0.85 })],
  });
  const { cursor } = await (await pull('fern', epoch)).json();

  const pushed = await json('/api/sync/push', {
    epoch,
    cards: [card({
      id: 'remembered',
      deckId: 'fsrs-deck',
      phase: 'review',
      stability: 12.5,
      difficulty: 4.2,
      lastReviewedAt: '2024-09-03T10:00:00.000Z',
      lastModified: '2024-09-05T00:00:00.000Z',
    })],
  }, { user: 'fern' });
  assert.equal(pushed.status, 200);

  const changes = await (await pull('fern', epoch, cursor)).json();
  assert.equal(changes.cards[0].stability, 12.5);
  assert.equal(changes.cards[0].difficulty, 4.2);
  assert.equal(changes.cards[0].lastReviewedAt, '2024-09-03T10:00:00.000Z');
  const everything = await (await pull('fern', epoch)).json();
  assert.equal(everything.decks[0].scheduler, 'sm2');
  assert.equal(everything.decks[0].desiredRetention, 0.85);
});

test('out-of-range FSRS values are refused', async () => {
  const epoch = await seed('gale');
  for (const bad of [
    { cards: [card({ id: 'bad-d', difficulty: 11 })] },
    { cards: [card({ id: 'bad-s', stability: -1 })] },
    { decks: [deck({ id: 'bad-r', desiredRetention: 0.5 })] },
    { decks: [deck({ id: 'bad-a', scheduler: 'leitner' })] },
  ]) {
    const response = await json('/api/sync/push', { epoch, ...bad }, { user: 'gale' });
    assert.equal(response.status, 400, JSON.stringify(bad));
  }
});

test('a stale push is refused and the server copy is handed back', async () => {
  const fresh = card({ id: 'race', interval: 6, lastModified: '2024-09-05T00:00:00.000Z' });
  const stale = card({ id: 'race', interval: 1, lastModified: '2024-09-01T00:00:00.000Z' });
  const epoch = await seed('xena', { cards: [fresh] });

  const response = await json('/api/sync/push', { epoch, cards: [stale] }, { user: 'xena' });
  const body = await response.json();
  assert.equal(body.rejected.cards[0].interval, 6);

  const pulled = await (await pull('xena', epoch)).json();
  assert.equal(pulled.cards[0].interval, 6);
});

test('users cannot see each other data, and a spoofed userId is ignored', async () => {
  const yara = await seed('yara', { decks: [deck({ id: 'spoof', userId: 'zed', name: 'Not Zeds' })] });
  const zed = await seed('zed');

  const zedData = await (await pull('zed', zed)).json();
  assert.equal(zedData.decks.length, 0, 'must not land in the account named in the body');
  const yaraData = await (await pull('yara', yara)).json();
  assert.equal(yaraData.decks[0].userId, 'yara');
  // Another user's epoch is not this user's epoch.
  assert.equal((await pull('zed', yara)).status, 409);
});

test('invalid records are rejected with per-field detail', async () => {
  const epoch = await seed('alice');
  const response = await json('/api/sync/push', {
    epoch,
    cards: [
      card({ id: 'bad-1', easeFactor: 'lots' }),
      card({ id: 'bad-2', language: 'fr' }),
      card({ id: 'bad-3', nextReview: 'whenever' }),
    ],
    reviewEvents: [review({ rating: 'meh' })],
  });

  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, 'invalid_request');
  assert.match(body.details.join(' '), /easeFactor must be a finite number/);
  assert.match(body.details.join(' '), /language must be one of: es, bs/);

  const events = await json('/api/sync/push', { epoch, reviewEvents: [review({ rating: 'meh' })] });
  assert.equal(events.status, 400);
  assert.match((await events.json()).details.join(' '), /rating must be one of/);
});

test('scheduler fields survive a round trip, and a legacy card is given a phase', async () => {
  const legacy = card({ id: 'legacy-1', interval: 15, repetitions: 4, status: 'learning' });
  delete (legacy as Record<string, unknown>).phase;
  const epoch = await seed('gina', {
    cards: [card({ id: 'sched-1', phase: 'relearning', lapses: 3, learningStep: 1, leech: true }), legacy],
  });

  const body = await (await pull('gina', epoch)).json();
  const sched = body.cards.find((c: { id: string }) => c.id === 'sched-1');
  assert.equal(sched.phase, 'relearning');
  assert.equal(sched.lapses, 3);
  assert.equal(sched.learningStep, 1);
  assert.equal(sched.leech, true);
  const old = body.cards.find((c: { id: string }) => c.id === 'legacy-1');
  assert.equal(old.phase, 'review', 'a day-level interval means it graduated');
});

test('a batch is rejected whole when any record is invalid', async () => {
  const epoch = await seed('frank');
  await json('/api/sync/push', {
    epoch,
    cards: [card({ id: 'good-one' }), card({ id: 'bad-one', interval: -5 })],
  }, { user: 'frank' });

  const body = await (await pull('frank', epoch)).json();
  assert.equal(body.cards.length, 0, 'a partial write would leave the client unsure what landed');
});

// --- Anki import ------------------------------------------------------------

test('importing an .apkg creates the deck and cards for the caller', async () => {
  const epoch = await seed('grace');
  const apkg = buildApkg({
    schema: 18,
    decks: ['Spanish A1'],
    fieldNames: ['Front', 'Back'],
    notes: spanishNotes(55),
  });

  const response = await call('/api/import/apkg?filename=Spanish%20A1.apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: apkg,
    user: 'grace',
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.summary.cardsImported, 55);
  assert.equal(body.summary.detection.language, 'es');
  assert.equal(body.decks[0].cardCount, 55);
  assert.equal(body.stored, true);

  // And it really landed in the store, for this user only.
  const pulled = await (await pull('grace', epoch)).json();
  assert.equal(pulled.cards.length, 55);
  assert.ok(pulled.cards.every((c: { userId: string }) => c.userId === 'grace'));

  const heidi = await seed('heidi');
  const other = await (await pull('heidi', heidi)).json();
  assert.equal(other.cards.length, 0);
});

test('an import into an account that was never seeded is refused', async () => {
  const apkg = buildApkg({
    schema: 11,
    decks: ['Bosanski'],
    fieldNames: ['Front', 'Back'],
    notes: [{ fields: ['raditi', 'to work'] }],
  });
  const response = await call('/api/import/apkg?filename=Bosanski.apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: apkg,
    user: 'nobody-yet',
  });
  assert.equal(response.status, 409);
});

test('a dry-run import reports what it would do without writing', async () => {
  const epoch = await seed('ivan');
  const apkg = buildApkg({
    schema: 11,
    decks: ['Bosanski'],
    fieldNames: ['Front', 'Back'],
    notes: [{ fields: ['raditi', 'to work'] }],
  });

  const response = await call('/api/import/apkg?dryRun=true&filename=Bosanski.apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: apkg,
    user: 'ivan',
  });

  const body = await response.json();
  assert.equal(body.stored, false);
  assert.equal(body.summary.detection.language, 'bs');

  const pulled = await (await pull('ivan', epoch)).json();
  assert.equal(pulled.cards.length, 0);
});

test('a corrupt archive returns an actionable 422', async () => {
  const response = await call('/api/import/apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from('not an apkg at all'),
    user: 'judy',
  });

  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.error, 'not_a_zip');
  assert.match(body.message, /Export it again from Anki/i);
});

test('an empty upload is a 400, not a crash', async () => {
  const response = await call('/api/import/apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.alloc(0),
    user: 'ken',
  });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'empty_upload');
});

test('unknown routes return JSON, not an HTML error page', async () => {
  const response = await call('/api/nope');

  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, 'not_found');
});

test('imported records come back as synced, not as pending uploads', async () => {
  const epoch = await seed('mallory');
  const apkg = buildApkg({
    schema: 11,
    decks: ['Spanish A1'],
    fieldNames: ['Front', 'Back'],
    notes: spanishNotes(20),
  });

  await call('/api/import/apkg?filename=Spanish%20A1.apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: apkg,
    user: 'mallory',
  });

  const pulled = await (await pull('mallory', epoch)).json();

  // The importer marks its output `pending` because on a real device it is —
  // those records still have to reach the server. Once stored, they are the
  // server's copy, and a device pulling them owes nothing. Leaking `pending`
  // here made every device re-upload an entire imported deck.
  assert.equal(pulled.cards.length, 20);
  assert.ok(
    pulled.cards.every((c: { syncStatus: string }) => c.syncStatus === 'synced'),
    'no pulled card may claim to be pending',
  );
  assert.ok(pulled.decks.every((d: { syncStatus: string }) => d.syncStatus === 'synced'));
});

test('settings round-trip per account, merged per setting, with bad values refused', async () => {
  const put = (user: string, settings: unknown) =>
    call('/api/settings', {
      user,
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings }),
    });
  const T1 = '2026-11-18T10:00:00.000Z';
  const T2 = '2026-11-18T11:00:00.000Z';

  assert.equal((await call('/api/settings', { user: '' })).status, 401);
  assert.deepEqual(await (await call('/api/settings', { user: 'sam' })).json(), { settings: {} });

  const first = await put('sam', { theme: { value: 'dark', updatedAt: T1 }, unknown: { value: 1, updatedAt: T1 } });
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).settings, { theme: { value: 'dark', updatedAt: T1 } });

  const second = await put('sam', { uiLanguage: { value: 'bs', updatedAt: T2 } });
  assert.deepEqual((await second.json()).settings, {
    theme: { value: 'dark', updatedAt: T1 },
    uiLanguage: { value: 'bs', updatedAt: T2 },
  });

  assert.equal((await put('sam', { theme: { value: 'purple', updatedAt: T2 } })).status, 400);
  assert.equal((await put('sam', { dailyGoal: { value: 0, updatedAt: T2 } })).status, 400);
  assert.deepEqual(await (await call('/api/settings', { user: 'tia' })).json(), { settings: {} });
});

test('fitted FSRS weights sync as an account setting', async () => {
  const put = (settings: unknown) =>
    call('/api/settings', {
      user: 'uma',
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings }),
    });
  const updatedAt = '2026-11-24T10:00:00.000Z';
  const fsrs = { parameters: Array.from({ length: 21 }, (_, i) => 0.1 + i / 10), reviews: 1700, logLoss: 0.43, defaultLogLoss: 0.44 };

  const saved = await put({ fsrs: { value: fsrs, updatedAt } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).settings.fsrs, { value: fsrs, updatedAt });
  assert.equal((await put({ fsrs: { value: { parameters: [1, 2], reviews: 3 }, updatedAt } })).status, 400);
});

test('read-aloud clips are generated once, kept in the store, and served after a restart', async () => {
  const realFetch = globalThis.fetch;
  let geminiCalls = 0;
  const pcm = Buffer.from([1, 0, 2, 0]).toString('base64');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init);
    geminiCalls++;
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcm } }] } }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  const shared = new MemoryStore();
  const config = loadConfig({ FLUENTFLOW_MODE: 'local', PORT: '0', GEMINI_API_KEY: 'test-key' } as NodeJS.ProcessEnv);
  const start = async () => {
    const app = createApp({ config, store: shared });
    const s = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };
  const ask = (url: string) =>
    realFetch(`${url}/api/ai/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local:alice' },
      body: JSON.stringify({ text: 'Baš ti hvala.', language: 'bs', voice: 'Aoede' }),
    });

  try {
    const first = await start();
    const made = await ask(first.url);
    assert.equal(made.status, 200);
    assert.equal(made.headers.get('content-type'), 'audio/wav');
    const audio = new Uint8Array(await made.arrayBuffer());
    assert.equal(Buffer.from(audio.slice(0, 4)).toString('ascii'), 'RIFF');
    await new Promise<void>((resolve) => first.s.close(() => resolve()));

    // A fresh process has an empty memory layer; the clip comes from the store.
    const second = await start();
    const replay = await ask(second.url);
    assert.deepEqual([...new Uint8Array(await replay.arrayBuffer())], [...audio]);
    assert.equal(geminiCalls, 1, 'Gemini was asked once for the sentence');
    await new Promise<void>((resolve) => second.s.close(() => resolve()));
  } finally {
    globalThis.fetch = realFetch;
    await shared.close();
  }
});

test('a deck imported with its own recordings is read in them, with no Gemini call', async () => {
  await seed('olga');
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 7, 7, 7]);
  const apkg = buildApkg({
    schema: 11,
    decks: ['Spanish sentences'],
    fieldNames: ['SpanishSentenceID', 'EnglishSentence', 'SpanishSentence', 'Audio'],
    notes: [{ fields: ['1', 'It is what it is.', 'Es lo que es.', '[sound:arh 1.mp3]'] }],
    media: { 'arh 1.mp3': mp3 },
  });
  const imported = await call('/api/import/apkg?filename=Spanish.apkg', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: apkg,
    user: 'olga',
  });
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).summary.recordingsFound, 1);

  // Any voice: the recording comes first, and this server has no Gemini key.
  const response = await json('/api/ai/speech', { text: 'Es lo que es.', language: 'es', voice: 'Leda' }, { user: 'olga' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...mp3]);
});

test('uploaded deck recordings play back for their owner only, and must be audio', async () => {
  const { recordedSpeechKey } = await import('@fluentflow/core');
  const { createHash } = await import('node:crypto');
  const id = createHash('sha256').update(recordedSpeechKey('¿Puedo hablar con Bill?', 'es')).digest('hex');
  const mp3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 5, 5]);

  const stored = await json('/api/speech/recordings', { recordings: [{ id, audio: mp3.toString('base64') }] }, { user: 'pia' });
  assert.equal(stored.status, 200);
  assert.deepEqual(await stored.json(), { stored: 1 });

  const mine = await json('/api/ai/speech', { text: '¿Puedo hablar con Bill?', language: 'es' }, { user: 'pia' });
  assert.equal(mine.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual(Buffer.from(await mine.arrayBuffer()), mp3);

  // Another account asking for the same sentence never gets pia's file.
  const theirs = await json('/api/ai/speech', { text: '¿Puedo hablar con Bill?', language: 'es' }, { user: 'quinn' });
  assert.notEqual(theirs.headers.get('content-type'), 'audio/mpeg');

  const notAudio = await json('/api/speech/recordings', {
    recordings: [{ id, audio: Buffer.from('<html>').toString('base64') }],
  }, { user: 'pia' });
  assert.equal(notAudio.status, 400);
  const badId = await json('/api/speech/recordings', { recordings: [{ id: '../x', audio: mp3.toString('base64') }] }, { user: 'pia' });
  assert.equal(badId.status, 400);
});

test('OmniVoice voices go to OMNIVOICE_URL with its token, and are kept', async () => {
  const realFetch = globalThis.fetch;
  const gpuCalls: { body: Record<string, unknown>; authorization: string | null }[] = [];
  let gpuUp = true;
  const { pcmToWav } = await import('@fluentflow/core');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('http://gpu.example:8765/')) return realFetch(input, init);
    if (!gpuUp) throw new TypeError('fetch failed');
    gpuCalls.push({
      body: JSON.parse(String(init?.body)),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return new Response(pcmToWav(new Uint8Array(24_000)), { headers: { 'content-type': 'audio/wav' } });
  }) as typeof fetch;

  const shared = new MemoryStore();
  const start = async (env: Record<string, string>) => {
    const config = loadConfig({ FLUENTFLOW_MODE: 'local', PORT: '0', ...env } as NodeJS.ProcessEnv);
    const app = createApp({ config, store: shared });
    const s = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };
  const ask = (url: string, text: string, user = 'rita') =>
    realFetch(`${url}/api/ai/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer local:${user}` },
      body: JSON.stringify({ text, language: 'bs', voice: 'omnivoice:female' }),
    });

  try {
    const connected = await start({ OMNIVOICE_URL: 'http://gpu.example:8765', OMNIVOICE_TOKEN: 'tok' });
    const status = await (await realFetch(`${connected.url}/api/ai/status`, { headers: { authorization: 'Bearer local:rita' } })).json();
    assert.equal(status.omniVoice, true);

    const made = await ask(connected.url, 'Šta ćemo sada?');
    assert.equal(made.status, 200);
    assert.equal(made.headers.get('content-type'), 'audio/wav');
    assert.deepEqual(gpuCalls, [
      { body: { text: 'Šta ćemo sada?', language: 'bs', voice: 'female' }, authorization: 'Bearer tok' },
    ]);
    await new Promise<void>((resolve) => connected.s.close(() => resolve()));

    // With the GPU machine off, a stored clip still plays and a new one is a clear 503.
    gpuUp = false;
    const offline = await start({ OMNIVOICE_URL: 'http://gpu.example:8765' });
    assert.equal((await ask(offline.url, 'Šta ćemo sada?', 'sam')).status, 200);
    const missing = await ask(offline.url, 'Nova rečenica.');
    assert.equal(missing.status, 503);
    assert.match((await missing.json()).message, /Can't reach the OmniVoice server/);
    await new Promise<void>((resolve) => offline.s.close(() => resolve()));

    // Without OMNIVOICE_URL the page is told so, and falls back to its own voice.
    const unset = await start({});
    const refused = await ask(unset.url, 'Još jedna rečenica.');
    assert.equal(refused.status, 503);
    assert.match((await refused.json()).message, /OMNIVOICE_URL/);
    await new Promise<void>((resolve) => unset.s.close(() => resolve()));
  } finally {
    globalThis.fetch = realFetch;
    await shared.close();
  }
});

test('the OmniVoice machine reports its tunnel address, signed with the token', async () => {
  const realFetch = globalThis.fetch;
  const gpuHosts: string[] = [];
  const { pcmToWav } = await import('@fluentflow/core');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('.trycloudflare.example/')) return realFetch(input, init);
    gpuHosts.push(new URL(url).host);
    return new Response(pcmToWav(new Uint8Array(24_000)), { headers: { 'content-type': 'audio/wav' } });
  }) as typeof fetch;

  const shared = new MemoryStore();
  const config = loadConfig({ FLUENTFLOW_MODE: 'local', PORT: '0', OMNIVOICE_TOKEN: 'tok' } as NodeJS.ProcessEnv);
  const s = await new Promise<Server>((resolve) => {
    const listening = createApp({ config, store: shared }).listen(0, '127.0.0.1', () => resolve(listening));
  });
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const report = (address: string, token?: string) =>
    realFetch(`${url}/api/omnivoice/address`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ url: address }),
    });
  const status = async () =>
    (await (await realFetch(`${url}/api/ai/status`, { headers: { authorization: 'Bearer local:tia' } })).json()).omniVoice;
  const ask = (text: string) =>
    realFetch(`${url}/api/ai/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local:tia' },
      body: JSON.stringify({ text, language: 'bs', voice: 'omnivoice:female' }),
    });

  try {
    assert.equal(await status(), false);
    assert.equal((await report('https://one.trycloudflare.example')).status, 401);
    assert.equal((await report('https://one.trycloudflare.example', 'wrong')).status, 401);
    assert.equal((await report('not a url at all', 'tok')).status, 400);

    assert.equal((await report('https://one.trycloudflare.example/', 'tok')).status, 200);
    assert.equal(await status(), true);
    assert.equal((await ask('Prva rečenica.')).status, 200);

    // The tunnel restarted under a new address: the next clip goes there.
    assert.equal((await report('https://two.trycloudflare.example', 'tok')).status, 200);
    assert.equal((await ask('Druga rečenica.')).status, 200);
    assert.deepEqual(gpuHosts, ['one.trycloudflare.example', 'two.trycloudflare.example']);
    assert.equal(await shared.getServerValue('omnivoice.address'), 'https://two.trycloudflare.example');
  } finally {
    await new Promise<void>((resolve) => s.close(() => resolve()));
    globalThis.fetch = realFetch;
    await shared.close();
  }
});

test('without OMNIVOICE_TOKEN there is nowhere to report an address', async () => {
  const response = await call('/api/omnivoice/address', {
    user: '',
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer anything' },
    body: JSON.stringify({ url: 'https://x.example' }),
  });
  assert.equal(response.status, 404);
});

test('on a private server, one account plays another account\'s deck recording', async () => {
  const { recordedSpeechKey } = await import('@fluentflow/core');
  const { createHash } = await import('node:crypto');
  const shared = new MemoryStore();
  const config = loadConfig({
    FLUENTFLOW_MODE: 'local',
    PORT: '0',
    FLUENTFLOW_ALLOWED_EMAILS: 'alan@example.com,tia@example.com',
  } as NodeJS.ProcessEnv);
  const s = await new Promise<Server>((resolve) => {
    const listening = createApp({ config, store: shared }).listen(0, '127.0.0.1', () => resolve(listening));
  });
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, user: string) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer local:${user}` },
      body: JSON.stringify(body),
    });
  try {
    for (const user of ['alan', 'tia']) await shared.seed(user, { decks: [], cards: [], reviewEvents: [] });
    const id = createHash('sha256').update(recordedSpeechKey('¿Dónde está la playa?', 'es')).digest('hex');
    const mp3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 7, 7]);
    assert.equal((await post('/api/speech/recordings', { recordings: [{ id, audio: mp3.toString('base64') }] }, 'alan')).status, 200);

    const theirs = await post('/api/ai/speech', { text: '¿Dónde está la playa?', language: 'es', voice: 'omnivoice:female' }, 'tia');
    assert.equal(theirs.status, 200);
    assert.equal(theirs.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await theirs.arrayBuffer()), mp3);
  } finally {
    await new Promise<void>((resolve) => s.close(() => resolve()));
    await shared.close();
  }
});

test('with partial, one bad card is reported and the rest are stored', async () => {
  const user = 'partial';
  const at = '2026-12-01T10:00:00.000Z';
  const card = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, deckId: 'deck-1', front: id, back: 'b', language: 'es', interval: 0, easeFactor: 2.5,
    nextReview: at, status: 'new', lastModified: at, ...overrides,
  });
  const long = { grammarNotes: ['x'.repeat(301)] };
  const seeded = await (await json('/api/sync/seed', { partial: true, cards: [card('a'), card('bad', long)] }, { user })).json();
  assert.equal(seeded.accepted.cards, 1);
  assert.equal(seeded.invalid[0].id, 'bad');

  const send = (body: object) => json('/api/sync/push', { epoch: seeded.epoch, ...body }, { user });
  const pushed = await send({ partial: true, cards: [card('good'), card('bad', long)] });
  assert.equal(pushed.status, 200);
  assert.deepEqual((await pushed.json()).invalid, [
    { kind: 'card', id: 'bad', message: 'grammarNotes[0] must be at most 300 characters.' },
  ]);
  // Without it, as an older device sends, nothing is stored and it is told so.
  assert.equal((await send({ cards: [card('other'), card('bad', long)] })).status, 400);
  // Deleting a card that is too long still works.
  assert.deepEqual((await (await send({ partial: true, cards: [card('bad', { ...long, deleted: true })] })).json()).invalid, []);

  const pulled = await (await call(`/api/sync/pull?epoch=${seeded.epoch}`, { user })).json();
  assert.deepEqual(pulled.cards.map((c: { id: string }) => c.id).sort(), ['a', 'bad', 'good']);
});

test('the undone mark on a review survives validation', async () => {
  const user = 'undoer';
  const event = { eventId: 'e1', cardId: 'c1', rating: 'good', interval: 1, easeFactor: 2.5, reviewedAt: '2026-12-01T10:00:00.000Z' };
  const { epoch } = await (await json('/api/sync/seed', { reviewEvents: [event] }, { user })).json();
  await json('/api/sync/push', { epoch, reviewEvents: [{ ...event, undone: true }] }, { user });
  const pulled = await (await call(`/api/sync/pull?epoch=${epoch}`, { user })).json();
  assert.equal(pulled.reviewEvents[0].undone, true);
});

test('a request that cannot be read is the caller\'s mistake, not a server error', async () => {
  const broken = await call('/api/sync/push', {
    method: 'POST',
    user: 'garbled',
    headers: { 'content-type': 'application/json' },
    body: '{"cards": [',
  });
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).error, 'invalid_request');
});
