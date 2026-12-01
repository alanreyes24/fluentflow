import type { TargetLanguage } from '../types.js';
import { RemoteInferenceError } from './remote.js';
import { MAX_SPEECH_CHARACTERS, isWav, maxSpeechSeconds, wavSeconds, type SpeechClip } from './speech.js';

/**
 * Read-aloud audio from OmniVoice, an open-weight speech model run on the
 * user's own GPU (see `tools/omnivoice/`).
 *
 * Gemini's speech model caps requests per day, which makes voicing a few
 * thousand cards a matter of months. OmniVoice has no cap: on an RTX 3060 it
 * makes a clip in about half a second when requests arrive together, which the
 * server batches. It has no Bosnian training data to speak of, so Bosnian
 * cards are read in Croatian mode; the server maps the language.
 *
 * Two callers: the desktop shell, from its main process, straight to the
 * user's machine (a private network such as Meshnet reaches it); and the
 * hosted server, for the web build, which needs the machine reachable from
 * the internet and so sends a token. Neither address is built in.
 *
 * With an OmniVoice voice, example sentences are voiced too (Gemini's daily
 * cap rules that out there). A deck's own recordings still come first.
 */

/** The voices the server is set up with: reference clips it clones. */
export const OMNIVOICE_VOICES = ['omnivoice:female', 'omnivoice:male'] as const;
export type OmniVoiceVoice = (typeof OMNIVOICE_VOICES)[number];
export const DEFAULT_OMNIVOICE_VOICE: OmniVoiceVoice = 'omnivoice:female';

/** Stands in for a model name in cache keys. */
export const OMNIVOICE_MODEL = 'omnivoice';

export function isOmniVoiceVoice(value: unknown): value is OmniVoiceVoice {
  return typeof value === 'string' && (OMNIVOICE_VOICES as readonly string[]).includes(value);
}

export interface OmniVoiceOptions {
  /** e.g. `http://my-desktop:8765`. */
  endpoint: string;
  /** Sent as a bearer token when the server was started with `--token`. */
  token?: string | null;
  fetchImpl?: typeof fetch;
  /** Generous by default: the first request after an idle spell loads the model. */
  timeoutMs?: number;
}

/**
 * The server could not be reached at all. The background run stops on this
 * rather than retrying every card against a machine that is asleep.
 */
export class OmniVoiceUnreachableError extends RemoteInferenceError {
  constructor(message: string) {
    super(message, 503, true);
    this.name = 'OmniVoiceUnreachableError';
  }
}

/** A trimmed `http(s)://host[:port]` with no trailing slash, or null if it is not one. */
export function normalizeOmniVoiceEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let candidate = value.trim();
  if (!candidate) return null;
  if (!/^[a-z][\w+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export async function synthesizeOmniVoice(
  options: OmniVoiceOptions,
  text: string,
  language: TargetLanguage,
  voice: OmniVoiceVoice = DEFAULT_OMNIVOICE_VOICE,
): Promise<SpeechClip> {
  const endpoint = normalizeOmniVoiceEndpoint(options.endpoint);
  if (!endpoint) throw new RemoteInferenceError('Add your OmniVoice server address in Settings.', 400);
  const trimmed = text.trim();
  if (!trimmed) throw new RemoteInferenceError('There is nothing to read aloud.', 400);
  if (trimmed.length > MAX_SPEECH_CHARACTERS) {
    throw new RemoteInferenceError('That text is too long to read aloud.', 400);
  }
  const chosen = isOmniVoiceVoice(voice) ? voice : DEFAULT_OMNIVOICE_VOICE;

  let response: Response;
  try {
    response = await (options.fetchImpl ?? globalThis.fetch)(`${endpoint}/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(options.token?.trim() ? { authorization: `Bearer ${options.token.trim()}` } : {}),
      },
      body: JSON.stringify({ text: trimmed, language, voice: chosen.slice('omnivoice:'.length) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 180_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new OmniVoiceUnreachableError(
      timedOut
        ? `The OmniVoice server at ${endpoint} did not answer in time.`
        : `Can't reach the OmniVoice server at ${endpoint}. Is that computer on and the server running?`,
    );
  }

  if (!response.ok) {
    let detail = '';
    try {
      detail = ((await response.json()) as { error?: string }).error ?? '';
    } catch {
      // Status alone will have to do.
    }
    throw new RemoteInferenceError(detail || `OmniVoice could not read that aloud (HTTP ${response.status}).`, response.status);
  }

  const audio = new Uint8Array(await response.arrayBuffer());
  if (!isWav(audio)) throw new RemoteInferenceError('OmniVoice returned something that is not audio.', 502);
  if (wavSeconds(audio) > maxSpeechSeconds(trimmed)) {
    throw new RemoteInferenceError('OmniVoice said more than the card, so the clip was not kept.', 422);
  }
  return { audio, mimeType: 'audio/wav', model: OMNIVOICE_MODEL, voice: chosen };
}
