import { normalizeCard, type Card, type Deck, type ReviewEvent, type UserSettings } from '@fluentflow/core';
import { appConfig } from '../firebase/config';
import { authApi } from '../firebase/client';
import { desktopBridge } from '../desktop';

/**
 * HTTP client for the sync API (apps/server, hosted on Railway).
 *
 * The server's Postgres database is the single source of truth for decks,
 * cards and review history. Firebase is used only to say who is signing in:
 * every request carries the user's Firebase ID token, and the server derives
 * the account from it.
 */

export interface SyncRecords {
  decks: Deck[];
  cards: Card[];
  reviewEvents: ReviewEvent[];
}

export interface SyncChanges extends SyncRecords {
  cursor: string;
}

export interface PushResult {
  rejected: { decks: Deck[]; cards: Card[] };
  /** Records the server would not store. Absent when it stored everything. */
  invalid?: InvalidRecord[];
}

/** A record the server refused, and why. The others in the request were stored. */
export interface InvalidRecord {
  kind: 'deck' | 'card' | 'reviewEvent';
  id: string;
  message: string;
}

/** The server's collection was seeded with a different epoch (or not at all). */
export class EpochMismatchError extends Error {
  readonly epoch: string | null;
  constructor(epoch: string | null) {
    super(epoch ? 'This device is out of date with the server.' : 'Nothing has been uploaded yet.');
    this.name = 'EpochMismatchError';
    this.epoch = epoch;
  }
}

export interface SyncRemote {
  state(): Promise<{ epoch: string | null }>;
  seed(records: SyncRecords, replaceEpoch?: string | null): Promise<{ epoch: string; cursor: string; invalid?: InvalidRecord[] }>;
  /** Send one batch; see {@link pushBatches}. */
  push(epoch: string, records: SyncRecords): Promise<PushResult>;
  pull(epoch: string, since?: string): Promise<SyncChanges>;
  /** The account's settings as the server holds them. */
  getSettings(): Promise<UserSettings>;
  /** Send settings; the server merges them and answers with the result. */
  putSettings(settings: UserSettings): Promise<UserSettings>;
}

/** The server predates an endpoint this build uses. */
export class EndpointMissingError extends Error {
  constructor(path: string) {
    super(`The sync server does not support ${path} yet.`);
    this.name = 'EndpointMissingError';
  }
}

/**
 * Where the sync API lives, or null when this build has none.
 *
 * Inside the desktop shell the page is served from `app://fluentflow`, so it
 * asks the shell which hosted app it keeps its bundle in step with — the same
 * server the browser and the phone talk to. Everywhere else the build says.
 */
export async function syncBaseUrl(): Promise<string | null> {
  const bridge = desktopBridge();
  if (bridge?.webBundle) {
    try {
      const { source } = await bridge.webBundle.status();
      if (source) return source.replace(/\/+$/, '');
    } catch {
      // Fall through to the build's own setting.
    }
  }
  return appConfig.syncBaseUrl;
}

/**
 * Pushes are sent in slices so a large import never meets the server's
 * per-request cap, and what was sent before a failed request stays sent.
 */
export const PUSH_BATCH = 1000;

/**
 * How long one request may take, answer and body included.
 *
 * The engine runs one cycle at a time, so a request that never settles stops
 * every later sync on this device until the app restarts. That happens: a
 * connection open when the Mac goes to sleep can come back dead without ever
 * erroring. Generous, because a first pull or a large push is megabytes.
 */
export const REQUEST_TIMEOUT_MS = 60_000;

export class SyncTimeoutError extends Error {
  constructor(path: string) {
    super(`The sync server timed out on ${path.split('?')[0]}.`);
    this.name = 'SyncTimeoutError';
  }
}

export function createSyncRemote(
  baseUrl: string,
  options: {
    timeoutMs?: number;
    fetch?: typeof fetch;
    /**
     * The account this remote is for. A request is refused once someone else is
     * signed in, so one account's cycle never runs against another's collection.
     */
    userId?: string;
    idToken?: (userId?: string) => Promise<string | null | undefined>;
  } = {},
): SyncRemote {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const idToken = options.idToken ?? (async (userId?: string) => authApi()?.idToken(userId));

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new SyncTimeoutError(path));
      }, timeoutMs);
    });

    const attempt = async (): Promise<T> => {
      const token = await idToken(options.userId);
      if (!token) throw new Error('Sign in to sync.');
      const response = await send(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      });
      if (response.ok) return (await response.json()) as T;

      const body = (await response.json().catch(() => null)) as
        | { error?: string; message?: string; epoch?: string | null }
        | null;
      if (response.status === 409 && body?.error === 'epoch_mismatch') {
        throw new EpochMismatchError(body.epoch ?? null);
      }
      if (response.status === 404) throw new EndpointMissingError(path);
      throw new Error(body?.message ?? `Sync failed (HTTP ${response.status}).`);
    };

    try {
      // Raced rather than relying on the abort alone: the token refresh is not
      // abortable, and not every fetch honours the signal once the body streams.
      return await Promise.race([attempt(), deadline]);
    } catch (error) {
      if (timedOut) throw new SyncTimeoutError(path);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    state: () => request('/api/sync/state'),

    seed: (records, replaceEpoch = null) =>
      request('/api/sync/seed', {
        method: 'POST',
        body: JSON.stringify({ ...toWire(records), replaceEpoch, partial: true }),
      }),

    async push(epoch, records) {
      const { rejected, invalid } = await request<PushResult>('/api/sync/push', {
        method: 'POST',
        body: JSON.stringify({ epoch, ...toWire(records), partial: true }),
      });
      return {
        rejected: { decks: rejected.decks, cards: rejected.cards.map(normalizeCard) },
        invalid: invalid ?? [],
      };
    },

    async pull(epoch, since) {
      const query = new URLSearchParams({ epoch, ...(since ? { since } : {}) });
      const changes = await request<SyncChanges>(`/api/sync/pull?${query}`);
      return { ...changes, cards: changes.cards.map(normalizeCard) };
    },

    async getSettings() {
      return (await request<{ settings: UserSettings }>('/api/settings')).settings ?? {};
    },

    async putSettings(settings) {
      const result = await request<{ settings: UserSettings }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      });
      return result.settings ?? {};
    },
  };
}

/**
 * Split an upload into requests. Decks first, so a pulled card never arrives
 * on another device before the deck it belongs to.
 */
export function pushBatches(records: SyncRecords): SyncRecords[] {
  return [
    ...slice(records.decks).map((decks) => ({ decks, cards: [], reviewEvents: [] })),
    ...slice(records.cards).map((cards) => ({ decks: [], cards, reviewEvents: [] })),
    ...slice(records.reviewEvents).map((reviewEvents) => ({ decks: [], cards: [], reviewEvents })),
  ];
}

/**
 * How much of a collection the seed request carries, in characters of JSON.
 * Well under the server's 25 MB cap even when every character takes three
 * bytes, and small enough to finish within {@link REQUEST_TIMEOUT_MS}.
 */
export const SEED_MAX_CHARACTERS = 5_000_000;

/** The part of a collection to seed with, decks first, and whether that is all of it. */
export function splitForSeed(
  records: SyncRecords,
  maxCharacters = SEED_MAX_CHARACTERS,
): { first: SyncRecords; complete: boolean } {
  let room = maxCharacters;
  const take = <T>(items: T[]): T[] => {
    const end = items.findIndex((item) => (room -= JSON.stringify(item).length + 1) < 0);
    return end === -1 ? items : items.slice(0, end);
  };
  const first = { decks: take(records.decks), cards: take(records.cards), reviewEvents: take(records.reviewEvents) };
  return { first, complete: room >= 0 };
}

function slice<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += PUSH_BATCH) out.push(items.slice(i, i + PUSH_BATCH));
  return out;
}

/** `syncStatus` is this device's upload queue; the server has no use for it. */
function toWire(records: SyncRecords): SyncRecords {
  const strip = <T extends { syncStatus?: string }>(record: T) => ({ ...record, syncStatus: 'synced' as const });
  return {
    decks: records.decks.map(strip),
    cards: records.cards.map(strip),
    reviewEvents: records.reviewEvents.map(strip),
  };
}
