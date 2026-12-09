import test from 'node:test';
import assert from 'node:assert/strict';
import { isSentenceDeck, isSentenceFront, isShortPhrase, phraseVariants, wordDeckFor } from '../dist/index.js';

const deck = (id, name, language, cardCount = 0, extra = {}) => ({ id, name, language, cardCount, ...extra });

test('full sentences are told apart from words and phrases', () => {
  assert.ok(isSentenceFront('Baš ti hvala.'));
  assert.ok(isSentenceFront('¿Dónde está?'));
  assert.ok(isSentenceFront('«Ya voy.»'));
  assert.ok(!isSentenceFront('knjiga'));
  assert.ok(!isSentenceFront('entrar a la fuerza en'));
});

test('short phrase cards are told apart from longer sentences and from words', () => {
  assert.ok(isShortPhrase('Da, želim.'));
  assert.ok(isShortPhrase('Pa-pa.'));
  assert.ok(isShortPhrase('Kao šta? / Kao što?'), 'every alternative is short');
  assert.ok(!isShortPhrase('Gdje je najbliža apoteka?'));
  assert.ok(!isShortPhrase('knjiga'), 'a word is not a sentence card at all');
  assert.ok(!isShortPhrase('entrar a la fuerza'));
});

test('a card listing alternatives splits into its phrases', () => {
  assert.deepEqual(phraseVariants('Kao šta? / Kao što?'), ['Kao šta?', 'Kao što?']);
  assert.deepEqual(phraseVariants('Da, želim.'), ['Da, želim.']);
});

test('a deck is a sentence deck when nearly all of its fronts are sentences', () => {
  assert.ok(isSentenceDeck(['Idem.', 'Baš ti hvala.', 'Gdje si?', 'Ne znam.', 'samo početak']));
  assert.ok(!isSentenceDeck(['Idem.', 'knjiga', 'hvala']));
  assert.ok(!isSentenceDeck([]));
});

test('a word from a sentence deck goes to the word deck named like it', () => {
  const words = deck('w', 'Spanish', 'es', 10);
  const sentences = deck('s', 'Spanish Sentences', 'es');
  const bigger = deck('b', 'Spanish Travel', 'es', 500);
  const bosnian = deck('bs', 'Bosnian', 'bs', 900);
  assert.equal(wordDeckFor(sentences, [bosnian, bigger, sentences, words], true), words);
});

test('without a matching name, the largest same-language word deck is used', () => {
  const sentences = deck('s', 'Rečenice', 'bs');
  const small = deck('a', 'Osnove', 'bs', 5);
  const large = deck('b', 'Vokabular', 'bs', 50);
  const otherSentences = deck('c', 'Bosnian phrases', 'bs', 999);
  const deleted = deck('d', 'Old', 'bs', 5000, { deleted: true });
  assert.equal(wordDeckFor(sentences, [small, large, otherSentences, deleted, sentences], true), large);
});

test('a word deck, or a sentence deck with no word deck, keeps its own words', () => {
  const words = deck('w', 'Bosnian', 'bs');
  const sentences = deck('s', 'Bosnian Sentences', 'bs');
  assert.equal(wordDeckFor(words, [words, sentences], false), words);
  assert.equal(wordDeckFor(sentences, [sentences, deck('es', 'Spanish', 'es')], true), sentences);
});
