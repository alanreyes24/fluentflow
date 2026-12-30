import type { SQLiteDatabase } from 'expo-sqlite';
import {
  BackupError,
  CARD_SCHEDULE_FIELDS,
  EMPTY_RATING_COUNTS,
  FSRS_DEFAULT_PARAMETERS,
  RATING_NAMES,
  SETTING_KEYS,
  addCollectionDays,
  buildStudyQueue,
  collectionDayKey,
  collectionDayStart,
  collectionSummary,
  convertCardToFsrs,
  createCard,
  createDeck,
  deckProgress,
  deckScheduling,
  dueCards,
  forecast,
  isInterdayLearningCard,
  isSettingValue,
  mergeSettings,
  planRestore,
  recomputeCardCounts,
  rehomeBackup,
  reviewCard,
  sameSettings,
  schedulingStateFor,
  serializeBackup,
  softDelete,
  touch,
  touchDerived,
  uuid,
  type Backup,
  type Card,
  type CollectionSummary,
  type DayCount,
  type Deck,
  type DeckProgress,
  type MissedCard,
  type RatingCounts,
  type RatingName,
  type RestoreSummary,
  type ReviewEvent,
  type ReviewHistoryEntry,
  type SettingEntry,
  type SettingKey,
  type SettingValues,
  type StudyQueue,
  type StudyDay,
  type TargetLanguage,
  type UserSettings,
} from '@fluentflow/core';
import { LOCAL_USER_ID } from '../firebase/config';

/**
 * All local reads and writes.
 *
 * Two rules hold throughout:
 *
 *  1. Every mutation stamps `lastModified` and sets `syncStatus = 'pending'`,
 *     via the core `touch` helper. A write that skips this is invisible to the
 *     sync engine and silently never leaves the device.
 *  2. Deletes are soft. A row removed outright would reappear on the next pull,
 *     because the server cannot tell "deleted here" from "not yet uploaded".
 */

/** What this device knows about its last exchange with the sync server. */
export interface SyncMeta {
  lastPulledAt?: string;
  lastPushedAt?: string;
  /** The server collection's epoch this copy was built from. */
  epoch?: string;
  /** The server version this copy has caught up to. */
  cursor?: string;
}

export interface ExampleCacheEntry {
  examples: string[];
  translations?: string[];
  source: string;
  createdAt: string;
}

/** Everything the statistics screen needs, gathered in one pass. */
export interface StudyStats {
  /** Every day with at least one review, oldest first. */
  days: StudyDay[];
  ratings: RatingCounts;
  forecast: DayCount[];
  collection: CollectionSummary;
  cardsLearnedThisWeek: number;
  mostMissedCards: MissedCard[];
  decks: { deck: Deck; progress: DeckProgress }[];
}

/** What the home screen shows; see {@link Repository.homeOverview}. */
export interface HomeOverview {
  /** By deck id. `due` is what today's study queue holds, after daily limits. */
  progress: Record<string, DeckProgress & Pick<StudyQueue, 'pendingLearning' | 'nextLearningAt' | 'overLimit'>>;
  /** Every day with at least one review, oldest first. */
  days: StudyDay[];
  forecast: DayCount[];
}

const transactionQueues = new WeakMap<SQLiteDatabase, Promise<void>>();

export class Repository {
  constructor(private readonly db: SQLiteDatabase) {}

  /** SQLite connections cannot run overlapping BEGIN/COMMIT sequences. */
  private transaction(task: () => Promise<void>): Promise<void> {
    const previous = transactionQueues.get(this.db) ?? Promise.resolve();
    const next = previous.then(() => this.db.withTransactionAsync(task));
    // A failed transaction must not prevent later writes from being attempted.
    transactionQueues.set(this.db, next.catch(() => {}));
    return next;
  }

  // --- decks ---------------------------------------------------------------

  async listDecks(userId: string): Promise<Deck[]> {
    // Spanish decks come first, then Bosnian, each group alphabetical.
    const rows = await this.db.getAllAsync<DeckRow>(
      `SELECT * FROM decks WHERE userId = ? AND deleted = 0
       ORDER BY CASE language WHEN 'es' THEN 0 WHEN 'bs' THEN 1 ELSE 2 END, name COLLATE NOCASE`,
      userId,
    );
    return rows.map(toDeck);
  }

  async getDeck(id: string): Promise<Deck | null> {
    const row = await this.db.getFirstAsync<DeckRow>('SELECT * FROM decks WHERE id = ?', id);
    return row ? toDeck(row) : null;
  }

  async createDeck(userId: string, name: string, language: TargetLanguage): Promise<Deck> {
    const deck = createDeck({ userId, name, language });
    await this.saveDecks([deck]);
    return deck;
  }

  async renameDeck(deck: Deck, name: string): Promise<Deck> {
    const updated = touch({ ...deck, name: name.trim() });
    await this.saveDecks([updated]);
    return updated;
  }

  async setNewCardsPerDay(deck: Deck, newCardsPerDay: number | null): Promise<Deck> {
    const updated = touch({ ...deck, newCardsPerDay });
    await this.saveDecks([updated]);
    return updated;
  }

  async setMaxReviewsPerDay(deck: Deck, maxReviewsPerDay: number | null): Promise<Deck> {
    const updated = touch({ ...deck, maxReviewsPerDay });
    await this.saveDecks([updated]);
    return updated;
  }

  /** Pick the deck's scheduler and, for FSRS, the retention it aims for. */
  async setScheduling(
    deck: Deck,
    changes: Partial<Pick<Deck, 'scheduler' | 'desiredRetention'>>,
  ): Promise<Deck> {
    const updated = touch({ ...deck, ...changes });
    await this.saveDecks([updated]);
    return updated;
  }

  async setStudyPresentation(
    deck: Deck,
    changes: Partial<Pick<Deck, 'reverseCards' | 'showExamples' | 'showGrammarNotes' | 'showRelatedWords'>>,
  ): Promise<Deck> {
    const updated = touch({ ...deck, ...changes });
    await this.saveDecks([updated]);
    return updated;
  }

  async deleteDeck(deck: Deck): Promise<void> {
    const cards = await this.listCards(deck.id);
    await this.transaction(async () => {
      await this.writeDecks([softDelete(deck)]);
      // Cards are tombstoned individually so the deletion reaches other devices
      // even if they never learn the deck itself is gone.
      await this.writeCards(cards.map((card) => softDelete(card)));
    });
  }

  /** Write decks exactly as given, without re-stamping them. */
  async saveDecks(decks: Deck[]): Promise<void> {
    await this.transaction(async () => {
      await this.writeDecks(decks);
    });
  }

  // --- cards ---------------------------------------------------------------

  async listCards(deckId: string): Promise<Card[]> {
    const rows = await this.db.getAllAsync<CardRow>(
      'SELECT * FROM cards WHERE deckId = ? AND deleted = 0 ORDER BY rowid',
      deckId,
    );
    return rows.map(toCard);
  }

  async listAllCards(userId?: string): Promise<Card[]> {
    const rows = userId
      ? await this.db.getAllAsync<CardRow>(
          'SELECT * FROM cards WHERE userId = ? AND deleted = 0 ORDER BY rowid',
          userId,
        )
      : await this.db.getAllAsync<CardRow>('SELECT * FROM cards WHERE deleted = 0 ORDER BY rowid');
    return rows.map(toCard);
  }

  /**
   * Find cards by their content or learner-defined tags, without pulling
   * deleted records into the library view. SQLite's case-insensitive LIKE is
   * deliberately used here: users expect `hablar` and `Hablar` to match.
   */
  async searchCards(userId: string, query: string): Promise<Card[]> {
    const term = query.trim();
    if (!term) return this.listAllCards(userId);
    const like = `%${term}%`;
    const rows = await this.db.getAllAsync<CardRow>(
      `SELECT * FROM cards
       WHERE userId = ? AND deleted = 0
         AND (front LIKE ? COLLATE NOCASE OR back LIKE ? COLLATE NOCASE OR tags LIKE ? COLLATE NOCASE)
       ORDER BY front COLLATE NOCASE, rowid`,
      userId,
      like,
      like,
      like,
    );
    return rows.map(toCard);
  }

  async getCard(id: string): Promise<Card | null> {
    const row = await this.db.getFirstAsync<CardRow>('SELECT * FROM cards WHERE id = ?', id);
    return row ? toCard(row) : null;
  }

  /** Find a live card by its front, without treating capitalization as a duplicate. */
  async findCardByFront(deckId: string, front: string): Promise<Card | null> {
    const row = await this.db.getFirstAsync<CardRow>(
      `SELECT * FROM cards
       WHERE deckId = ? AND deleted = 0 AND lower(trim(front)) = lower(trim(?))
       ORDER BY rowid
       LIMIT 1`,
      deckId,
      front,
    );
    return row ? toCard(row) : null;
  }

  /**
   * The study queue for a deck.
   *
   * `limit` exists so a deck with 10 000 cards does not deserialise every one
   * of them to show the next card.
   */
  async dueCards(
    deckId: string,
    now: Date = new Date(),
    limit = 200,
    newCardsPerDay: number | null = 20,
    maxReviewsPerDay: number | null = 50,
  ): Promise<Card[]> {
    return (await this.studyQueue(deckId, now, limit, newCardsPerDay, maxReviewsPerDay)).cards;
  }

  /** Gather learning, review, and new cards in Anki's normal queue order. */
  async studyQueue(
    deckId: string,
    now: Date = new Date(),
    limit = 200,
    newCardsPerDay: number | null = 20,
    maxReviewsPerDay: number | null = 50,
  ): Promise<StudyQueue> {
    const candidateLimit = Math.max(limit * 4, 1000);
    const [learningRows, reviewRows, newRows, introduced, reviewed] = await Promise.all([
      // Learning cards are transient and all of them matter to completion:
      // even a step scheduled beyond today's 4 a.m. boundary means the
      // learning cycle is not finished yet.
      this.db.getAllAsync<CardRow>(
        `SELECT * FROM cards
         WHERE deckId = ? AND deleted = 0 AND phase IN ('learning', 'relearning')
         ORDER BY nextReview, rowid`,
        deckId,
      ),
      this.db.getAllAsync<CardRow>(
        `SELECT * FROM cards
         WHERE deckId = ? AND deleted = 0 AND suspended = 0 AND phase = 'review'
         ORDER BY nextReview, rowid
         LIMIT ?`,
        deckId,
        candidateLimit,
      ),
      this.db.getAllAsync<CardRow>(
        `SELECT * FROM cards
         WHERE deckId = ? AND deleted = 0 AND suspended = 0 AND phase = 'new'
         ORDER BY rowid
         LIMIT ?`,
        deckId,
        candidateLimit,
      ),
      this.newCardsIntroducedToday(deckId, now),
      this.reviewsAnsweredTodayForDeck(deckId, now),
    ]);
    return buildStudyQueue([...learningRows, ...reviewRows, ...newRows].map(toCard), {
      now,
      limit,
      newCardsPerDay,
      maxReviewsPerDay,
      newCardsIntroducedToday: introduced,
      reviewsAnsweredToday: reviewed,
    });
  }

  /** Cards that are not due yet, for the "study ahead" path. */
  async upcomingCards(deckId: string, now: Date = new Date(), limit = 50): Promise<Card[]> {
    const rows = await this.db.getAllAsync<CardRow>(
      `SELECT * FROM cards
       WHERE deckId = ? AND deleted = 0 AND suspended = 0
         AND (buriedUntil IS NULL OR buriedUntil <= ?)
         AND nextReview > ?
       ORDER BY nextReview
       LIMIT ?`,
      deckId,
      collectionDayKey(now),
      now.toISOString(),
      limit,
    );
    return rows.map(toCard);
  }

  async addCard(
    userId: string,
    deck: Deck,
    front: string,
    back: string,
    examples: string[] = [],
    grammarNotes: string[] = [],
    relatedWords: string[] = [],
    tags: string[] = [],
  ): Promise<Card> {
    const card = createCard({
      userId,
      deckId: deck.id,
      front,
      back,
      language: deck.language,
      examples,
      grammarNotes,
      relatedWords,
      tags,
    });
    await this.saveCards([card]);
    await this.refreshDeckCount(deck.id);
    return card;
  }

  async updateCard(card: Card, changes: Partial<Card>, now: Date = new Date()): Promise<Card> {
    // Async example generation and editors can hold a pre-review snapshot.
    // Patch only the requested columns in one statement: writing that snapshot
    // back would reset the schedule and the day's new-card allowance.
    const patch = touch({ ...card, ...changes }, now);
    const columns = CARD_UPDATE_COLUMNS.filter((key) =>
      key === 'lastModified' || key === 'syncStatus' || Object.prototype.hasOwnProperty.call(changes, key),
    );
    const stamps = stampHalves(changes, patch.lastModified);
    await this.db.runAsync(
      `UPDATE cards SET ${columns.map((key) => `${key} = ?`).join(', ')}, ${stamps.sql} WHERE id = ?`,
      ...columns.map((key) => {
        const value = patch[key];
        if (key === 'examples' || key === 'grammarNotes' || key === 'relatedWords') {
          return JSON.stringify(value ?? []);
        }
        if (key === 'leech' || key === 'suspended' || key === 'deleted') return value ? 1 : 0;
        if (Array.isArray(value)) return JSON.stringify(value);
        if (typeof value === 'boolean') return value ? 1 : 0;
        return value ?? null;
      }),
      ...stamps.params,
      card.id,
    );
    const updated = await this.getCard(card.id);
    if (!updated) throw new Error(`Card ${card.id} no longer exists`);
    return updated;
  }

  async deleteCard(card: Card): Promise<void> {
    await this.saveCards([softDelete(card)]);
    await this.refreshDeckCount(card.deckId);
  }

  /**
   * Apply a review: update scheduling, and record it for the stats screen.
   * The deck decides which scheduler runs (FSRS unless it picked SM-2).
   *
   * Only the schedule is written. The caller's copy can be older than the
   * stored card (examples that arrived while it was on screen, an edit synced
   * from another device), and saving it whole would put the old content back.
   * For the same reason the answer builds on the stored schedule: a memory
   * state refitted while the card was on screen must not be undone by it.
   */
  async rateCard(shown: Card, rating: RatingName, now: Date = new Date()): Promise<Card> {
    const [stored, deck, settings] = await Promise.all([
      this.getCard(shown.id),
      this.getDeck(shown.deckId),
      this.getSettings(shown.userId),
    ]);
    const card = stored ?? shown;
    const scheduling = deckScheduling(deck);
    const reviewed = reviewCard(card, rating, {
      now,
      algorithm: scheduling.algorithm,
      desiredRetention: scheduling.desiredRetention,
      ...(settings.fsrs?.value.parameters ? { parameters: settings.fsrs.value.parameters } : {}),
    });
    const introducedAt =
      schedulingStateFor(card).phase === 'new' && !card.introducedAt
        ? now.toISOString()
        : card.introducedAt;
    const withIntroduction = introducedAt ? { ...reviewed, introducedAt } : reviewed;
    let saved = withIntroduction;
    await this.transaction(async () => {
      saved = await this.updateCard(card, scheduleOf(withIntroduction), now);
      await this.db.runAsync(
        `INSERT INTO review_log (eventId, cardId, userId, rating, interval, easeFactor, reviewedAt, syncStatus, previousState)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        uuid(),
        withIntroduction.id,
        withIntroduction.userId,
        rating,
        withIntroduction.interval,
        withIntroduction.easeFactor,
        now.toISOString(),
        JSON.stringify(card),
      );
    });
    return saved;
  }

  /**
   * Give every studied card on an FSRS deck an FSRS memory state.
   *
   * This is the one-time switch from SM-2, done the way Anki does it: due dates
   * stay as they are, and each card gets the stability and difficulty its next
   * answer builds on. A card whose full history is in the review log has it
   * replayed; the rest (Anki imports, mostly) convert from interval and ease.
   * Only cards still missing a memory state are touched, so it is safe to run
   * on every launch. Returns how many cards changed.
   */
  async convertCardsToFsrs(userId: string): Promise<number> {
    const missing = `userId = ? AND deleted = 0 AND phase != 'new'
      AND (stability IS NULL OR difficulty IS NULL)`;
    const rows = await this.db.getAllAsync<CardRow>(`SELECT * FROM cards WHERE ${missing}`, userId);
    if (rows.length === 0) return 0;

    const [deckRows, events] = await Promise.all([
      this.db.getAllAsync<DeckRow>('SELECT * FROM decks WHERE userId = ?', userId),
      this.db.getAllAsync<{ cardId: string; rating: string; reviewedAt: string }>(
        `SELECT cardId, rating, reviewedAt FROM review_log
         WHERE undone = 0 AND cardId IN (SELECT id FROM cards WHERE ${missing})`,
        userId,
      ),
    ]);
    const decks = new Map(deckRows.map((row) => [row.id, toDeck(row)]));
    const history = new Map<string, ReviewHistoryEntry[]>();
    for (const event of events) {
      const rating = ratingName(event.rating);
      if (!rating) continue;
      const list = history.get(event.cardId) ?? [];
      list.push({ rating, reviewedAt: event.reviewedAt });
      history.set(event.cardId, list);
    }

    const converted: Card[] = [];
    for (const card of rows.map(toCard)) {
      if (deckScheduling(decks.get(card.deckId)).algorithm !== 'fsrs') continue;
      const memory = convertCardToFsrs(card, history.get(card.id) ?? []);
      if (memory) converted.push(touchDerived({ ...card, ...memory }));
    }
    if (converted.length > 0) await this.saveCards(converted);
    return converted.length;
  }

  /**
   * Repair cards whose memory state is not what their own answers give.
   *
   * A device that rated a card before new weights reached it, or two devices
   * that rated it at once, leave a state built on the wrong base. The review
   * log has every answer, so replaying it puts the state right. Due dates stay.
   */
  async repairFsrsMemory(userId: string): Promise<number> {
    const parameters = (await this.getSettings(userId)).fsrs?.value.parameters ?? FSRS_DEFAULT_PARAMETERS;
    return this.recomputeFsrsMemory(userId, parameters, MEMORY_TOLERANCE);
  }

  /**
   * Replay every card with a complete logged history under new FSRS weights,
   * as Anki does after optimizing. Due dates stay; only the memory state the
   * next answer builds on changes. Cards already within `tolerance` (a share
   * of the replayed value) are left alone, and so are SM-2 decks, whose
   * answers do not keep a memory state. Returns how many cards changed.
   */
  async recomputeFsrsMemory(userId: string, parameters: readonly number[], tolerance = 0): Promise<number> {
    const rows = await this.db.getAllAsync<CardRow>(
      `SELECT * FROM cards WHERE userId = ?1 AND deleted = 0 AND phase != 'new'
         AND deckId NOT IN (SELECT id FROM decks WHERE userId = ?1 AND scheduler = 'sm2')`,
      userId,
    );
    const events = await this.db.getAllAsync<{ cardId: string; rating: string; reviewedAt: string }>(
      `SELECT r.cardId, r.rating, r.reviewedAt FROM review_log r
       JOIN cards c ON c.id = r.cardId WHERE c.userId = ? AND c.deleted = 0 AND r.undone = 0`,
      userId,
    );
    const history = new Map<string, ReviewHistoryEntry[]>();
    for (const event of events) {
      const rating = ratingName(event.rating);
      if (!rating) continue;
      const list = history.get(event.cardId) ?? [];
      list.push({ rating, reviewedAt: event.reviewedAt });
      history.set(event.cardId, list);
    }

    const changed: Card[] = [];
    for (const card of rows.map(toCard)) {
      const answers = history.get(card.id) ?? [];
      // Without its whole history a card keeps the state it has.
      if (answers.length === 0 || answers.length < card.repetitions) continue;
      const memory = convertCardToFsrs(
        { ...card, stability: undefined, difficulty: undefined },
        answers,
        parameters,
      );
      if (!memory) continue;
      if (isClose(card.stability, memory.stability, tolerance) && isClose(card.difficulty, memory.difficulty, tolerance)) {
        continue;
      }
      changed.push(touchDerived({ ...card, ...memory }));
    }
    if (changed.length > 0) await this.saveCards(changed);
    return changed.length;
  }

  /**
   * Every live card's answers, for fitting FSRS — only cards whose whole
   * history is in the log, since a partial one would replay from the wrong
   * state. Answers whose rating cannot be read are dropped with their card.
   */
  async fsrsHistories(userId: string): Promise<ReviewHistoryEntry[][]> {
    const rows = await this.db.getAllAsync<{ cardId: string; repetitions: number; rating: string; reviewedAt: string }>(
      `SELECT r.cardId, c.repetitions, r.rating, r.reviewedAt FROM review_log r
       JOIN cards c ON c.id = r.cardId
       WHERE c.userId = ? AND c.deleted = 0 AND r.undone = 0
       ORDER BY r.cardId, r.reviewedAt`,
      userId,
    );
    const byCard = new Map<string, { repetitions: number; answers: ReviewHistoryEntry[]; valid: boolean }>();
    for (const row of rows) {
      const entry = byCard.get(row.cardId) ?? { repetitions: row.repetitions, answers: [], valid: true };
      byCard.set(row.cardId, entry);
      const rating = ratingName(row.rating);
      if (rating) entry.answers.push({ rating, reviewedAt: row.reviewedAt });
      else entry.valid = false;
    }
    return [...byCard.values()]
      .filter((entry) => entry.valid && entry.answers.length >= entry.repetitions)
      .map((entry) => entry.answers);
  }

  async newCardsIntroducedToday(deckId: string, now: Date = new Date()): Promise<number> {
    const start = collectionDayStart(now);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const row = await this.db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cards
       WHERE deckId = ? AND deleted = 0 AND introducedAt >= ? AND introducedAt < ?`,
      deckId,
      start.toISOString(),
      end.toISOString(),
    );
    return Number(row?.count ?? 0);
  }

  async reviewsAnsweredTodayForDeck(deckId: string, now: Date = new Date()): Promise<number> {
    const start = collectionDayStart(now);
    const rows = await this.db.getAllAsync<ReviewCountRow>(
      `SELECT previousState, reviewedAt FROM review_log
       WHERE userId = (SELECT userId FROM decks WHERE id = ?1)
         AND reviewedAt >= ?2 AND reviewedAt <= ?3 AND undone = 0
         AND cardId IN (SELECT id FROM cards WHERE deckId = ?1)`,
      deckId,
      start.toISOString(),
      now.toISOString(),
    );
    // Only an answer given while the card is in review consumes Anki's daily
    // review-card allowance. New introductions and their subsequent learning
    // or relearning steps have their own queues. Older synced events have no
    // snapshot, so count those conservatively as reviews.
    return rows.filter(countsAsReview).length;
  }

  async buryCard(card: Card, now: Date = new Date()): Promise<Card> {
    return this.updateCard(card, { buriedUntil: addCollectionDays(collectionDayKey(now), 1) });
  }

  async unburyCard(card: Card): Promise<Card> {
    return this.updateCard(card, { buriedUntil: undefined });
  }

  async suspendCard(card: Card): Promise<Card> {
    return this.updateCard(card, { suspended: true });
  }

  async unsuspendCard(card: Card): Promise<Card> {
    return this.updateCard(card, { suspended: false });
  }

  /** Apply one safe content/status patch to several selected cards. */
  async updateCards(cards: Card[], changes: Partial<Card>): Promise<Card[]> {
    if (cards.length === 0) return [];
    const updated: Card[] = [];
    for (const card of cards) updated.push(await this.updateCard(card, changes));
    return updated;
  }

  /**
   * Undo the latest review, whether or not it has been uploaded yet.
   *
   * Sync pushes every few seconds, so refusing once a review had synced made
   * undo work only when pressed quickly. The card's schedule is restored either
   * way, leaving edits, stars and examples added since alone: the restored copy is newer than the rated one, so it wins on the
   * server too. The log row is marked undone rather than deleted, and queued
   * again, so the server and every other device stop counting the answer. That
   * holds for a row not marked as sent yet too: a push may be carrying it now.
   */
  async undoLastReview(userId: string, now: Date = new Date()): Promise<Card | null> {
    const row = await this.db.getFirstAsync<UndoRow>(
      `SELECT id, cardId, previousState FROM review_log
       WHERE userId = ? AND previousState IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      userId,
    );
    if (!row) return null;
    const previous = parseCardSnapshot(row.previousState);
    if (!previous) return null;
    if (!(await this.getCard(previous.id))) return null;
    let restored = previous;
    await this.transaction(async () => {
      restored = await this.updateCard(previous, scheduleOf(previous), now);
      await this.db.runAsync(
        "UPDATE review_log SET undone = 1, previousState = NULL, syncStatus = 'pending' WHERE id = ?",
        row.id,
      );
    });
    return restored;
  }

  async saveCards(cards: Card[]): Promise<void> {
    await this.transaction(async () => {
      await this.writeCards(cards);
    });
  }

  // --- import --------------------------------------------------------------

  /** Store an imported deck and its cards as one unit. */
  async importDecks(decks: Deck[], cards: Card[]): Promise<void> {
    const withCounts = recomputeCardCounts(decks, cards);
    await this.transaction(async () => {
      await this.writeDecks(withCounts);
      await this.writeCards(cards);
    });
  }

  // --- backup --------------------------------------------------------------

  /** The contents of a backup file: live decks and cards, and every answer. */
  async createBackup(userId: string, now: Date = new Date()): Promise<string> {
    let contents = '';
    // In a transaction so a sync cannot change half of it while it is read.
    await this.transaction(async () => {
      contents = serializeBackup(userId, await this.collectionForUpload(userId), now);
    });
    return contents;
  }

  /**
   * Merge a backup into the account; `planRestore` in core decides how.
   *
   * What changes is queued for upload and marked `claimed`, like records made
   * before signing in: if this device has yet to meet the server's collection,
   * downloading it must not drop what was just restored.
   */
  async restoreBackup(userId: string, file: Backup, now: Date = new Date()): Promise<RestoreSummary> {
    let summary: RestoreSummary | null = null;
    await this.transaction(async () => {
      const backup = await this.backupFor(userId, file);
      const plan = planRestore(backup, await this.collectionForUpload(userId), userId, now);
      await this.writeDecks(plan.decks);
      await this.writeCards(plan.cards);
      for (const { id } of plan.decks) await this.db.runAsync('UPDATE decks SET claimed = 1 WHERE id = ?', id);
      for (const { id } of plan.cards) await this.db.runAsync('UPDATE cards SET claimed = 1 WHERE id = ?', id);
      for (const event of plan.reviewEvents) {
        await this.db.runAsync(
          `INSERT INTO review_log (eventId, cardId, userId, rating, interval, easeFactor, reviewedAt, syncStatus, undone, claimed)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 1)
           ON CONFLICT (eventId) DO UPDATE SET
             undone = 1, previousState = NULL, syncStatus = 'pending', claimed = 1`,
          event.eventId,
          event.cardId,
          userId,
          event.rating,
          event.interval,
          event.easeFactor,
          event.reviewedAt,
          event.undone ? 1 : 0,
        );
      }
      for (const deck of await this.listDecks(userId)) await this.refreshDeckCount(deck.id);
      summary = plan.summary;
    });
    return summary!;
  }

  /**
   * The backup under ids this account can use.
   *
   * Ids are unique on the device, not per account, so writing another
   * account's ids would take its cards away from it. A backup from a different
   * account is restored as a copy instead. Without an account that is refused
   * when the cards' owner is on this device: signing in later would leave that
   * owner with everything twice.
   */
  private async backupFor(userId: string, backup: Backup): Promise<Backup> {
    const taken = await this.db.getAllAsync<{ id: string }>(
      `SELECT id FROM decks WHERE userId != ?1
       UNION ALL SELECT id FROM cards WHERE userId != ?1
       UNION ALL SELECT eventId AS id FROM review_log WHERE userId != ?1`,
      userId,
    );
    const takenIds = new Set(taken.map((row) => row.id));
    const clash = [
      ...backup.decks.map((deck) => deck.id),
      ...backup.cards.map((card) => card.id),
      ...backup.reviewEvents.map((event) => event.eventId),
    ].some((id) => takenIds.has(id));
    if (userId === LOCAL_USER_ID) {
      if (clash) throw new BackupError('other-account');
      return backup;
    }
    const otherAccount = backup.userId !== userId && backup.userId !== LOCAL_USER_ID;
    return clash || otherAccount ? rehomeBackup(backup, userId) : backup;
  }

  // --- progress ------------------------------------------------------------

  async deckProgress(deckId: string, now: Date = new Date()): Promise<DeckProgress> {
    const cards = await this.listCards(deckId);
    return deckProgress(cards, now);
  }

  async reviewsSince(userId: string, since: Date): Promise<number> {
    const row = await this.db.getFirstAsync<{ count: number }>(
      'SELECT COUNT(*) AS count FROM review_log WHERE userId = ? AND undone = 0 AND reviewedAt >= ?',
      userId,
      since.toISOString(),
    );
    return row?.count ?? 0;
  }

  /**
   * Everything the home screen shows, for all decks at once.
   *
   * The counts are the same ones `deckProgress`, `studyQueue` and `studyStats`
   * give, but those read whole cards, deck by deck. Home reloads often and
   * shows no card's text, so this reads only the scheduling columns, once.
   */
  async homeOverview(userId: string, decks: readonly Deck[], now: Date = new Date()): Promise<HomeOverview> {
    const start = collectionDayStart(now);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const [rows, answers, days] = await Promise.all([
      this.db.getAllAsync<ScheduleRow>(
        `SELECT id, deckId, phase, status, nextReview, dueDay, buriedUntil, suspended, introducedAt
         FROM cards WHERE userId = ? AND deleted = 0 ORDER BY rowid`,
        userId,
      ),
      this.db.getAllAsync<ReviewCountRow & { deckId: string }>(
        `SELECT c.deckId, r.previousState, r.reviewedAt FROM review_log r
         JOIN cards c ON c.id = r.cardId
         WHERE r.userId = ? AND r.reviewedAt >= ? AND r.reviewedAt <= ? AND r.undone = 0`,
        userId,
        start.toISOString(),
        now.toISOString(),
      ),
      this.reviewDays(userId, now),
    ]);

    const cards = rows.map(toScheduleOnlyCard);
    const byDeck = new Map<string, Card[]>(decks.map((deck) => [deck.id, []]));
    for (const card of cards) byDeck.get(card.deckId)?.push(card);
    const reviewed = new Map<string, number>();
    for (const answer of answers) {
      if (countsAsReview(answer)) reviewed.set(answer.deckId, (reviewed.get(answer.deckId) ?? 0) + 1);
    }

    const [from, to] = [start.toISOString(), end.toISOString()];
    const progress: HomeOverview['progress'] = {};
    for (const deck of decks) {
      const own = byDeck.get(deck.id) ?? [];
      const queue = buildStudyQueue(own, {
        now,
        limit: 200,
        newCardsPerDay: deck.newCardsPerDay,
        maxReviewsPerDay: deck.maxReviewsPerDay,
        newCardsIntroducedToday: own.filter(
          ({ introducedAt }) => introducedAt && introducedAt >= from && introducedAt < to,
        ).length,
        reviewsAnsweredToday: reviewed.get(deck.id) ?? 0,
      });
      progress[deck.id] = {
        ...deckProgress(own, now),
        due: queue.cards.length,
        pendingLearning: queue.pendingLearning,
        nextLearningAt: queue.nextLearningAt,
        overLimit: queue.overLimit,
      };
    }
    return { progress, days, forecast: forecast(cards, { days: 14, now }) };
  }

  // --- statistics ----------------------------------------------------------

  /**
   * Review activity, one row per day the learner actually studied.
   *
   * Grouped rather than fetched row by row: a year of daily study is a few
   * hundred rows this way and tens of thousands the other, and nothing above
   * this needs an individual review.
   */
  async reviewDays(userId: string, now: Date = new Date()): Promise<StudyDay[]> {
    const rows = await this.db.getAllAsync<{ day: string; reviews: number; lapses: number }>(
      `SELECT date(reviewedAt, ?2) AS day,
              COUNT(*) AS reviews,
              SUM(CASE WHEN rating = 'again' THEN 1 ELSE 0 END) AS lapses
       FROM review_log
       WHERE userId = ?1 AND undone = 0
       GROUP BY day
       ORDER BY day`,
      userId,
      collectionDayModifier(now),
    );
    return rows.map((row) => ({ day: row.day, reviews: row.reviews, lapses: row.lapses ?? 0 }));
  }

  /** How each button was pressed, for the ratings breakdown. */
  async ratingCounts(userId: string, since?: Date): Promise<RatingCounts> {
    const rows = since
      ? await this.db.getAllAsync<{ rating: string; count: number }>(
          `SELECT rating, COUNT(*) AS count FROM review_log
           WHERE userId = ? AND undone = 0 AND reviewedAt >= ? GROUP BY rating`,
          userId,
          since.toISOString(),
        )
      : await this.db.getAllAsync<{ rating: string; count: number }>(
          'SELECT rating, COUNT(*) AS count FROM review_log WHERE userId = ? AND undone = 0 GROUP BY rating',
          userId,
        );

    const counts: RatingCounts = { ...EMPTY_RATING_COUNTS };
    for (const row of rows) {
      const rating = RATING_NAMES.find((name) => name === row.rating);
      if (rating) counts[rating] = row.count;
    }
    return counts;
  }

  /** Cards that graduated from learning during the trailing seven days. */
  async cardsLearnedSince(userId: string, since: Date): Promise<number> {
    const rows = await this.db.getAllAsync<{ cardId: string; interval: number; previousState: string | null }>(
      `SELECT cardId, interval, previousState FROM review_log
       WHERE userId = ? AND undone = 0 AND reviewedAt >= ? AND interval >= 1`,
      userId,
      since.toISOString(),
    );
    const learned = new Set<string>();
    for (const row of rows) {
      const previous = row.previousState ? parseCardSnapshot(row.previousState) : null;
      const phase = previous ? schedulingStateFor(previous).phase : null;
      if (phase === 'new' || phase === 'learning') learned.add(row.cardId);
    }
    return learned.size;
  }

  /** Cards with the most Again answers, used to focus review effort. */
  async mostMissedCards(userId: string, limit = 5): Promise<MissedCard[]> {
    const rows = await this.db.getAllAsync<{ cardId: string; front: string; misses: number }>(
      `SELECT r.cardId, c.front, COUNT(*) AS misses
       FROM review_log r
       JOIN cards c ON c.id = r.cardId
       WHERE r.userId = ? AND r.rating = 'again' AND r.undone = 0 AND c.deleted = 0
       GROUP BY r.cardId, c.front
       ORDER BY misses DESC, c.front COLLATE NOCASE
       LIMIT ?`,
      userId,
      limit,
    );
    return rows.map((row) => ({ cardId: row.cardId, front: row.front, misses: row.misses }));
  }

  /** Review events waiting to be copied to the shared account. */
  async pendingReviewEvents(userId: string): Promise<ReviewEvent[]> {
    const rows = await this.db.getAllAsync<ReviewEventRow>(
      "SELECT eventId, cardId, userId, rating, interval, easeFactor, reviewedAt, syncStatus, undone FROM review_log WHERE userId = ? AND syncStatus = 'pending'",
      userId,
    );
    return rows.map(toReviewEvent);
  }

  /** All local review events, used for idempotent union with remote history. */
  async listReviewEvents(userId: string): Promise<ReviewEvent[]> {
    const rows = await this.db.getAllAsync<ReviewEventRow>(
      'SELECT eventId, cardId, userId, rating, interval, easeFactor, reviewedAt, syncStatus, undone FROM review_log WHERE userId = ?',
      userId,
    );
    return rows.map(toReviewEvent);
  }

  /**
   * Everything the statistics screen reads, in one pass.
   *
   * The windowing is left to the caller: `days` is the whole history, and the
   * core helpers slice it. Deciding here would mean a second round trip every
   * time the range selector moved.
   */
  async studyStats(userId: string, now: Date = new Date(), horizonDays = 14): Promise<StudyStats> {
    const weekStart = new Date(now);
    weekStart.setDate(weekStart.getDate() - 6);
    const [days, ratings, cards, decks, cardsLearnedThisWeek, mostMissedCards] = await Promise.all([
      this.reviewDays(userId, now),
      this.ratingCounts(userId),
      this.listAllCards(userId),
      this.listDecks(userId),
      this.cardsLearnedSince(userId, weekStart),
      this.mostMissedCards(userId),
    ]);

    return {
      days,
      ratings,
      forecast: forecast(cards, { days: horizonDays, now }),
      collection: collectionSummary(cards, decks.length, now),
      cardsLearnedThisWeek,
      mostMissedCards,
      decks: decks.map((deck) => ({
        deck,
        progress: deckProgress(
          cards.filter((card) => card.deckId === deck.id),
          now,
        ),
      })),
    };
  }

  /** Recalculate a deck's card count from the cards actually present. */
  async refreshDeckCount(deckId: string): Promise<void> {
    const deck = await this.getDeck(deckId);
    if (!deck) return;
    const row = await this.db.getFirstAsync<{ count: number }>(
      'SELECT COUNT(*) AS count FROM cards WHERE deckId = ? AND deleted = 0',
      deckId,
    );
    const cardCount = row?.count ?? 0;
    if (cardCount === deck.cardCount) return;
    // The count is derived, so this is not a user edit and must not create a
    // sync conflict — the timestamp is left alone deliberately.
    await this.db.runAsync('UPDATE decks SET cardCount = ? WHERE id = ?', cardCount, deckId);
  }

  // --- example cache -------------------------------------------------------

  /**
   * Examples cached for a word in one sense. `meaning` is the card's
   * definition: sentences written for another definition of the same word are
   * not returned, since they can show the wrong sense ("nalaziti" as "to be
   * located" on a card that teaches "to find").
   */
  async getCachedExamples(word: string, language: string, meaning: string): Promise<ExampleCacheEntry | null> {
    const row = await this.db.getFirstAsync<{
      examples: string;
      translations: string;
      source: string;
      createdAt: string;
      meaning: string | null;
    }>(
      'SELECT examples, translations, source, createdAt, meaning FROM example_cache WHERE word = ? AND language = ?',
      normaliseWord(word),
      language,
    );
    if (!row || row.meaning === null || row.meaning !== normaliseMeaning(meaning)) return null;
    return { examples: parseJsonArray(row.examples), translations: parseJsonArray(row.translations), source: row.source, createdAt: row.createdAt };
  }

  /**
   * Cache examples for a word in the sense `meaning` describes. One entry per
   * word: a second definition of the same word replaces it rather than sitting
   * beside it, which costs a regeneration when two decks define a word
   * differently but never shows either deck the other's sense.
   */
  async cacheExamples(
    word: string,
    language: string,
    meaning: string,
    examples: string[],
    source: string,
    translations: string[] = [],
  ): Promise<void> {
    // Generic fallback sentences are not worth caching: they cost nothing to
    // regenerate, and caching them would stop the real model from ever getting
    // a second chance once it becomes available.
    if (source === 'fallback' || examples.length === 0) return;
    await this.db.runAsync(
      `INSERT INTO example_cache (word, language, examples, source, createdAt, translations, meaning)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (word, language) DO UPDATE SET
         examples = excluded.examples,
         translations = excluded.translations,
         source = excluded.source,
         createdAt = excluded.createdAt,
         meaning = excluded.meaning`,
      normaliseWord(word),
      language,
      JSON.stringify(examples),
      source,
      new Date().toISOString(),
      JSON.stringify(translations),
      normaliseMeaning(meaning),
    );
  }

  async clearExampleCache(): Promise<void> {
    await this.db.runAsync('DELETE FROM example_cache');
  }

  // --- sync ----------------------------------------------------------------

  async pendingDecks(userId: string): Promise<Deck[]> {
    const rows = await this.db.getAllAsync<DeckRow>(
      "SELECT * FROM decks WHERE userId = ? AND syncStatus = 'pending'",
      userId,
    );
    return rows.map(toDeck);
  }

  async pendingCards(userId: string): Promise<Card[]> {
    const rows = await this.db.getAllAsync<CardRow>(
      "SELECT * FROM cards WHERE userId = ? AND syncStatus = 'pending'",
      userId,
    );
    return rows.map(toCard);
  }

  async countPending(userId: string): Promise<number> {
    const row = await this.db.getFirstAsync<{ count: number }>(
      `SELECT
         (SELECT COUNT(*) FROM decks WHERE userId = ?1 AND syncStatus = 'pending') +
         (SELECT COUNT(*) FROM cards WHERE userId = ?1 AND syncStatus = 'pending') +
         (SELECT COUNT(*) FROM review_log WHERE userId = ?1 AND syncStatus = 'pending') +
         (SELECT COUNT(*) FROM user_settings WHERE userId = ?1 AND pending = 1) AS count`,
      userId,
    );
    return row?.count ?? 0;
  }

  /**
   * Mark records as uploaded — but only if they have not changed since the
   * upload started. Comparing `lastModified` (and `undone`) is what stops a review made during
   * the round trip from being marked synced and then never sent.
   */
  async markSynced(decks: Deck[], cards: Card[], reviewEvents: ReviewEvent[] = []): Promise<void> {
    await this.transaction(async () => {
      for (const deck of decks) {
        await this.db.runAsync(
          "UPDATE decks SET syncStatus = 'synced', claimed = 0 WHERE id = ? AND lastModified = ?",
          deck.id,
          deck.lastModified,
        );
      }
      for (const card of cards) {
        await this.db.runAsync(
          "UPDATE cards SET syncStatus = 'synced', claimed = 0 WHERE id = ? AND lastModified = ?",
          card.id,
          card.lastModified,
        );
      }
      for (const event of reviewEvents) {
        await this.db.runAsync(
          "UPDATE review_log SET syncStatus = 'synced', claimed = 0 WHERE eventId = ? AND syncStatus = 'pending' AND undone = ?",
          event.eventId,
          event.undone ? 1 : 0,
        );
      }
    });
  }

  /**
   * Apply records from the server, which is the source of truth.
   *
   * The server's copy replaces the local one unconditionally — except where the
   * local row is still waiting to upload. Those changes were made here after
   * the last push, and overwriting them would lose a review; the next push
   * sends them and the server decides.
   */
  async applyServerChanges(
    userId: string,
    records: { decks: Deck[]; cards: Card[]; reviewEvents: ReviewEvent[] },
  ): Promise<{ cardsApplied: number }> {
    let cardsApplied = 0;
    const touchedDecks = new Set<string>();
    await this.transaction(async () => {
      const pendingDecks = await this.pendingIds('decks', userId);
      const pendingCards = await this.pendingIds('cards', userId);
      const decks = records.decks.filter((deck) => !pendingDecks.has(deck.id));
      const cards = records.cards.filter((card) => !pendingCards.has(card.id));
      await this.writeDecks(decks.map((deck) => ({ ...deck, syncStatus: 'synced' as const })));
      await this.writeCards(cards.map((card) => ({ ...card, syncStatus: 'synced' as const })));
      await this.writeReviewEvents(records.reviewEvents);
      cardsApplied = cards.length;
      for (const card of cards) touchedDecks.add(card.deckId);
      // A deck arrives with the count of whichever device last saved it.
      for (const deck of decks) touchedDecks.add(deck.id);
    });
    for (const deckId of touchedDecks) await this.refreshDeckCount(deckId);
    return { cardsApplied };
  }

  /**
   * Make this device's copy of the account exactly the server's.
   *
   * Used the first time a device meets the server's collection (or after the
   * collection was re-seeded): anything only this device had, including
   * unsent changes, is dropped, because the server's copy is the truth. The
   * exception is what was made before signing in and has not been uploaded
   * (see {@link claimLocalData}): the server has never been offered it, so it
   * is kept, still queued.
   *
   * @returns whether anything was kept and now needs a push
   */
  async replaceWithServerCopy(
    userId: string,
    records: { decks: Deck[]; cards: Card[]; reviewEvents: ReviewEvent[] },
  ): Promise<boolean> {
    let kept = false;
    await this.transaction(async () => {
      await this.db.runAsync(`DELETE FROM review_log WHERE userId = ? AND NOT (claimed = 1 AND syncStatus = 'pending')`, userId);
      await this.db.runAsync(`DELETE FROM cards WHERE userId = ? AND NOT (claimed = 1 AND syncStatus = 'pending')`, userId);
      await this.db.runAsync(`DELETE FROM decks WHERE userId = ? AND NOT (claimed = 1 AND syncStatus = 'pending')`, userId);
      const live = records.cards.filter((card) => !card.deleted);
      await this.writeDecks(
        recomputeCardCounts(records.decks, live).map((deck) => ({ ...deck, syncStatus: 'synced' as const })),
      );
      await this.writeCards(records.cards.map((card) => ({ ...card, syncStatus: 'synced' as const })));
      await this.writeReviewEvents(records.reviewEvents);
      const row = await this.db.getFirstAsync<{ count: number }>(
        `SELECT
           (SELECT COUNT(*) FROM decks WHERE userId = ?1 AND claimed = 1 AND syncStatus = 'pending') +
           (SELECT COUNT(*) FROM cards WHERE userId = ?1 AND claimed = 1 AND syncStatus = 'pending') +
           (SELECT COUNT(*) FROM review_log WHERE userId = ?1 AND claimed = 1 AND syncStatus = 'pending') AS count`,
        userId,
      );
      kept = (row?.count ?? 0) > 0;
    });
    return kept;
  }

  /** Everything this device holds for the account, tombstones included. */
  async collectionForUpload(
    userId: string,
  ): Promise<{ decks: Deck[]; cards: Card[]; reviewEvents: ReviewEvent[] }> {
    const decks = await this.db.getAllAsync<DeckRow>('SELECT * FROM decks WHERE userId = ?', userId);
    const cards = await this.db.getAllAsync<CardRow>('SELECT * FROM cards WHERE userId = ? ORDER BY rowid', userId);
    return {
      decks: decks.map(toDeck),
      cards: cards.map(toCard),
      reviewEvents: await this.listReviewEvents(userId),
    };
  }

  /**
   * Queue the whole account for upload, as records the server has never been
   * offered, so {@link replaceWithServerCopy} keeps whatever has not gone up.
   */
  async markAllUnsent(userId: string): Promise<void> {
    await this.transaction(async () => {
      for (const table of ['decks', 'cards', 'review_log']) {
        await this.db.runAsync(`UPDATE ${table} SET syncStatus = 'pending', claimed = 1 WHERE userId = ?`, userId);
      }
    });
  }

  /** Mark the whole account as matching the server, after a seed. */
  async markAllSynced(userId: string): Promise<void> {
    await this.transaction(async () => {
      await this.db.runAsync("UPDATE decks SET syncStatus = 'synced', claimed = 0 WHERE userId = ?", userId);
      await this.db.runAsync("UPDATE cards SET syncStatus = 'synced', claimed = 0 WHERE userId = ?", userId);
      await this.db.runAsync("UPDATE review_log SET syncStatus = 'synced', claimed = 0 WHERE userId = ?", userId);
    });
  }

  // --- account settings ----------------------------------------------------

  /** This device's copy of the account's settings; only chosen ones are present. */
  async getSettings(userId: string): Promise<UserSettings> {
    const row = await this.db.getFirstAsync<{ data: string }>(
      'SELECT data FROM user_settings WHERE userId = ?',
      userId,
    );
    return row ? parseSettingsJson(row.data) : {};
  }

  /** Record settings chosen on this device, to be pushed on the next sync. */
  async saveSettings(
    userId: string,
    changes: Partial<SettingValues>,
    now: Date = new Date(),
  ): Promise<UserSettings> {
    const updatedAt = now.toISOString();
    let saved: UserSettings = {};
    await this.transaction(async () => {
      const current = await this.getSettings(userId);
      const patch: Partial<Record<SettingKey, SettingEntry<unknown>>> = {};
      for (const key of SETTING_KEYS) {
        if (changes[key] !== undefined) patch[key] = { value: changes[key], updatedAt };
      }
      saved = { ...current, ...(patch as UserSettings) };
      await this.db.runAsync(
        `INSERT INTO user_settings (userId, data, pending) VALUES (?1, ?2, 1)
         ON CONFLICT (userId) DO UPDATE SET data = ?2, pending = 1`,
        userId,
        JSON.stringify(saved),
      );
    });
    return saved;
  }

  /** The settings waiting to upload, or null when the server has them all. */
  async pendingSettings(userId: string): Promise<UserSettings | null> {
    const row = await this.db.getFirstAsync<{ data: string }>(
      'SELECT data FROM user_settings WHERE userId = ? AND pending = 1',
      userId,
    );
    return row ? parseSettingsJson(row.data) : null;
  }

  /**
   * Merge the server's settings into this device's copy.
   *
   * Still pending afterwards only if this device holds a choice the server
   * does not — one made while the request was in flight, say.
   */
  async applyServerSettings(userId: string, server: UserSettings): Promise<{ changed: boolean; settings: UserSettings }> {
    let changed = false;
    let merged: UserSettings = {};
    await this.transaction(async () => {
      const local = await this.getSettings(userId);
      merged = mergeSettings(local, server);
      changed = !sameSettings(local, merged);
      const pending = sameSettings(merged, server) ? 0 : 1;
      await this.db.runAsync(
        `INSERT INTO user_settings (userId, data, pending) VALUES (?1, ?2, ?3)
         ON CONFLICT (userId) DO UPDATE SET data = ?2, pending = ?3`,
        userId,
        JSON.stringify(merged),
        pending,
      );
    });
    return { changed, settings: merged };
  }

  async getSyncMeta(userId: string): Promise<SyncMeta> {
    const row = await this.db.getFirstAsync<{
      lastPulledAt: string | null;
      lastPushedAt: string | null;
      epoch: string | null;
      cursor: string | null;
    }>('SELECT lastPulledAt, lastPushedAt, epoch, cursor FROM sync_meta WHERE userId = ?', userId);
    return {
      lastPulledAt: row?.lastPulledAt ?? undefined,
      lastPushedAt: row?.lastPushedAt ?? undefined,
      epoch: row?.epoch ?? undefined,
      cursor: row?.cursor ?? undefined,
    };
  }

  async setSyncMeta(userId: string, meta: SyncMeta): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO sync_meta (userId, lastPulledAt, lastPushedAt, epoch, cursor)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (userId) DO UPDATE SET
         lastPulledAt = COALESCE(?2, lastPulledAt),
         lastPushedAt = COALESCE(?3, lastPushedAt),
         epoch = COALESCE(?4, epoch),
         cursor = COALESCE(?5, cursor)`,
      userId,
      meta.lastPulledAt ?? null,
      meta.lastPushedAt ?? null,
      meta.epoch ?? null,
      meta.cursor ?? null,
    );
  }

  /**
   * Re-home anonymous local data onto a real account after sign-in, so nothing
   * studied before signing in is stranded. Each row is marked `claimed` until
   * it has been uploaded, so meeting the account's server copy keeps it.
   */
  async claimLocalData(fromUserId: string, toUserId: string): Promise<number> {
    const now = new Date().toISOString();
    let moved = 0;
    await this.transaction(async () => {
      const decks = await this.db.runAsync(
        "UPDATE decks SET userId = ?, lastModified = ?, syncStatus = 'pending', claimed = 1 WHERE userId = ?",
        toUserId,
        now,
        fromUserId,
      );
      const cards = await this.db.runAsync(
        "UPDATE cards SET userId = ?, lastModified = ?, syncStatus = 'pending', claimed = 1 WHERE userId = ?",
        toUserId,
        now,
        fromUserId,
      );
      const reviews = await this.db.runAsync(
        "UPDATE review_log SET userId = ?, syncStatus = 'pending', claimed = 1 WHERE userId = ?",
        toUserId,
        fromUserId,
      );
      // Settings chosen before sign-in come along, unless the account already
      // has its own on this device.
      await this.db.runAsync(
        `INSERT OR IGNORE INTO user_settings (userId, data, pending)
         SELECT ?, data, 1 FROM user_settings WHERE userId = ?`,
        toUserId,
        fromUserId,
      );
      await this.db.runAsync('DELETE FROM user_settings WHERE userId = ?', fromUserId);
      moved = decks.changes + cards.changes + reviews.changes;
    });
    return moved;
  }

  // --- internals -----------------------------------------------------------

  private async pendingIds(table: 'decks' | 'cards', userId: string): Promise<Set<string>> {
    const rows = await this.db.getAllAsync<{ id: string }>(
      `SELECT id FROM ${table} WHERE userId = ? AND syncStatus = 'pending'`,
      userId,
    );
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Review events are immutable; a known id is only marked as synced, or as
   * undone if another device undid it. An undo made here that the server has
   * not heard about yet stays queued.
   */
  private async writeReviewEvents(events: ReviewEvent[]): Promise<void> {
    for (const event of events) {
      await this.db.runAsync(
        `INSERT INTO review_log (eventId, cardId, userId, rating, interval, easeFactor, reviewedAt, syncStatus, undone)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'synced', ?)
         ON CONFLICT (eventId) DO UPDATE SET
           syncStatus = CASE WHEN undone > excluded.undone THEN syncStatus ELSE 'synced' END,
           previousState = CASE WHEN excluded.undone = 1 THEN NULL ELSE previousState END,
           undone = MAX(undone, excluded.undone)`,
        event.eventId,
        event.cardId,
        event.userId,
        event.rating,
        event.interval,
        event.easeFactor,
        event.reviewedAt,
        event.undone ? 1 : 0,
      );
    }
  }

  private async writeDecks(decks: Deck[]): Promise<void> {
    for (const deck of decks) {
      await this.db.runAsync(
        `INSERT INTO decks (id, userId, name, language, newCardsPerDay, maxReviewsPerDay,
                            reverseCards, showExamples, showGrammarNotes, showRelatedWords,
                            cardCount, createdAt, lastModified, syncStatus, deleted,
                            scheduler, desiredRetention)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           userId = excluded.userId,
           name = excluded.name,
           language = excluded.language,
           newCardsPerDay = excluded.newCardsPerDay,
           maxReviewsPerDay = excluded.maxReviewsPerDay,
           reverseCards = excluded.reverseCards,
           showExamples = excluded.showExamples,
           showGrammarNotes = excluded.showGrammarNotes,
           showRelatedWords = excluded.showRelatedWords,
           cardCount = excluded.cardCount,
           lastModified = excluded.lastModified,
           syncStatus = excluded.syncStatus,
           deleted = excluded.deleted,
           scheduler = excluded.scheduler,
           desiredRetention = excluded.desiredRetention`,
        deck.id,
        deck.userId,
        deck.name,
        deck.language,
        deck.newCardsPerDay === undefined ? 20 : deck.newCardsPerDay,
        deck.maxReviewsPerDay === undefined ? 50 : deck.maxReviewsPerDay,
        deck.reverseCards ? 1 : 0,
        deck.showExamples !== false ? 1 : 0,
        deck.showGrammarNotes !== false ? 1 : 0,
        deck.showRelatedWords !== false ? 1 : 0,
        deck.cardCount,
        deck.createdAt,
        deck.lastModified,
        deck.syncStatus,
        deck.deleted ? 1 : 0,
        deck.scheduler ?? null,
        deck.desiredRetention ?? null,
      );
    }
  }

  private async writeCards(cards: Card[]): Promise<void> {
    for (const card of cards) {
      await this.db.runAsync(
        `INSERT INTO cards (id, deckId, userId, front, back, language, examples, grammarNotes, relatedWords, interval,
                            easeFactor, repetitions, phase, lapses, learningStep, leech,
                            introducedAt, dueDay, buriedUntil, suspended, nextReview, status, lastModified, syncStatus, deleted, starred, tags, exampleTranslations,
                            stability, difficulty, lastReviewedAt, contentModified, scheduleModified)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           deckId = excluded.deckId,
           userId = excluded.userId,
           front = excluded.front,
           back = excluded.back,
           language = excluded.language,
           examples = excluded.examples,
           grammarNotes = excluded.grammarNotes,
           relatedWords = excluded.relatedWords,
           interval = excluded.interval,
           easeFactor = excluded.easeFactor,
           repetitions = excluded.repetitions,
           phase = excluded.phase,
           lapses = excluded.lapses,
           learningStep = excluded.learningStep,
           leech = excluded.leech,
           introducedAt = excluded.introducedAt,
           dueDay = excluded.dueDay,
           buriedUntil = excluded.buriedUntil,
           suspended = excluded.suspended,
           nextReview = excluded.nextReview,
           status = excluded.status,
           lastModified = excluded.lastModified,
           syncStatus = excluded.syncStatus,
           deleted = excluded.deleted,
           starred = excluded.starred,
           tags = excluded.tags,
           exampleTranslations = excluded.exampleTranslations,
           stability = excluded.stability,
           difficulty = excluded.difficulty,
           lastReviewedAt = excluded.lastReviewedAt,
           contentModified = excluded.contentModified,
           scheduleModified = excluded.scheduleModified`,
        card.id,
        card.deckId,
        card.userId,
        card.front,
        card.back,
        card.language,
        JSON.stringify(card.examples ?? []),
        JSON.stringify(card.grammarNotes ?? []),
        JSON.stringify(card.relatedWords ?? []),
        card.interval,
        card.easeFactor,
        card.repetitions,
        card.phase ?? 'new',
        card.lapses ?? 0,
        card.learningStep ?? 0,
        card.leech ? 1 : 0,
        card.introducedAt ?? null,
        card.dueDay ?? null,
        card.buriedUntil ?? null,
        card.suspended ? 1 : 0,
        card.nextReview,
        card.status,
        card.lastModified,
        card.syncStatus,
        card.deleted ? 1 : 0,
        card.starred ? 1 : 0,
        JSON.stringify(card.tags ?? []),
        JSON.stringify(card.exampleTranslations ?? []),
        finiteOrNull(card.stability),
        finiteOrNull(card.difficulty),
        card.lastReviewedAt ?? null,
        card.contentModified ?? null,
        card.scheduleModified ?? null,
      );
    }
  }
}

// --- row mapping -----------------------------------------------------------

/** Fixed SQL identifiers; callers can only patch known card columns. */
const CARD_UPDATE_COLUMNS = [
  'deckId', 'userId', 'front', 'back', 'language', 'examples', 'exampleTranslations', 'grammarNotes',
  'relatedWords', 'interval', 'easeFactor', 'repetitions', 'phase', 'lapses',
  'learningStep', 'leech', 'introducedAt', 'dueDay', 'buriedUntil', 'suspended',
  'nextReview', 'status', 'lastModified', 'syncStatus', 'deleted', 'starred', 'tags',
  'stability', 'difficulty', 'lastReviewedAt',
] as const satisfies readonly (keyof Card)[];

/**
 * The part of a card a review changes (`CARD_SCHEDULE_FIELDS`), with every column present so that
 * undoing one also clears what the review set. The defaults match `writeCards`.
 */
function scheduleOf(card: Card): Partial<Card> {
  return {
    interval: card.interval,
    easeFactor: card.easeFactor,
    repetitions: card.repetitions,
    phase: card.phase ?? 'new',
    lapses: card.lapses ?? 0,
    learningStep: card.learningStep ?? 0,
    leech: card.leech ?? false,
    introducedAt: card.introducedAt,
    dueDay: card.dueDay,
    nextReview: card.nextReview,
    status: card.status,
    stability: finiteOrNull(card.stability) ?? undefined,
    difficulty: finiteOrNull(card.difficulty) ?? undefined,
    lastReviewedAt: card.lastReviewedAt,
  };
}

/**
 * Set the time of whichever half of the card `changes` touches to `now`, and
 * pin the other half to when it last changed, which for a card without separate
 * times is its old `lastModified`. The right-hand sides read the row as it was
 * before the update.
 */
function stampHalves(changes: Partial<Card>, now: string): { sql: string; params: string[] } {
  const scheduleFields: readonly string[] = CARD_SCHEDULE_FIELDS;
  const keys = Object.keys(changes);
  const schedule = keys.some((key) => scheduleFields.includes(key));
  const content = keys.some((key) => !scheduleFields.includes(key));
  if (schedule && content) return { sql: 'contentModified = ?, scheduleModified = ?', params: [now, now] };
  const [changed, other] = schedule
    ? ['scheduleModified', 'contentModified']
    : ['contentModified', 'scheduleModified'];
  const sql = `${changed} = ?, ${other} = CASE
    WHEN contentModified IS NULL OR scheduleModified IS NULL
      OR lastModified > MAX(contentModified, scheduleModified) THEN lastModified
    ELSE ${other} END`;
  return { sql, params: [now] };
}

interface DeckRow {
  id: string;
  userId: string;
  name: string;
  language: string;
  newCardsPerDay: number | null;
  maxReviewsPerDay: number | null;
  reverseCards: number;
  showExamples: number;
  showGrammarNotes: number;
  showRelatedWords: number;
  cardCount: number;
  createdAt: string;
  lastModified: string;
  syncStatus: string;
  deleted: number;
  scheduler: string | null;
  desiredRetention: number | null;
}

interface CardRow {
  id: string;
  deckId: string;
  userId: string;
  front: string;
  back: string;
  language: string;
  examples: string;
  exampleTranslations: string;
  grammarNotes: string;
  relatedWords: string;
  interval: number;
  easeFactor: number;
  repetitions: number;
  phase: string;
  lapses: number;
  learningStep: number;
  leech: number;
  introducedAt: string | null;
  dueDay: string | null;
  buriedUntil: string | null;
  suspended: number;
  starred: number;
  tags: string;
  nextReview: string;
  status: string;
  lastModified: string;
  syncStatus: string;
  deleted: number;
  stability: number | null;
  difficulty: number | null;
  lastReviewedAt: string | null;
  contentModified: string | null;
  scheduleModified: string | null;
}

interface ReviewEventRow {
  eventId: string;
  cardId: string;
  userId: string;
  rating: string;
  interval: number;
  easeFactor: number;
  reviewedAt: string;
  syncStatus: string;
  undone: number;
}

interface UndoRow {
  id: number;
  cardId: string;
  previousState: string;
}

/** The columns that decide when a card is due, and nothing it says. */
type ScheduleRow = Pick<
  CardRow,
  'id' | 'deckId' | 'phase' | 'status' | 'nextReview' | 'dueDay' | 'buriedUntil' | 'suspended' | 'introducedAt'
>;

interface ReviewCountRow {
  previousState: string | null;
  reviewedAt: string;
}

function toDeck(row: DeckRow): Deck {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    language: row.language as Deck['language'],
    newCardsPerDay: row.newCardsPerDay === undefined ? 20 : row.newCardsPerDay,
    maxReviewsPerDay: row.maxReviewsPerDay === undefined ? 50 : row.maxReviewsPerDay,
    reverseCards: Boolean(row.reverseCards),
    showExamples: row.showExamples !== 0,
    showGrammarNotes: row.showGrammarNotes !== 0,
    showRelatedWords: row.showRelatedWords !== 0,
    cardCount: row.cardCount,
    createdAt: row.createdAt,
    lastModified: row.lastModified,
    syncStatus: row.syncStatus as Deck['syncStatus'],
    ...(row.deleted ? { deleted: true } : {}),
    ...(row.scheduler === 'fsrs' || row.scheduler === 'sm2' ? { scheduler: row.scheduler } : {}),
    ...(typeof row.desiredRetention === 'number' ? { desiredRetention: row.desiredRetention } : {}),
  };
}

function toCard(row: CardRow): Card {
  return {
    id: row.id,
    deckId: row.deckId,
    userId: row.userId,
    front: row.front,
    back: row.back,
    language: row.language as Card['language'],
    examples: parseJsonArray(row.examples),
    exampleTranslations: parseJsonArray(row.exampleTranslations),
    grammarNotes: parseJsonArray(row.grammarNotes),
    relatedWords: parseJsonArray(row.relatedWords),
    tags: parseJsonArray(row.tags),
    interval: row.interval,
    easeFactor: row.easeFactor,
    repetitions: row.repetitions,
    phase: row.phase as Card['phase'],
    lapses: row.lapses,
    learningStep: row.learningStep,
    nextReview: row.nextReview,
    status: row.status as Card['status'],
    lastModified: row.lastModified,
    syncStatus: row.syncStatus as Card['syncStatus'],
    ...(row.introducedAt ? { introducedAt: row.introducedAt } : {}),
    ...dueDayOf(row),
    ...(row.buriedUntil ? { buriedUntil: row.buriedUntil } : {}),
    starred: Boolean(row.starred),
    ...(row.suspended ? { suspended: true } : {}),
    ...(row.leech ? { leech: true } : {}),
    ...(row.deleted ? { deleted: true } : {}),
    ...(typeof row.stability === 'number' ? { stability: row.stability } : {}),
    ...(typeof row.difficulty === 'number' ? { difficulty: row.difficulty } : {}),
    ...(row.lastReviewedAt ? { lastReviewedAt: row.lastReviewedAt } : {}),
    ...(row.contentModified ? { contentModified: row.contentModified } : {}),
    ...(row.scheduleModified ? { scheduleModified: row.scheduleModified } : {}),
  };
}

/** A review card saved before `dueDay` existed gets it from its due time. */
function dueDayOf(row: Pick<CardRow, 'dueDay' | 'phase' | 'nextReview'>): Pick<Card, 'dueDay'> {
  if (row.dueDay) return { dueDay: row.dueDay };
  return row.phase === 'review' ? { dueDay: collectionDayKey(new Date(row.nextReview)) } : {};
}

/**
 * Enough of a card to count and queue it. Only for the core counting helpers:
 * it has no front, back or scheduler state, so it must not leave this file.
 */
function toScheduleOnlyCard(row: ScheduleRow): Card {
  return {
    id: row.id,
    deckId: row.deckId,
    phase: row.phase as Card['phase'],
    status: row.status as Card['status'],
    nextReview: row.nextReview,
    ...dueDayOf(row),
    ...(row.buriedUntil ? { buriedUntil: row.buriedUntil } : {}),
    ...(row.suspended ? { suspended: true } : {}),
    ...(row.introducedAt ? { introducedAt: row.introducedAt } : {}),
  } as Card;
}

/** Whether an answer used up some of the deck's daily review allowance. */
function countsAsReview(row: ReviewCountRow): boolean {
  const previous = row.previousState ? parseCardSnapshot(row.previousState) : null;
  return !previous ||
    schedulingStateFor(previous).phase === 'review' ||
    isInterdayLearningCard(previous, new Date(row.reviewedAt));
}

function ratingName(value: string): RatingName | undefined {
  return value === 'again' || value === 'hard' || value === 'good' || value === 'easy' ? value : undefined;
}

/**
 * How far a card's memory state may sit from its replayed history before it is
 * repaired. Devices in different time zones can count a day differently; this
 * keeps rounding from rewriting cards for nothing.
 */
const MEMORY_TOLERANCE = 0.01;

function isClose(value: number | undefined, target: number | undefined, tolerance: number): boolean {
  if (value === undefined || target === undefined) return value === target;
  return Math.abs(value - target) <= Math.abs(target) * tolerance;
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseCardSnapshot(value: string): Card | null {
  try {
    const parsed = JSON.parse(value) as Card;
    return parsed && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function toReviewEvent(row: ReviewEventRow): ReviewEvent {
  return {
    eventId: row.eventId,
    cardId: row.cardId,
    userId: row.userId,
    rating: row.rating as ReviewEvent['rating'],
    interval: row.interval,
    easeFactor: row.easeFactor,
    reviewedAt: row.reviewedAt,
    syncStatus: row.syncStatus as ReviewEvent['syncStatus'],
    ...(row.undone ? { undone: true as const } : {}),
  };
}

/** Stored settings, keeping only entries that are still valid. */
function parseSettingsJson(value: string): UserSettings {
  try {
    const parsed = JSON.parse(value) as Record<string, { value?: unknown; updatedAt?: unknown }> | null;
    const settings: Partial<Record<SettingKey, SettingEntry<unknown>>> = {};
    for (const key of SETTING_KEYS) {
      const entry = parsed?.[key];
      if (entry && typeof entry.updatedAt === 'string' && isSettingValue(key, entry.value)) {
        settings[key] = { value: entry.value, updatedAt: entry.updatedAt };
      }
    }
    return settings as UserSettings;
  } catch {
    return {};
  }
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Cache key normalisation, so "Hablar " and "hablar" share one entry. */
function normaliseWord(word: string): string {
  return word.trim().toLowerCase();
}

/** A definition as the example cache compares it: case and spacing ignored. */
function normaliseMeaning(meaning: string): string {
  return meaning.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * A SQLite date modifier that shifts a UTC timestamp onto the device's local
 * day, e.g. `-480 minutes` in California.
 *
 * The obvious spelling is SQLite's own `localtime` modifier, and it is not
 * used here on purpose: it needs the platform's timezone database, which the
 * wasm build behind expo-sqlite on the web does not reliably carry — the same
 * query would then bucket by UTC on the web and by local time on a phone, and
 * a streak would disagree with itself across a user's own devices. Passing the
 * offset explicitly makes every target agree.
 *
 * Historical rows are bucketed with today's offset, so the hour either side of
 * a daylight-saving change can land on the neighbouring day. Anki accepts the
 * same imprecision with its fixed day cutoff, and the alternative — a timezone
 * database in the bundle — is not worth 400 kB to move one review.
 */
function collectionDayModifier(now: Date): string {
  // `getTimezoneOffset` is minutes to add to local time to reach UTC, so the
  // modifier that goes the other way is its negation.
  return `${-now.getTimezoneOffset() - 4 * 60} minutes`;
}
