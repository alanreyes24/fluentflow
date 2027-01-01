import { StudyChat } from '../../../src/ui/StudyChat';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  RATING_NAMES,
  RATINGS,
  deckScheduling,
  fuzzRandomForCard,
  isSentenceDeck,
  review,
  schedulingStateFor,
  wordDeckFor,
  type Card,
  type Deck,
  type RatingName,
} from '@fluentflow/core';
import { useI18n } from '../../../src/i18n';
import { normalizeCardFront, normalizedFrontFrom } from '../../../src/ai/card-fronts';
import { useApp } from '../../../src/state/app';
import { continueQueue, reconcileStudyQueue } from '../../../src/state/study-session';
import type { ExampleResult } from '../../../src/ai/service';
import { lookUpMeanings, lookupSources } from '../../../src/ai/desktop';
import {
  Button,
  Badge,
  Divider,
  Label,
  Loading,
  Meter,
  Row,
  Screen,
  Spacer,
  StatusDot,
  Surface,
} from '../../../src/ui/components';
import { CardForm } from '../../../src/ui/CardForm';
import { formatInterval } from '../../../src/ui/format';

import { useCardGestures } from '../../../src/ui/useCardGestures';
import { StudyQueueCounts } from '../../../src/ui/StudyQueueCounts';
import { Icon } from '../../../src/ui/Icon';
import {
  autoReadEnabled,
  deckAudioEnabled,
  examplesUseNaturalVoice,
  onSpeechFallback,
  prefetchSpeech,
  setSpeechMuted,
  speak,
  speakExample,
  speechMuted,
  stopSpeaking,
  useCanSpeak,
  useCanSpeakExample,
} from '../../../src/speech';
import { useLayout, useTheme } from '../../../src/ui/theme';

/**
 * The study session.
 *
 * The sequencing here is the whole product:
 *
 *  1. Each queue batch is loaded and held in state. Re-querying after each answer
 *     would re-surface a card the moment its learning step elapsed, and would
 *     drop the ordering the session started with.
 *  2. A card still on its learning steps comes back before the session ends —
 *     that is what makes Anki's 1m/10m steps mean anything — but at the back of
 *     the queue rather than immediately. Anki calls the window it will pull a
 *     learning card forward into the learn-ahead limit; twenty minutes is its
 *     default, and a session rarely outlasts one.
 *  3. Examples are generated for the cards *ahead* of the one on screen, not
 *     at the moment it is revealed. The queue is known from step 1, so there
 *     is no reason to start the model only once the user is watching it work.
 *  4. Revealing the answer therefore usually reads a finished result. When it
 *     does not, generation is still bounded by the AI budget and still never
 *     blocks the rating buttons — you can answer while examples are arriving.
 *  5. Rating writes to SQLite synchronously from the UI's point of view, then
 *     advances. Sync happens on its own schedule; a review is never waiting on
 *     the network.
 */
export default function StudyScreen() {
  const { deckId, ahead } = useLocalSearchParams<{ deckId: string; ahead?: string }>();
  const { t } = useI18n();
  const theme = useTheme();
  const { wide, compact, touch, tablet } = useLayout();
  // A tablet held upright is under the wide breakpoint but still has room to
  // set the card as a card rather than a full-height panel.
  const roomy = wide || tablet;
  const { repository, examples: exampleService, decks, refreshDecks, user, remoteChanges, settings } = useApp();
  const fsrsParameters = settings.fsrs?.parameters ?? undefined;

  const [deck, setDeck] = useState<Deck | null>(null);
  const [queue, setQueue] = useState<Card[]>([]);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [examples, setExamples] = useState<ExampleResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [regeneratingDefinition, setRegeneratingDefinition] = useState(false);
  const [reviewed, setReviewed] = useState(0);
  const [lapses, setLapses] = useState(0);
  const [undoState, setUndoState] = useState<UndoState | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const addingWords = useRef(new Set<string>());
  const ratingPending = useRef(false);
  const starPending = useRef(false);
  const [savingStar, setSavingStar] = useState(false);
  const exampleRequest = useRef(0);
  const [loading, setLoading] = useState(true);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const [completionAttempt, setCompletionAttempt] = useState(0);

  const card = queue[index] ?? null;
  const studyAhead = ahead === '1';

  const showToast = useCallback((message: string, durationMs = 2400) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), durationMs);
  }, []);

  // Read-aloud. On a reversed deck the target-language side is the answer, so
  // it is only spoken once revealed.
  const canSpeak = useCanSpeak(card?.language);
  const [autoRead] = useState(autoReadEnabled);
  const speakable = Boolean(card && canSpeak && (!deck?.reverseCards || revealed));
  const [muted, setMuted] = useState(speechMuted);
  const toggleMuted = useCallback(() => {
    setSpeechMuted(!muted);
    setMuted(!muted);
  }, [muted]);
  const readAloud = useCallback(() => {
    if (!card || !speakable) return;
    // Say why nothing is heard, rather than leaving the speaker looking broken.
    if (muted) showToast(t('soundMuted'));
    else speak(card.front, card.language);
  }, [card, speakable, muted, showToast, t]);
  useEffect(() => {
    if (muted || !autoRead || !speakable || !card || editing) return;
    speak(card.front, card.language);
    // Keyed on the card shown, not the card object: starring or editing a card
    // replaces the object, and that should not read it again. Unmuting waits
    // for the next card too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRead, speakable, card?.id, index]);
  useEffect(() => () => stopSpeaking(), []);
  // Natural clips take a second or two to generate, so the card on screen and
  // the next one are fetched as soon as they are known. Cached clips cost nothing.
  const nextCard = queue[index + 1];
  const currentFront = card?.front;
  const currentLanguage = card?.language;
  const nextFront = nextCard?.front;
  const nextLanguage = nextCard?.language;
  const studyDeckId = deck?.id;
  useEffect(() => {
    // A deck with audio switched off is not fetched ahead; the speaker button
    // still fetches the card on screen when pressed.
    if (!canSpeak || (studyDeckId && !deckAudioEnabled(studyDeckId))) return;
    if (currentFront && currentLanguage) prefetchSpeech(currentFront, currentLanguage);
    if (nextFront && nextLanguage) prefetchSpeech(nextFront, nextLanguage);
  }, [canSpeak, studyDeckId, currentFront, currentLanguage, nextFront, nextLanguage]);
  const remainingCounts = useMemo(() => countQueue(queue.slice(index)), [queue, index]);

  useEffect(() => {
    if (!repository || !deckId) return;
    let cancelled = false;

    (async () => {
      const loadedDeck = await repository.getDeck(deckId);
      // The queue always comes from the cards themselves, which sync keeps
      // equal to the server's. Nothing about a session is kept on the device:
      // a snapshot saved here would not know about reviews made on another
      // device and would replay cards already done today.
      const due = studyAhead
        ? await repository.upcomingCards(deckId)
        : await repository.dueCards(
            deckId,
            new Date(),
            200,
            loadedDeck ? loadedDeck.newCardsPerDay : 20,
            loadedDeck ? loadedDeck.maxReviewsPerDay : 50,
          );
      if (cancelled) return;
      setDeck(loadedDeck);
      setQueue(due);
      setIndex(0);
      setReviewed(0);
      setLapses(0);
      setRevealed(false);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [repository, deckId, studyAhead]);

  // Another device's reviews can land while this screen is open (the desktop
  // window left on a deck, a tab in the background). Drop the cards they
  // answered from what is left of the queue, and take the fresh rows for the
  // rest, so a rating here never starts from a stale copy.
  const sessionRef = useRef({ queue, index, revealed });
  useEffect(() => {
    sessionRef.current = { queue, index, revealed };
  }, [queue, index, revealed]);
  const seenRemoteChanges = useRef(remoteChanges);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => {
    if (seenRemoteChanges.current === remoteChanges) return;
    // Until the first queue is in, there is nothing to reconcile; the load
    // reads SQLite after this change anyway or the next effect run catches it.
    if (loading || !repository || !deck) return;
    seenRemoteChanges.current = remoteChanges;
    if (studyAhead) return;
    const cancelled = () => !mounted.current;
    void (async () => {
      // A rating can advance the queue during the reads; start again from the
      // new position rather than apply an answer computed for the old one.
      for (let attempt = 0; attempt < 3 && !cancelled(); attempt += 1) {
        const before = sessionRef.current;
        const next = await reconcileStudyQueue(repository, deck, before.queue, before.index, {
          keepCurrent: before.revealed,
        });
        if (cancelled()) return;
        const now = sessionRef.current;
        if (now.queue !== before.queue || now.index !== before.index) continue;
        if (!next) return;
        const currentId = before.queue[before.index]?.id;
        if (next[before.index]?.id !== currentId) {
          setRevealed(false);
          setExamples(null);
          setToolsOpen(false);
          setEditing(false);
        }
        setQueue(next);
        return;
      }
    })().catch((error) => {
      if (!cancelled()) setToast(error instanceof Error ? error.message : String(error));
    });
  }, [remoteChanges, loading, studyAhead, repository, deck]);

  // Keep the model working a few cards ahead of the user. The window is
  // re-primed on every advance rather than set up once, so it follows a queue
  // that grows: a card rated "again" is pushed back onto the end and is picked
  // up again when it comes round.
  useEffect(() => {
    if (!exampleService || deck?.showExamples === false || queue.length === 0) return;
    exampleService.prefetch(queue.slice(index));
  }, [exampleService, deck?.showExamples, queue, index]);

  // With an OmniVoice voice, example sentences get clips too. Make them the
  // moment the sentences exist (prefetched ones included), so an example's
  // speaker plays at once instead of waiting on the GPU.
  //
  // Only for the card on screen and the next one, though: sentences are
  // written several cards ahead, and asking OmniVoice for all of their clips
  // at once queued the card being studied behind them, so nothing played for
  // half a minute. A card further on gets its clips when it comes up (the
  // reveal announces its sentences again).
  const nearCardIds = useRef<string[]>([]);
  nearCardIds.current = [card?.id, nextCard?.id].filter((id): id is string => Boolean(id));
  useEffect(() => {
    if (!exampleService) return;
    return exampleService.onExamples((exampleCard, result) => {
      if (!examplesUseNaturalVoice(exampleCard.deckId)) return;
      if (!nearCardIds.current.includes(exampleCard.id)) return;
      for (const sentence of result.examples) prefetchSpeech(sentence, exampleCard.language);
    });
  }, [exampleService]);

  useEffect(() => () => { exampleRequest.current += 1; }, [card?.id, index]);

  // A restored study session can already be revealed. Loading examples from
  // an effect covers that path as well as the ordinary reveal click; keeping
  // the request here also prevents the restored card from appearing without
  // its cached or generated sentence context.
  useEffect(() => {
    if (loading || !revealed || !card || deck?.showExamples === false || !exampleService) return;

    setGenerating(true);
    setExamples(null);
    const request = ++exampleRequest.current;
    exampleService
      .forCard(card)
      .then((result) => { if (request === exampleRequest.current) setExamples(result); })
      .catch(() => {
        if (request === exampleRequest.current) setExamples({ examples: [], source: 'fallback', durationMs: 0 });
      })
      .finally(() => { if (request === exampleRequest.current) setGenerating(false); });
  }, [loading, revealed, card, deck?.showExamples, exampleService]);

  const reveal = useCallback(() => {
    if (revealed || !card) return;
    setRevealed(true);
  }, [revealed, card]);

  /**
   * What each button would schedule, from the card's current state.
   *
   * Computed with the same `review` the rating runs, through the same
   * `schedulingStateFor`, so the number on the button cannot drift from the
   * scheduler behind it. Anki users expect this, and it is the difference
   * between grading honestly and guessing which button is safe.
   */
  const intervals = useMemo(() => {
    if (!card) return null;
    const state = schedulingStateFor(card);
    const now = Date.now();
    // The deck's scheduler, exactly as `rateCard` resolves it.
    const scheduling = deckScheduling(deck);
    return Object.fromEntries(
      RATING_NAMES.map((rating) => {
        // The gap to the answer's own `nextReview`, not its `interval`: a card
        // on a learning step has a day-level interval of zero, so reading
        // `interval` would report every sub-day grade as the same wait.
        // The midpoint of the fuzz rather than a draw from it. The scheduler
        // spreads intervals so a day's reviews do not all come back together,
        // but a preview that changed on every render — or disagreed with the
        // button beside it — would read as a bug.
        const answer = review(state, rating, {
          random: fuzzRandomForCard(card.id, state.repetitions),
          algorithm: scheduling.algorithm,
          desiredRetention: scheduling.desiredRetention,
          ...(fsrsParameters ? { parameters: fsrsParameters } : {}),
        });
        const ahead = Math.max(0, Date.parse(answer.nextReview) - now);
        return [rating, {
          // Day-level answers display Anki's scheduled interval, not the
          // remaining wall-clock time until the 4am collection-day boundary.
          days: answer.phase === 'review' ? answer.interval : ahead / 86_400_000,
          minutes: Math.round(ahead / 60_000),
        }];
      }),
    ) as Record<RatingName, { days: number; minutes: number }>;
  }, [card, deck, fsrsParameters]);

  const rate = useCallback(
    (rating: RatingName) => {
      if (!repository || !card || !revealed || ratingPending.current || starPending.current) return;
      ratingPending.current = true;

      void (async () => {
        const before = { queue, index, reviewed, lapses };
        const answered = await repository.rateCard(card, rating);
        exampleRequest.current += 1;
        setUndoState({ ...before, kind: 'review' });
        setReviewed((count) => count + 1);
        if (rating === 'again') setLapses((count) => count + 1);
        setRevealed(false);
        setExamples(null);
        setToolsOpen(false);
        setEditing(false);
        setEditError(null);
        // A card whose next step lands inside the learn-ahead window stays in
        // the session, and any card whose step is up by now is shown next.
        setQueue((current) => [
          ...current.slice(0, index + 1),
          ...continueQueue(current.slice(index + 1), answered),
        ]);
        setIndex((current) => current + 1);
        // Deck totals are background work: the next card is already ready for
        // input, so do not keep its rating locked while every deck is queried.
        void refreshDecks().catch((error) => {
          setToast(error instanceof Error ? error.message : String(error));
        });
      })().catch((error) => {
        setToast(error instanceof Error ? error.message : String(error));
      }).finally(() => { ratingPending.current = false; });
    },
    [repository, card, revealed, refreshDecks, queue, index, reviewed, lapses],
  );

  const undo = useCallback(async () => {
    if (!repository || !user || !undoState) return;
    let restored: Card | null;
    try {
      if (undoState.kind === 'review') {
        restored = await repository.undoLastReview(user.id);
      } else {
        // Re-read the card so an edit or star made since is not thrown away.
        const current = await repository.getCard(undoState.cardId);
        restored = !current
          ? null
          : undoState.kind === 'suspend'
            ? await repository.unsuspendCard(current)
            : await repository.unburyCard(current);
      }
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!restored) {
      // Never fail silently: a button that does nothing reads as broken.
      setUndoState(null);
      setToast(t('undoUnavailable'));
      return;
    }
    const card = restored;
    // Back to the earlier order, but with each card as it is now: the queue may
    // have picked up edits, stars or examples since.
    setQueue((current) => {
      const latest = new Map(current.map((item) => [item.id, item]));
      latest.set(card.id, card);
      return undoState.queue.map((item) => latest.get(item.id) ?? item);
    });
    setIndex(undoState.index);
    setReviewed(undoState.reviewed);
    setLapses(undoState.lapses);
    setUndoState(null);
    setRevealed(false);
    setExamples(null);
    setToolsOpen(false);
    setEditing(false);
    setEditError(null);
    await refreshDecks();
  }, [repository, user, undoState, refreshDecks, t]);

  const removeFromSession = useCallback(
    async (action: 'bury' | 'suspend') => {
      if (!repository || !card) return;
      if (action === 'bury') await repository.buryCard(card);
      else await repository.suspendCard(card);
      setUndoState({ queue, index, reviewed, lapses, kind: action, cardId: card.id });
      // Only from here on: dropping a copy answered earlier in the session would
      // shift the queue under `index` and skip the next card.
      setQueue((current) => current.filter((item, position) => position < index || item.id !== card.id));
      setRevealed(false);
      setExamples(null);
      setToolsOpen(false);
      setEditing(false);
      setEditError(null);
      await refreshDecks();
    },
    [repository, card, refreshDecks, queue, index, reviewed, lapses],
  );

  /**
   * Save edits to the card on screen without disturbing its place in the
   * session: only the content fields change, so the scheduling state — and any
   * copy of this card already re-queued behind a lapse — keeps its due date.
   */
  const saveCardEdit = useCallback(
    async (front: string, back: string, grammarNotes: string[], relatedWords: string[], tags: string[]) => {
      if (!repository || !card) return false;
      const normalizedFront = await normalizeCardFront(front, card.language, back);
      const duplicate = await repository.findCardByFront(card.deckId, normalizedFront);
      if (duplicate && duplicate.id !== card.id) {
        setEditError(t('duplicateCardHint'));
        return false;
      }
      // Sentences written for the old word or meaning are wrong for the new
      // one. Drop them from the card so they cannot come back on the next
      // reveal, and regenerate past the cache, so an entry for the new word
      // written by another deck cannot stand in for a fresh answer.
      const wordingChanged = normalizedFront !== card.front || back !== card.back;
      const updated = await repository.updateCard(card, {
        front: normalizedFront,
        back,
        grammarNotes,
        relatedWords,
        tags,
        ...(wordingChanged ? { examples: [], exampleTranslations: [] } : {}),
      });
      if (wordingChanged && exampleService && deck?.showExamples !== false) {
        // Registered as the in-flight request for this word, so the reveal
        // effect re-running for the edited card joins it instead of reading
        // the cache. Failures surface through that effect.
        exampleService.forCard(updated, true).catch(() => undefined);
      }
      setQueue((current) =>
        current.map((item) =>
          item.id === updated.id
            ? {
                ...item,
                front: updated.front,
                back: updated.back,
                grammarNotes: updated.grammarNotes,
                relatedWords: updated.relatedWords,
                tags: updated.tags,
                examples: updated.examples,
                exampleTranslations: updated.exampleTranslations,
              }
            : item,
        ),
      );
      // The examples on screen were written for the old wording.
      setExamples(null);
      setGenerating(false);
      setEditError(null);
      setEditing(false);
      setToolsOpen(false);
      await refreshDecks();
      return true;
    },
    [repository, card, exampleService, deck?.showExamples, refreshDecks, t],
  );

  // When the natural voice cannot read a card (Gemini's daily limit is used
  // up, or the OmniVoice machine is off), the device's own voice reads it,
  // which sounds noticeably worse. Say so once a session, naming the voice
  // that failed, so the drop in quality is not a mystery.
  const toldAboutFallback = useRef(false);
  useEffect(
    () =>
      onSpeechFallback((reason) => {
        if (toldAboutFallback.current) return;
        toldAboutFallback.current = true;
        showToast(
          t(
            reason === 'daily-limit'
              ? 'readAloudFallbackDaily'
              : reason === 'omnivoice'
                ? 'readAloudFallbackOmniVoice'
                : reason === 'slow'
                  ? 'readAloudFallbackSlow'
                  : 'readAloudFallback',
          ),
          5000,
        );
      }),
    [showToast, t],
  );

  const toggleStar = useCallback(async () => {
    if (!repository || !card || starPending.current || ratingPending.current) return;
    starPending.current = true;
    setSavingStar(true);
    try {
      const updated = await repository.updateCard(card, { starred: !card.starred });
      const patch = (items: Card[]) => items.map((item) =>
        item.id === updated.id ? { ...item, starred: updated.starred } : item,
      );
      setQueue(patch);
      setUndoState((current) => current ? { ...current, queue: patch(current.queue) } : null);
    } catch {
      showToast(t('starFailed'));
    } finally {
      starPending.current = false;
      setSavingStar(false);
    }
  }, [repository, card, showToast, t]);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  useEffect(() => {
    if (loading || card || !repository || !deckId) return;
    let cancelled = false;
    setCompletionError(null);
    void (async () => {
      // The initial queue is a snapshot. Learning timers can expire while we
      // study, and large decks can have more than one batch of due cards.
      // Ask the same queue Home uses before declaring the session finished.
      const next = studyAhead ? [] : await repository.dueCards(
        deckId,
        new Date(),
        200,
        deck ? deck.newCardsPerDay : 20,
        deck ? deck.maxReviewsPerDay : 50,
      );
      if (cancelled) return;
      if (next.length) setQueue((current) => [...current, ...next]);
      else router.replace('/(app)/decks');
    })().catch((error) => {
      if (!cancelled) setCompletionError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [loading, card, repository, deckId, deck, studyAhead, completionAttempt]);

  const regenerate = useCallback(() => {
    if (!card || !exampleService || generating) return;
    const previous = examples;
    setGenerating(true);
    // Clear the old result so the learner gets an unambiguous loading state.
    // Previously the old sentences stayed visible throughout the request,
    // making a successful regeneration look like a no-op.
    setExamples(null);
    const request = ++exampleRequest.current;
    exampleService
      .forCard(card, true)
      .then((result) => { if (request === exampleRequest.current) setExamples(result); })
      .catch(() => {
        if (request !== exampleRequest.current) return;
        setExamples(previous);
        showToast(t('regenerateFailed'));
      })
      .finally(() => { if (request === exampleRequest.current) setGenerating(false); });
  }, [card, exampleService, examples, generating, showToast, t]);

  const regenerateDefinition = useCallback(async () => {
    if (!repository || !card || regeneratingDefinition) return;
    setRegeneratingDefinition(true);
    try {
      // A learner who thinks the stored definition is wrong wants a fresh
      // model answer.
      const lookup = await lookUpMeanings([card.front], card.language);
      const resolved = lookup.meanings[0];
      if (!resolved || resolved.source !== 'model' || !resolved.meaning.trim()) {
        throw new Error('The model returned no definition.');
      }
      const meaning = resolved.meaning.trim();

      // The learner can rate the card while this request is running. Reload it
      // before writing so a definition update cannot restore an old schedule.
      const latest = await repository.getCard(card.id);
      if (!latest) throw new Error('The card is no longer available.');
      // Sentences written for the old definition can show a different sense
      // of the word. Drop them; the reveal effect sees the changed card and
      // writes new ones, and the cache is keyed by definition, so it cannot
      // hand the old ones back.
      const updated = await repository.updateCard(latest, {
        back: meaning,
        ...(meaning !== latest.back ? { examples: [], exampleTranslations: [] } : {}),
      });
      setQueue((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      await refreshDecks();
    } catch {
      showToast(t('regenerateDefinitionFailed'));
    } finally {
      setRegeneratingDefinition(false);
    }
  }, [card, regeneratingDefinition, refreshDecks, repository, showToast, t]);

  const captureWord = useCallback(
    (word: string, sentence: string) => {
      if (!card || !deck || !repository || !user) return;
      // A word picked out of a sentence deck is vocabulary: it goes to the
      // word deck for the language, not in among the sentences.
      const target = wordDeckFor(deck, decks, isSentenceDeck(queue.map((item) => item.front)));
      const key = `${target.id}:${word.trim().toLocaleLowerCase()}`;
      if (addingWords.current.has(key)) return;
      addingWords.current.add(key);

      void (async () => {
        try {
          // The definition always comes from the AI model. The free
          // dictionary only turns a conjugated word into its infinitive.
          const sources = await lookupSources();
          if (!sources.cloud?.available) {
            showToast(t('wordMeaningUnavailable'));
            return;
          }
          const modelLookup = await lookUpMeanings([word], card.language);
          const resolved = modelLookup.meanings[0];
          const meaning = resolved?.meaning?.trim() ?? '';
          if (!meaning) {
            showToast(t('wordMeaningUnavailable'));
            return;
          }
          // The model's spelling fix first, then the dictionary's infinitive.
          const spelled = normalizedFrontFrom(resolved, word, meaning);
          const normalizedWord = await normalizeCardFront(spelled, card.language, meaning);

          const existing = await repository.findCardByFront(target.id, normalizedWord);
          if (existing) {
            showToast(t('wordAlreadyInDeck', { deck: target.name }));
            return;
          }
          await repository.addCard(user.id, target, normalizedWord, meaning, [sentence]);
          showToast(t('wordAdded', { deck: target.name }));
          await refreshDecks();
        } catch (cause) {
          showToast(cause instanceof Error ? cause.message : String(cause));
        } finally {
          addingWords.current.delete(key);
        }
      })();
    },
    [card, deck, decks, queue, repository, user, showToast, t, refreshDecks],
  );

  const gestures = useCardGestures({
    onRate: rate,
    onReveal: reveal,
    onReplay: speakable ? readAloud : undefined,
    enabled: revealed && !editing && !toolsOpen && !chatOpen,
    active: !loading && !!card && !editing && !toolsOpen && !chatOpen,
  });

  if (loading) {
    return (
      <Screen>
        <Loading fullScreen label={t('loading')} />
      </Screen>
    );
  }

  if (!card) {
    return (
      <Screen>
        {completionError ? <>
          <Label>{completionError}</Label>
          <Button label={t('retry')} onPress={() => setCompletionAttempt((attempt) => attempt + 1)} />
        </> : <Loading fullScreen label={t('loading')} />}
      </Screen>
    );
  }

  return (
    <Screen style={styles.studyScreen}>
      <View style={styles.studyBody}>
      <View style={styles.studyMain}>
      <View style={[styles.stage, roomy ? styles.stageWide : null, tablet ? styles.stageTablet : null]}>
        <View style={[styles.studyHeader, compact ? styles.studyHeaderCompact : null]}>
          <View style={styles.topBar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('goBack')}
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/(app)/decks'))}
              hitSlop={6}
              style={({ pressed }) => [
                styles.backButton,
                touch ? styles.touchTarget : null,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Icon name="chevronLeft" size={20} color={theme.colors.textMuted} />
              <Label variant="label" tone="muted" numberOfLines={1} style={styles.backLabel}>
                {deck?.name ?? ''}
              </Label>
            </Pressable>
            <View style={styles.topActions}>
              {!editing ? (
                <Button
                  label={t('edit')}
                  icon="pencil"
                  variant="ghost"
                  size="small"
                  iconOnly={compact}
                  onPress={() => {
                    setToolsOpen(false);
                    setEditError(null);
                    setEditing(true);
                  }}
                />
              ) : null}
              <Button
                label={chatOpen ? t('chatHide') : t('chatOpen')}
                icon="sparkles"
                variant={chatOpen ? 'secondary' : 'ghost'}
                size="small"
                iconOnly={compact}
                onPress={() => setChatOpen((open) => !open)}
              />
              {!editing ? (
                <Button
                  label={t('suspend')}
                  icon="pauseCircle"
                  variant="ghost"
                  size="small"
                  iconOnly={compact}
                  onPress={() => void removeFromSession('suspend')}
                />
              ) : null}
              {speakable && !editing ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('readAloud')}
                  onPress={readAloud}
                  hitSlop={4}
                  style={[styles.iconButton, touch ? styles.iconButtonTouch : null, { borderRadius: theme.radius.sm }]}
                >
                  <Icon name="volume" size={20} color={theme.colors.textMuted} />
                </Pressable>
              ) : null}
              {!editing ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t(card.starred ? 'unstarCard' : 'starCard')}
                  accessibilityState={{ selected: Boolean(card.starred), disabled: savingStar }}
                  disabled={savingStar}
                  onPress={() => void toggleStar()}
                  hitSlop={4}
                  style={[styles.iconButton, touch ? styles.iconButtonTouch : null, { borderRadius: theme.radius.sm }]}
                >
                  <Icon
                    name="star"
                    size={20}
                    filled={Boolean(card.starred)}
                    color={card.starred ? theme.colors.hard : theme.colors.textMuted}
                  />
                </Pressable>
              ) : null}
              {revealed && !editing ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('studyOptions')}
                  accessibilityState={{ expanded: toolsOpen }}
                  onPress={() => setToolsOpen((open) => !open)}
                  hitSlop={4}
                  style={[
                    styles.iconButton,
                    touch ? styles.iconButtonTouch : null,
                    { borderRadius: theme.radius.sm, backgroundColor: toolsOpen ? theme.colors.accentSoft : 'transparent' },
                  ]}
                >
                  <Icon name="moreHorizontal" size={20} color={toolsOpen ? theme.colors.accent : theme.colors.textMuted} />
                </Pressable>
              ) : null}
            </View>
          </View>

          {/* Where you are in the session, as a bar and as a count, with what
              is left of today's queue keyed by colour beside it. */}
          <View style={styles.progressBlock}>
            <Meter
              value={queue.length > 0 ? index / queue.length : 0}
              height={4}
              accessibilityLabel={`${index + 1} / ${queue.length}`}
            />
            <View style={styles.progressRow}>
              <StudyQueueCounts
                inline
                counts={remainingCounts}
                labels={{
                  new: t('queueNew'),
                  learning: t('queueLearn'),
                  review: t('queueReview'),
                }}
              />
              <View style={styles.progressEnd}>
                {canSpeak ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t(muted ? 'unmute' : 'mute')}
                    onPress={toggleMuted}
                    hitSlop={12}
                    style={({ pressed }) => [styles.muteButton, { opacity: pressed ? 0.6 : 1 }]}
                  >
                    <Icon
                      name={muted ? 'volumeOff' : 'volume'}
                      size={compact ? 18 : 14}
                      color={muted ? theme.colors.accent : theme.colors.textMuted}
                    />
                    {/* A phone has no room for the word beside the counts. */}
                    {!compact ? (
                      <Label variant="caption" tone={muted ? 'accent' : 'muted'}>
                        {t(muted ? 'unmute' : 'mute')}
                      </Label>
                    ) : null}
                  </Pressable>
                ) : null}
                <Label variant="caption" tone="faint" style={styles.counter}>
                  {index + 1} / {queue.length}
                </Label>
              </View>
            </View>
          </View>
        </View>

        {editing ? (
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.editScroll}
            keyboardShouldPersistTaps="handled"
          >
            <CardForm
              initialFront={card.front}
              initialBack={card.back}
              initialGrammarNotes={card.grammarNotes ?? []}
              initialRelatedWords={card.relatedWords ?? []}
              initialTags={card.tags ?? []}
              error={editError ?? undefined}
              onCancel={() => {
                setEditing(false);
                setEditError(null);
              }}
              onCreate={saveCardEdit}
            />
          </ScrollView>
        ) : (
          <>
          <Animated.View
            style={[
              styles.cardWrap,
              // Capped only in a landscape-shaped window. A tablet held upright
              // lets the card fill the height, as a phone does, so the rating
              // buttons sit at the bottom under the thumbs instead of floating
              // above a band of empty screen.
              wide ? styles.cardWrapWide : null,
              wide && tablet ? styles.cardWrapTablet : null,
            ]}
            {...gestures.handlers}
          >
            {/* Before the answer, the whole card is the reveal button. After it,
                the card holds its own controls (Regenerate), so it must not be a
                button — a button nested in a button is invalid and a11y-hostile. */}
            <CardShell
              revealed={revealed}
              onReveal={reveal}
              label={revealed ? (deck?.reverseCards ? card.front : card.back) : t('showAnswer')}
            >
              <Surface
                raised
                elevation="lg"
                style={[styles.card, { borderRadius: theme.radius.lg }]}
              >
                {/* The card's height is set by the screen, not its content: a
                    long definition plus two long examples and notes does not
                    fit a phone held upright. Centred while it fits, scrolled
                    inside the card when it does not, instead of spilling over
                    the word above and the rating buttons below. */}
                <ScrollView
                  style={styles.cardScroll}
                  contentContainerStyle={[styles.cardContent, compact ? styles.cardContentCompact : null]}
                  showsVerticalScrollIndicator={false}
                >
                  <View style={styles.cardMeta}>
                    <StatusDot status={card.status} />
                    <Label variant="caption" tone="faint">
                      {t(statusKey(card.status))}
                    </Label>
                    {card.leech ? <Badge tone="plain">{t('leech')}</Badge> : null}
                  </View>
                  {deck?.reverseCards ? (
                    <DefinitionBlock
                      value={card.back}
                      large={tablet}
                      showAction={revealed}
                      generating={regeneratingDefinition}
                      onRegenerate={regenerateDefinition}
                    />
                  ) : (
                    <>
                      <Label
                        variant="cardFront"
                        align="center"
                        selectable
                        style={tablet ? styles.cardFrontTablet : null}
                      >
                        {card.front}
                      </Label>
                    </>
                  )}

                  {revealed ? (
                    <>
                      <Divider style={[styles.divider, compact ? styles.dividerCompact : null]} />
                      {deck?.reverseCards ? (
                        <Label
                          variant="cardBack"
                          align="center"
                          tone="muted"
                          selectable
                          style={tablet ? styles.cardBackTablet : null}
                        >
                          {card.front}
                        </Label>
                      ) : (
                        <DefinitionBlock
                          value={card.back}
                          large={tablet}
                          showAction
                          generating={regeneratingDefinition}
                          onRegenerate={regenerateDefinition}
                        />
                      )}

                      <Spacer size={theme.spacing.lg} />
                      {deck?.showExamples !== false ? (
                        <ExampleBlock
                          muted={muted}
                          onMutedPress={() => showToast(t('soundMuted'))}
                          result={examples}
                          generating={generating}
                          onRegenerate={regenerate}
                          onWordPress={captureWord}
                          language={card.language}
                          deckId={card.deckId}
                        />
                      ) : null}
                      {deck?.showGrammarNotes !== false && card.grammarNotes?.length ? (
                        <ContextList title={t('grammarNotes')} items={card.grammarNotes} />
                      ) : null}
                      {deck?.showRelatedWords !== false && card.relatedWords?.length ? (
                        <ContextList title={t('relatedWords')} items={card.relatedWords} />
                      ) : null}
                    </>
                  ) : null}
                </ScrollView>
              </Surface>
            </CardShell>
          </Animated.View>

          <View style={[styles.controls, compact ? styles.controlsCompact : null]}>
            {revealed ? (
              <>
                <Row gap={theme.spacing.xs} align="flex-start">
                  <Row gap={theme.spacing.sm} style={styles.ratingRow}>
                    {RATING_NAMES.map((rating) => (
                      <RatingButton
                        key={rating}
                        rating={rating}
                        tone={theme.colors[rating]}
                        interval={intervals?.[rating]}
                        compact={compact}
                        touch={touch}
                        large={tablet}
                        onPress={rate}
                      />
                    ))}
                  </Row>
                </Row>
                {toolsOpen ? (
                  <Row gap={theme.spacing.sm} style={styles.tools}>
                    <Button
                      label={t('bury')}
                      variant="secondary"
                      size="small"
                      onPress={() => void removeFromSession('bury')}
                      style={styles.flex}
                    />
                  </Row>
                ) : null}
              </>
            ) : (
              <Button
                label={t('showAnswer')}
                onPress={reveal}
                style={[styles.showAnswer, tablet ? styles.showAnswerTablet : null]}
              />
            )}
            {undoState ? (
              <>
                <Spacer size={theme.spacing.xs} />
                <Button label={t('undo')} variant="ghost" onPress={() => void undo()} />
              </>
            ) : null}
            <Toast message={toast} />
          </View>
          </>
        )}
      </View>
      </View>
      <StudyChat
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        card={{ ...card, examples: examples?.examples ?? card.examples }}
      />
      </View>
    </Screen>
  );
}

/**
 * The card container: a reveal button while the answer is hidden, a plain view
 * once it is showing (so the Regenerate control inside it is not a nested
 * button). The parent deliberately has no pointer gesture, so holding or
 * dragging the card cannot advance the session.
 */
function CardShell({
  revealed,
  onReveal,
  label,
  children,
}: {
  revealed: boolean;
  onReveal: () => void;
  label: string;
  children: ReactNode;
}) {
  if (revealed) {
    return <View style={styles.flex}>{children}</View>;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onReveal}
      style={styles.flex}
    >
      {children}
    </Pressable>
  );
}

function Toast({ message }: { message: string | null }) {
  const theme = useTheme();
  if (!message) return null;
  return (
    // A live region, so "Card buried" and the like are read out as they
    // appear; the toast never takes focus.
    <View pointerEvents="none" style={styles.toast} accessibilityLiveRegion="polite">
      <View style={[styles.toastBubble, { backgroundColor: theme.colors.text }]}>
        <Label variant="caption" tone="inverse" align="center">
          {message}
        </Label>
      </View>
    </View>
  );
}

/**
 * One answer: the rating, and what it will do to the card, in one target.
 *
 * The interval sits inside the button rather than under it, so the whole
 * choice — "Good, see it again in 10 minutes" — is one thing to read and one
 * thing to press. With a keyboard the shortcut digit is shown as a key cap.
 */
function RatingButton({
  rating,
  tone,
  interval,
  compact,
  touch,
  large,
  onPress,
}: {
  rating: RatingName;
  tone: string;
  interval?: { days: number; minutes: number };
  /** Phone width: no keyboard, so no shortcut digit to show. */
  compact?: boolean;
  /** Tapped rather than clicked: a tablet usually has no keyboard either. */
  touch?: boolean;
  /** Tablet room: a taller target, comfortably under a thumb. */
  large?: boolean;
  onPress: (rating: RatingName) => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const [hovered, setHovered] = useState(false);
  const label = t(`${rating}Label` as 'againLabel');
  const showKey = Platform.OS === 'web' && !compact && !touch;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      // The name stays the bare rating; what it will do to the card is the
      // hint, in the user's language rather than a hard-coded English one.
      accessibilityHint={interval === undefined ? undefined : formatInterval(interval.days, interval.minutes, t)}
      onPress={() => onPress(rating)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={({ pressed }) => [
        styles.rating,
        compact ? styles.ratingCompact : null,
        large ? styles.ratingLarge : null,
        {
          // On white the wash has to stay faint: the label is set in the same
          // colour, and amber on a stronger amber tint falls under 4.5:1. The
          // border carries the hover change there instead.
          backgroundColor: withAlpha(
            tone,
            theme.name === 'light' ? (hovered || pressed ? '14' : '0d') : hovered || pressed ? '33' : '1f',
          ),
          borderColor: withAlpha(tone, hovered ? '80' : '40'),
          borderRadius: theme.radius.md,
          transform: [{ translateY: pressed ? 1 : 0 }],
        },
        Platform.OS === 'web'
          ? ({ transitionProperty: 'background-color, border-color, transform', transitionDuration: '120ms' } as object)
          : null,
      ]}
    >
      {showKey ? (
        <View style={[styles.keyCap, { borderColor: withAlpha(tone, '66') }]}>
          <Label variant="caption" style={[styles.keyCapText, { color: tone }]}>
            {RATINGS[rating]}
          </Label>
        </View>
      ) : null}
      <Label variant="label" align="center" style={{ color: tone }}>
        {label}
      </Label>
      {interval === undefined ? null : (
        <Label variant="caption" tone="muted" align="center">
          {formatInterval(interval.days, interval.minutes, t)}
        </Label>
      )}
    </Pressable>
  );
}

/** Append an alpha byte to a `#rrggbb`; leave anything else alone. */
function withAlpha(color: string, alpha: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alpha}` : color;
}

function ContextList({ title, items }: { title: string; items: string[] }) {
  const theme = useTheme();
  return (
    <View style={styles.contextBlock}>
      <Label variant="caption" tone="faint" style={styles.contextLabel}>
        {title}
      </Label>
      {items.map((item) => (
        <Label key={item} variant="body" tone="muted">
          · {item}
        </Label>
      ))}
      <View style={{ height: theme.spacing.xs }} />
    </View>
  );
}

function DefinitionBlock({
  value,
  large,
  showAction,
  generating,
  onRegenerate,
}: {
  value: string;
  /** Tablet room: the definition set a size up, like the word above it. */
  large?: boolean;
  showAction: boolean;
  generating: boolean;
  onRegenerate: () => void;
}) {
  const { t } = useI18n();

  return (
    <View style={styles.definitionBlock}>
      <Label variant="cardBack" align="center" tone="muted" selectable style={large ? styles.cardBackTablet : null}>
        {value}
      </Label>
      {showAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('regenerateDefinition')}
          accessibilityState={{ disabled: generating, busy: generating }}
          disabled={generating}
          onPress={onRegenerate}
          hitSlop={12}
        >
          <Label variant="caption" tone="accent">
            {generating ? t('generatingDefinition') : t('regenerate')}
          </Label>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * The generated examples.
 *
 * Fallback sentences are labelled rather than passed off as generated output —
 * they are carrier phrases that quote the word instead of inflecting it, and a
 * learner needs to know the difference.
 */
function ExampleBlock({
  result,
  generating,
  onRegenerate,
  onWordPress,
  language,
  deckId,
  muted,
  onMutedPress,
}: {
  result: ExampleResult | null;
  generating: boolean;
  onRegenerate: () => void;
  onWordPress: (word: string, sentence: string) => void;
  language: Card['language'];
  deckId: string;
  muted: boolean;
  /** A sentence's speaker was pressed while muted. */
  onMutedPress: () => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const { compact } = useLayout();
  // Examples are read by the device's voice (the macOS one in the desktop
  // app), not Gemini: every sentence is new text, and a clip apiece would be
  // a billed request for one listen. With an OmniVoice voice, made on the
  // user's own GPU, they are read in that voice like their card, unless the
  // deck's audio is switched off.
  const canSpeak = useCanSpeakExample(language, deckId);
  const onSpeak = useCallback(
    (sentence: string) => {
      if (muted) onMutedPress();
      else speakExample(sentence, language, deckId);
    },
    [muted, onMutedPress, language, deckId],
  );

  if (generating && !result) {
    return <Loading label={t('generatingExamples')} />;
  }

  if (!result) return null;

  const isFallback = result.source === 'fallback';
  // An empty result still gets the header, so Regenerate stays reachable.
  // Hiding the whole block left no way to retry a word that came back empty.
  const empty = result.examples.length === 0;

  return (
    <View style={[styles.examples, compact ? styles.examplesCompact : null]}>
      <Row gap={theme.spacing.sm}>
        <Label variant="caption" tone="faint" style={styles.examplesLabel}>
          {isFallback && !empty ? t('examplesOffline') : t('examples')}
        </Label>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('regenerateExamples')}
          onPress={onRegenerate}
          hitSlop={12}
        >
          <Label variant="caption" tone="accent">
            {t('regenerate')}
          </Label>
        </Pressable>
      </Row>

      {result.examples.map((example, index) => (
        <SentenceWords
          key={example}
          sentence={example}
          translation={result.translations?.[index]}
          onWordPress={onWordPress}
          onSpeak={canSpeak ? onSpeak : undefined}
        />
      ))}

      {empty ? (
        <Label variant="caption" tone="faint">
          {t('examplesUnavailable')}
        </Label>
      ) : isFallback ? (
        <>
          <Label variant="caption" tone="faint">
            {t('examplesOfflineHint')}
          </Label>
          {/* The reason, when there is one worth reading. "Your prepayment
              credits are depleted" and "that API key was refused" are things
              the learner can act on, and without this the app knows why the
              sentences are generic and declines to say — which is the exact
              complaint this whole section exists to answer. */}
          {result.error ? (
            <Label variant="caption" tone="faint">
              {result.error}
            </Label>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function SentenceWords({
  sentence,
  translation,
  onWordPress,
  onSpeak,
}: {
  sentence: string;
  /** English rendering shown beneath the sentence, for Bosnian cards. */
  translation?: string;
  onWordPress: (word: string, sentence: string) => void;
  /** Reads the sentence aloud; absent when there is no voice to read it. */
  onSpeak?: (sentence: string) => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const { compact, touch } = useLayout();
  const tokens = sentence.match(/[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*|[^\p{L}\p{M}\p{N}]+/gu) ?? [sentence];
  const items = tokens.reduce<SentenceItem[]>((result, token) => {
    const isWord = /[\p{L}\p{M}\p{N}]/u.test(token);
    if (isWord) {
      result.push({ word: token, punctuation: '' });
    } else if (/[^\s]/u.test(token) && result.length > 0) {
      // Keep punctuation with the word before it so a sentence-final mark
      // cannot wrap onto a line by itself. Whitespace-only tokens remain
      // separate so normal word wrapping still works.
      const previous = result[result.length - 1];
      if (previous?.word) previous.punctuation = `${previous.punctuation ?? ''}${token}`;
      else result.push({ text: token });
    } else {
      result.push({ text: token });
    }
    return result;
  }, []);
  return (
    <View style={styles.sentenceWrap}>
      {/* Keep the sentence available as one selectable text node for screen
          readers and copy/search tooling; the visible layer adds word actions. */}
      <Label variant="body" selectable style={styles.sentenceFullText}>
        {sentence}
      </Label>
      <View style={styles.sentence}>
        {items.map((item, index) => {
          if (item.word) {
            const word = item.word;
            return (
              <Pressable
                key={`${word}-${index}`}
                accessibilityRole="button"
                accessibilityLabel={word}
                onPress={() => onWordPress(word, sentence)}
                style={({ pressed }) => [
                  styles.wordButton,
                  // On a phone every word is underlined in a narrow column, and
                  // a solid accent rule boxes each one in. A faint dotted rule
                  // still says "tap to look up" without the grid.
                  compact
                    ? [styles.wordButtonCompact, { borderBottomColor: theme.colors.textFaint }]
                    : { borderBottomColor: theme.colors.accent },
                  // A word is a small target for a finger; a little more
                  // height makes it hittable without spreading the line.
                  touch ? styles.wordButtonTouch : null,
                  pressed ? { backgroundColor: theme.colors.accentSoft } : null,
                ]}
              >
                <Label variant="body">{word}{item.punctuation}</Label>
              </Pressable>
            );
          }
          return (
            <Label key={`text-${index}`} variant="body" style={styles.sentenceText}>
              {item.text}
            </Label>
          );
        })}
        {onSpeak ? (
          // Inside the wrapping row, so it follows the last word rather than
          // taking a line or a column of its own.
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('readSentenceAloud')}
            onPress={() => onSpeak(sentence)}
            hitSlop={8}
            style={({ pressed }) => [
              styles.sentenceSpeak,
              touch ? styles.sentenceSpeakTouch : null,
              { borderRadius: theme.radius.sm },
              pressed ? { backgroundColor: theme.colors.accentSoft } : null,
            ]}
          >
            <Icon name="volume" size={15} color={theme.colors.textFaint} />
          </Pressable>
        ) : null}
      </View>
      {translation ? (
        // Smaller than the sentence so it reads as a gloss, not a second
        // sentence; it wraps freely and the card scrolls if it has to.
        <Label variant="caption" tone="muted" selectable style={styles.sentenceTranslation}>
          {translation}
        </Label>
      ) : null}
    </View>
  );
}

interface SentenceItem {
  word?: string;
  punctuation?: string;
  text?: string;
}

function countQueue(cards: readonly Card[]) {
  return {
    new: cards.filter((item) => (item.phase ?? 'new') === 'new').length,
    learning: cards.filter((item) => item.phase === 'learning' || item.phase === 'relearning').length,
    review: cards.filter((item) => item.phase === 'review').length,
  };
}

function statusKey(status: Card['status']): 'statusNew' | 'statusLearning' | 'statusMastered' {
  return status === 'new' ? 'statusNew' : status === 'mastered' ? 'statusMastered' : 'statusLearning';
}

/**
 * How wide the card is allowed to get.
 *
 * A flashcard is one word read at a glance; stretched across a 1100pt window
 * it becomes a word adrift in an empty rectangle. This is about the width of
 * a real index card held at arm's length.
 */
const STAGE_WIDTH = 620;

/** The same, on a tablet: wider, for a larger word and bigger buttons. */
const TABLET_STAGE_WIDTH = 760;

/** The session as it was before the last undoable action, and what that action was. */
type UndoState = {
  queue: Card[];
  index: number;
  reviewed: number;
  lapses: number;
} & ({ kind: 'review' } | { kind: 'bury' | 'suspend'; cardId: string });

const styles = StyleSheet.create({
  flex: { flex: 1 },
  studyScreen: { position: 'relative' },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  backButton: { flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1, minWidth: 0, minHeight: 36 },
  backLabel: { flexShrink: 1 },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  iconButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  // Apple's 44pt minimum, for a finger rather than a cursor.
  iconButtonTouch: { width: 44, height: 44 },
  touchTarget: { minHeight: 44 },
  progressBlock: { gap: 10, marginTop: 8 },
  progressEnd: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  muteButton: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  counter: { fontVariant: ['tabular-nums'] },
  cardMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginBottom: 16 },
  showAnswer: { minHeight: 52 },
  showAnswerTablet: { minHeight: 60 },
  tools: { marginTop: 12 },
  rating: {
    flex: 1,
    minWidth: 0,
    minHeight: 64,
    paddingVertical: 10,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    borderWidth: 1,
  },
  ratingCompact: { minHeight: 58 },
  ratingLarge: { minHeight: 76, paddingVertical: 12 },
  keyCap: {
    position: 'absolute',
    top: 6,
    left: 6,
    minWidth: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyCapText: { fontSize: 12, lineHeight: 14, fontWeight: '700' },
  studyBody: { flex: 1, flexDirection: 'row', minHeight: 0 },
  studyMain: { flex: 1, minWidth: 0 },
  stage: { flex: 1, minWidth: 0 },
  stageWide: {
    width: '100%',
    maxWidth: STAGE_WIDTH,
    alignSelf: 'center',
    paddingVertical: 8,
  },
  // A tablet sits closer to the face than a laptop and is read at arm's
  // length when propped up, so the card gets more of the screen.
  stageTablet: { maxWidth: TABLET_STAGE_WIDTH, paddingVertical: 16 },
  studyHeader: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 },
  // On a phone every point of height the header gives up goes to the card.
  studyHeaderCompact: { paddingBottom: 10 },
  progressRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
  },
  cardWrap: { flex: 1, paddingHorizontal: 16 },
  // Tall enough for a word, its meaning and two examples; short enough that a
  // three-word card is not floating in half a window of nothing. Anything
  // longer scrolls inside the card.
  cardWrapWide: { maxHeight: 560, justifyContent: 'center' },
  cardWrapTablet: { maxHeight: 680 },
  cardFrontTablet: { fontSize: 52, lineHeight: 62 },
  cardBackTablet: { fontSize: 30, lineHeight: 40 },
  // Padding lives on the scroll content so scrolled text clips at the card's
  // edge rather than at an inset.
  card: { flex: 1, padding: 0, overflow: 'hidden' },
  cardScroll: { flex: 1 },
  cardContent: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  cardContentCompact: { paddingHorizontal: 20, paddingVertical: 20 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 24 },
  dividerCompact: { marginVertical: 16 },
  definitionBlock: { alignItems: 'center', gap: 8 },
  examples: { gap: 8 },
  examplesCompact: { gap: 12 },
  contextBlock: { gap: 4, marginTop: 12 },
  contextLabel: { textTransform: 'uppercase', letterSpacing: 0.6 },
  examplesLabel: { textTransform: 'uppercase', letterSpacing: 0.6, flex: 1 },
  example: {},
  sentenceWrap: { position: 'relative' },
  // Clipped as well as hidden: at zero width the text still wraps one word per
  // line outside the box, and inside the card's scroll view that invisible
  // column made the card scroll far past its last line.
  sentenceFullText: { position: 'absolute', opacity: 0, height: 0, width: 0, overflow: 'hidden' },
  // The visible token layer is for word actions, not text selection. The
  // hidden full sentence above remains the copyable/accessibility surface.
  sentence: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    userSelect: 'none',
  },
  sentenceText: { includeFontPadding: false },
  sentenceTranslation: { marginTop: 2 },
  sentenceSpeak: { marginLeft: 6, padding: 2 },
  sentenceSpeakTouch: { padding: 6 },
  wordButton: {
    borderBottomWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 2,
  },
  wordButtonTouch: { paddingVertical: 2, marginVertical: 1 },
  wordButtonCompact: {
    borderRadius: 0,
    borderStyle: 'dotted',
    paddingHorizontal: 1,
    marginVertical: 1,
  },
  toast: {
    alignItems: 'center',
    marginTop: 8,
  },
  ratingRow: { flex: 1 },
  toastBubble: {
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 10,
    maxWidth: 440,
  },
  controls: { padding: 16 },
  controlsCompact: { paddingTop: 12, paddingBottom: 12 },
  editScroll: { padding: 16, flexGrow: 1 },
});
