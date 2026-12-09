import type { Deck } from '../types.js';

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

/**
 * The alternative forms a card lists, as written: "Kao šta? / Kao što?" is two
 * phrases with one meaning, and an example may use either.
 */
export function phraseVariants(front: string): string[] {
  return front
    .trim()
    .split(/\s+\/\s+/)
    .map((variant) => variant.trim())
    .filter(Boolean);
}

/** Longest a sentence card can be and still count as a short phrase. */
const SHORT_PHRASE_WORDS = 3;

/**
 * Whether a sentence card is a short phrase that works as a whole utterance:
 * "Da, želim.", "Nije on.", "U redu.", "Kako znaš?".
 *
 * These need different handling from a longer sentence. Asked to reuse the
 * "key expression" of "Da, želim." in a new 12–20 word sentence, the model
 * kept the words and dropped the meaning: "…ja zaista želim da završim…",
 * where *da* is "to", not "yes". A reply cannot sit inside a subordinate
 * clause without changing its job, so short phrases are shown as the reply in
 * a short exchange instead, and checked as a whole rather than word by word.
 */
export function isShortPhrase(front: string): boolean {
  if (!isSentenceFront(front)) return false;
  const variants = phraseVariants(front);
  return (
    variants.length > 0 &&
    variants.every((variant) => variant.split(/\s+/).filter(Boolean).length <= SHORT_PHRASE_WORDS)
  );
}

/**
 * Whether a set of card fronts reads as a sentence deck: at least 80% full
 * sentences, so the odd phrase among them does not change the answer.
 */
export function isSentenceDeck(fronts: string[]): boolean {
  if (fronts.length === 0) return false;
  return fronts.filter(isSentenceFront).length / fronts.length >= 0.8;
}

/** Words that mark a deck's name as the sentence half of a pair. */
const SENTENCE_NAME = /\b(?:sentences?|phrases?|frases?|oraciones|re[čc]enice)\b/giu;

function baseName(name: string): string {
  return name
    .replace(SENTENCE_NAME, ' ')
    .replace(/[\s\-–—:·|()]+/g, ' ')
    .trim()
    .toLocaleLowerCase();
}

/**
 * Where a word picked out of a sentence card belongs.
 *
 * A word tapped while studying "Spanish Sentences" is vocabulary, and goes to
 * the learner's word deck for that language rather than in among the
 * sentences. That deck is the one named like the sentence deck without
 * "Sentences" ("Spanish" for "Spanish Sentences"); failing that, the largest
 * same-language deck whose name does not mark it as sentences. With none, the
 * word stays in the deck being studied.
 */
export function wordDeckFor(current: Deck, decks: Deck[], currentIsSentenceDeck: boolean): Deck {
  if (!currentIsSentenceDeck) return current;
  const candidates = decks.filter(
    (deck) =>
      deck.id !== current.id &&
      !deck.deleted &&
      deck.language === current.language &&
      !new RegExp(SENTENCE_NAME.source, 'iu').test(deck.name),
  );
  const base = baseName(current.name);
  const named = candidates.find((deck) => baseName(deck.name) === base);
  if (named) return named;
  const largest = [...candidates].sort((a, b) => b.cardCount - a.cardCount)[0];
  return largest ?? current;
}
