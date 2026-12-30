import { MAX_DESIRED_RETENTION, MIN_DESIRED_RETENTION } from './fsrs.js';
import { CARD_LIMITS } from './limits.js';
import { normalizeCard } from './scheduler.js';
import { SETTING_KEYS, isSettingValue, type UserSettings } from './sync/settings.js';
import {
  RATING_NAMES,
  SCHEDULER_ALGORITHMS,
  TARGET_LANGUAGES,
  type Card,
  type CardPhase,
  type Deck,
  type RatingName,
  type ReviewEvent,
  type SchedulerAlgorithm,
  type TargetLanguage,
} from './types.js';

/**
 * Validation of records from outside: a client's upload to the sync server, or
 * a backup file being restored.
 *
 * Everything a client uploads is untrusted, including `userId`: a caller could
 * otherwise write records into somebody else's namespace, or store a card whose
 * `interval` is a string and quietly corrupt the scheduler on every device that
 * later syncs it down. Validation is strict and total — unknown fields are
 * dropped rather than passed through.
 */

export class ValidationError extends Error {
  readonly details: string[];
  constructor(details: string[]) {
    super(details[0] ?? 'Invalid request body.');
    this.name = 'ValidationError';
    this.details = details;
  }
}

const MAX_BATCH = 5000;

/**
 * A seed uploads a whole collection in one request, so it gets a larger cap
 * than an incremental push.
 */
export const MAX_SEED_BATCH = 100_000;

/** A record that was left out of an upload because it is not acceptable. */
export interface InvalidRecord {
  kind: 'deck' | 'card' | 'reviewEvent';
  id: string;
  message: string;
}

/*
 * Each parser below refuses the whole request when a record is bad, unless it
 * is given `invalid`: then the bad records are listed there and the rest kept.
 */

export function parseDecks(input: unknown, userId: string, max = MAX_BATCH, invalid?: InvalidRecord[]): Deck[] {
  return parseArray(input, 'decks', (value, path) => parseDeck(value, userId, path), max, collect('deck', 'id', invalid));
}

export function parseCards(input: unknown, userId: string, max = MAX_BATCH, invalid?: InvalidRecord[]): Card[] {
  return parseArray(input, 'cards', (value, path) => parseCard(value, userId, path), max, collect('card', 'id', invalid));
}

export function parseReviewEvents(
  input: unknown,
  userId: string,
  max = MAX_BATCH,
  invalid?: InvalidRecord[],
): ReviewEvent[] {
  return parseArray(
    input,
    'reviewEvents',
    (value, path) => parseReviewEvent(value, userId, path),
    max,
    collect('reviewEvent', 'eventId', invalid),
  );
}

type OnInvalid = (value: unknown, path: string, message: string) => void;

function collect(kind: InvalidRecord['kind'], idKey: string, invalid?: InvalidRecord[]): OnInvalid | undefined {
  if (!invalid) return undefined;
  return (value, path, message) => {
    const recordId = (value as Record<string, unknown> | null | undefined)?.[idKey];
    invalid.push({
      kind,
      id: typeof recordId === 'string' ? recordId : '',
      // The position in the request means nothing to whoever reads this.
      message: message.startsWith(`${path}.`) ? message.slice(path.length + 1) : message,
    });
  };
}

/**
 * Account settings. Each setting is optional; an unknown one is dropped and a
 * bad value is refused, so one device cannot store a theme no other device
 * understands.
 */
export function parseSettings(input: unknown): UserSettings {
  const raw = asObject(input ?? {}, 'settings');
  const parsed: Record<string, { value: unknown; updatedAt: string }> = {};
  const errors: string[] = [];
  for (const key of SETTING_KEYS) {
    if (raw[key] === undefined || raw[key] === null) continue;
    const path = `settings.${key}`;
    try {
      const entry = asObject(raw[key], path);
      if (!isSettingValue(key, entry.value)) {
        throw new ValidationError([`${path}.value is not a valid ${key}.`]);
      }
      parsed[key] = { value: entry.value, updatedAt: isoDate(entry.updatedAt, `${path}.updatedAt`) };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length > 0) throw new ValidationError(errors);
  return parsed as UserSettings;
}

function parseReviewEvent(value: unknown, userId: string, path: string): ReviewEvent {
  const raw = asObject(value, path);
  return {
    eventId: id(raw.eventId, `${path}.eventId`),
    cardId: id(raw.cardId, `${path}.cardId`),
    userId,
    rating: oneOf<RatingName>(raw.rating, RATING_NAMES, `${path}.rating`),
    interval: number(raw.interval, `${path}.interval`, 0, 36500),
    easeFactor: number(raw.easeFactor, `${path}.easeFactor`, 1.3, 10),
    reviewedAt: isoDate(raw.reviewedAt, `${path}.reviewedAt`),
    syncStatus: 'synced',
    ...(raw.undone === true ? { undone: true } : {}),
  };
}

function parseDeck(value: unknown, userId: string, path: string): Deck {
  const raw = asObject(value, path);
  return {
    id: id(raw.id, `${path}.id`),
    // The token decides the owner, never the payload.
    userId,
    name: text(raw.name, `${path}.name`, 1),
    language: language(raw.language, `${path}.language`),
    newCardsPerDay:
      raw.newCardsPerDay === null
        ? null
        : integer(raw.newCardsPerDay ?? 20, `${path}.newCardsPerDay`, 0),
    maxReviewsPerDay:
      raw.maxReviewsPerDay === null
        ? null
        : integer(raw.maxReviewsPerDay ?? 50, `${path}.maxReviewsPerDay`, 1),
    reverseCards: raw.reverseCards === true,
    showExamples: raw.showExamples !== false,
    showGrammarNotes: raw.showGrammarNotes !== false,
    showRelatedWords: raw.showRelatedWords !== false,
    ...(raw.scheduler === undefined || raw.scheduler === null
      ? {}
      : {
          scheduler: oneOf<SchedulerAlgorithm>(raw.scheduler, SCHEDULER_ALGORITHMS, `${path}.scheduler`),
        }),
    ...(raw.desiredRetention === undefined || raw.desiredRetention === null
      ? {}
      : {
          desiredRetention: number(
            raw.desiredRetention,
            `${path}.desiredRetention`,
            MIN_DESIRED_RETENTION,
            MAX_DESIRED_RETENTION,
          ),
        }),
    cardCount: integer(raw.cardCount ?? 0, `${path}.cardCount`, 0),
    createdAt: isoDate(raw.createdAt, `${path}.createdAt`),
    lastModified: isoDate(raw.lastModified, `${path}.lastModified`),
    syncStatus: 'synced',
    ...(raw.deleted === true ? { deleted: true } : {}),
  };
}

/**
 * A deleted card's content no longer matters, so it is cut to size rather than
 * refused: otherwise a card that is too long could never be deleted elsewhere.
 */
function cutToSize(raw: Record<string, unknown>): Record<string, unknown> {
  const cut = { ...raw };
  for (const field of ['front', 'back']) {
    const value = raw[field];
    if (typeof value === 'string') cut[field] = value.trim().slice(0, CARD_LIMITS.text);
  }
  const lists = { ...CARD_LIMITS, exampleTranslations: CARD_LIMITS.examples };
  for (const field of ['examples', 'exampleTranslations', 'grammarNotes', 'relatedWords', 'tags'] as const) {
    const value = raw[field];
    if (Array.isArray(value)) {
      cut[field] = value.map((item) => (typeof item === 'string' ? item.trim().slice(0, lists[field].length) : item));
    }
  }
  return cut;
}

function parseCard(value: unknown, userId: string, path: string): Card {
  const given = asObject(value, path);
  const raw = given.deleted === true ? cutToSize(given) : given;
  return normalizeCard({
    id: id(raw.id, `${path}.id`),
    deckId: id(raw.deckId, `${path}.deckId`),
    userId,
    front: text(raw.front, `${path}.front`, 1),
    back: text(raw.back, `${path}.back`, 1),
    language: language(raw.language, `${path}.language`),
    examples: stringList(raw.examples, `${path}.examples`, CARD_LIMITS.examples),
    exampleTranslations: stringList(raw.exampleTranslations, `${path}.exampleTranslations`, CARD_LIMITS.examples),
    grammarNotes: stringList(raw.grammarNotes, `${path}.grammarNotes`, CARD_LIMITS.grammarNotes),
    relatedWords: stringList(raw.relatedWords, `${path}.relatedWords`, CARD_LIMITS.relatedWords),
    tags: stringList(raw.tags, `${path}.tags`, CARD_LIMITS.tags),
    interval: number(raw.interval, `${path}.interval`, 0, 36500),
    easeFactor: number(raw.easeFactor, `${path}.easeFactor`, 1.3, 10),
    repetitions: integer(raw.repetitions ?? 0, `${path}.repetitions`, 0),
    // The scheduler fields are optional on the wire: a client that predates
    // them still syncs, and the normalizeCard() wrapper reconstructs the phase
    // it left out.
    ...(raw.phase === undefined
      ? {}
      : {
          phase: oneOf<CardPhase>(
            raw.phase,
            ['new', 'learning', 'review', 'relearning'],
            `${path}.phase`,
          ),
        }),
    lapses: integer(raw.lapses ?? 0, `${path}.lapses`, 0),
    learningStep: integer(raw.learningStep ?? 0, `${path}.learningStep`, 0),
    ...(raw.leech === true ? { leech: true } : {}),
    // FSRS memory state: optional, since cards from older clients have none.
    ...(raw.stability === undefined || raw.stability === null
      ? {}
      : { stability: number(raw.stability, `${path}.stability`, 0.001, 36500) }),
    ...(raw.difficulty === undefined || raw.difficulty === null
      ? {}
      : { difficulty: number(raw.difficulty, `${path}.difficulty`, 1, 10) }),
    ...(raw.lastReviewedAt === undefined || raw.lastReviewedAt === null
      ? {}
      : { lastReviewedAt: isoDate(raw.lastReviewedAt, `${path}.lastReviewedAt`) }),
    ...(raw.introducedAt === undefined
      ? {}
      : { introducedAt: isoDate(raw.introducedAt, `${path}.introducedAt`) }),
    ...(raw.dueDay === undefined ? {} : { dueDay: text(raw.dueDay, `${path}.dueDay`, 10, 10) }),
    ...(raw.buriedUntil === undefined
      ? {}
      : { buriedUntil: text(raw.buriedUntil, `${path}.buriedUntil`, 10, 10) }),
    starred: raw.starred === true,
    ...(raw.suspended === true ? { suspended: true } : {}),
    nextReview: isoDate(raw.nextReview, `${path}.nextReview`),
    status: oneOf(raw.status, ['new', 'learning', 'mastered'], `${path}.status`),
    lastModified: isoDate(raw.lastModified, `${path}.lastModified`),
    // Absent from clients that predate them; see resolveCardConflict in core.
    ...(raw.contentModified === undefined || raw.contentModified === null
      ? {}
      : { contentModified: isoDate(raw.contentModified, `${path}.contentModified`) }),
    ...(raw.scheduleModified === undefined || raw.scheduleModified === null
      ? {}
      : { scheduleModified: isoDate(raw.scheduleModified, `${path}.scheduleModified`) }),
    syncStatus: 'synced',
    ...(raw.deleted === true ? { deleted: true } : {}),
  });
}

function parseArray<T>(
  input: unknown,
  field: string,
  parse: (v: unknown, path: string) => T,
  max: number,
  onInvalid?: OnInvalid,
): T[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ValidationError([`${field} must be an array.`]);
  if (input.length > max) {
    throw new ValidationError([`${field} may not exceed ${max} records per request.`]);
  }

  const errors: string[] = [];
  const parsed: T[] = [];
  input.forEach((value, index) => {
    const path = `${field}[${index}]`;
    try {
      parsed.push(parse(value, path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (onInvalid) onInvalid(value, path, message);
      else errors.push(message);
    }
  });

  // Report several problems at once; fixing them one round-trip at a time is
  // miserable when a client is uploading thousands of imported cards.
  if (errors.length > 0) throw new ValidationError(errors.slice(0, 10));
  return parsed;
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError([`${path} must be an object.`]);
  }
  return value as Record<string, unknown>;
}

function id(value: unknown, path: string): string {
  const parsed = text(value, path, 1, 200);
  if (!/^[\w:.-]+$/.test(parsed)) {
    throw new ValidationError([`${path} may only contain letters, digits, "-", "_", "." and ":".`]);
  }
  return parsed;
}

function text(value: unknown, path: string, min = 0, max: number = CARD_LIMITS.text): string {
  if (typeof value !== 'string') throw new ValidationError([`${path} must be a string.`]);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new ValidationError([`${path} must not be empty.`]);
  if (trimmed.length > max) {
    throw new ValidationError([`${path} must be at most ${max} characters.`]);
  }
  return trimmed;
}

function language(value: unknown, path: string): TargetLanguage {
  return oneOf(value, TARGET_LANGUAGES as readonly string[], path) as TargetLanguage;
}

function oneOf<T extends string>(value: unknown, allowed: readonly string[], path: string): T {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new ValidationError([`${path} must be one of: ${allowed.join(', ')}.`]);
  }
  return value as T;
}

function number(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError([`${path} must be a finite number.`]);
  }
  if (value < min || value > max) {
    throw new ValidationError([`${path} must be between ${min} and ${max}.`]);
  }
  return value;
}

function integer(value: unknown, path: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new ValidationError([`${path} must be an integer of at least ${min}.`]);
  }
  return value;
}

function isoDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new ValidationError([`${path} must be an ISO-8601 date string.`]);
  }
  return new Date(value).toISOString();
}

function stringList(value: unknown, path: string, limit: { items: number; length: number }): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError([`${path} must be an array of strings.`]);
  return value.slice(0, limit.items).map((item, index) => text(item, `${path}[${index}]`, 0, limit.length));
}
