import { FSRS_DEFAULT_PARAMETERS, mergeSettings, resolveCardConflict, resolveConflict, type Card, type Resolution, type Deck, type ReviewEvent, type UserSettings } from '@fluentflow/core';
import { SyncEngine, type SyncStatus } from '../src/sync/engine';
import {
  EndpointMissingError,
  EpochMismatchError,
  PUSH_BATCH,
  SyncTimeoutError,
  createSyncRemote,
  type InvalidRecord,
  type SyncRecords,
  type SyncRemote,
} from '../src/sync/remote';
import type { Repository } from '../src/db/repository';
import { createTestRepository } from './fakes/database';

/**
 * The sync engine against a real SQLite repository and a fake server that
 * follows the same rules as apps/server: one epoch per collection, a version
 * cursor, and last-write-wins that hands back the server's copy when it wins.
 */

class FakeServer {
  epoch: string | null = null;
  version = 0;
  seeds = 0;
  decks = new Map<string, { record: Deck; version: number }>();
  cards = new Map<string, { record: Card; version: number }>();
  events = new Map<string, { record: ReviewEvent; version: number }>();
  settings: UserSettings = {};
  /** An older server, deployed before the settings endpoint existed. */
  settingsMissing = false;
  /** A front this server will not store. */
  refuses: string | null = null;
  pushes = 0;

  reseed(records: SyncRecords): string {
    this.seeds++;
    this.epoch = `epoch-${this.seeds}`;
    this.version++;
    this.decks.clear();
    this.cards.clear();
    this.events.clear();
    for (const d of records.decks) this.decks.set(d.id, { record: synced(d), version: this.version });
    for (const c of records.cards) this.cards.set(c.id, { record: synced(c), version: this.version });
    for (const e of records.reviewEvents) this.events.set(e.eventId, { record: synced(e), version: this.version });
    return this.epoch;
  }

  /** Another device's change, written straight to the server. */
  write(card: Card): void {
    this.version++;
    this.cards.set(card.id, { record: synced(card), version: this.version });
  }

  remote(): SyncRemote {
    const check = (epoch: string) => {
      if (epoch !== this.epoch) throw new EpochMismatchError(this.epoch);
    };
    return {
      state: async () => ({ epoch: this.epoch }),
      seed: async (records, replaceEpoch = null) => {
        if (replaceEpoch !== this.epoch) throw new EpochMismatchError(this.epoch);
        return { epoch: this.reseed(records), cursor: String(this.version) };
      },
      push: async (epoch, records) => {
        check(epoch);
        this.pushes++;
        const invalid: InvalidRecord[] = records.cards
          .filter((card) => card.front === this.refuses)
          .map((card) => ({ kind: 'card', id: card.id, message: 'front is not allowed.' }));
        const version = this.version + 1;
        const rejected = { decks: [] as Deck[], cards: [] as Card[] };
        const upsert = <T extends Deck | Card>(
          map: Map<string, { record: T; version: number }>,
          incoming: T[],
          resolve: (a: T, b: T) => Resolution<T>,
          lost: T[],
        ) => {
          for (let record of incoming) {
            const existing = map.get(record.id);
            if (existing) {
              const resolution = resolve(synced(record), existing.record);
              if (resolution.winner === 'remote') {
                if (resolution.conflicted) lost.push(existing.record);
                continue;
              }
              record = resolution.record;
            }
            map.set(record.id, { record: synced(record), version });
          }
        };
        upsert(this.decks, records.decks, resolveConflict, rejected.decks);
        upsert(this.cards, records.cards.filter((card) => card.front !== this.refuses), resolveCardConflict, rejected.cards);
        for (const e of records.reviewEvents) {
          const known = this.events.get(e.eventId);
          if (!known || (e.undone && !known.record.undone)) this.events.set(e.eventId, { record: synced(e), version });
        }
        this.version = version;
        return { rejected, invalid };
      },
      pull: async (epoch, since) => {
        check(epoch);
        const after = Number(since ?? 0);
        const newer = <T>(map: Map<string, { record: T; version: number }>) =>
          [...map.values()].filter((entry) => entry.version > after).map((entry) => entry.record);
        return {
          decks: newer(this.decks),
          cards: newer(this.cards),
          reviewEvents: newer(this.events),
          cursor: String(this.version),
        };
      },
      getSettings: async () => {
        if (this.settingsMissing) throw new EndpointMissingError('/api/settings');
        return this.settings;
      },
      putSettings: async (settings) => {
        if (this.settingsMissing) throw new EndpointMissingError('/api/settings');
        this.settings = mergeSettings(this.settings, settings);
        return this.settings;
      },
    };
  }
}

function synced<T extends { syncStatus?: string }>(record: T): T {
  return { ...record, syncStatus: 'synced' };
}

const USER = 'u1';

async function setup(server: FakeServer, canSeed: boolean) {
  const { repository, close } = await createTestRepository();
  const statuses: SyncStatus[] = [];
  const settingsApplied: UserSettings[] = [];
  const engine = new SyncEngine({
    repository,
    userId: USER,
    cloudEnabled: true,
    remote: async () => server.remote(),
    canSeed,
    onStatus: (status) => statuses.push(status),
    onRemoteSettingsApplied: (settings) => settingsApplied.push(settings),
    pushIntervalMs: 60_000_000,
  });
  return {
    repository,
    engine,
    statuses,
    settingsApplied,
    close: async () => {
      engine.dispose();
      await close();
    },
  };
}

async function studied(repository: Repository) {
  const deck = await repository.createDeck(USER, 'Spanish', 'es');
  const hablar = await repository.addCard(USER, deck, 'hablar', 'to speak');
  const comer = await repository.addCard(USER, deck, 'comer', 'to eat');
  const reviewed = await repository.rateCard(hablar, 'good');
  return { deck, hablar: reviewed, comer };
}

describe('sync engine', () => {
  it('a device that may not seed waits while it has no cards, and uploads nothing', async () => {
    const server = new FakeServer();
    const device = await setup(server, false);
    try {
      await device.repository.createDeck(USER, 'Spanish', 'es');
      await device.engine.start();
      expect(device.statuses.at(-1)?.state).toBe('waiting');
      expect(server.epoch).toBeNull();
      expect(server.seeds).toBe(0);
    } finally {
      await device.close();
    }
  });

  it('a browser-only account seeds the server once it has a card', async () => {
    const server = new FakeServer();
    const browser = await setup(server, false);
    try {
      const deck = await browser.repository.createDeck(USER, 'Spanish', 'es');
      await browser.engine.start();
      expect(browser.statuses.at(-1)?.state).toBe('waiting');

      await browser.repository.addCard(USER, deck, 'hablar', 'to speak');
      await browser.engine.sync();

      expect(server.epoch).toBe('epoch-1');
      expect(server.cards.size).toBe(1);
      expect(server.decks.size).toBe(1);
      expect(browser.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
    } finally {
      await browser.close();
    }
  });

  it('a second device takes the collection a browser seeded, instead of seeding its own', async () => {
    const server = new FakeServer();
    const browser = await setup(server, false);
    const laptop = await setup(server, false);
    try {
      await studied(browser.repository);
      await browser.engine.start();

      const other = await laptop.repository.createDeck(USER, 'Other', 'es');
      await laptop.repository.addCard(USER, other, 'dormir', 'to sleep');
      await laptop.engine.start();

      expect(server.seeds).toBe(1);
      const cards = await laptop.repository.listAllCards(USER);
      expect(cards.map((c) => c.front).sort()).toEqual(['comer', 'hablar']);
    } finally {
      await browser.close();
      await laptop.close();
    }
  });

  it('the desktop app seeds the server with everything it has', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      const { hablar } = await studied(desktop.repository);
      await desktop.engine.start();

      expect(server.epoch).toBe('epoch-1');
      expect(server.cards.size).toBe(2);
      expect(server.cards.get(hablar.id)?.record.repetitions).toBe(1);
      expect(server.events.size).toBe(1);
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
      expect((await desktop.repository.getSyncMeta(USER)).epoch).toBe('epoch-1');
    } finally {
      await desktop.close();
    }
  });

  it('another device throws its own copy away and takes the server copy', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const phone = await setup(server, false);
    try {
      const { hablar } = await studied(desktop.repository);
      await desktop.engine.start();

      // The phone has its own, different history — including unsent work.
      const phoneDeck = await phone.repository.createDeck(USER, 'Phone only', 'es');
      await phone.repository.addCard(USER, phoneDeck, 'dormir', 'to sleep');
      await phone.engine.start();

      const cards = await phone.repository.listAllCards(USER);
      expect(cards.map((c) => c.front).sort()).toEqual(['comer', 'hablar']);
      expect(cards.find((c) => c.id === hablar.id)?.repetitions).toBe(1);
      expect((await phone.repository.listDecks(USER)).map((d) => d.name)).toEqual(['Spanish']);
      expect(await phone.repository.listReviewEvents(USER)).toHaveLength(1);
      expect(phone.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
      expect(server.cards.size).toBe(2);
    } finally {
      await desktop.close();
      await phone.close();
    }
  });

  it('a review on one device reaches the other through the server', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const phone = await setup(server, false);
    try {
      const { comer } = await studied(desktop.repository);
      await desktop.engine.start();
      await phone.engine.start();

      const onPhone = (await phone.repository.getCard(comer.id))!;
      await phone.repository.rateCard(onPhone, 'easy');
      await phone.engine.sync();
      expect(server.cards.get(comer.id)?.record.repetitions).toBe(1);

      await desktop.engine.sync();
      expect((await desktop.repository.getCard(comer.id))?.repetitions).toBe(1);
      expect(await desktop.repository.listReviewEvents(USER)).toHaveLength(2);
    } finally {
      await desktop.close();
      await phone.close();
    }
  });

  it('when the server copy is newer, the device takes it instead of keeping its own', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      const { comer } = await studied(desktop.repository);
      await desktop.engine.start();

      // Another device's later edit is on the server; ours is older.
      server.write({ ...comer, back: 'to eat (server)', lastModified: '2999-01-01T00:00:00.000Z' });
      await desktop.repository.updateCard((await desktop.repository.getCard(comer.id))!, {
        back: 'to eat (local)',
      });
      await desktop.engine.sync();

      expect((await desktop.repository.getCard(comer.id))?.back).toBe('to eat (server)');
      expect(desktop.statuses.at(-1)?.pending).toBe(0);
    } finally {
      await desktop.close();
    }
  });

  it('a pending local change is not overwritten by a pull before it is pushed', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      const { comer } = await studied(desktop.repository);
      await desktop.engine.start();
      const local = await desktop.repository.updateCard(
        (await desktop.repository.getCard(comer.id))!,
        { back: 'mine' },
      );

      await desktop.repository.applyServerChanges(USER, {
        decks: [],
        cards: [{ ...comer, back: 'stale', syncStatus: 'synced' }],
        reviewEvents: [],
      });
      expect((await desktop.repository.getCard(comer.id))?.back).toBe('mine');
      expect((await desktop.repository.getCard(comer.id))?.lastModified).toBe(local.lastModified);
    } finally {
      await desktop.close();
    }
  });

  it('cards made before signing in join an account that already has a server copy', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const browser = await setup(server, false);
    try {
      await studied(desktop.repository);
      await desktop.engine.start();

      const deck = await browser.repository.createDeck('local', 'Signed out', 'es');
      const dormir = await browser.repository.addCard('local', deck, 'dormir', 'to sleep');
      await browser.repository.rateCard(dormir, 'good');
      await browser.repository.claimLocalData('local', USER);
      await browser.engine.start();

      expect((await browser.repository.listAllCards(USER)).map((c) => c.front).sort()).toEqual(['comer', 'dormir', 'hablar']);
      expect(server.cards.get(dormir.id)?.record.repetitions).toBe(1);
      expect(server.decks.size).toBe(2);
      expect(server.events.size).toBe(2);
      expect(browser.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });

      // Once uploaded they are ordinary records: a re-seed replaces them.
      server.reseed({ decks: [], cards: [], reviewEvents: [] });
      await browser.repository.updateCard((await browser.repository.getCard(dormir.id))!, { back: 'to doze' });
      await browser.engine.sync();
      expect(await browser.repository.listAllCards(USER)).toEqual([]);
    } finally {
      await desktop.close();
      await browser.close();
    }
  });

  it('a card the server refuses holds up nothing else, and is sent again once edited', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      const { deck, comer } = await studied(desktop.repository);
      await desktop.engine.start();
      server.refuses = 'malo';
      const bad = await desktop.repository.addCard(USER, deck, 'malo', 'bad');
      const good = await desktop.repository.addCard(USER, deck, 'bueno', 'good');
      server.write({ ...comer, back: 'from the phone', lastModified: '2999-01-01T00:00:00.000Z' });
      await desktop.engine.sync();

      expect(server.cards.has(good.id)).toBe(true);
      expect((await desktop.repository.getCard(comer.id))?.back).toBe('from the phone');
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'error', pending: 1 });
      expect(desktop.statuses.at(-1)?.error).toContain('malo');

      const pushes = server.pushes;
      await desktop.engine.sync();
      expect(server.pushes).toBe(pushes);

      // Even an edit stamped with the very same time counts as a change.
      await desktop.repository.updateCard(bad, { front: 'malvado' }, new Date(bad.lastModified));
      await desktop.engine.sync();
      expect(server.cards.has(bad.id)).toBe(true);
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0, error: null });
    } finally {
      await desktop.close();
    }
  });

  it('an undone answer stops counting on the other device too', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const phone = await setup(server, false);
    try {
      await studied(desktop.repository);
      await desktop.engine.start();
      await phone.engine.start();
      expect((await phone.repository.ratingCounts(USER)).good).toBe(1);

      await desktop.repository.undoLastReview(USER);
      await desktop.engine.sync();
      await phone.engine.sync();
      expect((await phone.repository.ratingCounts(USER)).good).toBe(0);
    } finally {
      await desktop.close();
      await phone.close();
    }
  });

  it('a device on an old epoch adopts the re-seeded collection', async () => {
    const server = new FakeServer();
    const phone = await setup(server, false);
    try {
      server.reseed({ decks: [], cards: [], reviewEvents: [] });
      await phone.engine.start();
      expect((await phone.repository.getSyncMeta(USER)).epoch).toBe('epoch-1');

      const deck = await phone.repository.createDeck(USER, 'Old', 'es');
      server.reseed({ decks: [{ ...deck, name: 'New' }], cards: [], reviewEvents: [] });
      await phone.engine.sync();

      expect((await phone.repository.getSyncMeta(USER)).epoch).toBe('epoch-2');
      expect((await phone.repository.listDecks(USER)).map((d) => d.name)).toEqual(['New']);
    } finally {
      await phone.close();
    }
  });

  it('settings chosen on one device reach the other, one setting at a time', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const phone = await setup(server, false);
    try {
      await desktop.engine.start();
      await phone.engine.start();

      await desktop.repository.saveSettings(USER, { theme: 'dark' }, new Date('2026-11-18T10:00:00Z'));
      await phone.repository.saveSettings(USER, { dailyGoal: 40 }, new Date('2026-11-18T10:05:00Z'));
      expect(await phone.repository.countPending(USER)).toBe(1);

      await desktop.engine.sync();
      await phone.engine.sync();
      await desktop.engine.sync();

      const expected = {
        theme: { value: 'dark', updatedAt: '2026-11-18T10:00:00.000Z' },
        dailyGoal: { value: 40, updatedAt: '2026-11-18T10:05:00.000Z' },
      };
      expect(server.settings).toEqual(expected);
      expect(await desktop.repository.getSettings(USER)).toEqual(expected);
      expect(await phone.repository.getSettings(USER)).toEqual(expected);
      expect(await phone.repository.countPending(USER)).toBe(0);
      expect(phone.settingsApplied.at(-1)).toEqual(expected);
      expect(desktop.settingsApplied.at(-1)).toEqual(expected);
    } finally {
      await desktop.close();
      await phone.close();
    }
  });

  it('a server without the settings endpoint still syncs cards, and keeps settings queued', async () => {
    const server = new FakeServer();
    server.settingsMissing = true;
    const desktop = await setup(server, true);
    try {
      await desktop.repository.saveSettings(USER, { uiLanguage: 'bs' });
      await studied(desktop.repository);
      await desktop.engine.start();

      expect(server.cards.size).toBe(2);
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 1 });
      expect(await desktop.repository.pendingSettings(USER)).toMatchObject({ uiLanguage: { value: 'bs' } });
    } finally {
      await desktop.close();
    }
  });

  it('keeps polling after the platform wrongly reports the device offline', async () => {
    const server = new FakeServer();
    const { repository, close } = await createTestRepository();
    const engine = new SyncEngine({
      repository,
      userId: USER,
      cloudEnabled: true,
      remote: async () => server.remote(),
      canSeed: true,
      onStatus: () => {},
      pushIntervalMs: 5,
      pullIntervalMs: 20,
    });
    try {
      await engine.start();
      // The "back online" event never arrives, as after some wakes from sleep.
      engine.setOnline(false);
      const { hablar } = await studied(repository);

      await waitFor(() => server.cards.get(hablar.id)?.record.repetitions === 1);
      expect(await repository.countPending(USER)).toBe(0);
    } finally {
      engine.dispose();
      await close();
    }
  });
});

describe('a failing server', () => {
  it('is asked less and less often, and at once when the user asks', async () => {
    jest.useFakeTimers();
    const { repository, close } = await createTestRepository();
    const server = new FakeServer();
    server.reseed({ decks: [], cards: [], reviewEvents: [] });
    let broken = false;
    let attempts = 0;
    const engine = new SyncEngine({
      repository,
      userId: USER,
      cloudEnabled: true,
      canSeed: true,
      onStatus: () => {},
      remote: async () => {
        const remote = server.remote();
        return {
          ...remote,
          push: async (epoch, records) => {
            attempts++;
            if (broken) throw new Error('Something went wrong.');
            return remote.push(epoch, records);
          },
        };
      },
    });
    try {
      await engine.start();
      broken = true;
      await studied(repository);
      await jest.advanceTimersByTimeAsync(60_000);
      // Every three seconds would be twenty.
      expect(attempts).toBeGreaterThanOrEqual(3);
      expect(attempts).toBeLessThanOrEqual(5);

      broken = false;
      await engine.sync();
      expect(await repository.countPending(USER)).toBe(0);

      // Recovered: the next change goes up on the next tick again.
      await repository.createDeck(USER, 'Next', 'es');
      await jest.advanceTimersByTimeAsync(3_000);
      expect(await repository.countPending(USER)).toBe(0);
    } finally {
      engine.dispose();
      await close();
      jest.useRealTimers();
    }
  });
});

describe('a collection too large for one request', () => {
  /** Three cards of about 2.4 million characters each: two fit in a seed. */
  async function large(repository: Repository) {
    const made = await studied(repository);
    const examples = ['x'.repeat(2_400_000)];
    await repository.updateCard(made.hablar, { examples });
    await repository.updateCard(made.comer, { examples });
    const dormir = await repository.addCard(USER, made.deck, 'dormir', 'to sleep', examples);
    return { ...made, dormir };
  }

  it('is created with what fits, and the rest is pushed', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      await large(desktop.repository);
      // Already uploaded once, to a server that has since been emptied.
      await desktop.repository.markAllSynced(USER);
      const remote = server.remote();
      const seeded: number[] = [];
      jest.spyOn(server, 'remote').mockReturnValue({
        ...remote,
        seed: async (records, replace) => {
          seeded.push(JSON.stringify(records).length);
          return remote.seed(records, replace);
        },
      });
      await desktop.engine.start();

      expect(seeded).toHaveLength(1);
      expect(seeded[0]).toBeLessThan(5_100_000);
      expect(server.cards.size).toBe(3);
      expect(server.events.size).toBe(1);
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
    } finally {
      await desktop.close();
    }
  });

  it('keeps the rest when the answer to the first request is lost', async () => {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    try {
      await large(desktop.repository);
      const remote = server.remote();
      let lose = true;
      jest.spyOn(server, 'remote').mockReturnValue({
        ...remote,
        seed: async (records, replace) => {
          const answer = await remote.seed(records, replace);
          if (lose) { lose = false; throw new SyncTimeoutError('/api/sync/seed'); }
          return answer;
        },
      });
      await desktop.engine.start();
      expect(server.cards.size).toBe(2);
      await desktop.engine.sync();

      expect(await desktop.repository.listAllCards(USER)).toHaveLength(3);
      expect(server.cards.size).toBe(3);
      expect(server.events.size).toBe(1);
      expect(desktop.statuses.at(-1)).toMatchObject({ state: 'idle', pending: 0 });
    } finally {
      await desktop.close();
    }
  });
});

describe('two devices changing the same collection', () => {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  async function pair() {
    const server = new FakeServer();
    const desktop = await setup(server, true);
    const phone = await setup(server, false);
    const made = await studied(desktop.repository);
    await desktop.engine.start();
    await phone.engine.start();
    return {
      server, desktop, phone, ...made,
      close: async () => { await desktop.close(); await phone.close(); },
    };
  }

  it('a review survives a later edit made on a device that had not seen it', async () => {
    const { desktop, phone, comer, close } = await pair();
    try {
      const rated = await phone.repository.rateCard((await phone.repository.getCard(comer.id))!, 'easy', at(1));
      await phone.engine.sync();
      const stale = (await desktop.repository.getCard(comer.id))!;
      await desktop.repository.updateCard(stale, { starred: true }, at(2));
      await desktop.engine.sync();
      await phone.engine.sync();

      for (const device of [desktop, phone]) {
        expect(await device.repository.getCard(comer.id)).toMatchObject({
          starred: true, phase: 'review', repetitions: 1, interval: rated.interval, nextReview: rated.nextReview,
        });
      }
    } finally {
      await close();
    }
  });

  it('an edit survives a later review made on a device that had not seen it', async () => {
    const { desktop, phone, comer, close } = await pair();
    try {
      await desktop.repository.updateCard(comer, { back: 'to eat (fixed)', suspended: true }, at(1));
      await desktop.engine.sync();
      await phone.repository.rateCard((await phone.repository.getCard(comer.id))!, 'good', at(2));
      await phone.engine.sync();
      await desktop.engine.sync();

      for (const device of [desktop, phone]) {
        expect(await device.repository.getCard(comer.id)).toMatchObject({
          back: 'to eat (fixed)', suspended: true, repetitions: 1,
        });
      }
    } finally {
      await close();
    }
  });

  it('undoing a review reaches the other device, and keeps its edit', async () => {
    const { desktop, phone, comer, close } = await pair();
    try {
      await phone.repository.rateCard((await phone.repository.getCard(comer.id))!, 'easy', at(1));
      await phone.engine.sync();
      await desktop.repository.updateCard(comer, { starred: true }, at(2));
      await desktop.engine.sync();
      await phone.repository.undoLastReview(USER, at(3));
      await phone.engine.sync();
      await desktop.engine.sync();
      for (const device of [desktop, phone]) {
        const card = (await device.repository.getCard(comer.id))!;
        expect(card).toMatchObject({ starred: true, phase: 'new', repetitions: 0 });
        expect(card.lastReviewedAt).toBeUndefined();
      }
    } finally {
      await close();
    }
  });

  it('refitting FSRS on a device that is behind does not undo a review', async () => {
    const { desktop, phone, hablar, close } = await pair();
    try {
      const rated = await phone.repository.rateCard((await phone.repository.getCard(hablar.id))!, 'easy', at(1));
      await phone.engine.sync();
      const weights = FSRS_DEFAULT_PARAMETERS.map((weight, index) => (index < 4 ? weight * 1.5 : weight));
      expect(await desktop.repository.recomputeFsrsMemory(USER, weights)).toBe(1);
      await desktop.engine.sync();
      await phone.engine.sync();
      for (const device of [desktop, phone]) {
        expect(await device.repository.getCard(hablar.id)).toMatchObject({
          repetitions: 2, nextReview: rated.nextReview, stability: rated.stability,
        });
      }
    } finally {
      await close();
    }
  });

  it('refitting FSRS reaches the other device when there is nothing newer', async () => {
    const { desktop, phone, hablar, close } = await pair();
    try {
      const weights = FSRS_DEFAULT_PARAMETERS.map((weight, index) => (index < 4 ? weight * 1.5 : weight));
      await desktop.repository.recomputeFsrsMemory(USER, weights);
      const refitted = (await desktop.repository.getCard(hablar.id))!;
      expect(refitted.stability).not.toBe(hablar.stability);
      await desktop.engine.sync();
      await phone.engine.sync();
      expect((await phone.repository.getCard(hablar.id))?.stability).toBe(refitted.stability);
    } finally {
      await close();
    }
  });

  it('a deck renamed on a device that is behind keeps its real card count', async () => {
    const { desktop, phone, deck, close } = await pair();
    try {
      await desktop.repository.addCard(USER, deck, 'dormir', 'to sleep');
      await desktop.engine.sync();
      const behind = (await phone.repository.getDeck(deck.id))!;
      expect(behind.cardCount).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await phone.repository.renameDeck(behind, 'Renamed');
      await phone.engine.sync();
      await desktop.engine.sync();
      for (const device of [desktop, phone]) {
        expect(await device.repository.getDeck(deck.id)).toMatchObject({ name: 'Renamed', cardCount: 3 });
      }
    } finally {
      await close();
    }
  });
});

describe('interrupted syncs', () => {
  it('a cycle caught by an account switch leaves the old account alone', async () => {
    const mine = new FakeServer();
    const theirs = new FakeServer();
    theirs.seeds = 10; // so the two collections have different epochs
    theirs.reseed({ decks: [], cards: [], reviewEvents: [] });
    let signedIn = mine;
    const { repository, close } = await createTestRepository();
    const remote = {
      state: () => signedIn.remote().state(),
      seed: (...args) => signedIn.remote().seed(...args),
      push: (...args) => signedIn.remote().push(...args),
      pull: (...args) => signedIn.remote().pull(...args),
      getSettings: () => signedIn.remote().getSettings(),
      putSettings: (settings) => signedIn.remote().putSettings(settings),
    } as SyncRemote;
    const engine = new SyncEngine({
      repository, userId: USER, cloudEnabled: true, remote: async () => remote, canSeed: true,
      onStatus: () => {}, pushIntervalMs: 60_000_000,
    });
    try {
      const { deck } = await studied(repository);
      await engine.start();
      await repository.addCard(USER, deck, 'gato', 'cat');
      // The account changes while the push is on its way.
      const push = remote.push;
      remote.push = (...args) => {
        engine.dispose();
        signedIn = theirs;
        return push(...args);
      };
      await engine.sync();

      expect(await repository.listAllCards(USER)).toHaveLength(3);
      expect((await repository.getSyncMeta(USER)).epoch).toBe('epoch-1');
      expect(theirs.cards.size).toBe(0);
      expect(await repository.countPending(USER)).toBeGreaterThan(0);
    } finally {
      engine.dispose();
      await close();
    }
  });

  it('a failed batch does not send the ones before it again', async () => {
    const server = new FakeServer();
    const device = await setup(server, true);
    try {
      const { comer } = await studied(device.repository);
      await device.engine.start();
      await device.repository.saveCards(
        Array.from({ length: PUSH_BATCH * 2 }, (_, i) => ({
          ...comer, id: `bulk-${i}`, front: `word ${i}`, syncStatus: 'pending' as const,
        })),
      );
      const real = server.remote.bind(server);
      const sizes: number[] = [];
      const flaky = { ...real(), push: async (epoch: string, records: SyncRecords) => {
        sizes.push(records.cards.length);
        if (sizes.length === 2) throw new Error('network');
        return real().push(epoch, records);
      } };
      const engine = new SyncEngine({
        repository: device.repository, userId: USER, cloudEnabled: true, remote: async () => flaky, canSeed: true,
        onStatus: () => {}, pushIntervalMs: 60_000_000,
      });
      try {
        await engine.start();
        expect(await device.repository.countPending(USER)).toBe(PUSH_BATCH);
        await engine.sync();
        expect(sizes).toEqual([PUSH_BATCH, PUSH_BATCH, PUSH_BATCH]);
        expect(await device.repository.countPending(USER)).toBe(0);
      } finally {
        engine.dispose();
      }
    } finally {
      await device.close();
    }
  });
});

describe('sync remote', () => {
  it('sends nothing once a different account is signed in', async () => {
    const fetch = jest.fn();
    const remote = createSyncRemote('https://sync.test', {
      userId: USER,
      idToken: async (userId) => (userId === 'someone-else' ? 'token' : null),
      fetch,
    });
    await expect(remote.pull('e1')).rejects.toThrow('Sign in to sync.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('gives up on a request that never answers, so the next cycle can run', async () => {
    const remote = createSyncRemote('https://sync.test', {
      timeoutMs: 20,
      idToken: async () => 'token',
      fetch: () => new Promise<Response>(() => {}),
    });
    await expect(remote.state()).rejects.toBeInstanceOf(SyncTimeoutError);
  });

  it('gives up when the sign-in token never arrives either', async () => {
    const remote = createSyncRemote('https://sync.test', {
      timeoutMs: 20,
      idToken: () => new Promise<string>(() => {}),
      fetch: async () => new Response('{}'),
    });
    await expect(remote.pull('e1')).rejects.toBeInstanceOf(SyncTimeoutError);
  });

  it('a timeout reads as offline to the engine, not as an error to act on', async () => {
    const { repository, close } = await createTestRepository();
    const statuses: SyncStatus[] = [];
    const engine = new SyncEngine({
      repository,
      userId: USER,
      cloudEnabled: true,
      remote: async () =>
        createSyncRemote('https://sync.test', {
          timeoutMs: 20,
          idToken: async () => 'token',
          fetch: () => new Promise<Response>(() => {}),
        }),
      canSeed: true,
      onStatus: (status) => statuses.push(status),
      pushIntervalMs: 60_000_000,
    });
    try {
      await engine.start();
      expect(statuses.at(-1)).toMatchObject({ state: 'offline', error: null });
    } finally {
      engine.dispose();
      await close();
    }
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
