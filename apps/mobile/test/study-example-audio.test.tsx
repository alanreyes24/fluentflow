import { fireEvent, screen } from '@testing-library/react-native';
import StudyScreen from '../app/(app)/study/[deckId]';
import { ExampleService } from '../src/ai/service';
import { Repository } from '../src/db/repository';
import { createTestRepository } from './fakes/database';
import { mockSearchParams, renderScreen, TEST_USER } from './setup';

/**
 * Each example sentence has its own speaker button, read by the device's
 * voice (macOS's, in the desktop app) rather than a Gemini clip.
 */

class FakeUtterance {
  voice: SpeechSynthesisVoice | null = null;
  lang = '';
  rate = 1;
  constructor(public text: string) {}
}

const LANA = { name: 'Lana', lang: 'hr-HR', localService: true, default: false, voiceURI: 'Lana' };

describe('StudyScreen example audio', () => {
  let context: Awaited<ReturnType<typeof createTestRepository>>;
  let repository: Repository;
  let spoken: FakeUtterance[];

  beforeEach(async () => {
    context = await createTestRepository();
    repository = context.repository;
    spoken = [];
    (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = FakeUtterance;
  });

  afterEach(async () => {
    delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
    delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
    await context.close();
  });

  function installVoices(voices: (typeof LANA)[]) {
    (globalThis as { speechSynthesis?: unknown }).speechSynthesis = {
      getVoices: () => voices,
      speak: (utterance: FakeUtterance) => spoken.push(utterance),
      cancel: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
  }

  async function revealBosnianCard() {
    const deck = await repository.createDeck(TEST_USER.id, 'Bosnian', 'bs');
    await repository.addCard(TEST_USER.id, deck, 'knjiga', 'book');
    mockSearchParams.current = { deckId: deck.id };
    const examples = new ExampleService(repository);
    jest.spyOn(examples, 'prefetch').mockImplementation(() => {});
    jest.spyOn(examples, 'forCard').mockResolvedValue({
      examples: ['Čitam zanimljivu knjigu.', 'Knjigu koju si mi dao već sam pročitao.'],
      translations: ['I am reading an interesting book.', 'I have already read the book you gave me.'],
      source: 'model',
      durationMs: 0,
    });
    await renderScreen(<StudyScreen />, { repository, examples });
    await screen.findByText('knjiga');
    const controls = screen.getAllByRole('button', { name: 'Show answer' });
    await fireEvent.press(controls[controls.length - 1]!);
    await screen.findByText('I am reading an interesting book.');
  }

  it('reads one example sentence with the system voice', async () => {
    installVoices([LANA]);
    await revealBosnianCard();

    const buttons = screen.getAllByRole('button', { name: 'Read sentence aloud' });
    expect(buttons).toHaveLength(2);
    await fireEvent.press(buttons[1]!);

    expect(spoken.map((utterance) => utterance.text)).toEqual(['Knjigu koju si mi dao već sam pročitao.']);
    expect(spoken[0]!.voice?.name).toBe('Lana');
  });

  it('shows no speaker button when the device has no voice for the language', async () => {
    installVoices([]);
    await revealBosnianCard();

    expect(screen.queryByRole('button', { name: 'Read sentence aloud' })).toBeNull();
  });
});
