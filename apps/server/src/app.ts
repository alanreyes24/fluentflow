import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import {
  ApkgError,
  chatWithGemini,
  DEFAULT_SPEECH_MODEL,
  DEFAULT_SPEECH_VOICE,
  DEFAULT_OMNIVOICE_VOICE,
  OMNIVOICE_MODEL,
  isOmniVoiceVoice,
  normalizeOmniVoiceEndpoint,
  isSpeechModel,
  isSpeechVoice,
  synthesizeOmniVoice,
  audioMimeType,
  recordedSpeechKey,
  speechCacheKey,
  synthesizeSpeech,
  validateChatMessages,
  parseApkg,
  recomputeCardCounts,
  type Card,
  type Deck,
  type TargetLanguage,
  isTargetLanguage,
} from '@fluentflow/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { requireAuth, type AuthedRequest } from './auth.ts';
import { aiStatus, examplesWithAi, resolveWithAi } from './ai.ts';
import { openAnkiCollection } from './sqlite.ts';
import {
  MAX_SEED_BATCH,
  ValidationError,
  parseCards,
  parseDecks,
  parseReviewEvents,
  parseSettings,
  type InvalidRecord,
} from './validate.ts';
import { EpochError, StoreUnavailableError, type Store } from './store/types.ts';
import { desktopBundleManifest, type DesktopBundleManifest } from './desktop-bundle.ts';
import { startSpeechPreparation } from './speech-prepare.ts';

/**
 * The FluentFlow API.
 *
 *  - **Sync.** Every device syncs its decks, cards and review history through
 *    these routes, and the database behind them is the single source of truth.
 *    Firebase is used only to sign in.
 *  - **Anki import.** Parsing a 100 MB `.apkg` means unzipping it and running
 *    SQLite over the result. Doing that server-side keeps the client from
 *    chewing through memory, and is the only option on the web build.
 *  - **AI proxy** for the browser build, so the Gemini key stays server-side.
 */

export interface AppDeps {
  config: Config;
  store: Store;
  /**
   * Make OmniVoice clips for card fronts ahead of time (see
   * `speech-prepare.ts`). The running server turns it on; tests leave it off.
   */
  prepareSpeech?: boolean;
}

export function createApp({ config, store, prepareSpeech = false }: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: config.corsOrigins.includes('*') ? true : config.corsOrigins }));
  app.use(express.json({ limit: '25mb' }));

  const auth = requireAuth(config);

  // Always 200, so a database outage never fails Railway's deploy healthcheck;
  // `database` says whether sync can work right now.
  app.get('/health', async (_req, res) => {
    res.json({
      status: 'ok',
      mode: config.mode,
      time: new Date().toISOString(),
      commit: config.commit ?? null,
      ...(await databaseStatus(store)),
    });
  });

  /**
   * Browser AI proxy. The Gemini key stays in the server environment; only
   * capability metadata and validated results cross the localhost boundary.
   */
  app.get('/api/ai/status', auth, async (_req: AuthedRequest, res) => {
    res.json(aiStatus({ config }, await omniVoiceAddress()));
  });

  /**
   * Where the OmniVoice machine can be reached. The machine reports its own
   * address (`POST /api/omnivoice/address`) because it sits behind a tunnel
   * whose public address changes whenever the tunnel restarts; the address
   * it last reported is kept in the database and wins over OMNIVOICE_URL.
   * Read again every half minute, so a new address takes effect quickly even
   * if another instance of the server took the report.
   */
  const OMNIVOICE_ADDRESS = 'omnivoice.address';
  let reported: { address: string | null; readAt: number } | null = null;
  const omniVoiceAddress = async (): Promise<string | null> => {
    if (!reported || Date.now() - reported.readAt > 30_000) {
      const address = await store.getServerValue(OMNIVOICE_ADDRESS).catch((error: unknown) => {
        if (!(error instanceof StoreUnavailableError)) console.warn('[fluentflow] OmniVoice address lookup failed', error);
        return null;
      });
      reported = { address, readAt: Date.now() };
    }
    return reported.address ?? config.omnivoiceUrl ?? null;
  };

  /**
   * The OmniVoice machine reports its current address, signed with
   * OMNIVOICE_TOKEN (the same token the server sends it). Not a user route:
   * without a token configured, there is nothing to report to.
   */
  app.post('/api/omnivoice/address', async (req: Request, res: Response, next: NextFunction) => {
    const expected = config.omnivoiceToken;
    const given = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim() ?? '';
    if (!expected) {
      res.status(404).json({ message: 'OmniVoice is not set up on this server. Set OMNIVOICE_TOKEN.' });
      return;
    }
    const a = createHash('sha256').update(given).digest();
    const b = createHash('sha256').update(expected).digest();
    if (!given || !timingSafeEqual(a, b)) {
      res.status(401).json({ message: 'That token is not this server\'s OmniVoice token.' });
      return;
    }
    const address = normalizeOmniVoiceEndpoint((req.body as { url?: unknown } | undefined)?.url);
    if (!address || (config.mode !== 'local' && !address.startsWith('https://'))) {
      res.status(400).json({ message: 'url must be an https:// address.' });
      return;
    }
    try {
      await store.setServerValue(OMNIVOICE_ADDRESS, address);
      reported = { address, readAt: Date.now() };
      console.log(`[fluentflow] OmniVoice reported its address: ${address}`);
      res.json({ address });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/ai/chat', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const messages = req.body?.messages;
    try {
      validateChatMessages(messages);
    } catch (error) {
      res.status(400).json({ message: (error as Error).message });
      return;
    }
    try {
      const text = await chatWithGemini({
        apiKey: config.geminiApiKey ?? '', model: config.geminiModel,
      }, messages);
      res.json({ text });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Read-aloud audio for the web build.
   *
   * Clips are kept in the database (shared by content, see
   * `Store.getSpeechClip`), so a sentence is generated once and then served
   * to every browser, after restarts and redeploys too. A small in-memory
   * layer in front saves the round trip for a card replayed in one session.
   * When there is no database, clips are still made, just not kept.
   *
   * OmniVoice voices (`omnivoice:female`, ...) are made on the user's own GPU
   * server at OMNIVOICE_URL instead of by Gemini. A clip already stored is
   * served even while that machine is off.
   */
  const clipKey = (name: string) => createHash('sha256').update(name).digest('hex');
  /**
   * Where one user's deck recording is kept. Generated clips are shared by
   * content because the server made them; a recording came from a user's
   * file, so it is only ever played back to that user. `recordedHash` is the
   * SHA-256 of `recordedSpeechKey`, the name the desktop shell files it under.
   */
  const recordingKey = (userId: string, recordedHash: string) =>
    clipKey(`recording\u001f${userId}\u001f${recordedHash}`);
  /**
   * On a private deployment (FLUENTFLOW_ALLOWED_EMAILS lists everyone who can
   * sign in), the accounts share their deck recordings: a card plays the
   * caller's own recording, else another account's of the same text. The
   * accounts there are one household studying the same decks, and a person
   * reading the sentence beats any synthetic voice. A public deployment keeps
   * each account's recordings to itself.
   */
  const sharedRecordings = Boolean(config.allowedEmails?.length);
  let knownUsers: { ids: string[]; readAt: number } | null = null;
  const recordingKeysFor = async (userId: string, recordedHash: string): Promise<string[]> => {
    const own = recordingKey(userId, recordedHash);
    if (!sharedRecordings) return [own];
    if (!knownUsers || Date.now() - knownUsers.readAt > 5 * 60_000) {
      const ids = await store.listUserIds().catch(() => knownUsers?.ids ?? []);
      knownUsers = { ids, readAt: Date.now() };
    }
    return [own, ...knownUsers.ids.filter((id) => id !== userId).map((id) => recordingKey(id, recordedHash))];
  };
  // Card fronts in the chosen languages get their OmniVoice clips made ahead
  // of time, in the default OmniVoice voice the web build reads cards in.
  if (prepareSpeech && config.omnivoiceToken && config.speechPrepareLanguages.length > 0) {
    const voice = DEFAULT_OMNIVOICE_VOICE;
    const keyFor = (text: string, language: string) =>
      clipKey(speechCacheKey(text, language as TargetLanguage, voice, OMNIVOICE_MODEL));
    startSpeechPreparation({
      store,
      languages: config.speechPrepareLanguages.filter((language) => isTargetLanguage(language)),
      address: omniVoiceAddress,
      clipKey: keyFor,
      recordingKey: (userId, text, language) =>
        recordingKey(userId, clipKey(recordedSpeechKey(text, language as TargetLanguage))),
      sharedRecordings,
      make: async (text, language) => {
        const endpoint = await omniVoiceAddress();
        if (!endpoint) throw Object.assign(new Error('OmniVoice is not connected.'), { status: 503 });
        const clip = await synthesizeOmniVoice(
          { endpoint, token: config.omnivoiceToken },
          text,
          language as TargetLanguage,
          voice,
        );
        await store.putSpeechClip(keyFor(text, language), clip.audio);
      },
      log: (message) => console.log(`[fluentflow] ${message}`),
    });
  }

  const speechCache = new Map<string, Uint8Array>();
  const SPEECH_CACHE_LIMIT = 200;
  const rememberClip = (key: string, audio: Uint8Array) => {
    speechCache.set(key, audio);
    if (speechCache.size > SPEECH_CACHE_LIMIT) speechCache.delete(speechCache.keys().next().value!);
  };
  app.post('/api/ai/speech', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const { text, language, voice, model } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim() || !isTargetLanguage(language)) {
      res.status(400).json({ message: 'text and language are required.' });
      return;
    }
    const omniVoice = isOmniVoiceVoice(voice);
    const speechModel = omniVoice
      ? OMNIVOICE_MODEL
      : isSpeechModel(model) ? model : (config.geminiSpeechModel ?? DEFAULT_SPEECH_MODEL);
    const speechVoice = omniVoice || isSpeechVoice(voice) ? voice : DEFAULT_SPEECH_VOICE;
    const key = createHash('sha256')
      .update(speechCacheKey(text, language, speechVoice, speechModel))
      .digest('hex');
    // A recording that came with one of the caller's decks (or, on a private
    // deployment, another account's) is read first, whatever the voice.
    const recordedKeys = await recordingKeysFor(req.userId!, clipKey(recordedSpeechKey(text, language)));
    const lookup = (name: string) =>
      store.getSpeechClip(name).catch((error: unknown) => {
        if (!(error instanceof StoreUnavailableError)) console.warn('[fluentflow] speech clip lookup failed', error);
        return null;
      });
    try {
      for (const recordedKey of recordedKeys) {
        const recorded = speechCache.get(recordedKey) ?? (await lookup(recordedKey));
        if (recorded) {
          rememberClip(recordedKey, recorded);
          res.type(audioMimeType(recorded)).send(Buffer.from(recorded));
          return;
        }
      }
      let audio = speechCache.get(key) ?? (await lookup(key));
      if (!audio) {
        const omniVoiceEndpoint = omniVoice ? await omniVoiceAddress() : null;
        if (omniVoice && !omniVoiceEndpoint) {
          res.status(503).json({ message: 'OmniVoice is not connected to the FluentFlow server. Set OMNIVOICE_URL, or have the OmniVoice machine report its address.' });
          return;
        }
        const clip = omniVoice && omniVoiceEndpoint
          ? await synthesizeOmniVoice(
              { endpoint: omniVoiceEndpoint, token: config.omnivoiceToken },
              text,
              language,
              voice,
            )
          : await synthesizeSpeech(
              { apiKey: config.geminiApiKey ?? '', model: speechModel, voice: speechVoice },
              text,
              language,
            );
        audio = clip.audio;
        await store.putSpeechClip(key, audio).catch((error: unknown) => {
          if (!(error instanceof StoreUnavailableError)) console.warn('[fluentflow] speech clip not stored', error);
        });
      }
      rememberClip(key, audio);
      res.type(audioMimeType(audio)).send(Buffer.from(audio));
    } catch (error) {
      const status = (error as { status?: number }).status;
      // OmniVoice's own failures (machine off, clip refused) are the user's to
      // see, not server errors: the page falls back to the device's voice.
      if (status && status >= 400 && (status < 500 || (omniVoice && status < 600))) {
        res.status(status === 401 && omniVoice ? 502 : status).json({ message: (error as Error).message });
        return;
      }
      next(error);
    }
  });

  app.post('/api/ai/resolve', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const body = req.body as {
        words?: unknown;
        language?: unknown;
        useModel?: unknown;
      };
      if (!Array.isArray(body.words) || body.words.some((word) => typeof word !== 'string')) {
        res.status(400).json({ error: 'invalid_request', message: 'words must be an array of strings.' });
        return;
      }
      if (typeof body.language !== 'string') {
        res.status(400).json({ error: 'invalid_request', message: 'language is required.' });
        return;
      }
      const result = await resolveWithAi(
        { config },
        body.words as string[],
        body.language,
        body.useModel !== false,
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/ai/examples', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const body = req.body as { word?: unknown; meaning?: unknown; language?: unknown; count?: unknown };
      if (typeof body.word !== 'string' || !body.word.trim() || typeof body.language !== 'string') {
        res.status(400).json({ error: 'invalid_request', message: 'word and language are required.' });
        return;
      }
      const result = await examplesWithAi({ config }, {
        word: body.word,
        meaning: typeof body.meaning === 'string' ? body.meaning : undefined,
        language: body.language,
        count: typeof body.count === 'number' ? body.count : undefined,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  /**
   * Sync. The database behind `store` is the one source of truth; see
   * store/types.ts for the epoch and version scheme these routes expose.
   *
   *   GET  /api/sync/state           → { epoch }   (null until seeded)
   *   POST /api/sync/seed            → replace the collection, new epoch
   *   POST /api/sync/push            → last-write-wins upsert
   *   GET  /api/sync/pull?since=     → changes after a version cursor
   *
   * A seed or push sent with `partial: true` keeps the records it can and lists
   * the rest in `invalid`, so one bad card does not hold up all the others.
   * Without it a bad record refuses the request: an older device would take a
   * plain success to mean everything was stored.
   *
   * Push and pull carry the device's epoch and answer 409 with the current one
   * when it differs, which tells the device to discard its copy and download.
   */
  app.get('/api/sync/state', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      res.json({ epoch: await store.getEpoch(req.userId!) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/sync/seed', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const userId = req.userId!;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const invalid: InvalidRecord[] | undefined = body.partial === true ? [] : undefined;
      const records = {
        decks: parseDecks(body.decks, userId, MAX_SEED_BATCH, invalid),
        cards: parseCards(body.cards, userId, MAX_SEED_BATCH, invalid),
        reviewEvents: parseReviewEvents(body.reviewEvents, userId, MAX_SEED_BATCH, invalid),
      };
      // A seed replaces everything, so it only happens once unless the caller
      // names the epoch it means to replace. Two devices racing to seed cannot
      // both win, and a stale device cannot wipe out a newer collection.
      const replaces = typeof body.replaceEpoch === 'string' ? body.replaceEpoch : null;
      const result = await store.seed(userId, records, replaces);
      res.json({
        ...result,
        accepted: {
          decks: records.decks.length,
          cards: records.cards.length,
          reviewEvents: records.reviewEvents.length,
        },
        ...(invalid ? { invalid } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/sync/push', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const userId = req.userId!;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const invalid: InvalidRecord[] | undefined = body.partial === true ? [] : undefined;
      const records = {
        decks: parseDecks(body.decks, userId, undefined, invalid),
        cards: parseCards(body.cards, userId, undefined, invalid),
        reviewEvents: parseReviewEvents(body.reviewEvents, userId, undefined, invalid),
      };
      const result = await store.push(userId, epochOf(body.epoch), records);
      res.json({ ...result, ...(invalid ? { invalid } : {}) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/sync/pull', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      res.json(await store.pull(req.userId!, epochOf(queryString(req, 'epoch')), queryString(req, 'since')));
    } catch (error) {
      next(error);
    }
  });

  /**
   * Account settings (daily goal, theme, interface language).
   *
   *   GET /api/settings  → { settings }
   *   PUT /api/settings  { settings } → { settings }, merged with what is stored
   *
   * Each setting carries the time it was chosen and the newer one wins, so a
   * device can send just what it changed. Not tied to the collection's epoch.
   */
  app.get('/api/settings', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      res.json({ settings: await store.getSettings(req.userId!) });
    } catch (error) {
      next(error);
    }
  });

  app.put('/api/settings', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const settings = parseSettings(body.settings);
      res.json({ settings: await store.mergeSettings(req.userId!, settings) });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Keep a deck's own recordings where read-aloud finds them. A deck without
   * a database still imports; its cards are just read by Gemini instead.
   */
  async function storeRecordings(
    userId: string,
    recordings: { text: string; language: TargetLanguage; audio: Uint8Array }[],
  ) {
    for (const recording of recordings) {
      try {
        await store.putSpeechClip(
          recordingKey(userId, clipKey(recordedSpeechKey(recording.text, recording.language))),
          recording.audio,
        );
      } catch (error) {
        if (!(error instanceof StoreUnavailableError)) console.warn('[fluentflow] deck recording not stored', error);
        return;
      }
    }
  }

  /**
   * Deck recordings the desktop app imported, uploaded so the web build plays
   * them too. Each is named by the hash the shell files it under (see
   * `recordingKey`) and must be audio; a batch is at most 100 clips.
   */
  const MAX_RECORDING_BYTES = 2 * 1024 * 1024;
  app.post('/api/speech/recordings', auth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const list = (req.body as { recordings?: unknown } | undefined)?.recordings;
    if (!Array.isArray(list) || list.length === 0 || list.length > 100) {
      res.status(400).json({ message: 'Send 1 to 100 recordings.' });
      return;
    }
    const clips: { id: string; audio: Uint8Array }[] = [];
    for (const item of list as { id?: unknown; audio?: unknown }[]) {
      const audio = typeof item?.audio === 'string' ? new Uint8Array(Buffer.from(item.audio, 'base64')) : null;
      if (
        typeof item?.id !== 'string' || !/^[0-9a-f]{64}$/.test(item.id)
        || !audio || audio.byteLength === 0 || audio.byteLength > MAX_RECORDING_BYTES
        || !audioMimeType(audio).startsWith('audio/')
      ) {
        res.status(400).json({ message: 'Each recording needs a clip id and audio.' });
        return;
      }
      clips.push({ id: item.id, audio });
    }
    try {
      for (const clip of clips) await store.putSpeechClip(recordingKey(req.userId!, clip.id), clip.audio);
      res.json({ stored: clips.length });
    } catch (error) {
      if (error instanceof StoreUnavailableError) {
        res.status(503).json({ message: 'Recordings cannot be kept without a database.' });
        return;
      }
      next(error);
    }
  });

  /**
   * Import an `.apkg`.
   *
   * The body is the raw archive (`application/octet-stream`); options ride in
   * the query string so the upload stays a single unwrapped stream rather than
   * a multipart envelope that has to be buffered twice.
   */
  app.post(
    '/api/import/apkg',
    auth,
    express.raw({ type: '*/*', limit: config.maxUploadBytes }),
    async (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.userId!;
        const bytes = req.body as Buffer;
        if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
          res.status(400).json({ error: 'empty_upload', message: 'Send the .apkg file as the request body.' });
          return;
        }

        const filename = queryString(req, 'filename') ?? 'Imported deck.apkg';
        const requested = queryString(req, 'language');
        const language: TargetLanguage | undefined = isTargetLanguage(requested) ? requested : undefined;
        const dryRun = queryString(req, 'dryRun') === 'true';

        const result = await parseApkg(new Uint8Array(bytes), {
          open: openAnkiCollection,
          userId,
          filename,
          language,
          flatten: queryString(req, 'flatten') === 'true',
          deckName: queryString(req, 'deckName')?.slice(0, 200),
          recordings: !dryRun,
        });

        const decks: Deck[] = recomputeCardCounts(result.decks, result.cards);
        const cards: Card[] = result.cards;

        if (!dryRun) {
          // Imported records join the collection like any other push, so they
          // need the collection to exist; a seed always comes first.
          const epoch = await store.getEpoch(userId);
          if (!epoch) throw new EpochError(null);
          await store.push(userId, epoch, { decks, cards, reviewEvents: [] });
          await storeRecordings(userId, result.recordings ?? []);
        }

        res.json({ decks, cards, summary: result.summary, stored: !dryRun });
      } catch (error) {
        next(error);
      }
    },
  );

  if (config.webDir) serveWebApp(app, config.webDir, config.commit ?? null);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use(errorHandler);
  return app;
}

/**
 * Host the exported web app on the API's own origin.
 *
 * The browser build stores its SQLite database through a worker that shares
 * memory with the page (`SharedArrayBuffer`), which browsers only allow on a
 * cross-origin isolated page — hence the COOP/COEP pair on every response.
 * Fingerprinted bundles are cached forever; everything else, `index.html`
 * above all, is revalidated so a deploy reaches an installed home-screen app
 * on its next launch.
 */
function serveWebApp(app: express.Express, webDir: string, commit: string | null): void {
  const index = join(webDir, 'index.html');
  if (!existsSync(index)) {
    console.warn(`[fluentflow] no web build at ${webDir}; serving the API only.`);
    return;
  }

  // What the desktop app updates its bundle from (apps/desktop/src/web-bundle.js).
  // The export does not change while this process runs, so hash it once, on
  // first request rather than at startup, which keeps health checks fast.
  let manifest: DesktopBundleManifest | null = null;
  app.get('/api/desktop-bundle', (_req, res, next) => {
    try {
      manifest ??= desktopBundleManifest(webDir, commit);
      res.setHeader('Cache-Control', 'no-cache');
      res.json(manifest);
    } catch (error) {
      next(error);
    }
  });

  app.use((req, res, next) => {
    if (isApiPath(req.path)) {
      next();
      return;
    }
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    next();
  });

  app.use(
    express.static(webDir, {
      index: false,
      setHeaders(res, filePath) {
        res.setHeader(
          'Cache-Control',
          filePath.includes(join('_expo', 'static'))
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        );
      },
    }),
  );

  // Client-side routes (`/decks`, `/study/abc`) all load the single page.
  app.get('*', (req, res, next) => {
    if (isApiPath(req.path)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(index);
  });
}

function isApiPath(path: string): boolean {
  return path === '/health' || path === '/api' || path.startsWith('/api/');
}

/** Maps domain errors onto status codes; everything else is a 500. */
function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof ValidationError) {
    res.status(400).json({ error: 'invalid_request', message: error.message, details: error.details });
    return;
  }

  if (error instanceof EpochError) {
    res.status(409).json({ error: 'epoch_mismatch', message: error.message, epoch: error.epoch });
    return;
  }

  if (error instanceof StoreUnavailableError) {
    res.status(503).json({ error: 'sync_unavailable', message: error.message });
    return;
  }

  if (error instanceof ApkgError) {
    // Every ApkgError is something the user can act on, so the message is safe
    // to show verbatim in the import screen.
    res.status(422).json({ error: error.code.toLowerCase(), message: error.message });
    return;
  }

  if (isPayloadTooLarge(error)) {
    res.status(413).json({ error: 'payload_too_large', message: 'That file is too large to import.' });
    return;
  }

  const unreadable = unreadableRequestStatus(error);
  if (unreadable) {
    res.status(unreadable).json({ error: 'invalid_request', message: 'That request could not be read.' });
    return;
  }

  console.error('[fluentflow] unhandled error', error);
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong.' });
}

/**
 * The 4xx status for a request Express or its body parser could not read (bad
 * JSON, an unknown encoding, a malformed %-escape in the path), or null. Only
 * those carry a `type` or are a URIError; a provider's error with a `status`
 * is not the caller's fault and stays a 500.
 */
function unreadableRequestStatus(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const { status, type } = error as Error & { status?: unknown; type?: unknown };
  if (typeof status !== 'number' || status < 400 || status > 499) return null;
  return typeof type === 'string' || error instanceof URIError ? status : null;
}

function isPayloadTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    (error as { type?: string }).type === 'entity.too.large'
  );
}

/**
 * Whether the sync database is usable, for /health. Reports only a status and
 * an error code (`ENOTFOUND`, Postgres's `28P01` for a bad password, ...) —
 * never the connection string or a message that might echo it.
 */
async function databaseStatus(
  store: Store,
): Promise<{ database: 'ok' | 'missing' | 'unreachable'; databaseError?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), 3000);
  });
  try {
    await Promise.race([store.check(), timeout]);
    return { database: 'ok' };
  } catch (error) {
    if (error instanceof StoreUnavailableError) return { database: 'missing' };
    const code = (error as { code?: unknown }).code;
    return {
      database: 'unreachable',
      databaseError: typeof code === 'string' ? code : (error as Error)?.name ?? 'Error',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** A missing or malformed epoch can never match, so it reads as "out of date". */
function epochOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === 'string' ? value : undefined;
}
