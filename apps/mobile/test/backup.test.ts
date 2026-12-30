import { parseBackup, type Card, type ReviewEvent } from '@fluentflow/core';
import { LOCAL_USER_ID } from '../src/firebase/config';
import { Repository } from '../src/db/repository';
import { SyncEngine, type SyncStatus } from '../src/sync/engine';
import { createTestRepository } from './fakes/database';
import { FakeServer } from './fakes/server';

/** Saving and restoring a backup, on real SQLite databases and through sync. */

const USER = 'u1';
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function newRepository(): Promise<Repository> {
  const { repository, close } = await createTestRepository();
  open.push(close);
  return repository;
}

async function newDevice(server: FakeServer) {
  const { repository, close } = await createTestRepository();
  const statuses: SyncStatus[] = [];
  const engine = new SyncEngine({
    repository,
    userId: USER,
    cloudEnabled: true,
    remote: async () => server.remote(),
    canSeed: true,
    onStatus: (status) => statuses.push(status),
    pushIntervalMs: 60_000_000,
  });
  open.push(async () => {
    engine.dispose();
    await close();
  });
  return { repository, engine, statuses };
}

async function studied(repository: Repository, userId = USER) {
  const deck = await repository.createDeck(userId, 'Spanish', 'es');
  const hablar = await repository.addCard(userId, deck, 'hablar', 'to speak', ['Hablo.'], ['verb'], [], ['basics']);
  const comer = await repository.addCard(userId, deck, 'comer', 'to eat');
  await repository.rateCard(hablar, 'good');
  await repository.rateCard(hablar, 'easy');
  await repository.rateCard(comer, 'again');
  await repository.undoLastReview(userId);
  return { deck, hablar, comer };
}

async function saved(repository: Repository, userId = USER) {
  const backup = parseBackup(await repository.createBackup(userId));
  // What a test does next is later than the backup. Within one millisecond it
  // would be a tie, which sync settles by content.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return backup;
}

const withoutQueue = <T extends { syncStatus: string }>(records: T[]) =>
  records.map(({ syncStatus: _syncStatus, ...record }) => record);
const byEvent = (events: ReviewEvent[]) =>
  withoutQueue(events).sort((a, b) => a.eventId.localeCompare(b.eventId));
const fronts = (cards: Card[]) => cards.map((card) => card.front).sort();

describe('backup and restore', () => {
  it('brings decks, cards and review history back on an empty device', async () => {
    const old = await newRepository();
    await studied(old);
    const fresh = await newRepository();

    const summary = await fresh.restoreBackup(USER, await saved(old));

    expect(summary).toEqual({ decksRestored: 1, cardsRestored: 2, updated: 0, reviewsRestored: 3 });
    expect(withoutQueue(await fresh.listDecks(USER))).toEqual(withoutQueue(await old.listDecks(USER)));
    expect(withoutQueue(await fresh.listAllCards(USER))).toEqual(withoutQueue(await old.listAllCards(USER)));
    expect(byEvent(await fresh.listReviewEvents(USER))).toEqual(byEvent(await old.listReviewEvents(USER)));
    // The undone answer came along, and still does not count.
    expect((await fresh.listReviewEvents(USER)).filter((event) => event.undone)).toHaveLength(1);
    expect(await fresh.ratingCounts(USER)).toEqual({ again: 0, hard: 0, good: 1, easy: 1 });
    expect(await fresh.reviewDays(USER)).toEqual(await old.reviewDays(USER));
  });

  it('keeps what was done after the backup, and changes nothing the second time', async () => {
    const repository = await newRepository();
    const { deck, hablar, comer } = await studied(repository);
    const backup = await saved(repository);

    await repository.rateCard((await repository.getCard(comer.id))!, 'good');
    await repository.updateCard((await repository.getCard(hablar.id))!, { back: 'to talk' });
    await repository.addCard(USER, deck, 'dormir', 'to sleep');
    const before = await repository.collectionForUpload(USER);

    const summary = await repository.restoreBackup(USER, backup);
    expect(summary).toEqual({ decksRestored: 0, cardsRestored: 0, updated: 0, reviewsRestored: 0 });
    expect(await repository.collectionForUpload(USER)).toEqual(before);
  });

  it('puts nothing in place when it fails partway', async () => {
    const old = await newRepository();
    await studied(old);
    const { repository, database, close } = await createTestRepository();
    open.push(close);
    const run = database.runAsync.bind(database) as (sql: string, ...params: unknown[]) => Promise<never>;
    (database as { runAsync: unknown }).runAsync = (sql: string, ...params: unknown[]) =>
      /INTO review_log/.test(sql) ? Promise.reject(new Error('disk full')) : run(sql, ...params);

    await expect(repository.restoreBackup(USER, await saved(old))).rejects.toThrow('disk full');
    expect(await repository.listDecks(USER)).toEqual([]);
    expect(await repository.listAllCards(USER)).toEqual([]);
  });

  it('brings a deck deleted on another device back to every device', async () => {
    const server = new FakeServer();
    const laptop = await newDevice(server);
    const phone = await newDevice(server);
    const { deck, comer } = await studied(laptop.repository);
    await laptop.engine.start();
    await phone.engine.start();
    const backup = await saved(laptop.repository);

    // Reviewed after the backup, then deleted, on the other device.
    await phone.repository.rateCard((await phone.repository.getCard(comer.id))!, 'easy');
    const reviewed = (await phone.repository.getCard(comer.id))!;
    await phone.repository.deleteDeck((await phone.repository.getDeck(deck.id))!);
    await phone.engine.sync();
    await laptop.engine.sync();
    expect(await laptop.repository.listDecks(USER)).toEqual([]);

    const summary = await laptop.repository.restoreBackup(USER, backup);
    expect(summary).toMatchObject({ decksRestored: 1, cardsRestored: 2 });
    await laptop.engine.sync();
    await phone.engine.sync();

    expect(server.decks.get(deck.id)?.record.deleted).toBeUndefined();
    for (const { repository, statuses } of [laptop, phone]) {
      expect((await repository.listDecks(USER)).map((d) => [d.name, d.cardCount])).toEqual([['Spanish', 2]]);
      expect(fronts(await repository.listCards(deck.id))).toEqual(['comer', 'hablar']);
      expect(await repository.listReviewEvents(USER)).toHaveLength(4);
      // The review made after the backup was not rolled back.
      expect(await repository.getCard(comer.id)).toMatchObject({
        repetitions: reviewed.repetitions,
        nextReview: reviewed.nextReview,
      });
      expect(statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
    }

    // It is an ordinary deck again: deleting it sticks.
    await phone.repository.deleteDeck((await phone.repository.getDeck(deck.id))!);
    await phone.engine.sync();
    await laptop.engine.sync();
    expect(await laptop.repository.listDecks(USER)).toEqual([]);
  });

  it('an old backup does not overwrite newer work on the server', async () => {
    const server = new FakeServer();
    const laptop = await newDevice(server);
    const { hablar } = await studied(laptop.repository);
    await laptop.engine.start();
    const backup = await saved(laptop.repository);
    const newer = await laptop.repository.updateCard((await laptop.repository.getCard(hablar.id))!, { back: 'to talk' });
    await laptop.engine.sync();

    // A new device that restores before it has ever synced.
    const replacement = await newDevice(server);
    await replacement.repository.restoreBackup(USER, backup);
    await replacement.engine.start();

    expect(server.cards.get(hablar.id)?.record.back).toBe('to talk');
    expect(await replacement.repository.getCard(hablar.id)).toMatchObject({
      back: 'to talk',
      lastModified: newer.lastModified,
    });
  });

  it('what was restored survives the first download of the account', async () => {
    const old = await newRepository();
    await studied(old);
    const server = new FakeServer();
    server.reseed({ decks: [], cards: [], reviewEvents: [] });

    const device = await newDevice(server);
    await device.repository.restoreBackup(USER, await saved(old));
    await device.engine.start();

    expect(fronts(await device.repository.listAllCards(USER))).toEqual(['comer', 'hablar']);
    expect(server.cards.size).toBe(2);
    expect(server.events.size).toBe(3);
    expect(device.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
  });

  it('restores another account’s backup as a copy, once, and leaves that account alone', async () => {
    const repository = await newRepository();
    await studied(repository, 'first');
    const backup = await saved(repository, 'first');
    const before = await repository.collectionForUpload('first');

    await repository.restoreBackup('second', backup);
    await repository.restoreBackup('second', backup);

    expect(fronts(await repository.listAllCards('second'))).toEqual(['comer', 'hablar']);
    expect(await repository.listReviewEvents('second')).toHaveLength(3);
    expect(await repository.collectionForUpload('first')).toEqual(before);
  });

  it('a backup made before signing in finds the same cards afterwards', async () => {
    const repository = await newRepository();
    const { deck } = await studied(repository, LOCAL_USER_ID);
    const backup = await saved(repository, LOCAL_USER_ID);
    await repository.claimLocalData(LOCAL_USER_ID, USER);
    await repository.deleteDeck((await repository.getDeck(deck.id))!);

    expect(await repository.restoreBackup(USER, backup)).toMatchObject({ decksRestored: 1, cardsRestored: 2 });
    expect(await repository.listCards(deck.id)).toHaveLength(2);

    // Signed out, those cards are the account's, and must not be taken from it.
    await expect(repository.restoreBackup(LOCAL_USER_ID, backup)).rejects.toMatchObject({ code: 'other-account' });
    expect(await repository.listCards(deck.id)).toHaveLength(2);
  });
});
