import { onSpeechFallback, setNaturalVoice, setServerOmniVoice, speak, type SpeechFallbackReason } from '../src/speech';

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

beforeAll(() => {
  (globalThis as { Audio?: unknown }).Audio ??= function Audio() {};
  URL.createObjectURL ??= () => 'blob:clip';
});

beforeEach(() => {
  globalThis.localStorage.clear();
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
});
