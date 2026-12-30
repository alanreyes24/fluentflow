import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import type { Card } from '@fluentflow/core';
import CardsScreen from '../app/(app)/cards';
import { Repository } from '../src/db/repository';
import { createTestRepository } from './fakes/database';
import { renderScreen, TEST_USER } from './setup';

/** The Library's search box, against real queries whose timing the test controls. */
describe('CardsScreen search', () => {
  let context: Awaited<ReturnType<typeof createTestRepository>>;
  let repository: Repository;

  beforeEach(async () => {
    context = await createTestRepository();
    repository = context.repository;
    const deck = await repository.createDeck(TEST_USER.id, 'Spanish', 'es');
    await repository.addCard(TEST_USER.id, deck, 'comer', 'to eat');
    await repository.addCard(TEST_USER.id, deck, 'casa', 'house');
  });

  afterEach(async () => {
    await context.close();
  });

  /** Let `searchCards` run for real, but hold back the answer for one query. */
  function holdSearch(held: string) {
    const real = repository.searchCards.bind(repository);
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = jest.spyOn(repository, 'searchCards').mockImplementation(
      async (userId: string, query: string): Promise<Card[]> => {
        const found = await real(userId, query);
        if (query === held) await gate;
        return found;
      },
    );
    return { spy, release: () => act(async () => { release(); }) };
  }

  it('keeps the newest results when an older search finishes last', async () => {
    const { spy, release } = holdSearch('comer');
    await renderScreen(<CardsScreen />, { repository });
    await screen.findByText('comer');

    const box = screen.getByLabelText('Search cards');
    await fireEvent.changeText(box, 'comer');
    await waitFor(() => expect(spy).toHaveBeenCalledWith(TEST_USER.id, 'comer'));
    await fireEvent.changeText(box, 'casa');
    await waitFor(() => expect(screen.queryByText('comer')).toBeNull());
    expect(screen.getByText('casa')).toBeTruthy();

    await release();

    expect(screen.getByText('casa')).toBeTruthy();
    expect(screen.queryByText('comer')).toBeNull();
  });

  it('keeps the newest results when a bulk action finishes after typing', async () => {
    const update = repository.updateCards.bind(repository);
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    jest.spyOn(repository, 'updateCards').mockImplementation(async (...args) => {
      await gate;
      return update(...args);
    });
    await renderScreen(<CardsScreen />, { repository });

    await fireEvent.press(await screen.findByLabelText('Select comer'));
    await fireEvent.press(screen.getByRole('button', { name: 'Suspend selected' }));
    await fireEvent.changeText(screen.getByLabelText('Search cards'), 'casa');
    await waitFor(() => expect(screen.queryByText('comer')).toBeNull());

    const search = jest.spyOn(repository, 'searchCards');
    await act(async () => { release(); });
    await waitFor(() => expect(search).toHaveBeenCalled());
    await act(async () => {});

    expect(screen.getByText('casa')).toBeTruthy();
    expect(screen.queryByText('comer')).toBeNull();
  });

  it('searches once for a word typed without pausing', async () => {
    const spy = jest.spyOn(repository, 'searchCards');
    await renderScreen(<CardsScreen />, { repository });
    await screen.findByText('comer');
    spy.mockClear();

    jest.useFakeTimers();
    try {
      const box = screen.getByLabelText('Search cards');
      for (const text of ['c', 'ca', 'cas', 'casa']) await fireEvent.changeText(box, text);
      await act(async () => { await jest.advanceTimersByTimeAsync(1000); });
    } finally {
      jest.useRealTimers();
    }

    expect(spy.mock.calls).toEqual([[TEST_USER.id, 'casa']]);
    expect(screen.getByText('casa')).toBeTruthy();
    expect(screen.queryByText('comer')).toBeNull();
  });
});
