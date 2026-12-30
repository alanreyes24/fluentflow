import {
  mergeSettings,
  resolveCardConflict,
  resolveConflict,
  type Card,
  type Deck,
  type Resolution,
  type ReviewEvent,
  type UserSettings,
} from '@fluentflow/core';
import {
  EndpointMissingError,
  EpochMismatchError,
  type InvalidRecord,
  type SyncRecords,
  type SyncRemote,
} from '../../src/sync/remote';

/**
 * A sync server that follows the same rules as apps/server: one epoch per
 * collection, a version cursor, and last-write-wins that hands back the
 * server's copy when it wins.
 */
export class FakeServer {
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

export function synced<T extends { syncStatus?: string }>(record: T): T {
  return { ...record, syncStatus: 'synced' };
}
