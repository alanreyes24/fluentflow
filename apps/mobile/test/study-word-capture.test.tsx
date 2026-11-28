import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import type { Deck } from '@fluentflow/core';
import StudyScreen from '../app/(app)/study/[deckId]';
import { ExampleService, type ExampleResult } from '../src/ai/service';
import { Repository } from '../src/db/repository';
import { createTestRepository } from './fakes/database';
import { mockSearchParams, renderScreen, TEST_USER } from './setup';

jest.mock('../src/ai/desktop', () => ({
  ...jest.requireActual('../src/ai/desktop'),
  lookupSources: jest.fn(async () => ({ dictionary: { available: false }, cloud: { available: true } })),
  lookUpMeanings: jest.fn(async (words: string[]) => ({
    meanings: words.map((word) => ({ word, meaning: 'pharmacy', source: 'model' })),
  })),
}));

jest.mock('../src/ai/card-fronts', () => ({
  ...jest.requireActual('../src/ai/card-fronts'),
  normalizeCardFront: jest.fn(async (front: string) => front),
}));

/**
 * Tapping a word in an example sentence adds it as a card. From a sentence
 * deck that card is vocabulary, so it belongs in the word deck for the
 * language, not among the sentences.
 */
describe('StudyScreen word capture', () => {
  let context: Awaited<ReturnType<typeof createTestRepository>>;
  let repository: Repository;

  beforeEach(async () => {
    context = await createTestRepository();
    repository = context.repository;
  });

  afterEach(async () => {
    await context.close();
  });

  function serviceReturning(result: ExampleResult): ExampleService {
    const service = new ExampleService(repository);
    jest.spyOn(service, 'prefetch').mockImplementation(() => {});
    jest.spyOn(service, 'forCard').mockResolvedValue(result);
    return service;
  }

  async function studyAndTap(deck: Deck, front: string, decks: Deck[]) {
    await repository.addCard(TEST_USER.id, deck, front, 'Where is the nearest pharmacy?');
    mockSearchParams.current = { deckId: deck.id };
    const examples = serviceReturning({
      examples: ['Apoteka je zatvorena nedjeljom.'],
      translations: ['The pharmacy is closed on Sundays.'],
      source: 'model',
      durationMs: 0,
    });
    await renderScreen(<StudyScreen />, { repository, examples, decks });
    await screen.findByText(front);
    const controls = screen.getAllByRole('button', { name: 'Show answer' });
    await fireEvent.press(controls[controls.length - 1]!);
    await fireEvent.press(await screen.findByRole('button', { name: 'Apoteka' }));
  }

  it('adds a word tapped in a sentence deck to the word deck of the same language', async () => {
    const words = await repository.createDeck(TEST_USER.id, 'Bosnian', 'bs');
    const sentences = await repository.createDeck(TEST_USER.id, 'Bosnian Sentences', 'bs');
    const spanish = await repository.createDeck(TEST_USER.id, 'Spanish', 'es');

    await studyAndTap(sentences, 'Gdje je najbliža apoteka?', [words, sentences, spanish]);

    await screen.findByText('Added to Bosnian');
    await waitFor(async () => {
      expect(await repository.findCardByFront(words.id, 'Apoteka')).toBeTruthy();
    });
    expect(await repository.findCardByFront(sentences.id, 'Apoteka')).toBeNull();
  });

  it('keeps a word tapped in a word deck in that deck', async () => {
    const words = await repository.createDeck(TEST_USER.id, 'Bosnian', 'bs');
    const other = await repository.createDeck(TEST_USER.id, 'Bosnian Travel', 'bs');

    await studyAndTap(words, 'nedjelja', [words, other]);

    await screen.findByText('Added to Bosnian');
    expect(await repository.findCardByFront(other.id, 'Apoteka')).toBeNull();
  });

  it('keeps the word in the sentence deck when the language has no word deck', async () => {
    const sentences = await repository.createDeck(TEST_USER.id, 'Bosnian Sentences', 'bs');

    await studyAndTap(sentences, 'Gdje je najbliža apoteka?', [sentences]);

    await screen.findByText('Added to Bosnian Sentences');
  });
});
