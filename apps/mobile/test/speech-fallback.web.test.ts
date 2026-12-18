import {
  NATURAL_SPEECH_WAIT_MS,
  onSpeechFallback,
  setNaturalVoice,
  setServerOmniVoice,
  speak,
  type SpeechFallbackReason,
} from '../src/speech';

const mockFetchSpeech = jest.fn();
jest.mock('../src/ai/desktop', () => ({
  ...jest.requireActual('../src/ai/desktop'),
  omniVoiceSupported: () => true,
  naturalSpeechReachable: () => true,
  fetchSpeech: (...args: unknown[]) => mockFetchSpeech(...args),
}));

/**
 * The note shown when a card falls back to the device's voice names the
 * voice that failed: OmniVoice (the machine is off) is not Gemini.
 */

/** Every element made, and what each was asked to play. */
const players: { src: string; plays: string[] }[] = [];
let refusePlay = false;
const spoken: string[] = [];

beforeAll(() => {
  (globalThis as { Audio?: unknown }).Audio = class {
    src = '';
    plays: string[] = [];
    constructor() {
      players.push(this);
    }
    play() {
      this.plays.push(this.src);
      return refusePlay && this.src.startsWith('blob:clip') ? Promise.reject(new Error('NotAllowedError')) : Promise.resolve();
    }
    pause() {}
  };
  let n = 0;
  URL.createObjectURL = () => (n++ === 0 ? 'blob:silence' : `blob:clip-${n}`);
  (globalThis as { speechSynthesis?: unknown }).speechSynthesis = {
    getVoices: () => [{ name: 'Lana', lang: 'hr-HR', localService: true, voiceURI: 'Lana' }],
    speak: (utterance: { text: string }) => spoken.push(utterance.text),
    cancel: () => undefined,
  };
  (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = class {
    constructor(public text: string) {}
  };
});

beforeEach(() => {
  globalThis.localStorage.clear();
  spoken.length = 0;
  refusePlay = false;
  setServerOmniVoice(false);
  mockFetchSpeech.mockReset();
});

async function fallbackFor(text: string): Promise<SpeechFallbackReason> {
  return new Promise((resolve) => {
    const stop = onSpeechFallback((reason) => {
      stop();
      resolve(reason);
    });
    speak(text, 'bs');
  });
}

describe('read-aloud fallback reason', () => {
  it('names OmniVoice when OmniVoice could not be reached', async () => {
    setNaturalVoice('omnivoice:female');
    mockFetchSpeech.mockRejectedValue(new Error("Can't reach the OmniVoice server."));
    await expect(fallbackFor('Prva.')).resolves.toBe('omnivoice');
  });

  it('names Gemini\'s daily limit when that is what ran out', async () => {
    setNaturalVoice('Aoede');
    mockFetchSpeech.mockRejectedValue(new Error("Gemini's daily read-aloud limit for this API key is used up."));
    await expect(fallbackFor('Druga.')).resolves.toBe('daily-limit');
  });

  it('is a plain error for any other Gemini failure', async () => {
    setNaturalVoice('Aoede');
    mockFetchSpeech.mockRejectedValue(new Error('Gemini could not read that aloud.'));
    await expect(fallbackFor('Treća.')).resolves.toBe('error');
  });

  it('reads a slow clip with the device voice, once, and does not then play the clip over it', async () => {
    jest.useFakeTimers();
    try {
      setNaturalVoice('omnivoice:female');
      let deliver: (audio: Uint8Array) => void = () => undefined;
      mockFetchSpeech.mockReturnValue(new Promise((resolve) => (deliver = resolve)));
      const reasons: SpeechFallbackReason[] = [];
      const stop = onSpeechFallback((reason) => reasons.push(reason));
      speak('Spora.', 'bs');
      jest.advanceTimersByTime(NATURAL_SPEECH_WAIT_MS);
      expect(reasons).toEqual(['slow']);
      expect(spoken).toEqual(['Spora.']);

      deliver(new Uint8Array([1]));
      await Promise.resolve();
      await Promise.resolve();
      expect(players.at(-1)!.plays.every((src) => src === 'blob:silence')).toBe(true);
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('plays the clip on the element unlocked during the tap', async () => {
    setNaturalVoice('omnivoice:female');
    mockFetchSpeech.mockResolvedValue(new Uint8Array([1]));
    speak('Brza.', 'bs');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const element = players.at(-1)!;
    expect(element.plays[0]).toBe('blob:silence');
    expect(element.plays.at(-1)).toMatch(/^blob:clip/);
    expect(players).toHaveLength(1);
    expect(spoken).toEqual([]);
  });

  it('reads the card with the device voice when the browser refuses to play the clip', async () => {
    setNaturalVoice('omnivoice:female');
    refusePlay = true;
    mockFetchSpeech.mockResolvedValue(new Uint8Array([2]));
    speak('Odbijena.', 'bs');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(spoken).toEqual(['Odbijena.']);
  });
});
