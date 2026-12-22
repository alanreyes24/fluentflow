import { randomUUID } from 'node:crypto';
import type { Card, Deck, ReviewEvent, UserSettings } from '@fluentflow/core';
import { mergeSettings, resolveCardConflict, resolveConflict, type Resolution } from '@fluentflow/core';
import {
  EpochError,
  parseCursor,
  toStored,
  type PushResult,
  type SpeechSource,
  type Store,
  type SyncChanges,
  type SyncRecords,
} from './types.ts';

/**
 * In-memory store used in local mode and by the test suite. Same semantics as
 * the Postgres store: epochs, per-user versions and last-write-wins.
 */

interface Versioned<T> {
  record: T;
  version: number;
}

interface UserData {
  epoch: string;
  version: number;
  decks: Map<string, Versioned<Deck>>;
  cards: Map<string, Versioned<Card>>;
  reviewEvents: Map<string, Versioned<ReviewEvent>>;
}

export class MemoryStore implements Store {
  private readonly users = new Map<string, UserData>();
  private readonly settings = new Map<string, UserSettings>();
  private readonly speechClips = new Map<string, Uint8Array>();

  async getSpeechClip(key: string): Promise<Uint8Array | null> {
    return this.speechClips.get(key) ?? null;
  }

  async putSpeechClip(key: string, audio: Uint8Array): Promise<void> {
    if (!this.speechClips.has(key)) this.speechClips.set(key, audio);
  }

  private readonly serverValues = new Map<string, string>();

  async getServerValue(name: string): Promise<string | null> {
    return this.serverValues.get(name) ?? null;
  }

  async setServerValue(name: string, value: string): Promise<void> {
    this.serverValues.set(name, value);
  }

  async listSpeechSources(languages: string[]): Promise<SpeechSource[]> {
    const sources: SpeechSource[] = [];
    for (const [userId, data] of this.users) {
      for (const { record: card } of data.cards.values()) {
        if (card.deleted || !languages.includes(card.language) || !card.front.trim()) continue;
        sources.push({ userId, text: card.front, language: card.language, suspended: Boolean(card.suspended), nextReview: card.nextReview });
      }
    }
    return sources;
  }

  async listUserIds(): Promise<string[]> {
    return [...this.users.keys()];
  }

  async existingSpeechClips(keys: string[]): Promise<Set<string>> {
    return new Set(keys.filter((key) => this.speechClips.has(key)));
  }

  async getEpoch(userId: string): Promise<string | null> {
    return this.users.get(userId)?.epoch ?? null;
  }

  async seed(
    userId: string,
    records: SyncRecords,
    replaces: string | null = null,
  ): Promise<{ epoch: string; cursor: string }> {
    const previous = this.users.get(userId);
    if ((previous?.epoch ?? null) !== replaces) throw new EpochError(previous?.epoch ?? null);
    const data: UserData = {
      epoch: randomUUID(),
      version: (previous?.version ?? 0) + 1,
      decks: new Map(),
      cards: new Map(),
      reviewEvents: new Map(),
    };
    for (const deck of records.decks) data.decks.set(deck.id, { record: toStored(deck), version: data.version });
    for (const card of records.cards) data.cards.set(card.id, { record: toStored(card), version: data.version });
    for (const event of records.reviewEvents) {
      data.reviewEvents.set(event.eventId, { record: toStored(event), version: data.version });
    }
    this.users.set(userId, data);
    return { epoch: data.epoch, cursor: String(data.version) };
  }

  async push(userId: string, epoch: string, records: SyncRecords): Promise<PushResult> {
    const data = this.current(userId, epoch);
    const version = data.version + 1;
    let wrote = false;

    const rejectedDecks = upsert(data.decks, records.decks, resolveConflict, version, () => (wrote = true));
    const rejectedCards = upsert(data.cards, records.cards, resolveCardConflict, version, () => (wrote = true));
    for (const event of records.reviewEvents) {
      // Known events never change, except that one can be marked undone.
      const known = data.reviewEvents.get(event.eventId);
      if (known && (known.record.undone || !event.undone)) continue;
      data.reviewEvents.set(event.eventId, { record: toStored(event), version });
      wrote = true;
    }

    if (wrote) data.version = version;
    return { rejected: { decks: rejectedDecks, cards: rejectedCards } };
  }

  async pull(userId: string, epoch: string, since?: string): Promise<SyncChanges> {
    const data = this.current(userId, epoch);
    const after = parseCursor(since);
    const newer = <T>(map: Map<string, Versioned<T>>) =>
      [...map.values()].filter((entry) => entry.version > after).map((entry) => entry.record);
    return {
      decks: newer(data.decks),
      cards: newer(data.cards),
      reviewEvents: newer(data.reviewEvents),
      cursor: String(data.version),
    };
  }

  async getSettings(userId: string): Promise<UserSettings> {
    return this.settings.get(userId) ?? {};
  }

  async mergeSettings(userId: string, incoming: UserSettings): Promise<UserSettings> {
    const merged = mergeSettings(this.settings.get(userId) ?? {}, incoming);
    this.settings.set(userId, merged);
    return merged;
  }

  async check(): Promise<void> {}

  async close(): Promise<void> {
    this.users.clear();
    this.settings.clear();
    this.speechClips.clear();
  }

  private current(userId: string, epoch: string): UserData {
    const data = this.users.get(userId);
    if (!data || data.epoch !== epoch) throw new EpochError(data?.epoch ?? null);
    return data;
  }
}

function upsert<T extends { id: string; lastModified: string; syncStatus?: string }>(
  target: Map<string, Versioned<T>>,
  records: T[],
  resolve: (incoming: T, stored: T) => Resolution<T>,
  version: number,
  onWrite: () => void,
): T[] {
  const rejected: T[] = [];
  for (const incoming of records) {
    let record = toStored(incoming);
    const existing = target.get(record.id);
    if (existing) {
      const resolution = resolve(record, existing.record);
      if (resolution.winner === 'remote') {
        // Identical re-uploads are not rejections, just no-ops.
        if (resolution.conflicted) rejected.push(existing.record);
        continue;
      }
      record = resolution.record;
    }
    target.set(record.id, { record, version });
    onWrite();
  }
  return rejected;
}
