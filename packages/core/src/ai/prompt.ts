import { LANGUAGE_NAMES_EN, type TargetLanguage } from '../types.js';
import { isSentenceFront, isShortPhrase, phraseVariants } from '../text/sentence.js';

/**
 * What the model is asked for, when a card needs example sentences.
 *
 * This used to carry a chat template per model family, because a local base
 * model fed the wrong control tokens continues the instruction instead of
 * answering it — feed TinyLlama a Phi-2 prompt and it happily writes the next
 * question. With generation now going to a hosted chat endpoint there is one
 * prompt and no wrappers: the service applies its own template, and sending it
 * `<|im_start|>` would just be text it has to read past.
 */

export interface ExamplePromptInput {
  word: string;
  /** The translation, included as a disambiguation hint when available. */
  meaning?: string;
  language: TargetLanguage;
  count?: number;
}

/** Concrete instructions in the target language keep the answer on task. */
const LANGUAGE_INSTRUCTIONS: Record<TargetLanguage, (word: string, count: number) => string> = {
  es: (word, count) =>
    `Escribe ${count} frases naturales en español que usen la palabra "${word}". ` +
    'La primera frase debe ser sencilla, con vocabulario cotidiano y una estructura clara. La segunda debe ser más compleja, con vocabulario avanzado y una oración subordinada u otra estructura elaborada. Usa la colocación y la preposición más naturales para un hablante nativo; no traduzcas literalmente del inglés. ' +
    'Si es una expresión fija, conserva su forma idiomática y añade los artículos que correspondan. ' +
    'Por ejemplo, para "entrar a la fuerza en" es preferible "entrar por la fuerza en la casa/una casa"; "en casa" normalmente significa "at home".',
  bs: (word, count) =>
    `Napiši ${count} prirodne rečenice na bosanskom jeziku koje koriste riječ "${word}". ` +
    'Prva rečenica treba biti jednostavna, sa svakodnevnim riječima i jasnom strukturom. Druga treba biti složenija, s naprednim vokabularom i zavisnom rečenicom ili drugom složenom strukturom. Koristi prirodne kolokacije i padeže; ne prevodi doslovno s engleskog. ' +
    'Ako je riječ o ustaljenom izrazu, koristi njegov najprirodniji oblik.',
};

/** The same ask for a card whose front is a whole sentence. */
const SENTENCE_LANGUAGE_INSTRUCTIONS: Record<TargetLanguage, (sentence: string, count: number) => string> = {
  es: (sentence, count) =>
    `Escribe ${count} frases nuevas y naturales en español que reutilicen la expresión clave de "${sentence}" en otras situaciones, con el mismo significado. ` +
    'No repitas la frase original. Usa la colocación más natural para un hablante nativo; no traduzcas literalmente del inglés.',
  bs: (sentence, count) =>
    `Napiši ${count} nove prirodne rečenice na bosanskom jeziku koje ponovo koriste ključni izraz iz rečenice "${sentence}" u drugim situacijama, s istim značenjem. ` +
    'Ne ponavljaj originalnu rečenicu. Koristi prirodne kolokacije i padeže; ne prevodi doslovno s engleskog. ' +
    'Poštuj red riječi i mjesto enklitika (je, si, sam, ste, mi, te, ga): "Iako si ti…", a ne "Iako ti si…".',
};

/** The ask for a short phrase card, shown as a line in a short exchange. */
const PHRASE_LANGUAGE_INSTRUCTIONS: Record<TargetLanguage, (phrase: string, count: number) => string> = {
  es: (phrase, count) =>
    `Escribe ${count} diálogos breves y naturales en español en los que "${phrase}" se use entero, con el mismo significado y la misma función. ` +
    'No uses sus palabras con otro sentido ni en otra función. Usa el registro de una conversación real; no traduzcas literalmente del inglés.',
  bs: (phrase, count) =>
    `Napiši ${count} kratka prirodna dijaloga na bosanskom jeziku u kojima se "${phrase}" koristi cijelo, s istim značenjem i u istoj ulozi. ` +
    'Ne koristi riječi izraza u drugom značenju ili ulozi (na primjer "da" kao veznik umjesto "da" kao odgovor). ' +
    'Poštuj red riječi i mjesto enklitika. Piši kao u stvarnom razgovoru; ne prevodi doslovno s engleskog.',
};

export function buildInstruction(input: ExamplePromptInput): string {
  const count = input.count ?? 2;
  const languageName = LANGUAGE_NAMES_EN[input.language];
  if (isShortPhrase(input.word)) return buildPhraseInstruction(input, count, languageName);
  if (isSentenceFront(input.word)) return buildSentenceInstruction(input, count, languageName);
  const localized = LANGUAGE_INSTRUCTIONS[input.language](input.word, count);
  // Stated as a constraint, not a hint: given `petar` / "to feel like", the
  // model wrote about crowded clubs and crashing servers, because those senses
  // are more common, and the card was teaching a meaning it does not show.
  const meaning = input.meaning
    ? ` The word means "${input.meaning}" in English. Use it only in that sense, even if it has other, more common meanings.`
    : '';

  return (
    `Generate ${count} example sentences using the word "${input.word}" in ${languageName}.` +
    meaning +
    ` ${localized}` +
    ' The sentences must sound like natural, contemporary usage to a native speaker, not merely be grammatically possible.' +
    ' Keep the sentences in order of difficulty: the first sentence must be simple, using everyday vocabulary and one clear main clause, ideally 5-10 words (longer if needed for the target phrase).' +
    ' The second sentence must be more complex: use 12-20 words, with a subordinate clause, contrast, cause-and-effect relationship, or hypothetical situation, and one or two useful C1-C2 words or collocations that fit naturally.' +
    ' If more than two sentences are requested, keep the additional sentences at the more complex level. If only one is requested, use the simple level.' +
    ' Make each sentence specific and useful for learning, with a clear difference in difficulty between the first and second.' +
    ' Do not make the sentence obscure, artificial, or difficult to understand from context.' +
    ` Use "${input.word}" itself in each sentence; a conjugated or inflected form is fine, but never swap it for a synonym or a different word with the same meaning.` +
    ' If the word is colloquial, slang or regional, write the sentences in the register and region where it is natural.' +
    ' If a sentence would sound unnatural, change the context around the word, not the word itself.' +
    outputFormat(input.language)
  );
}

/**
 * A sentence card already is an example of itself, so asking for sentences
 * that "use" it would only get it repeated back. What helps instead is the
 * card's key expression or construction shown again in new situations: "Gdje
 * je najbliža apoteka?" becomes "Pitao sam prolaznika gdje je najbliža apoteka
 * koja radi noću.". Short phrases go
 * to {@link buildPhraseInstruction} instead.
 */
function buildSentenceInstruction(input: ExamplePromptInput, count: number, languageName: string): string {
  // A constraint, as on word cards: the meaning was once only stated here, and
  // the model reused the card's words in whatever sense suited the new sentence.
  const meaning = input.meaning
    ? ` It means "${input.meaning}" in English. The reused expression must keep that meaning in every new sentence, not just the same words.`
    : '';
  return (
    `The flashcard is the ${languageName} sentence "${input.word}".` +
    meaning +
    ` Generate ${count} new example sentences in ${languageName} that reuse its key expression, idiom or grammatical construction in a different situation.` +
    ` ${SENTENCE_LANGUAGE_INSTRUCTIONS[input.language](input.word, count)}` +
    ' Keep the words that carry the meaning of the original (an inflected form is fine) and change the context around them.' +
    ' Follow normal word order for the language, even where it differs from the card.' +
    ' Never repeat the original sentence, and never just swap a single noun.' +
    ' The sentences must sound like natural, contemporary usage to a native speaker.' +
    ' The first sentence must be simple, using everyday vocabulary, ideally 5-10 words.' +
    ' The second sentence must be more complex: 12-20 words, with a subordinate clause, contrast, cause-and-effect relationship, or hypothetical situation.' +
    ' If more than two sentences are requested, keep the additional sentences at the more complex level.' +
    ' If the original is colloquial or regional, keep that register.' +
    outputFormat(input.language)
  );
}

/**
 * A short phrase card — "Da, želim.", "Nije on.", "U redu." — is a whole
 * utterance, and its meaning lives in the job it does: a reply, a reaction, a
 * question back. Asked to reuse its "key expression" in a long sentence, the
 * model kept the words and changed the job ("svi znamo da jesi", "we all know
 * that you did", for "Da, jesi." / "Yes, you did."). So each example is a
 * short exchange that ends in the phrase used whole, and the harder example
 * gets its difficulty from the situation around the phrase rather than from
 * forcing the phrase into a subordinate clause.
 */
function buildPhraseInstruction(input: ExamplePromptInput, count: number, languageName: string): string {
  const variants = phraseVariants(input.word);
  const alternatives =
    variants.length > 1
      ? ` The card lists alternative forms (${variants.map((variant) => `"${variant}"`).join(', ')}); each example may use any one of them.`
      : '';
  const meaning = input.meaning
    ? ` It means "${input.meaning}" in English. Use it only with that meaning, even if its words have other, more common uses.`
    : '';
  return (
    `The flashcard is the ${languageName} phrase "${input.word}", a complete utterance on its own.` +
    meaning +
    alternatives +
    ` Generate ${count} short exchanges in ${languageName} that show the phrase doing the same job it does on the card.` +
    ` ${PHRASE_LANGUAGE_INSTRUCTIONS[input.language](input.word, count)}` +
    ' Write each exchange on one line: what another person says, then " – ", then the reply.' +
    ' The phrase is the reply, or the opening line if it is a greeting, a call or a question that starts the conversation.' +
    ' Use the whole phrase, with its words in the same order and with the same meaning, at the start of its line.' +
    ' The reply may continue after the phrase, but never split the phrase up, change its person or pronoun, or reuse its words in a different role or sense.' +
    ' The exchanges must sound like natural, contemporary conversation to a native speaker.' +
    ' The first exchange must be simple, using everyday vocabulary, ideally 5-10 words in all.' +
    ' The second exchange must be richer: 12-20 words in all, with a more specific situation in the other person\'s line, or a reason, contrast or condition added after the phrase in the reply.' +
    ' If more than two exchanges are requested, keep the additional ones at the richer level.' +
    ' If the phrase is colloquial or regional, keep that register.' +
    outputFormat(input.language, 'exchange')
  );
}

/**
 * How the sentences come back.
 *
 * Bosnian carries an English translation of each sentence, shown beneath it in
 * study so a learner who cannot yet parse the sentence still gets the context
 * it is there to provide. Spanish stays a bare string array.
 */
function outputFormat(language: TargetLanguage, kind: 'sentence' | 'exchange' = 'sentence'): string {
  if (language === 'bs') {
    if (kind === 'exchange') {
      return (
        ' Format the answer as a JSON array of objects, each with a "sentence" field' +
        ' holding the whole Bosnian exchange on one line and a "translation" field holding a natural,' +
        ' faithful English translation of that exact exchange, with the same " – " between the two lines.' +
        ' Example: [{"sentence": "... – ...", "translation": "... – ..."}, {"sentence": "... – ...", "translation": "... – ..."}]'
      );
    }
    return (
      ' Format the answer as a JSON array of objects, each with a "sentence" field' +
      ' holding the Bosnian sentence and a "translation" field holding a natural,' +
      ' faithful English translation of that exact sentence.' +
      ' Example: [{"sentence": "...", "translation": "..."}, {"sentence": "...", "translation": "..."}]'
    );
  }
  if (kind === 'exchange') {
    return (
      ' Format the answer as a JSON array of strings, one exchange per string.' +
      ' Example: ["... – ...", "... – ..."]'
    );
  }
  return (
    ' Format the answer as a JSON array of strings.' +
    ' Example: ["sentence 1", "sentence 2"]'
  );
}

/**
 * The prompt for a card reveal.
 *
 * Kept as its own function rather than folded into {@link buildInstruction}
 * because the two names mean different things to a reader — one is "the words
 * we say to the model", the other is "the request we send" — and the
 * distinction is where a template would go back if a second provider ever needs
 * one.
 */
export function buildPrompt(input: ExamplePromptInput): string {
  return buildInstruction(input);
}

/**
 * Sequences that end generation, for a backend that needs telling.
 *
 * The hosted path with a response schema ignores these: the answer is complete
 * when the JSON array closes, and a stop sequence layered on top of a schema
 * can only truncate valid JSON into invalid JSON. They are still sent for
 * unstructured answers, where a chatty model otherwise runs on past the point
 * it has answered.
 */
export const STOP_SEQUENCES: string[] = ['\n\n'];
