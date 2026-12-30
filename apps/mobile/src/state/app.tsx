import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import NetInfo from '@react-native-community/netinfo';
import { AppState as NativeAppState } from 'react-native';
import {
  SETTING_KEYS,
  type Deck,
  type SettingKey,
  type SettingValues,
  type UserSettings,
} from '@fluentflow/core';
import { DATABASE_NAME, migrate } from '../db/schema';
import { Repository } from '../db/repository';
import { normalizeExistingCards } from '../ai/card-fronts';
import { ExampleService } from '../ai/service';
import { SyncEngine, type SyncStatus } from '../sync/engine';
import { optimizeFsrsForAccount, type FsrsOptimizeOutcome } from './fsrs-optimize';
import { createSyncRemote, syncBaseUrl } from '../sync/remote';
import { desktopBridge, isInstalledDesktopApp } from '../desktop';
import { createControlHandler, type ControlContext } from './desktop-control';
import { authApi, type AuthApi } from '../firebase/client';
import { LOCAL_USER_ID, isCloudEnabled } from '../firebase/config';

/**
 * The single application provider.
 *
 * It owns the four things that have to outlive any screen — the database, the
 * signed-in identity, the sync engine and the example service — and it owns the
 * ordering between them, which matters:
 *
 *  1. The database opens and migrates before anything reads it.
 *  2. Auth resolves before a sync engine is created, because the engine is
 *     scoped to a user id.
 *  3. Signing in re-homes anything studied anonymously onto the real account,
 *     so nothing done before signing in is stranded.
 */

export type AuthUser = { id: string; email: string | null; anonymous: boolean };

export interface AppState {
  ready: boolean;
  error: string | null;
  repository: Repository | null;
  examples: ExampleService | null;
  user: AuthUser | null;
  cloudAvailable: boolean;
  sync: SyncStatus;
  decks: Deck[];
  /**
   * Bumped each time sync writes another device's cards into SQLite, so a
   * screen holding cards in memory (the study queue) knows to re-read them.
   */
  remoteChanges: number;
  /**
   * The account's settings — daily goal, theme, interface language — as far
   * as anyone has chosen them; a missing one means "use the default". They
   * are synced like cards, so every device shows the same choices.
   */
  settings: Partial<SettingValues>;
  /** Choose settings. Saved with the account and pushed on the next sync. */
  updateSettings: (changes: Partial<SettingValues>) => void;
  /**
   * Fit FSRS to the account's review history; `force` runs it even when the
   * history has not grown since the last fit. Runs by itself after launch.
   */
  optimizeFsrs: (force?: boolean) => Promise<FsrsOptimizeOutcome | null>;
  /** Progress (0-1) of a running FSRS optimization, or null when idle. */
  fsrsOptimizing: number | null;
  /** Re-read decks from SQLite. Called after any mutation. */
  refreshDecks: () => Promise<void>;
  /** Sync now, and answer how it went, or null when there is nothing to sync with. */
  syncNow: () => Promise<SyncStatus | null>;
  signIn: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string) => Promise<void>;
  continueOffline: () => void;
  signOut: () => Promise<void>;
}

const IDLE_SYNC: SyncStatus = { state: 'idle', pending: 0, lastSyncedAt: null, error: null };

/**
 * Exported so tests can supply a state directly rather than mocking the module
 * that {@link useApp} lives in. Application code should use {@link AppProvider}.
 */
export const AppContext = createContext<AppState | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [repository, setRepository] = useState<Repository | null>(null);
  const [examples, setExamples] = useState<ExampleService | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authResolved, setAuthResolved] = useState(!isCloudEnabled);
  const [sync, setSync] = useState<SyncStatus>(IDLE_SYNC);
  const [decks, setDecks] = useState<Deck[]>([]);
  const [remoteChanges, setRemoteChanges] = useState(0);
  // The signed-in account's settings, and whose they are. Before anyone has
  // signed in, choices (the sign-in screen's language, say) are held in
  // memory and saved to the account once there is one.
  const [accountSettings, setAccountSettings] = useState<{
    userId: string;
    values: Partial<SettingValues>;
  } | null>(null);
  const [unsavedSettings, setUnsavedSettings] = useState<Partial<SettingValues>>({});
  const [error, setError] = useState<string | null>(null);

  const engineRef = useRef<SyncEngine | null>(null);
  const [fsrsOptimizing, setFsrsOptimizing] = useState<number | null>(null);
  const optimizingRef = useRef<Promise<FsrsOptimizeOutcome | null> | null>(null);
  // Lets the sync effect start an optimization without depending on it.
  const optimizeFsrsRef = useRef<((force?: boolean) => Promise<FsrsOptimizeOutcome | null>) | null>(null);
  const auth = useMemo<AuthApi | null>(() => authApi(), []);

  // 1. Open and migrate the database.
  useEffect(() => {
    let cancelled = false;
    let opened: SQLiteDatabase | null = null;

    (async () => {
      try {
        opened = await openDatabase();
        await migrate(opened);
        if (cancelled) return;
        const repo = new Repository(opened);
        try {
          const normalized = await normalizeExistingCards(repo);
          if (normalized.frontsChanged > 0) {
            console.info(`[fluentflow] normalized ${normalized.frontsChanged} card front(s)`);
          }
        } catch (cause) {
          // A missing or temporarily unavailable dictionary must not keep the
          // collection from opening. The audit runs again at the next launch.
          console.warn('[fluentflow] card-front normalization skipped:', cause);
        }
        if (cancelled) return;
        setRepository(repo);
        setExamples(new ExampleService(repo));
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();

    // Closing the database before the document goes away.
    //
    // React's cleanup does not run when a page is navigated away from or
    // reloaded, and on the web expo-sqlite keeps the connection in a worker
    // that outlives the document. Left open, it holds the database files and
    // the next page has to wait for them (see `openDatabase`).
    //
    // `pagehide` rather than `beforeunload`: it fires for the back/forward
    // cache and in browsers where `beforeunload` is unreliable.
    const closeBeforeUnload = () => {
      void opened?.closeAsync();
    };
    globalThis.addEventListener?.('pagehide', closeBeforeUnload);

    return () => {
      cancelled = true;
      globalThis.removeEventListener?.('pagehide', closeBeforeUnload);
      void opened?.closeAsync();
    };
  }, []);

  // 2. Track the signed-in user.
  useEffect(() => {
    if (!auth) {
      setAuthResolved(true);
      return;
    }
    return auth.observe((firebaseUser) => {
      setUser(
        firebaseUser
          ? { id: firebaseUser.uid, email: firebaseUser.email, anonymous: false }
          : null,
      );
      setAuthResolved(true);
    });
  }, [auth]);

  const refreshDecks = useCallback(async () => {
    if (!repository || !user) {
      setDecks([]);
      return;
    }
    setDecks(await repository.listDecks(user.id));
  }, [repository, user]);

  // Load the account's settings from this device's copy. Choices made before
  // sign-in fill only what the account has not chosen itself.
  useEffect(() => {
    if (!repository || !user) return;
    let cancelled = false;
    void (async () => {
      const stored = settingValues(await repository.getSettings(user.id));
      const carried = Object.fromEntries(
        Object.entries(unsavedSettings).filter(([key]) => stored[key as SettingKey] === undefined),
      ) as Partial<SettingValues>;
      const values = Object.keys(carried).length > 0
        ? settingValues(await repository.saveSettings(user.id, carried))
        : stored;
      if (!cancelled) setAccountSettings({ userId: user.id, values });
    })().catch((cause) => {
      console.warn('[fluentflow] settings could not be loaded:', cause);
      if (!cancelled) setAccountSettings({ userId: user.id, values: {} });
    });
    return () => {
      cancelled = true;
    };
    // Unsaved choices are read once, when the account arrives; including them
    // would re-run this on every choice made afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repository, user]);

  // 3. Start a sync engine for whoever is signed in, and stop it when they
  //    change. Anonymous users get an engine too — it keeps the pending count
  //    accurate so the UI can say what would upload once they sign in.
  useEffect(() => {
    if (!repository || !user) return;

    const engine = new SyncEngine({
      repository,
      userId: user.id,
      cloudEnabled: isCloudEnabled && !user.anonymous,
      remote: async () => {
        const base = await syncBaseUrl();
        return base ? createSyncRemote(base, { userId: user.id }) : null;
      },
      // The installed desktop app may create the server's collection even
      // when empty; any other device only once it has cards of its own.
      canSeed: isInstalledDesktopApp(),
      onStatus: setSync,
      onRemoteSettingsApplied: (settings) => {
        setAccountSettings({ userId: user.id, values: settingValues(settings) });
      },
      onRemoteCardsApplied: async () => {
        setRemoteChanges((count) => count + 1);
        try {
          const normalized = await normalizeExistingCards(repository, user.id);
          if (normalized.frontsChanged > 0) {
            void engineRef.current?.sync();
          }
        } catch (cause) {
          // A missing or temporarily unavailable dictionary must not break
          // sync. The launch audit or the next remote change can retry it.
          console.warn('[fluentflow] synced card-front normalization skipped:', cause);
        }
      },
    });
    engineRef.current = engine;
    void engine
      .start()
      // After the first sync, so the review log this device holds is as full
      // as it gets: cards with a complete history are replayed rather than
      // converted from SM-2. Idempotent, so it only does work once.
      .then(() => convertToFsrs(repository, user.id, () => void engine.sync()))
      .then(() => repairMemory(repository, user.id, () => void engine.sync()))
      .then(refreshDecks)
      // Last, and in the background: fitting takes a few seconds, and only
      // does anything once the review history has grown enough.
      .then(() => optimizeFsrsRef.current?.(false))
      .catch((cause) => console.warn('[fluentflow] FSRS optimization skipped:', cause));

    const unsubscribeNet = NetInfo.addEventListener((netState) => {
      engine.setOnline(netState.isConnected !== false);
    });
    // Returning to the app is when another device's progress is most likely
    // to be waiting, so do not wait for the next poll.
    const appState = NativeAppState.addEventListener('change', (next) => {
      if (next === 'active') void engine.sync().then(refreshDecks);
    });

    return () => {
      unsubscribeNet();
      appState.remove();
      engine.dispose();
      engineRef.current = null;
      setSync(IDLE_SYNC);
    };
  }, [repository, user, refreshDecks]);

  // A remote change can add or remove decks, so the list follows sync activity.
  useEffect(() => {
    // 'error' too: one refused card leaves the rest of the sync done.
    if (sync.state === 'idle' || sync.state === 'error') void refreshDecks();
  }, [sync.state, sync.lastSyncedAt, refreshDecks]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      if (!auth) throw new Error('Cloud sync is not configured in this build.');
      const account = await auth.signIn(email, password);
      await claimAnonymousData(repository, account.uid);
    },
    [auth, repository],
  );

  const register = useCallback(
    async (email: string, password: string) => {
      if (!auth) throw new Error('Cloud sync is not configured in this build.');
      const account = await auth.register(email, password);
      await claimAnonymousData(repository, account.uid);
    },
    [auth, repository],
  );

  const continueOffline = useCallback(() => {
    setUser({ id: LOCAL_USER_ID, email: null, anonymous: true });
  }, []);

  const signOut = useCallback(async () => {
    await auth?.logOut();
    setUser(null);
    setDecks([]);
  }, [auth]);

  const settingsLoaded = !user || accountSettings?.userId === user.id;
  // At launch the splash waits for settings too, so the first screen already
  // has the right theme and language. After that it never waits again:
  // switching accounts must not unmount the navigator mid-navigation (that
  // remounted this provider and closed the database under the new screen).
  const readyNow = Boolean(repository) && authResolved && settingsLoaded;
  const [booted, setBooted] = useState(false);
  if (readyNow && !booted) setBooted(true);
  const settings = useMemo<Partial<SettingValues>>(
    () => (user && accountSettings?.userId === user.id ? accountSettings.values : unsavedSettings),
    [user, accountSettings, unsavedSettings],
  );

  const updateSettings = useCallback(
    (changes: Partial<SettingValues>) => {
      if (!repository || !user || accountSettings?.userId !== user.id) {
        setUnsavedSettings((current) => ({ ...current, ...changes }));
        return;
      }
      // Show the choice at once; the write and the push follow.
      setAccountSettings((current) =>
        current && current.userId === user.id
          ? { userId: user.id, values: { ...current.values, ...changes } }
          : current,
      );
      void repository
        .saveSettings(user.id, changes)
        .then(() => engineRef.current?.sync())
        .catch((cause) => console.warn('[fluentflow] settings could not be saved:', cause));
    },
    [repository, user, accountSettings],
  );

  const optimizeFsrs = useCallback(
    (force = false): Promise<FsrsOptimizeOutcome | null> => {
      if (!repository || !user) return Promise.resolve(null);
      if (optimizingRef.current) return optimizingRef.current;
      const userId = user.id;
      const run = (async () => {
        setFsrsOptimizing(0);
        try {
          const outcome = await optimizeFsrsForAccount(repository, userId, {
            force,
            onProgress: (fraction) => setFsrsOptimizing(fraction),
          });
          if (outcome.status !== 'skipped') {
            console.info(`[fluentflow] FSRS optimization: ${outcome.status}`, outcome.result);
            setAccountSettings({ userId, values: settingValues(await repository.getSettings(userId)) });
            void engineRef.current?.sync();
          }
          return outcome;
        } finally {
          setFsrsOptimizing(null);
          optimizingRef.current = null;
        }
      })();
      optimizingRef.current = run;
      return run;
    },
    [repository, user],
  );
  useEffect(() => {
    optimizeFsrsRef.current = optimizeFsrs;
  }, [optimizeFsrs]);

  const syncNow = useCallback(async () => {
    const status = (await engineRef.current?.sync()) ?? null;
    await refreshDecks();
    return status;
  }, [refreshDecks]);

  // `npm run cli` in the desktop app. The handler reads the latest state
  // through a ref, so it is registered once rather than on every render.
  const controlRef = useRef<ControlContext | null>(null);
  controlRef.current = {
    repository,
    user,
    cloudAvailable: isCloudEnabled,
    decks,
    sync,
    runSync: async () => {
      const engine = engineRef.current;
      if (!engine) return null;
      const status = await engine.sync();
      await refreshDecks();
      return status;
    },
  };
  useEffect(() => {
    const control = desktopBridge()?.control;
    if (!control) return;
    const handle = createControlHandler(() => controlRef.current!);
    // Results cross the bridge by structured clone; a JSON round trip keeps
    // them to what the CLI can print.
    return control.onRequest(async (command, args) => JSON.parse(JSON.stringify(await handle(command, args)) ?? 'null'));
  }, []);

  const value = useMemo<AppState>(
    () => ({
      ready: readyNow || (booted && Boolean(repository)),
      error,
      repository,
      examples,
      user,
      cloudAvailable: isCloudEnabled,
      sync,
      decks,
      remoteChanges,
      settings,
      updateSettings,
      optimizeFsrs,
      fsrsOptimizing,
      refreshDecks,
      syncNow,
      signIn,
      register,
      continueOffline,
      signOut,
    }),
    [
      repository,
      readyNow,
      booted,
      settings,
      updateSettings,
      optimizeFsrs,
      fsrsOptimizing,
      error,
      examples,
      user,
      sync,
      decks,
      remoteChanges,
      refreshDecks,
      syncNow,
      signIn,
      register,
      continueOffline,
      signOut,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside <AppProvider>.');
  return value;
}

/** Convenience accessor for screens that cannot run without a repository. */
export function useRepository(): Repository {
  const { repository } = useApp();
  if (!repository) throw new Error('The database is not open yet.');
  return repository;
}

/**
 * About six seconds in all, backing off. Chrome releases a handle within a few
 * hundred milliseconds; Safari, restoring a suspended tab, can take seconds.
 */
const OPEN_RETRY_ATTEMPTS = 20;
const OPEN_RETRY_DELAY_MS = 100;
const OPEN_RETRY_MAX_DELAY_MS = 500;
const RELOAD_MARKER = 'fluentflow.storageReload';

/**
 * Open the database, working around a reload that raced the previous page.
 *
 * On the web, expo-sqlite is wa-sqlite over the origin-private file system,
 * which allows exactly one access handle per file. Reloading mid-session
 * starts the new document before the old one's worker has let go, and the open
 * fails one of two ways:
 *
 *  - The handle is still held: `NoModificationAllowedError` in Chrome,
 *    `InvalidStateError` ("The object is in an invalid state") in Safari. It
 *    is released shortly, so waiting is enough. If it is not, the holder is
 *    usually a page that will never let go — a reload gets a clean document,
 *    and a second FluentFlow tab is the remaining cause, which the error
 *    message then names.
 *  - `Invalid VFS state` — upstream expo-sqlite left its worker half set up
 *    after the first failure, so every retry got this instead. The patch in
 *    `patches/expo-sqlite+57.0.2.patch` makes the worker retryable and
 *    releases the handles a failed attempt took, so this should no longer
 *    appear; the reload stays as a fallback in case the patch is lost on an
 *    expo-sqlite upgrade.
 *
 * So: retry the first, and reload once for the second. The marker keeps that
 * from becoming a loop — if a reload does not fix it, the error is real and
 * the user sees it.
 */
async function openDatabase(): Promise<SQLiteDatabase> {
  let lastError: unknown;

  for (let attempt = 0; attempt < OPEN_RETRY_ATTEMPTS; attempt++) {
    try {
      const database = await openDatabaseAsync(DATABASE_NAME);
      clearReloadMarker();
      return database;
    } catch (cause) {
      lastError = cause;
      if (isVfsCorruptError(cause) && reloadOnce()) {
        // The reload is already scheduled; hold until the document goes away
        // rather than racing it with another attempt.
        await delay(10_000);
      }
      if (!isLockedError(cause)) throw cause;
      await delay(Math.min(OPEN_RETRY_DELAY_MS * 2 ** Math.floor(attempt / 4), OPEN_RETRY_MAX_DELAY_MS));
    }
  }

  if (reloadOnce()) await delay(10_000);
  throw new Error(
    'FluentFlow could not open its storage because another tab is using it. ' +
      'Close other FluentFlow tabs, then reload.',
    { cause: lastError },
  );
}

function isLockedError(cause: unknown): boolean {
  const name = (cause as { name?: string } | null)?.name ?? '';
  const message = messageOf(cause);
  // The worker passes errors back as text, so the name is often only in the
  // message ("InvalidStateError: The object is in an invalid state.").
  return (
    name === 'NoModificationAllowedError' ||
    name === 'InvalidStateError' ||
    /NoModificationAllowedError|InvalidStateError|object is in an invalid state|access handle/i.test(message)
  );
}

function isVfsCorruptError(cause: unknown): boolean {
  return /invalid vfs state/i.test(messageOf(cause));
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** @returns whether a reload was actually started. */
function reloadOnce(): boolean {
  try {
    const storage = globalThis.sessionStorage;
    const location = globalThis.location;
    if (!storage || !location?.reload || storage.getItem(RELOAD_MARKER)) return false;
    storage.setItem(RELOAD_MARKER, '1');
    location.reload();
    return true;
  } catch {
    // No sessionStorage (a private window, or a native build): fall through to
    // reporting the error rather than reloading blind.
    return false;
  }
}

function clearReloadMarker(): void {
  try {
    globalThis.sessionStorage?.removeItem(RELOAD_MARKER);
  } catch {
    // Nothing to clean up if storage is unavailable.
  }
}

/** The chosen values, without the times they were chosen. */
function settingValues(settings: UserSettings): Partial<SettingValues> {
  const values: Partial<Record<SettingKey, unknown>> = {};
  for (const key of SETTING_KEYS) {
    const entry = settings[key];
    if (entry) values[key] = entry.value;
  }
  return values as Partial<SettingValues>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Move decks and cards studied before sign-in onto the new account.
 *
 * Looks for them at every sign-in rather than only when this session was the
 * one working without an account: that choice is not remembered, so after a
 * restart the app opens on the sign-in screen with those cards still here.
 * Only rows under {@link LOCAL_USER_ID} move, never another account's.
 */
async function claimAnonymousData(repository: Repository | null, newUserId: string): Promise<void> {
  await repository?.claimLocalData(LOCAL_USER_ID, newUserId);
}

/**
 * Switch any studied card still on SM-2 state over to FSRS, then sync.
 * A failure is logged and retried at the next launch; it never blocks the app.
 */
async function convertToFsrs(repository: Repository, userId: string, sync: () => void): Promise<void> {
  try {
    const converted = await repository.convertCardsToFsrs(userId);
    if (converted > 0) {
      console.info(`[fluentflow] converted ${converted} card(s) to FSRS`);
      sync();
    }
  } catch (cause) {
    console.warn('[fluentflow] FSRS conversion skipped:', cause);
  }
}

/** Put right any card whose memory state its review history contradicts. */
async function repairMemory(repository: Repository, userId: string, sync: () => void): Promise<void> {
  try {
    const repaired = await repository.repairFsrsMemory(userId);
    if (repaired > 0) {
      console.info(`[fluentflow] repaired the FSRS memory of ${repaired} card(s)`);
      sync();
    }
  } catch (cause) {
    console.warn('[fluentflow] FSRS memory repair skipped:', cause);
  }
}
