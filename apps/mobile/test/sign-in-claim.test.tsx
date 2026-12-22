import { useContext } from 'react';
import { act, render, waitFor } from '@testing-library/react-native';
import { openDatabaseAsync } from 'expo-sqlite';
import { AppContext, AppProvider, type AppState } from '../src/state/app';
import { Repository } from '../src/db/repository';
import { migrate } from '../src/db/schema';
import * as client from '../src/firebase/client';
import { createTestDatabase } from './fakes/database';

/** Firebase, as far as the app can tell: nobody is signed in until `signIn`. */
function fakeAuth(): client.AuthApi {
  type Listener = Parameters<client.AuthApi['observe']>[0];
  let listener: Listener | null = null;
  const signIn = async () => {
    const user = { uid: 'account', email: 'learner@example.com' } as Awaited<ReturnType<client.AuthApi['signIn']>>;
    listener?.(user);
    return user;
  };
  return {
    signIn,
    register: signIn,
    logOut: async () => listener?.(null),
    observe: (next) => {
      listener = next;
      next(null);
      return () => { listener = null; };
    },
    idToken: async () => null,
  };
}

/**
 * Working without an account is not remembered across a restart, so someone who
 * did so arrives at the sign-in screen as nobody in particular. Their cards
 * still have to follow them onto the account.
 */
describe('signing in after a restart', () => {
  it.each(['signIn', 'register'] as const)('%s brings along cards made without an account', async (method) => {
    const database = createTestDatabase();
    await migrate(database);
    const repository = new Repository(database);
    const deck = await repository.createDeck('local-user', 'Spanish', 'es');
    await repository.addCard('local-user', deck, 'hablar', 'to speak');
    const others = await repository.createDeck('someone-else', 'Theirs', 'es');
    jest.spyOn(client, 'authApi').mockReturnValue(fakeAuth());
    (openDatabaseAsync as jest.Mock).mockResolvedValue(database);

    let app: AppState | null = null;
    function Probe() {
      app = useContext(AppContext);
      return null;
    }
    const view = await render(<AppProvider><Probe /></AppProvider>);
    await waitFor(() => expect(app?.repository).toBeTruthy());
    expect(app!.user).toBeNull();

    await act(async () => { await app![method]('learner@example.com', 'correct-horse'); });

    expect((await repository.listAllCards('account')).map((card) => card.front)).toEqual(['hablar']);
    expect(await repository.listDecks('local-user')).toEqual([]);
    expect((await repository.listDecks('someone-else')).map(({ id }) => id)).toEqual([others.id]);
    await view.unmount();
  });
});
