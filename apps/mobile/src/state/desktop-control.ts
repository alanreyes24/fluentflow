import { collectionDayKey, studyStreak, type Deck } from '@fluentflow/core';
import type { Repository } from '../db/repository';
import type { SyncStatus } from '../sync/engine';
import type { AuthUser } from './app';

/**
 * The page's half of `npm run cli`: what the desktop shell relays here, and the
 * answers. Only these commands exist — anything else is refused — and none of
 * them edits cards. `sync` does what the sync button does, and `limits` what
 * the daily limits on a deck's page do.
 */

export interface ControlContext {
  repository: Repository | null;
  user: AuthUser | null;
  cloudAvailable: boolean;
  decks: Deck[];
  /** The engine's status as last reported. */
  sync: SyncStatus;
  /** Run a sync cycle now; null when no engine is running. */
  runSync: () => Promise<SyncStatus | null>;
}

export const CONTROL_COMMANDS = ['status', 'sync', 'decks', 'limits'] as const;

export function createControlHandler(context: () => ControlContext) {
  return async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (command) {
      case 'status':
        return status(context());
      case 'sync': {
        const before = await pending(context());
        const after = await context().runSync();
        if (!after) throw new Error(syncUnavailable(context()));
        return { before, ...(await status(context(), after)) };
      }
      case 'decks':
        return decks(context(), args);
      case 'limits':
        return limits(context(), args);
      default:
        throw new Error(`Unknown command "${command}". Try: ${['app', 'logs', 'reload', ...CONTROL_COMMANDS].join(', ')}.`);
    }
  };
}

async function status(context: ControlContext, sync: SyncStatus = context.sync) {
  const { repository, user } = context;
  return {
    user: user ? { id: user.id, email: user.email, anonymous: user.anonymous } : null,
    cloudAvailable: context.cloudAvailable,
    sync,
    syncMeta: repository && user ? await repository.getSyncMeta(user.id) : null,
    pending: await pending(context),
    deckCount: context.decks.length,
  };
}

/** What is queued to upload, by kind — the sync badge only shows the total. */
async function pending({ repository, user }: ControlContext) {
  if (!repository || !user) return null;
  const [decks, cards, reviews, settings] = await Promise.all([
    repository.pendingDecks(user.id),
    repository.pendingCards(user.id),
    repository.pendingReviewEvents(user.id),
    repository.pendingSettings(user.id),
  ]);
  return {
    decks: decks.length,
    cards: cards.length,
    reviews: reviews.length,
    settings: settings ? Object.keys(settings) : [],
  };
}

/** The Decks screen's numbers: each deck's study queue and card states, and the streak. */
async function decks({ repository, user, decks: list }: ControlContext, args: Record<string, unknown>) {
  if (!repository || !user) throw new Error('Nobody is signed in, and there is no local account yet.');
  const now = new Date();
  const rows = await Promise.all(
    list.map(async (deck) => {
      const [progress, queue] = await Promise.all([
        repository.deckProgress(deck.id, now),
        repository.studyQueue(deck.id, now, 200, deck.newCardsPerDay, deck.maxReviewsPerDay),
      ]);
      return {
        id: deck.id,
        name: deck.name,
        language: deck.language,
        due: queue.cards.length,
        pendingLearning: queue.pendingLearning,
        overLimit: queue.overLimit,
        newCardsPerDay: deck.newCardsPerDay,
        maxReviewsPerDay: deck.maxReviewsPerDay,
        nextLearningAt: queue.nextLearningAt ?? null,
        new: progress.new,
        learning: progress.learning,
        mastered: progress.mastered,
        total: progress.total,
      };
    }),
  );
  const stats = args.streak === false ? null : await repository.studyStats(user.id, now);
  const today = collectionDayKey(now);
  return {
    today,
    due: rows.reduce((sum, row) => sum + row.due, 0),
    streak: stats ? studyStreak(stats.days, today) : null,
    reviewedToday: stats?.days.find((day) => day.day === today)?.reviews ?? 0,
    decks: rows,
  };
}

/** Set one deck's daily limits. `null` is unlimited; an absent one is left alone. */
async function limits(context: ControlContext, args: Record<string, unknown>) {
  const { repository, user } = context;
  if (!repository || !user) throw new Error('Nobody is signed in, and there is no local account yet.');
  const matches = (await repository.listDecks(user.id)).filter((deck) => deck.id === args.deck || deck.name === args.deck);
  if (matches.length !== 1) {
    throw new Error(matches.length ? `Several decks are called "${args.deck}"; give the id.` : `No deck called "${args.deck}".`);
  }
  let deck = matches[0]!;
  const valid = (value: unknown, minimum: number): value is number | null =>
    value === null || (typeof value === 'number' && Number.isInteger(value) && value >= minimum);
  if (args.new !== undefined && !valid(args.new, 0)) throw new Error('--new takes a whole number from 0, or "unlimited".');
  if (args.reviews !== undefined && !valid(args.reviews, 1)) throw new Error('--reviews takes a whole number from 1, or "unlimited".');
  if (args.new !== undefined) deck = await repository.setNewCardsPerDay(deck, args.new as number | null);
  if (args.reviews !== undefined) deck = await repository.setMaxReviewsPerDay(deck, args.reviews as number | null);
  if (args.new !== undefined || args.reviews !== undefined) await context.runSync();
  return { deck: deck.name, newCardsPerDay: deck.newCardsPerDay, maxReviewsPerDay: deck.maxReviewsPerDay };
}

function syncUnavailable({ user, cloudAvailable }: ControlContext): string {
  if (!cloudAvailable) return 'This build has no sync configured.';
  if (!user) return 'Nobody is signed in.';
  if (user.anonymous) return 'This is a local account; sign in to sync.';
  return 'The sync engine is not running yet.';
}
