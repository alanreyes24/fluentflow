import { OmniVoiceUnreachableError } from '@fluentflow/core';
import type { SpeechSource, Store } from './store/types.ts';

/**
 * Make OmniVoice clips for card fronts ahead of time.
 *
 * The web build plays a card the moment its clip is in the database, and a
 * clip there plays even while the OmniVoice machine is off. Left to the
 * study screen, a card's clip is made when the card first comes up, which
 * means waiting on the GPU (or hearing the device's voice instead). This
 * walks every live card in the chosen languages and makes the missing clips
 * a few at a time, soonest-due first, so they are ready before they are
 * needed.
 *
 * Gentle with the GPU: at most `concurrency` clips are in flight, so a card
 * someone is waiting on joins a small batch rather than queuing behind a big
 * one. When OmniVoice is paused (it steps aside for other GPU work, see
 * tools/omnivoice) or unreachable, the pass stops and tries again later.
 */

export interface SpeechPreparerDeps {
  store: Store;
  languages: string[];
  /** Where OmniVoice is, or null when it is not connected. */
  address: () => Promise<string | null>;
  /** The stored key of the generated clip for a text. */
  clipKey: (text: string, language: string) => string;
  /** The stored key of a user's deck recording of a text. */
  recordingKey: (userId: string, text: string, language: string) => string;
  /**
   * Whether one account's recording plays for every account (a private
   * deployment, see `app.ts`). Then a text anyone has a recording of needs no
   * clip; otherwise only one every owner has a recording of.
   */
  sharedRecordings?: boolean;
  /** Make one clip and store it. */
  make: (text: string, language: string) => Promise<void>;
  log?: (message: string) => void;
}

export interface PreparePass {
  /** Clips still missing when the pass began. */
  missing: number;
  made: number;
  failed: number;
  /** Why the pass ended early, if it did. */
  stopped?: string;
}

const KEY_CHUNK = 1000;

/** Unsuspended cards first, then by when they are due, soonest first. */
function byNeed(a: SpeechSource, b: SpeechSource): number {
  if (a.suspended !== b.suspended) return a.suspended ? 1 : -1;
  return (Date.parse(a.nextReview) || 0) - (Date.parse(b.nextReview) || 0);
}

/** The texts that still need a clip, most needed first. */
export async function missingClips(deps: SpeechPreparerDeps): Promise<{ text: string; language: string }[]> {
  const sources = (await deps.store.listSpeechSources(deps.languages)).sort(byNeed);
  const owners = new Map<string, { text: string; language: string; key: string; recordings: string[] }>();
  for (const source of sources) {
    const text = source.text.trim();
    const id = `${source.language}\u001f${text}`;
    let entry = owners.get(id);
    if (!entry) {
      entry = { text, language: source.language, key: deps.clipKey(text, source.language), recordings: [] };
      owners.set(id, entry);
    }
    entry.recordings.push(deps.recordingKey(source.userId, text, source.language));
  }

  const keys = [...owners.values()].flatMap((entry) => [entry.key, ...entry.recordings]);
  const existing = new Set<string>();
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    for (const key of await deps.store.existingSpeechClips(keys.slice(i, i + KEY_CHUNK))) existing.add(key);
  }

  // Skip a text that has its clip, or whose cards all play a deck recording.
  const recorded = (entry: { recordings: string[] }) =>
    deps.sharedRecordings
      ? entry.recordings.some((key) => existing.has(key))
      : entry.recordings.every((key) => existing.has(key));
  return [...owners.values()]
    .filter((entry) => !existing.has(entry.key) && !recorded(entry))
    .map(({ text, language }) => ({ text, language }));
}

/** One pass: make every missing clip, or stop when OmniVoice cannot. */
export async function preparePass(deps: SpeechPreparerDeps, concurrency = 2): Promise<PreparePass> {
  if (deps.languages.length === 0) return { missing: 0, made: 0, failed: 0, stopped: 'no languages' };
  if (!(await deps.address())) return { missing: 0, made: 0, failed: 0, stopped: 'OmniVoice is not connected' };

  const work = await missingClips(deps);
  const pass: PreparePass = { missing: work.length, made: 0, failed: 0 };
  if (work.length === 0) return pass;
  deps.log?.(`making ${work.length} card clips ahead of time (${deps.languages.join(', ')})`);

  let next = 0;
  const worker = async () => {
    while (!pass.stopped && next < work.length) {
      const item = work[next++]!;
      try {
        await deps.make(item.text, item.language);
        pass.made++;
        if (pass.made % 100 === 0) deps.log?.(`made ${pass.made} of ${work.length} card clips`);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (error instanceof OmniVoiceUnreachableError || status === 503 || status === 401) {
          pass.stopped = (error as Error).message;
        } else {
          // One card OmniVoice will not read (a clip it rejects) is not a
          // reason to stop the rest.
          pass.failed++;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  deps.log?.(
    `card clips: made ${pass.made}, failed ${pass.failed}` +
      (pass.stopped ? `, stopped (${pass.stopped}); will try again later` : ', all done'),
  );
  return pass;
}

/**
 * Run a pass now and then: soon after start, every `intervalMs` after a
 * pass that finished, and every `retryMs` after one that stopped early.
 * Timers are unref'd so they never keep the process alive.
 */
export function startSpeechPreparation(
  deps: SpeechPreparerDeps,
  { firstMs = 60_000, intervalMs = 30 * 60_000, retryMs = 15 * 60_000, concurrency = 2 } = {},
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(run, ms);
    timer.unref?.();
  };
  const run = async () => {
    let wait = intervalMs;
    try {
      const pass = await preparePass(deps, concurrency);
      if (pass.stopped && pass.missing > pass.made) wait = retryMs;
    } catch (error) {
      deps.log?.(`card clips could not be prepared: ${(error as Error).message}`);
      wait = retryMs;
    }
    schedule(wait);
  };
  schedule(firstMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
