import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  DEFAULT_OMNIVOICE_VOICE,
  DEFAULT_SPEECH_VOICE,
  audioMimeType,
  isOmniVoiceVoice,
  isSpeechVoice,
  pcmToWav,
  type OmniVoiceVoice,
  type SpeechVoice,
  type TargetLanguage,
} from '@fluentflow/core';
import { fetchSpeech, naturalSpeechReachable, omniVoiceStatus, omniVoiceSupported } from './ai/desktop';

export type NaturalVoice = SpeechVoice | OmniVoiceVoice;

/**
 * Read-aloud for study cards.
 *
 * Shared Anki sentence decks usually carry no audio, so cards are spoken one
 * of two ways:
 *
 *  - **natural**: Gemini's speech model, through the desktop shell (which
 *    caches every clip on disk) or the AI server. It sounds like a person.
 *  - **system**: the device's own speech synthesiser (the browser's
 *    `speechSynthesis`, which Electron backs with the macOS and Windows
 *    voices). Offline and free, and the fallback whenever a natural clip
 *    cannot be had.
 *
 * Bosnian system voices are rare: macOS and Windows ship Croatian ones (macOS's
 * "Lana"), and Bosnian, Croatian and Serbian are pronounced almost alike, so
 * the fallback reads Bosnian text with Bosnian sounds. Serbian comes last
 * because some of its voices expect Cyrillic.
 *
 * The native build has neither `Audio` nor `speechSynthesis`; there every call
 * here is a no-op and the speaker button is not drawn.
 */

export type SpeechEngine = 'natural' | 'system';

const VOICE_LANGUAGES: Record<TargetLanguage, string[]> = {
  bs: ['bs', 'hr', 'sr', 'sh'],
  es: ['es'],
};

/** The region read first when a language has several, matching what Gemini is asked for. */
const PREFERRED_REGIONS: Record<TargetLanguage, string> = { bs: 'ba', es: 'es' };

/**
 * macOS ships every language a set of novelty voices built on an old engine
 * (Eloquence: "Eddy", "Flo", "Grandma", ...), plus joke voices ("Bubbles",
 * "Zarvox"). They sort first alphabetically, so a plain first match picks a
 * robotic voice over "Mónica" or "Paulina". They are used only when nothing
 * else speaks the language.
 */
const NOVELTY_VOICES = new Set([
  'eddy', 'flo', 'grandma', 'grandpa', 'reed', 'rocko', 'sandy', 'shelley',
  'albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'good news',
  'jester', 'organ', 'superstar', 'trinoids', 'whisper', 'wobble', 'zarvox',
  'fred', 'junior', 'kathy', 'ralph',
]);

/** Slightly under normal speed: these are learners listening for each word. */
const SPEAKING_RATE = 0.9;

const AUTO_READ_KEY = 'fluentflow.autoRead';
const MUTED_KEY = 'fluentflow.muted';
const ENGINE_KEY = 'fluentflow.speechEngine';
const NATURAL_VOICE_KEY = 'fluentflow.speechVoice';
const AUDIO_OFF_DECKS_KEY = 'fluentflow.audioOffDecks';
/** Set once a browser has been moved onto OmniVoice, so a later Gemini choice sticks. */
const OMNIVOICE_DEFAULT_KEY = 'fluentflow.omniVoiceDefault';
/** Object URLs kept for replay and prefetch; older ones are released. */
const CLIP_LIMIT = 200;

function synth(): SpeechSynthesis | null {
  const value = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  return value && typeof value.speak === 'function' ? value : null;
}

function systemSpeechSupported(): boolean {
  return synth() !== null && typeof globalThis.SpeechSynthesisUtterance === 'function';
}

function audioSupported(): boolean {
  return typeof globalThis.Audio === 'function' && typeof URL.createObjectURL === 'function';
}

export function speechSupported(): boolean {
  return systemSpeechSupported() || naturalSpeechAvailable();
}

/** Whether natural (Gemini) read-aloud is chosen and reachable from here. */
export function naturalSpeechAvailable(): boolean {
  return audioSupported() && naturalSpeechReachable() && speechEngine() === 'natural';
}

/** The best installed voice for a deck language, or null when there is none. */
export function voiceFor(language: TargetLanguage): SpeechSynthesisVoice | null {
  const voices = synth()?.getVoices() ?? [];
  for (const code of VOICE_LANGUAGES[language]) {
    const matching = voices.filter((voice) => languageOf(voice) === code);
    if (matching.length === 0) continue;
    return [...matching].sort((a, b) => voiceScore(b, language) - voiceScore(a, language))[0] ?? null;
  }
  return null;
}

/**
 * Higher is better: a downloaded Premium or Enhanced voice, then any real
 * voice, with novelty voices last; then the preferred region; then a voice on
 * the device (works offline) over a network one.
 */
export function voiceScore(voice: Pick<SpeechSynthesisVoice, 'name' | 'lang' | 'localService'>, language: TargetLanguage): number {
  const name = voice.name.toLowerCase();
  const base = name.replace(/\s*\(.*$/, '').trim();
  let score = 0;
  if (NOVELTY_VOICES.has(base)) score -= 100;
  else if (/premium/.test(name)) score += 30;
  else if (/enhanced|improved/.test(name)) score += 20;
  else score += 10;
  const region = voice.lang.toLowerCase().split(/[-_]/)[1];
  if (region === PREFERRED_REGIONS[language]) score += 5;
  if (voice.localService) score += 1;
  return score;
}

const clips = new Map<string, Promise<string>>();
let playing: HTMLAudioElement | null = null;
/** Bumped by every new request, so a slow clip never talks over a newer one. */
let generation = 0;

function clipUrl(text: string, language: TargetLanguage): Promise<string> {
  const voice = naturalVoice();
  const key = `${voice}\u001f${language}\u001f${text}`;
  let clip = clips.get(key);
  if (!clip) {
    clip = fetchSpeech(text, language, voice).then((audio) =>
      // A deck's own recording is usually MP3; generated clips are WAV.
      URL.createObjectURL(new Blob([audio as BlobPart], { type: audioMimeType(audio) })),
    );
    // A failed clip is forgotten so the next attempt asks again.
    clip.catch(() => clips.delete(key));
    clips.set(key, clip);
    if (clips.size > CLIP_LIMIT) {
      const [oldestKey, oldest] = clips.entries().next().value!;
      clips.delete(oldestKey);
      void oldest.then((url) => URL.revokeObjectURL(url), () => undefined);
    }
  }
  return clip;
}

/** Start fetching a card's clip ahead of time, so it plays the moment it is asked for. */
export function prefetchSpeech(text: string, language: TargetLanguage): void {
  const trimmed = text.trim();
  if (!trimmed || !naturalSpeechAvailable()) return;
  void clipUrl(trimmed, language).catch(() => undefined);
}

/** How long a natural clip may take before the device's voice reads the card instead. */
export const NATURAL_SPEECH_WAIT_MS = 6000;

/** A twentieth of a second of silence, made once. */
let silence: string | null = null;
function silenceUrl(): string {
  silence ??= URL.createObjectURL(new Blob([pcmToWav(new Uint8Array(800), 8000) as BlobPart], { type: 'audio/wav' }));
  return silence;
}

let player: HTMLAudioElement | null = null;

/**
 * The one element every natural clip plays through, started on silence now.
 *
 * Safari only lets audio play during a tap, or on an element that was already
 * played during one. A clip arrives seconds after the tap that asked for it
 * (OmniVoice can take a while), so a fresh `Audio` would be refused without a
 * sound. Playing silence on the shared element while the tap is still being
 * handled lets the clip play on it later.
 */
function unlockedPlayer(): HTMLAudioElement {
  player ??= new Audio();
  try {
    player.src = silenceUrl();
    void player.play()?.catch(() => undefined);
  } catch {
    // Some test environments have an Audio without play().
  }
  return player;
}

/**
 * Speak `text`, interrupting anything still being read. A natural clip that
 * cannot be had, or does not arrive within {@link NATURAL_SPEECH_WAIT_MS},
 * falls back to the system voice; a slow clip keeps downloading, so the card
 * plays in the natural voice next time.
 *
 * @returns false when nothing could be spoken.
 */
export function speak(text: string, language: TargetLanguage): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  stopSpeaking();

  if (naturalSpeechAvailable()) {
    const mine = generation;
    const omniVoice = isOmniVoiceVoice(naturalVoice());
    const audio = unlockedPlayer();
    let settled = false;
    const fallBack = (reason: SpeechFallbackReason) => {
      if (settled || mine !== generation) return;
      settled = true;
      clearTimeout(slow);
      for (const listener of fallbackListeners) listener(reason);
      speakWithSystemVoice(trimmed, language);
    };
    const slow = setTimeout(() => fallBack('slow'), NATURAL_SPEECH_WAIT_MS);
    clipUrl(trimmed, language)
      .then((url) => {
        if (settled || mine !== generation) return;
        settled = true;
        clearTimeout(slow);
        audio.src = url;
        playing = audio;
        return audio.play()?.catch((error: unknown) => {
          // Refused by the browser (no tap to play it on): read it aloud anyway.
          if (mine !== generation) return;
          console.warn('[fluentflow] the browser would not play the clip, using the system voice:', error);
          speakWithSystemVoice(trimmed, language);
        });
      })
      .catch((error: unknown) => {
        console.warn('[fluentflow] natural read-aloud failed, using the system voice:', error);
        const message = error instanceof Error ? error.message : String(error);
        fallBack(omniVoice ? 'omnivoice' : /daily/i.test(message) ? 'daily-limit' : 'error');
      });
    return true;
  }
  return speakWithSystemVoice(trimmed, language);
}

/**
 * Speak `text` with the device's own voice, never Gemini, interrupting
 * anything still being read. For example sentences: each is new text, so a
 * Gemini clip would be a fresh billed request for one listen.
 *
 * @returns false when there is no system voice for the language.
 */
export function speakWithSystem(text: string, language: TargetLanguage): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  stopSpeaking();
  return speakWithSystemVoice(trimmed, language);
}

/** Whether this device has its own voice for the language. */
export function useCanSpeakWithSystem(language: TargetLanguage | undefined): boolean {
  return useSpeechVoice(language) !== null;
}

/**
 * Whether example sentences get natural clips: only with an OmniVoice voice.
 * Every example is new text, so with Gemini a clip apiece would be a billed
 * request from a small daily allowance; OmniVoice runs on the user's own GPU,
 * so examples are read in the same voice as their card. A deck with its
 * audio switched off keeps the device's voice: nothing from it is sent out.
 */
export function examplesUseNaturalVoice(deckId?: string): boolean {
  return naturalSpeechAvailable() && isOmniVoiceVoice(naturalVoice()) && (!deckId || deckAudioEnabled(deckId));
}

/** Read an example sentence: the card's OmniVoice voice where chosen, else the device's. */
export function speakExample(text: string, language: TargetLanguage, deckId?: string): boolean {
  return examplesUseNaturalVoice(deckId) ? speak(text, language) : speakWithSystem(text, language);
}

/** Whether an example sentence can be read aloud at all. */
export function useCanSpeakExample(language: TargetLanguage | undefined, deckId?: string): boolean {
  const system = useCanSpeakWithSystem(language);
  return system || (language !== undefined && examplesUseNaturalVoice(deckId));
}

/**
 * Why a card fell back: Gemini's daily cap, OmniVoice out of reach, the clip
 * taking too long, or any other Gemini failure.
 */
export type SpeechFallbackReason = 'daily-limit' | 'omnivoice' | 'slow' | 'error';
const fallbackListeners = new Set<(reason: SpeechFallbackReason) => void>();

/** Hear about a card being read by the system voice because the natural voice could not. */
export function onSpeechFallback(listener: (reason: SpeechFallbackReason) => void): () => void {
  fallbackListeners.add(listener);
  return () => {
    fallbackListeners.delete(listener);
  };
}

function speakWithSystemVoice(text: string, language: TargetLanguage): boolean {
  const engine = synth();
  const voice = voiceFor(language);
  if (!engine || !voice) return false;

  engine.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  utterance.rate = SPEAKING_RATE;
  engine.speak(utterance);
  return true;
}

export function stopSpeaking(): void {
  generation++;
  try {
    playing?.pause();
  } catch {
    // Some test environments have an Audio without pause().
  }
  playing = null;
  synth()?.cancel();
}

/** Whether a card in this language can be read aloud at all. */
export function useCanSpeak(language: TargetLanguage | undefined): boolean {
  const voice = useSpeechVoice(language);
  return Boolean(language) && (naturalSpeechAvailable() || voice !== null);
}

/**
 * The voice for a language, updated when the browser finishes loading its
 * voice list (Chromium loads it asynchronously, so the first read is often
 * empty).
 */
export function useSpeechVoice(language: TargetLanguage | undefined): SpeechSynthesisVoice | null {
  // Chromium can hand back fresh voice objects on every `getVoices()`, so the
  // store's snapshot is the voice's identity, not the object.
  const key = useSyncExternalStore(
    subscribeToVoices,
    () => (language ? voiceKey(voiceFor(language)) : ''),
    () => '',
  );
  return useMemo(() => (key && language ? voiceFor(language) : null), [key, language]);
}

function subscribeToVoices(onChange: () => void): () => void {
  const engine = synth();
  engine?.addEventListener?.('voiceschanged', onChange);
  return () => engine?.removeEventListener?.('voiceschanged', onChange);
}

function voiceKey(voice: SpeechSynthesisVoice | null): string {
  return voice ? `${voice.voiceURI}\u001f${voice.lang}` : '';
}

/**
 * Whether cards are read aloud as they appear. Kept on this device rather than
 * with the account: which voices exist is a property of the device too.
 */
export function autoReadEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(AUTO_READ_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setAutoReadEnabled(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(AUTO_READ_KEY, enabled ? 'true' : 'false');
  } catch {
    // Storage can be unavailable (private windows); the choice then lasts
    // only as long as the screen holding it.
  }
}

/**
 * Whether the study screen is muted. Kept on this device, so muting the phone
 * on a bus does not silence the desktop at home.
 */
export function speechMuted(): boolean {
  return readSetting(MUTED_KEY) === 'true';
}

/** Mute or unmute studying. Muting also cuts off whatever is being read. */
export function setSpeechMuted(muted: boolean): void {
  writeSetting(MUTED_KEY, muted ? 'true' : 'false');
  if (muted) stopSpeaking();
}

/** Natural voices are the default wherever they can be reached. */
export function speechEngine(): SpeechEngine {
  const stored = readSetting(ENGINE_KEY);
  return stored === 'system' ? 'system' : 'natural';
}

export function setSpeechEngine(engine: SpeechEngine): void {
  writeSetting(ENGINE_KEY, engine);
}

/**
 * The voice natural clips are made in: a Gemini voice, or an OmniVoice one
 * (made on the user's GPU server) where the desktop shell can reach it.
 */
export function naturalVoice(): NaturalVoice {
  const stored = readSetting(NATURAL_VOICE_KEY);
  if (isOmniVoiceVoice(stored)) return omniVoiceSupported() ? stored : DEFAULT_SPEECH_VOICE;
  if (isSpeechVoice(stored)) return stored;
  return serverOmniVoice ? DEFAULT_OMNIVOICE_VOICE : DEFAULT_SPEECH_VOICE;
}

/**
 * Whether the hosted server says OmniVoice is connected (web build only).
 * Gemini's voices read Bosnian with an English accent, so where OmniVoice
 * can be had it is the web build's default voice.
 */
let serverOmniVoice = false;

/**
 * Record what the hosted server says about OmniVoice. The first time a
 * browser hears it is connected, a Gemini voice chosen before then is
 * dropped as well, so that browser moves to OmniVoice; a Gemini voice chosen
 * after that is kept.
 */
export function setServerOmniVoice(connected: boolean): void {
  serverOmniVoice = connected;
  if (!connected || readSetting(OMNIVOICE_DEFAULT_KEY) === 'true') return;
  if (isSpeechVoice(readSetting(NATURAL_VOICE_KEY))) {
    try {
      globalThis.localStorage?.removeItem(NATURAL_VOICE_KEY);
    } catch {
      // Storage unavailable: the stored choice is not there to drop.
    }
  }
  writeSetting(OMNIVOICE_DEFAULT_KEY, 'true');
}

/**
 * Web build: ask the hosted server once whether OmniVoice is connected, and
 * make it the default voice if so. The desktop shell reaches OmniVoice
 * itself and keeps its own choice, so this does nothing there.
 */
export function useServerOmniVoiceDefault(signedIn: boolean, onChange?: () => void): void {
  useEffect(() => {
    if (!signedIn || !omniVoiceSupported()) return;
    let active = true;
    void omniVoiceStatus().then((status) => {
      if (!active || status.editable) return;
      const before = naturalVoice();
      setServerOmniVoice(status.connected);
      if (naturalVoice() !== before) onChange?.();
    });
    return () => {
      active = false;
    };
    // onChange is a notification, not an input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn]);
}

export function setNaturalVoice(voice: NaturalVoice): void {
  writeSetting(NATURAL_VOICE_KEY, voice);
}

/**
 * Whether Gemini clips are made ahead of time for a deck: by the background
 * run and by the study screen's look-ahead. With it off, the speaker button
 * still works for that deck, one card at a time. Kept on this device, like
 * the other read-aloud choices, because the clips themselves live here.
 */
export function deckAudioEnabled(deckId: string): boolean {
  return !audioOffDecks().has(deckId);
}

export function setDeckAudioEnabled(deckId: string, enabled: boolean): void {
  const off = audioOffDecks();
  if (enabled) off.delete(deckId);
  else off.add(deckId);
  writeSetting(AUDIO_OFF_DECKS_KEY, JSON.stringify([...off]));
}

function audioOffDecks(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readSetting(AUDIO_OFF_DECKS_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function readSetting(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage can be unavailable (private windows); the choice then lasts
    // only as long as the screen holding it.
  }
}

function languageOf(voice: SpeechSynthesisVoice): string {
  return voice.lang.toLowerCase().split(/[-_]/)[0] ?? '';
}

/** A readable name for a voice, e.g. "Lana (hr-HR)". */
export function describeVoice(voice: SpeechSynthesisVoice): string {
  return `${voice.name} (${voice.lang.replace('_', '-')})`;
}
