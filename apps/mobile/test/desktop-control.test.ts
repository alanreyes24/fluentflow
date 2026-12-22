import { createControlHandler, type ControlContext } from '../src/state/desktop-control';
import type { SyncStatus } from '../src/sync/engine';
import { createTestRepository } from './fakes/database';

/** The page's answers to `npm run cli`, against a real SQLite repository. */

const USER = { id: 'u1', email: 'learner@example.com', anonymous: false };
const IDLE: SyncStatus = { state: 'idle', pending: 0, lastSyncedAt: null, error: null };

describe('desktop control', () => {
  it('reports the account, sync state and what is queued, by kind', async () => {
    const { repository, close } = await createTestRepository();
    try {
      const deck = await repository.createDeck(USER.id, 'Spanish', 'es');
      const card = await repository.addCard(USER.id, deck, 'hablar', 'to speak');
      await repository.rateCard(card, 'good');
      const context: ControlContext = {
        repository,
        user: USER,
        cloudAvailable: true,
        decks: await repository.listDecks(USER.id),
        sync: IDLE,
        runSync: async () => IDLE,
      };
      const status = (await createControlHandler(() => context)('status')) as Record<string, any>;
      expect(status.user).toEqual(USER);
      expect(status.sync).toEqual(IDLE);
      expect(status.pending).toEqual({ decks: 1, cards: 1, reviews: 1, settings: [] });
      expect(status.deckCount).toBe(1);
    } finally {
      await close();
    }
  });

  it('lists each deck with the same due count the Decks screen shows', async () => {
    const { repository, close } = await createTestRepository();
    try {
      const deck = await repository.createDeck(USER.id, 'Spanish', 'es');
      await repository.addCard(USER.id, deck, 'hablar', 'to speak');
      await repository.addCard(USER.id, deck, 'comer', 'to eat');
      const decks = await repository.listDecks(USER.id);
      const context: ControlContext = {
        repository,
        user: USER,
        cloudAvailable: true,
        decks,
        sync: IDLE,
        runSync: async () => IDLE,
      };
      const result = (await createControlHandler(() => context)('decks')) as Record<string, any>;
      const queue = await repository.studyQueue(deck.id, new Date(), 200, decks[0]!.newCardsPerDay, decks[0]!.maxReviewsPerDay);
      expect(result.decks).toHaveLength(1);
      expect(result.decks[0]).toMatchObject({ name: 'Spanish', new: 2, due: queue.cards.length });
      expect(result.due).toBe(queue.cards.length);
      expect(result.streak).toMatchObject({ current: 0 });
    } finally {
      await close();
    }
  });

  it('sets a deck\'s daily limits, pausing new cards at 0, and refuses bad ones', async () => {
    const { repository, close } = await createTestRepository();
    try {
      const deck = await repository.createDeck(USER.id, 'Spanish', 'es');
      await repository.addCard(USER.id, deck, 'hablar', 'to speak');
      const runSync = jest.fn(async () => IDLE);
      const handle = createControlHandler(() => ({
        repository, user: USER, cloudAvailable: true, decks: [deck], sync: IDLE, runSync,
      }));
      await expect(handle('limits', { deck: 'Spanish', new: -1 })).rejects.toThrow(/--new/);
      await expect(handle('limits', { deck: 'Spanish', reviews: 0 })).rejects.toThrow(/--reviews/);
      await expect(handle('limits', { deck: 'French' })).rejects.toThrow(/No deck/);
      expect(runSync).not.toHaveBeenCalled();

      expect(await handle('limits', { deck: 'Spanish', new: 0, reviews: 100 }))
        .toEqual({ deck: 'Spanish', newCardsPerDay: 0, maxReviewsPerDay: 100 });
      const saved = (await repository.getDeck(deck.id))!;
      expect(saved).toMatchObject({ newCardsPerDay: 0, maxReviewsPerDay: 100 });
      expect(await repository.dueCards(deck.id, new Date(), 200, saved.newCardsPerDay, saved.maxReviewsPerDay)).toEqual([]);
      expect(runSync).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });

  it('refuses commands it does not know, and a sync with no engine says why', async () => {
    const context: ControlContext = {
      repository: null,
      user: { id: 'local', email: null, anonymous: true },
      cloudAvailable: true,
      decks: [],
      sync: IDLE,
      runSync: async () => null,
    };
    const handle = createControlHandler(() => context);
    await expect(handle('deleteEverything')).rejects.toThrow(/Unknown command "deleteEverything"/);
    await expect(handle('sync')).rejects.toThrow(/local account/);
  });
});
