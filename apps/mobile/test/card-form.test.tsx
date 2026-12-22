import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { CardForm } from '../src/ui/CardForm';
import { renderScreen } from './setup';

/** The form refuses what the sync server would, before the card is saved. */
it('says which field is too long instead of saving a card that cannot sync', async () => {
  const onCreate = jest.fn(async () => true);
  await renderScreen(<CardForm onCreate={onCreate} onCancel={() => undefined} />);

  await fireEvent.changeText(screen.getByLabelText('Word or phrase'), 'hablar');
  await fireEvent.changeText(screen.getByLabelText('Meaning or translation'), 'to speak');
  await fireEvent.changeText(screen.getByLabelText('Grammar / usage notes'), 'x'.repeat(301));
  await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText(/at most 300 characters/);
  expect(onCreate).not.toHaveBeenCalled();

  await fireEvent.changeText(screen.getByLabelText('Grammar / usage notes'), 'regular -ar verb');
  await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onCreate).toHaveBeenCalledWith('hablar', 'to speak', ['regular -ar verb'], [], []));
  expect(screen.queryByText(/at most 300 characters/)).toBeNull();
});
