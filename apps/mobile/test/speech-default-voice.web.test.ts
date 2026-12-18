import { naturalVoice, setNaturalVoice, setServerOmniVoice } from '../src/speech';

jest.mock('../src/ai/desktop', () => ({
  ...jest.requireActual('../src/ai/desktop'),
  omniVoiceSupported: () => true,
}));

/**
 * The web build's default voice. Gemini's voices read Bosnian with an English
 * accent, so where the hosted server has OmniVoice connected, a browser uses
 * it without anyone opening Settings.
 */

beforeEach(() => {
  globalThis.localStorage.clear();
  setServerOmniVoice(false);
});

describe('default read-aloud voice', () => {
  it('is Gemini while the server has no OmniVoice', () => {
    expect(naturalVoice()).toBe('Aoede');
  });

  it('is OmniVoice once the server says it is connected', () => {
    setServerOmniVoice(true);
    expect(naturalVoice()).toBe('omnivoice:female');
  });

  it('moves a browser off a Gemini voice chosen earlier, once', () => {
    setNaturalVoice('Kore');
    setServerOmniVoice(true);
    expect(naturalVoice()).toBe('omnivoice:female');

    // Choosing Gemini again afterwards sticks.
    setNaturalVoice('Kore');
    setServerOmniVoice(true);
    expect(naturalVoice()).toBe('Kore');
  });

  it('keeps a chosen OmniVoice voice', () => {
    setNaturalVoice('omnivoice:male');
    setServerOmniVoice(true);
    expect(naturalVoice()).toBe('omnivoice:male');
  });
});
