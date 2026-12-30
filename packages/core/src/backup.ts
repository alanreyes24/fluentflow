import {
  CARD_SCHEDULE_FIELDS,
  recomputeCardCounts,
  resolveCardConflict,
  resolveConflict,
  type Resolution,
} from './sync/merge.js';
import { normalizeCard } from './scheduler.js';
import type { Card, Deck, IsoDate, ReviewEvent } from './types.js';
import { parseCards, parseDecks, parseReviewEvents, type InvalidRecord } from './validate.js';

/**
 * Backup files: every live deck and card, and the whole review history.
 *
 * Sync is not a backup, because it copies a deletion to every device. Restoring
 * therefore treats a deletion differently from any other change:
 *
 *  - A record that was deleted since the backup comes back, stamped later than
 *    its deletion so that it also wins on the server and on other devices.
 *  - A record that is still here is merged exactly as sync would merge it, so
 *    an old backup never undoes a newer review or edit.
 *  - Nothing is ever removed.
 */

const FORMAT = 'fluentflow-backup';
const VERSION = 1;

export interface CollectionRecords {
  decks: Deck[];
  cards: Card[];
  reviewEvents: ReviewEvent[];
}

export interface Backup extends CollectionRecords {
  createdAt: IsoDate;
  /** The account the backup was made from. */
  userId: string;
  /** Records in the file that cannot be used, and why. */
  invalid: InvalidRecord[];
}

export type BackupErrorCode =
  /** Not a backup, or a damaged one. */
  | 'unreadable'
  /** Made by a newer version of the app. */
  | 'newer-version'
  /** Its cards belong to an account on this device that is not signed in. */
  | 'other-account';

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode) {
    super(`Backup cannot be restored: ${code}.`);
    this.name = 'BackupError';
    this.code = code;
  }
}

/** The contents of a backup file. Deleted decks, and deleted cards, are left out. */
export function serializeBackup(userId: string, records: CollectionRecords, now: Date = new Date()): string {
  const live = records.decks.filter((deck) => !deck.deleted);
  const deckIds = new Set(live.map((deck) => deck.id));
  const cards = records.cards.filter((card) => !card.deleted && deckIds.has(card.deckId));
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    createdAt: now.toISOString(),
    userId,
    decks: recomputeCardCounts(live, cards),
    cards,
    reviewEvents: records.reviewEvents,
  });
}

/** Read a backup file. Throws {@link BackupError} when it is not a usable one. */
export function parseBackup(contents: string): Backup {
  let raw: Record<string, unknown> | null;
  try {
    raw = JSON.parse(contents) as Record<string, unknown> | null;
  } catch {
    throw new BackupError('unreadable');
  }
  if (raw?.format !== FORMAT || typeof raw.version !== 'number') throw new BackupError('unreadable');
  if (raw.version > VERSION) throw new BackupError('newer-version');
  const { userId, createdAt, decks, cards, reviewEvents } = raw;
  if (
    typeof userId !== 'string' ||
    typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
    !Array.isArray(decks) || !Array.isArray(cards) || !Array.isArray(reviewEvents)
  ) {
    throw new BackupError('unreadable');
  }

  const invalid: InvalidRecord[] = [];
  const goodDecks = parseDecks(decks, userId, Infinity, invalid).filter((deck) => !deck.deleted);
  const deckIds = new Set(goodDecks.map((deck) => deck.id));
  const goodCards = parseCards(cards, userId, Infinity, invalid).filter((card) => {
    if (card.deleted) return false;
    if (deckIds.has(card.deckId)) return true;
    invalid.push({ kind: 'card', id: card.id, message: 'its deck is not in the file.' });
    return false;
  });
  return {
    userId,
    createdAt,
    decks: goodDecks,
    cards: goodCards,
    reviewEvents: parseReviewEvents(reviewEvents, userId, Infinity, invalid),
    invalid,
  };
}

/**
 * The same backup for a different account, under new ids.
 *
 * Ids are derived rather than random, so restoring the file twice finds the
 * records from the first time instead of adding them again.
 */
export function rehomeBackup(backup: Backup, userId: string): Backup {
  const rename = (id: string) => `${id}:${userId}`;
  return {
    ...backup,
    userId,
    decks: backup.decks.map((deck) => ({ ...deck, id: rename(deck.id) })),
    cards: backup.cards.map((card) => ({ ...card, id: rename(card.id), deckId: rename(card.deckId) })),
    reviewEvents: backup.reviewEvents.map((event) => ({
      ...event,
      eventId: rename(event.eventId),
      cardId: rename(event.cardId),
    })),
  };
}

export interface RestorePlan extends CollectionRecords {
  summary: RestoreSummary;
}

export interface RestoreSummary {
  /** Decks and cards that were deleted or missing, and are back. */
  decksRestored: number;
  cardsRestored: number;
  /** Decks and cards still here that the backup had a newer version of. */
  updated: number;
  /** Answers added to the review history. */
  reviewsRestored: number;
}

/**
 * Work out what restoring `backup` over `current` has to write.
 *
 * `current` is everything the device holds for `userId`, deleted records
 * included. The result holds only records that change.
 */
export function planRestore(
  backup: CollectionRecords,
  current: CollectionRecords,
  userId: string,
  now: Date = new Date(),
): RestorePlan {
  const summary: RestoreSummary = { decksRestored: 0, cardsRestored: 0, updated: 0, reviewsRestored: 0 };
  const own = <T extends { userId: string; syncStatus: string }>(record: T): T => ({
    ...record,
    userId,
    syncStatus: 'pending',
  });

  const currentDecks = new Map(current.decks.map((deck) => [deck.id, deck]));
  const decks: Deck[] = [];
  for (const saved of unique(backup.decks.map(own), (deck) => deck.id)) {
    const existing = currentDecks.get(saved.id);
    if (!existing || existing.deleted) {
      summary.decksRestored++;
      decks.push(existing ? { ...saved, lastModified: after(existing.lastModified, now) } : saved);
      continue;
    }
    // The count is worked out from the cards, so it is not a difference.
    const change = changeOver(existing, { ...saved, cardCount: existing.cardCount }, resolveConflict);
    if (!change) continue;
    summary.updated++;
    decks.push(own(change));
  }

  const liveDecks = new Set([
    ...current.decks.filter((deck) => !deck.deleted).map((deck) => deck.id),
    ...backup.decks.map((deck) => deck.id),
  ]);
  const currentCards = new Map(current.cards.map((card) => [card.id, card]));
  const cards: Card[] = [];
  for (const saved of unique(backup.cards.map(own), (card) => card.id)) {
    const existing = currentCards.get(saved.id);
    if (!existing) {
      summary.cardsRestored++;
      cards.push(saved);
      continue;
    }
    let card = existing.deleted
      ? stamp(undelete(existing, saved), existing, now)
      : changeOver(normalizeCard(existing), saved, resolveCardConflict);
    // Moved, after the backup, to a deck that has since been deleted: without
    // this it would be a card in no deck.
    if (!liveDecks.has((card ?? existing).deckId)) {
      card = stamp({ ...(card ?? existing), deckId: saved.deckId }, existing, now);
    }
    if (!card) continue;
    if (existing.deleted) summary.cardsRestored++;
    else summary.updated++;
    cards.push(own(card));
  }

  const currentEvents = new Map(current.reviewEvents.map((event) => [event.eventId, event]));
  const reviewEvents = unique(backup.reviewEvents.map(own), (event) => event.eventId).filter((event) => {
    const existing = currentEvents.get(event.eventId);
    if (!existing) summary.reviewsRestored++;
    // A known answer never changes, except that it can have been undone.
    return !existing || (event.undone && !existing.undone);
  });

  return { decks, cards, reviewEvents, summary };
}

/**
 * A deleted card as it should come back. Deleting keeps the card's fields and
 * the times its two halves last changed, so what was done between the backup
 * and the deletion is not lost: the halves merge as they would in sync.
 *
 * A card without those times cannot say when it last changed before it was
 * deleted. Its content comes from the backup, and its schedule from whichever
 * copy was answered last.
 */
function undelete(gone: Card, saved: Card): Card {
  const { deleted: _deleted, contentModified, scheduleModified, ...rest } = gone;
  if (contentModified && scheduleModified) {
    const lastModified =
      Date.parse(contentModified) > Date.parse(scheduleModified) ? contentModified : scheduleModified;
    return resolveCardConflict({ ...rest, contentModified, scheduleModified, lastModified }, saved).record;
  }
  if (time(rest.lastReviewedAt) <= time(saved.lastReviewedAt)) return saved;
  const schedule = Object.fromEntries(CARD_SCHEDULE_FIELDS.map((field) => [field, rest[field]]));
  return { ...saved, ...schedule };
}

/** Mark both halves of a card as changed now, and later than `replaced`. */
function stamp(card: Card, replaced: Card, now: Date): Card {
  const at = after(replaced.lastModified, now);
  return { ...card, lastModified: at, contentModified: at, scheduleModified: at };
}

/** Now, or just after `previous` when that is ahead of this device's clock. */
function after(previous: IsoDate, now: Date): IsoDate {
  return new Date(Math.max(now.getTime(), time(previous) + 1)).toISOString();
}

/** What a live record becomes when the backup's copy is merged in, or null if it stays. */
function changeOver<T extends { id: string; lastModified: IsoDate }>(
  existing: T,
  saved: T,
  resolve: (local: T, remote: T) => Resolution<T>,
): T | null {
  // The backup is the incoming side, so `remote` means the device's copy stands.
  const { winner, record } = resolve(saved, existing);
  return winner === 'local' ? record : null;
}

function time(value: IsoDate | undefined): number {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function unique<T>(records: T[], key: (record: T) => string): T[] {
  return [...new Map(records.map((record) => [key(record), record])).values()];
}
