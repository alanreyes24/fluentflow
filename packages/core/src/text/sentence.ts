/**
 * Whether a card front is a full sentence rather than a word or phrase.
 *
 * Sentence decks ("Baš ti hvala.", "Gdje je najbliža apoteka?") end in
 * sentence punctuation; vocabulary fronts ("knjiga", "entrar a la fuerza en")
 * do not. Closing quotes and brackets after the punctuation still count.
 */
export function isSentenceFront(front: string): boolean {
  return /[.!?…]["'”’»)]*$/.test(front.trim());
}
