import type { SQLiteDatabase } from 'expo-sqlite';
import { uuid } from '@fluentflow/core';

/**
 * Local database schema and migrations.
 *
 * SQLite is the device's working copy. Every read the UI performs and every
 * write a review produces goes here first, so the app works on a train; the
 * sync server's database is the source of truth that this copy is reconciled
 * with whenever the network allows. `syncStatus` is the local upload queue and
 * never leaves the device.
 *
 * Migrations run in order and are recorded in `user_version`, so upgrading an
 * installed app never re-runs a completed step.
 */

export const DATABASE_NAME = 'fluentflow.db';

type Migration = (db: SQLiteDatabase) => Promise<void>;

const migrations: Migration[] = [
  // 1 — decks, cards and the sync bookkeeping they need.
  async (db) => {
    await db.execAsync(`
      CREATE TABLE decks (
        id            TEXT PRIMARY KEY NOT NULL,
        userId        TEXT NOT NULL,
        name          TEXT NOT NULL,
        language      TEXT NOT NULL,
        cardCount     INTEGER NOT NULL DEFAULT 0,
        createdAt     TEXT NOT NULL,
        lastModified  TEXT NOT NULL,
        syncStatus    TEXT NOT NULL DEFAULT 'pending',
        deleted       INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE cards (
        id            TEXT PRIMARY KEY NOT NULL,
        deckId        TEXT NOT NULL,
        userId        TEXT NOT NULL,
        front         TEXT NOT NULL,
        back          TEXT NOT NULL,
        language      TEXT NOT NULL,
        examples      TEXT NOT NULL DEFAULT '[]',
        interval      REAL NOT NULL DEFAULT 0,
        easeFactor    REAL NOT NULL DEFAULT 2.5,
        repetitions   INTEGER NOT NULL DEFAULT 0,
        nextReview    TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'new',
        lastModified  TEXT NOT NULL,
        syncStatus    TEXT NOT NULL DEFAULT 'pending',
        deleted       INTEGER NOT NULL DEFAULT 0
      );

      -- The study queue and deck list are hot paths on every launch. The
      -- collection-day scheduler uses dueDay while nextReview orders steps.
      CREATE INDEX idx_cards_due ON cards (userId, deckId, deleted, nextReview);
      CREATE INDEX idx_cards_deck ON cards (deckId, deleted);
      CREATE INDEX idx_decks_user ON decks (userId, deleted);

      -- Partial indexes keep the upload queue scan proportional to what is
      -- actually pending rather than to collection size.
      CREATE INDEX idx_cards_pending ON cards (userId) WHERE syncStatus = 'pending';
      CREATE INDEX idx_decks_pending ON decks (userId) WHERE syncStatus = 'pending';

      CREATE TABLE sync_meta (
        userId        TEXT PRIMARY KEY NOT NULL,
        lastPulledAt  TEXT,
        lastPushedAt  TEXT
      );
    `);
  },

  // 2 — generated example sentences, cached independently of the card.
  async (db) => {
    await db.execAsync(`
      -- Examples are cached by (word, language) rather than by card id so the
      -- same word in two decks only costs one inference, and so the cache
      -- survives a card being deleted and re-imported.
      CREATE TABLE example_cache (
        word       TEXT NOT NULL,
        language   TEXT NOT NULL,
        examples   TEXT NOT NULL,
        source     TEXT NOT NULL,
        createdAt  TEXT NOT NULL,
        PRIMARY KEY (word, language)
      );
    `);
  },

  // 3 — review history, for the statistics screen and for debugging scheduling.
  async (db) => {
    await db.execAsync(`
      CREATE TABLE review_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        cardId      TEXT NOT NULL,
        userId      TEXT NOT NULL,
        rating      TEXT NOT NULL,
        interval    REAL NOT NULL,
        easeFactor  REAL NOT NULL,
        reviewedAt  TEXT NOT NULL
      );

      CREATE INDEX idx_review_log_user ON review_log (userId, reviewedAt);
    `);
  },

  // 4 — the state Anki's scheduler needs on top of interval and ease.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE cards ADD COLUMN phase        TEXT NOT NULL DEFAULT 'new';
      ALTER TABLE cards ADD COLUMN lapses       INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN learningStep INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN leech        INTEGER NOT NULL DEFAULT 0;

      -- Existing cards have no phase, so it is reconstructed the way core's
      -- normalizeCard() does it: a card that has never been answered is new,
      -- one carrying a day-level interval has graduated, and the rest were
      -- somewhere in the middle. Interval and ease carry over untouched, so the
      -- reconstruction only decides which branch the next answer takes.
      UPDATE cards SET phase = CASE
        WHEN status = 'new' AND repetitions = 0 THEN 'new'
        WHEN interval >= 1 THEN 'review'
        ELSE 'learning'
      END;
    `);
  },

  // 5 — per-deck daily new-card limits and first-introduction timestamps.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE decks ADD COLUMN newCardsPerDay INTEGER DEFAULT 20;
      ALTER TABLE cards ADD COLUMN introducedAt TEXT;
    `);
  },

  // 6 — immutable review events that can be merged across devices.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE review_log ADD COLUMN eventId TEXT;
      ALTER TABLE review_log ADD COLUMN syncStatus TEXT NOT NULL DEFAULT 'pending';
    `);

    const rows = await db.getAllAsync<{ id: number }>(
      'SELECT id FROM review_log WHERE eventId IS NULL',
    );
    for (const row of rows) {
      await db.runAsync('UPDATE review_log SET eventId = ? WHERE id = ?', uuid(), row.id);
    }

    await db.execAsync(`
      CREATE UNIQUE INDEX idx_review_log_event_id ON review_log (eventId);
      CREATE INDEX idx_review_log_pending ON review_log (userId) WHERE syncStatus = 'pending';
    `);
  },

  // 7 — Anki's separate daily limits for new cards and reviews.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE decks ADD COLUMN maxReviewsPerDay INTEGER DEFAULT 50;
    `);
  },

  // 8 — collection-day due dates plus manual queue controls.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE cards ADD COLUMN dueDay TEXT;
      ALTER TABLE cards ADD COLUMN buriedUntil TEXT;
      ALTER TABLE cards ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0;
    `);
  },

  // 9 — local snapshot needed to undo the latest unsynced review safely.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE review_log ADD COLUMN previousState TEXT;
    `);
  },

  // 10 — reserved for the old review-limit migration; preserve user settings.
  async (db) => {
    await db.execAsync('SELECT 1;');
  },

  // 11 — study presentation preferences and optional card context.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE decks ADD COLUMN reverseCards INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE decks ADD COLUMN showExamples INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE decks ADD COLUMN showGrammarNotes INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE decks ADD COLUMN showRelatedWords INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE cards ADD COLUMN grammarNotes TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE cards ADD COLUMN relatedWords TEXT NOT NULL DEFAULT '[]';
    `);
  },
  // 12 — persistent card favorites.
  async (db) => {
    await db.execAsync("ALTER TABLE cards ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;");
  },
  // 13 — learner-managed labels for search and bulk organization.
  async (db) => {
    await db.execAsync("ALTER TABLE cards ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';");
    await db.execAsync('CREATE INDEX idx_cards_user_live ON cards (userId, deleted);');
  },
  // 14 — retain English translations alongside generated examples.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE cards ADD COLUMN exampleTranslations TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE example_cache ADD COLUMN translations TEXT NOT NULL DEFAULT '[]';
    `);
  },
  // 15 — the sync server's epoch and version cursor this copy was built from.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE sync_meta ADD COLUMN epoch TEXT;
      ALTER TABLE sync_meta ADD COLUMN cursor TEXT;
    `);
  },
  // 16 — account settings (daily goal, theme, interface language), synced
  // like cards instead of kept in per-device storage.
  async (db) => {
    await db.execAsync(`
      CREATE TABLE user_settings (
        userId   TEXT PRIMARY KEY,
        data     TEXT NOT NULL DEFAULT '{}',
        pending  INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
  // 17 — FSRS: each card's memory state, and each deck's scheduler choice.
  // Both are nullable: a card without a memory state is converted from its
  // SM-2 interval and ease (see Repository.convertCardsToFsrs), and a deck
  // without a choice runs FSRS at 90% retention.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE cards ADD COLUMN stability REAL;
      ALTER TABLE cards ADD COLUMN difficulty REAL;
      ALTER TABLE cards ADD COLUMN lastReviewedAt TEXT;
      ALTER TABLE decks ADD COLUMN scheduler TEXT;
      ALTER TABLE decks ADD COLUMN desiredRetention REAL;
    `);
  },
  // 18 — the definition a cached set of examples was written for. Sentences
  // are only right for one sense of a word, so a card whose definition differs
  // must not be handed them. Rows from before this have no definition and
  // never match, which makes the next reveal write them again.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE example_cache ADD COLUMN meaning TEXT;
    `);
  },
  // 19 — `undone`: an answer taken back after it was logged, which must stop
  // counting on every device. `claimed`: a record made before signing in and
  // not uploaded yet, which the first download of the account must not drop.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE review_log ADD COLUMN undone INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE review_log ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE decks ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 20 — when a card's schedule and its content each last changed, so sync can
  // merge them separately. Null (every card from before this) means both
  // changed at `lastModified`. Also recounts every deck: a synced deck used to
  // bring along another device's count.
  async (db) => {
    await db.execAsync(`
      ALTER TABLE cards ADD COLUMN contentModified TEXT;
      ALTER TABLE cards ADD COLUMN scheduleModified TEXT;
      UPDATE decks SET cardCount =
        (SELECT COUNT(*) FROM cards WHERE cards.deckId = decks.id AND cards.deleted = 0);
    `);
  },
];

export async function migrate(db: SQLiteDatabase): Promise<void> {
  // WAL keeps a long study session's writes from blocking the reads that
  // populate the next card.
  await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let version = row?.user_version ?? 0;

  while (version < migrations.length) {
    const migration = migrations[version];
    if (!migration) break;
    await db.withTransactionAsync(async () => {
      await migration(db);
      // Inside the transaction, so a step and the record that it ran are saved
      // together. Apart, a crash between them would run the step again, which
      // fails on the columns it already added and stops the app opening.
      //
      // PRAGMA does not accept bound parameters, and `version` is a loop counter
      // over a fixed-length array, so interpolation is safe here.
      await db.execAsync(`PRAGMA user_version = ${version + 1}`);
    });
    version++;
  }
}

export const SCHEMA_VERSION = migrations.length;
