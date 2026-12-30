import type { UserSettings } from '@fluentflow/core';
import type { Repository } from '../db/repository';
import { EndpointMissingError, EpochMismatchError, pushBatches, splitForSeed, type InvalidRecord, type SyncRecords, type SyncRemote } from './remote';

/**
 * The sync engine.
 *
 * The sync server's database is the single source of truth. This device keeps
 * a working copy in SQLite so studying never waits on the network, and the
 * engine's job is to keep that copy equal to the server's:
 *
 *  1. **Adopt the server's collection.** The first time a device meets the
 *     server (or after the collection was re-seeded), it throws its own copy
 *     away and downloads the server's, keeping only what was made before
 *     signing in and never uploaded. When the server has nothing yet, the
 *     device uploads its copy instead: the desktop app always, any other
 *     device only once it has at least one card.
 *  2. **Push, then pull.** Local changes are queued (`syncStatus = 'pending'`)
 *     and pushed; the server keeps the newer of its copy and ours (for a card,
 *     the newer schedule and the newer content separately) and hands
 *     back its copy when ours lost. Then everything that changed on the server
 *     since the last pull is applied over the local copy. A record the server
 *     will not store is left out of later pushes until it changes, so it
 *     holds up nothing but itself.
 *  3. **Settings ride along.** The account's settings (daily goal, theme,
 *     interface language) are exchanged on every cycle too, through their own
 *     endpoint: send them if changed here, otherwise fetch the server's.
 *  4. **One cycle at a time.** Triggers overlap — launch, a review, the app
 *     coming back to the foreground, the poll — so a running cycle coalesces
 *     them into a single re-run. `markSynced` is conditional on
 *     `lastModified`, so a review made during the round trip stays queued.
 */

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error' | 'waiting';

export interface SyncStatus {
  state: SyncState;
  pending: number;
  lastSyncedAt: string | null;
  error: string | null;
}

export interface SyncEngineOptions {
  repository: Repository;
  userId: string;
  /** False when sign-in is unconfigured or the user is not signed in. */
  cloudEnabled: boolean;
  /** Resolves the sync server for this build, or null when it has none. */
  remote: () => Promise<SyncRemote | null>;
  /**
   * Whether this device may create the server's collection from its own copy
   * when the server has none, even an empty one. Every other device does so
   * only once it has a card, and waits until then.
   */
  canSeed: boolean;
  onStatus: (status: SyncStatus) => void;
  /** Called after server cards have been written locally. */
  onRemoteCardsApplied?: () => Promise<void> | void;
  /** Called when the server's settings changed this device's copy. */
  onRemoteSettingsApplied?: (settings: UserSettings) => void;
  /** How often to look for local changes to push. */
  pushIntervalMs?: number;
  /** How often to pull when nothing local has changed. */
  pullIntervalMs?: number;
}

const DEFAULT_PUSH_INTERVAL_MS = 3_000;
const DEFAULT_PULL_INTERVAL_MS = 30_000;

export class SyncEngine {
  private readonly repository: Repository;
  private readonly userId: string;
  private readonly cloudEnabled: boolean;
  private readonly resolveRemote: () => Promise<SyncRemote | null>;
  private readonly canSeed: boolean;
  private readonly onStatus: (status: SyncStatus) => void;
  private readonly onRemoteCardsApplied?: () => Promise<void> | void;
  private readonly onRemoteSettingsApplied?: (settings: UserSettings) => void;
  /** Set once the server turns out not to have the settings endpoint. */
  private settingsUnsupported = false;
  private readonly pushIntervalMs: number;
  private readonly pullIntervalMs: number;

  /** Records the server refused, by kind and id, as they were when it did. */
  private refused = new Map<string, { version: string; message: string }>();

  private remote: SyncRemote | null = null;
  private status: SyncStatus = { state: 'idle', pending: 0, lastSyncedAt: null, error: null };
  private running = false;
  /** The running {@link sync}, for callers that arrive while it is under way. */
  private current: Promise<SyncStatus> | null = null;
  /** Set when a trigger arrives mid-cycle; drives exactly one re-run. */
  private rerunRequested = false;
  private online = true;
  private disposed = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private lastCycleAt = 0;
  /** Cycles that have failed in a row; spaces out the poll's retries. */
  private failures = 0;

  constructor(options: SyncEngineOptions) {
    this.repository = options.repository;
    this.userId = options.userId;
    this.cloudEnabled = options.cloudEnabled;
    this.resolveRemote = options.remote;
    this.canSeed = options.canSeed;
    this.onStatus = options.onStatus;
    this.onRemoteCardsApplied = options.onRemoteCardsApplied;
    this.onRemoteSettingsApplied = options.onRemoteSettingsApplied;
    this.pushIntervalMs = options.pushIntervalMs ?? DEFAULT_PUSH_INTERVAL_MS;
    this.pullIntervalMs = options.pullIntervalMs ?? DEFAULT_PULL_INTERVAL_MS;
  }

  async start(): Promise<void> {
    await this.refreshPendingCount();
    if (!this.cloudEnabled) {
      this.emit({ state: 'idle' });
      return;
    }

    this.remote = await this.resolveRemote();
    if (this.disposed) return;
    if (!this.remote) {
      this.emit({ state: 'error', error: 'This build has no sync server configured.' });
      return;
    }

    const meta = await this.repository.getSyncMeta(this.userId);
    this.status.lastSyncedAt = meta.lastPulledAt ?? null;

    this.timers.push(
      setInterval(() => void this.tick(), this.pushIntervalMs),
    );
    await this.sync();
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  setOnline(online: boolean): void {
    const wasOffline = !this.online;
    this.online = online;
    if (!online) {
      this.emit({ state: 'offline' });
      return;
    }
    // Coming back from offline is the most valuable moment to sync.
    if (wasOffline) void this.sync();
  }

  /**
   * Run a full cycle. Safe to call from anywhere, any time.
   *
   * `probe` tries even while the platform says the device is offline. That
   * signal is a hint, not proof: after the Mac wakes, the renderer can miss
   * the event that says the network is back and believe it is offline until
   * restarted. The poll probes once per pull interval, so a stale hint costs
   * one doomed request now and then instead of stopping sync for good.
   *
   * A call made while a cycle is running resolves when that one finishes, so
   * whoever awaits it can rely on the server's changes being here.
   */
  async sync(options: { probe?: boolean } = {}): Promise<SyncStatus> {
    if (this.disposed) return this.status;
    if (!this.cloudEnabled || !this.remote) {
      await this.refreshPendingCount();
      return this.status;
    }
    if (!this.online && !options.probe) {
      await this.refreshPendingCount();
      return this.emit({ state: 'offline' });
    }
    if (this.running) {
      this.rerunRequested = true;
      return this.current ?? this.status;
    }

    this.running = true;
    this.current = this.run(this.remote);
    return this.current;
  }

  private async run(remote: SyncRemote): Promise<SyncStatus> {
    this.lastCycleAt = Date.now();
    if (this.status.state !== 'waiting') this.emit({ state: 'syncing', error: null });

    try {
      let waiting = false;
      do {
        this.rerunRequested = false;
        const outcome = await this.cycle(remote);
        waiting = outcome.waiting;
        if (outcome.cardsApplied) await this.onRemoteCardsApplied?.();
      } while (this.rerunRequested && !this.disposed);
      await this.exchangeSettings(remote);
      // The server answered, whatever the platform last said.
      this.online = true;
      this.failures = 0;

      await this.refreshPendingCount();
      if (waiting) return this.emit({ state: 'waiting', error: null });
      const now = new Date().toISOString();
      await this.repository.setSyncMeta(this.userId, { lastPulledAt: now, lastPushedAt: now });
      const problem = this.refusalMessage();
      return this.emit({ state: problem ? 'error' : 'idle', lastSyncedAt: now, error: problem });
    } catch (error) {
      if (this.disposed) return this.status;
      this.failures++;
      await this.refreshPendingCount();
      const message = error instanceof Error ? error.message : String(error);
      // A network failure is not an error state the user needs to act on; it is
      // the normal offline case arriving through a different door.
      return this.emit({
        state: isNetworkError(message) ? 'offline' : 'error',
        error: isNetworkError(message) ? null : message,
      });
    } finally {
      this.running = false;
      this.current = null;
    }
  }

  /** The poll: push promptly when something changed, pull now and then. */
  private async tick(): Promise<void> {
    if (this.disposed || this.running) return;
    await this.refreshPendingCount();
    const elapsed = Date.now() - this.lastCycleAt;
    const due = elapsed >= this.pullIntervalMs;
    if (!this.online) {
      if (due) await this.sync({ probe: true });
      return;
    }
    // A refused record stays pending, and must not cause a push every tick.
    const waiting = this.status.pending > this.refused.size;
    // While the server is failing, wait twice as long after each attempt, up to
    // the pull interval, instead of resending the same upload every tick.
    const rested = this.failures === 0 || elapsed >= this.pushIntervalMs * 2 ** this.failures;
    if ((waiting && rested) || due) await this.sync();
  }

  /**
   * Stop a cycle whose account has signed out or changed. Checked before each
   * request and before the local copy is replaced; what a request already
   * stored on the server is still recorded, because it did happen.
   */
  private assertRunning(): void {
    if (this.disposed) throw new Error('Sync stopped: the account changed.');
  }

  private async cycle(remote: SyncRemote): Promise<{ cardsApplied: boolean; waiting: boolean }> {
    const meta = await this.repository.getSyncMeta(this.userId);
    this.assertRunning();
    try {
      if (meta.epoch) return await this.exchange(remote, meta.epoch, meta.cursor);
      return await this.adopt(remote, (await remote.state()).epoch);
    } catch (error) {
      this.assertRunning();
      // The server's collection is not the one this copy was built from.
      if (error instanceof EpochMismatchError) return this.adopt(remote, error.epoch);
      throw error;
    }
  }

  /** Push local changes, then pull the server's. */
  private async exchange(
    remote: SyncRemote,
    epoch: string,
    cursor: string | undefined,
  ): Promise<{ cardsApplied: boolean; waiting: boolean }> {
    const [pendingDecks, pendingCards, pendingEvents] = await Promise.all([
      this.repository.pendingDecks(this.userId),
      this.repository.pendingCards(this.userId),
      this.repository.pendingReviewEvents(this.userId),
    ]);
    const { decks, cards, reviewEvents } = this.withoutRefused({
      decks: pendingDecks,
      cards: pendingCards,
      reviewEvents: pendingEvents,
    });
    let cardsApplied = 0;
    for (const batch of pushBatches({ decks, cards, reviewEvents })) {
      this.assertRunning();
      const { rejected, invalid } = await remote.push(epoch, batch);
      // Recorded batch by batch, so a later one failing does not send these again.
      const stored = this.noteRefused(batch, invalid);
      await this.repository.markSynced(stored.decks, stored.cards, stored.reviewEvents);
      // The server kept a newer copy than ours: take it.
      if (rejected.decks.length + rejected.cards.length > 0) {
        const applied = await this.repository.applyServerChanges(this.userId, {
          ...rejected,
          reviewEvents: [],
        });
        cardsApplied += applied.cardsApplied;
      }
    }

    this.assertRunning();
    const changes = await remote.pull(epoch, cursor);
    if (changes.decks.length + changes.cards.length + changes.reviewEvents.length > 0) {
      const applied = await this.repository.applyServerChanges(this.userId, changes);
      cardsApplied += applied.cardsApplied;
    }
    await this.repository.setSyncMeta(this.userId, { cursor: changes.cursor });
    return { cardsApplied: cardsApplied > 0, waiting: false };
  }

  /** What is worth sending: everything but records refused as they are now. */
  private withoutRefused(pending: SyncRecords): SyncRecords {
    if (this.refused.size === 0) return pending;
    const current = new Map(versions(pending));
    // Forget refusals of records that have changed since, or are gone.
    for (const [key, refusal] of this.refused) {
      if (current.get(key) !== refusal.version) this.refused.delete(key);
    }
    return withoutKeys(pending, this.refused);
  }

  /** Remember what the server refused, and return what it did store. */
  private noteRefused(sent: SyncRecords, invalid: InvalidRecord[] = []): SyncRecords {
    if (invalid.length === 0) return sent;
    const sentVersions = new Map(versions(sent));
    const names = new Map<string, string>([
      ...sent.decks.map((deck) => [`deck:${deck.id}`, deck.name] as const),
      ...sent.cards.map((card) => [`card:${card.id}`, card.front] as const),
    ]);
    const refusedNow = new Set<string>();
    for (const record of invalid) {
      const key = `${record.kind}:${record.id}`;
      refusedNow.add(key);
      const name = names.get(key);
      const short = name && name.length > 40 ? `${name.slice(0, 40)}…` : name;
      this.refused.set(key, {
        version: sentVersions.get(key) ?? '',
        message: short ? `“${short}” could not be uploaded: ${record.message}` : `A record could not be uploaded: ${record.message}`,
      });
    }
    return withoutKeys(sent, refusedNow);
  }

  private refusalMessage(): string | null {
    const [first] = this.refused.values();
    if (!first) return null;
    const others = this.refused.size - 1;
    return others > 0 ? `${first.message} (and ${others} more)` : first.message;
  }

  /** Bring this device onto the server's collection, or create it. */
  private async adopt(
    remote: SyncRemote,
    serverEpoch: string | null,
  ): Promise<{ cardsApplied: boolean; waiting: boolean }> {
    if (serverEpoch === null) {
      const records = await this.repository.collectionForUpload(this.userId);
      // A device that cannot always seed still may once it has cards of its
      // own, so an account used only in the browser gets a server copy. A
      // device with nothing waits, so it cannot claim the empty server ahead
      // of the device holding the real collection.
      if (!this.canSeed && records.cards.length === 0) return { cardsApplied: false, waiting: true };
      this.assertRunning();
      // The server caps a request's size, so a large collection is created
      // with its first part and the rest follows as ordinary pushes.
      const { first, complete } = splitForSeed(records);
      // Queued before the request: if its answer is lost, the next cycle finds
      // a collection on the server and adopts it, and must keep the rest.
      if (!complete) await this.repository.markAllUnsent(this.userId);
      this.assertRunning();
      const seeded = await remote.seed(first);
      const stored = this.noteRefused(first, seeded.invalid);
      await this.repository.markSynced(stored.decks, stored.cards, stored.reviewEvents);
      await this.repository.setSyncMeta(this.userId, { epoch: seeded.epoch, cursor: seeded.cursor });
      // The rest of a large collection, and anything changed during the upload,
      // is still pending; send it now.
      this.rerunRequested = true;
      return { cardsApplied: false, waiting: false };
    }

    this.assertRunning();
    const everything = await remote.pull(serverEpoch);
    this.assertRunning();
    const kept = await this.repository.replaceWithServerCopy(this.userId, everything);
    await this.repository.setSyncMeta(this.userId, { epoch: serverEpoch, cursor: everything.cursor });
    // Cards made before signing in are still queued; send them now.
    if (kept) this.rerunRequested = true;
    return { cardsApplied: true, waiting: false };
  }

  /**
   * Send this device's settings if it changed any, otherwise fetch the
   * server's. Either way the answer is the server's merged copy, which is
   * folded into ours.
   */
  private async exchangeSettings(remote: SyncRemote): Promise<void> {
    if (this.settingsUnsupported || this.disposed) return;
    try {
      const pending = await this.repository.pendingSettings(this.userId);
      const server = pending ? await remote.putSettings(pending) : await remote.getSettings();
      const applied = await this.repository.applyServerSettings(this.userId, server);
      if (applied.changed && !this.disposed) this.onRemoteSettingsApplied?.(applied.settings);
    } catch (error) {
      // A server that has not been updated yet must not stop cards syncing;
      // settings stay queued here until it has the endpoint.
      if (error instanceof EndpointMissingError) {
        this.settingsUnsupported = true;
        return;
      }
      throw error;
    }
  }

  private async refreshPendingCount(): Promise<void> {
    this.status.pending = await this.repository.countPending(this.userId);
  }

  private emit(patch: Partial<SyncStatus>): SyncStatus {
    this.status = { ...this.status, ...patch };
    if (!this.disposed) this.onStatus(this.status);
    return this.status;
  }
}

/**
 * Each record's key, and a value that changes whenever its content does. Not
 * `lastModified`: an edit can carry the same time as the copy it replaces.
 */
function versions({ decks, cards, reviewEvents }: SyncRecords): [string, string][] {
  return [
    ...decks.map((deck): [string, string] => [`deck:${deck.id}`, JSON.stringify(deck)]),
    ...cards.map((card): [string, string] => [`card:${card.id}`, JSON.stringify(card)]),
    ...reviewEvents.map((event): [string, string] => [`reviewEvent:${event.eventId}`, event.undone ? 'undone' : 'kept']),
  ];
}

function withoutKeys(records: SyncRecords, keys: { has(key: string): boolean }): SyncRecords {
  return {
    decks: records.decks.filter((deck) => !keys.has(`deck:${deck.id}`)),
    cards: records.cards.filter((card) => !keys.has(`card:${card.id}`)),
    reviewEvents: records.reviewEvents.filter((event) => !keys.has(`reviewEvent:${event.eventId}`)),
  };
}

function isNetworkError(message: string): boolean {
  return /network|offline|unavailable|failed to fetch|load failed|timeout|timed out|ETIMEDOUT|ENOTFOUND/i.test(message);
}
