import { useCallback, useEffect, useState } from 'react';
import { Alert, FlatList, Platform, Pressable, StyleSheet, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import {
  LANGUAGE_NAMES,
  deckScheduling,
  type Card,
  type CardStatus,
  type Deck,
  type DeckProgress,
  type SchedulerAlgorithm,
  type StudyQueue,
} from '@fluentflow/core';
import { useI18n } from '../../../src/i18n';
import { deckAudioEnabled, setDeckAudioEnabled } from '../../../src/speech';
import { speechBackfillSupported } from '../../../src/ai/desktop';
import { requestSpeechBackfill } from '../../../src/state/speech-backfill';
import { normalizeCardFront } from '../../../src/ai/card-fronts';
import { useApp } from '../../../src/state/app';
import { CardForm } from '../../../src/ui/CardForm';
import {
  Button,
  Badge,
  EmptyState,
  Label,
  Loading,
  ProgressBar,
  Row,
  Screen,
  SectionLabel,
  SegmentedControl,
  Spacer,
  StatusDot,
  Surface,
  useContentStyle,
} from '../../../src/ui/components';
import { Icon } from '../../../src/ui/Icon';
import { useLayout, useTheme } from '../../../src/ui/theme';
import { StudyQueueCounts } from '../../../src/ui/StudyQueueCounts';

const NEW_CARD_LIMIT_OPTIONS = [0, 10, 20, 40, 50, 80] as const;
const REVIEW_LIMIT_OPTIONS = [20, 50, 100, 200, 400] as const;
const RETENTION_OPTIONS = [0.8, 0.85, 0.9, 0.95] as const;

/** Deck detail: progress, the study entry point, and card management. */
export default function DeckScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useI18n();
  const theme = useTheme();
  const content = useContentStyle();
  const { repository, user, refreshDecks } = useApp();

  const [deck, setDeck] = useState<Deck | null>(null);
  const [audioOn, setAudioOn] = useState(() => (typeof id === 'string' ? deckAudioEnabled(id) : true));
  const [cards, setCards] = useState<Card[]>([]);
  const [progress, setProgress] = useState<DeckProgress | null>(null);
  const [today, setToday] = useState<StudyQueue | null>(null);
  const [adding, setAdding] = useState(false);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [duplicateCardId, setDuplicateCardId] = useState<string | null>(null);
  const [cardsExpanded, setCardsExpanded] = useState(false);
  const [newCardsSettingsExpanded, setNewCardsSettingsExpanded] = useState(false);
  const [maxReviewsSettingsExpanded, setMaxReviewsSettingsExpanded] = useState(false);
  const [schedulerSettingsExpanded, setSchedulerSettingsExpanded] = useState(false);
  const [loading, setLoading] = useState(true);

  // A new deck starts minimized. Within a deck, preserve the user's choice
  // rather than reopening the list on every focus refresh.
  useEffect(() => {
    setCardsExpanded(false);
    setNewCardsSettingsExpanded(false);
    setMaxReviewsSettingsExpanded(false);
    setSchedulerSettingsExpanded(false);
  }, [id]);

  const load = useCallback(async () => {
    if (!repository || !id) return;
    const loadedDeck = await repository.getDeck(id);
    if (!loadedDeck) {
      setDeck(null);
      setLoading(false);
      return;
    }
    const [loadedCards, loadedProgress, queue] = await Promise.all([
      repository.listCards(id),
      repository.deckProgress(id),
      repository.studyQueue(
        id,
        new Date(),
        200,
        loadedDeck.newCardsPerDay,
        loadedDeck.maxReviewsPerDay,
      ),
    ]);
    setDeck(loadedDeck);
    setCards(loadedCards);
    setProgress({ ...loadedProgress, due: queue.cards.length });
    setToday(queue);
    setLoading(false);
  }, [repository, id]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const removeDeck = () => {
    if (!repository || !deck) return;
    confirm(
      t('deleteDeck'),
      `${deck.name} — ${t('cardCount', { count: deck.cardCount })}`,
      t('delete'),
      async () => {
        await repository.deleteDeck(deck);
        await refreshDecks();
        router.back();
      },
    );
  };

  if (loading) {
    return (
      <Screen>
        <Loading fullScreen label={t('loading')} />
      </Screen>
    );
  }

  if (!deck) {
    return (
      <Screen>
        <EmptyState title={t('errorTitle')} hint="That deck no longer exists." />
      </Screen>
    );
  }

  const due = progress?.due ?? 0;
  const scheduling = deckScheduling(deck);

  return (
    <Screen>
      <FlatList
        data={cardsExpanded ? cards : []}
        keyExtractor={(card) => card.id}
        contentContainerStyle={content}
        ListHeaderComponent={
          <View style={styles.header}>
            <Surface elevation="sm">
              <Label variant="title">{deck.name}</Label>
              <Spacer size={theme.spacing.xs} />
              <Label variant="caption" tone="faint">
                {LANGUAGE_NAMES[deck.language]}
              </Label>
              <Spacer size={theme.spacing.sm} />
              {progress && progress.total > 0 ? (
                <>
                  <ProgressBar progress={progress} />
                  <Spacer size={theme.spacing.sm} />
                  <Row gap={theme.spacing.md}>
                    <Legend status="new" label={t('statusNew')} value={progress.new} />
                    <Legend status="learning" label={t('statusLearning')} value={progress.learning} />
                    <Legend status="mastered" label={t('statusMastered')} value={progress.mastered} />
                  </Row>
                </>
              ) : (
                <Label variant="body" tone="muted">
                  {t('noCardsYet')}
                </Label>
              )}
            </Surface>

            <Spacer size={theme.spacing.md} />

            {adding ? (
              <CardForm
                onCancel={() => {
                  setAdding(false);
                  setDuplicateCardId(null);
                }}
                error={duplicateCardId === 'new' ? t('duplicateCardHint') : undefined}
                onCreate={async (front, back, grammarNotes, relatedWords, tags) => {
                  if (!repository || !user) return false;
                  const normalizedFront = await normalizeCardFront(front, deck.language, back);
                  if (await repository.findCardByFront(deck.id, normalizedFront)) {
                    setDuplicateCardId('new');
                    return false;
                  }
                  await repository.addCard(
                    user.id,
                    deck,
                    normalizedFront,
                    back,
                    [],
                    grammarNotes,
                    relatedWords,
                    tags,
                  );
                  await load();
                  await refreshDecks();
                  setDuplicateCardId(null);
                  return true;
                }}
              />
            ) : (
              <Row gap={theme.spacing.sm}>
                <Button
                  label={t('addCard')}
                  variant="secondary"
                  onPress={() => {
                    setDuplicateCardId(null);
                    setAdding(true);
                  }}
                  style={styles.grow}
                />
                <Button
                  label={t('pasteText')}
                  variant="secondary"
                  onPress={() =>
                    router.push({
                      pathname: '/(app)/text-import',
                      params: { deckId: deck.id },
                    })
                  }
                  style={styles.grow}
                />
              </Row>
            )}

            <Spacer size={theme.spacing.md} />

            {cards.length > 0 ? (
              <>
                <Surface>
                  <SectionLabel>{t('studyToday')}</SectionLabel>
                  <Spacer size={theme.spacing.sm} />
                  <StudyQueueCounts
                    counts={{
                      new: today?.new ?? 0,
                      learning: today?.learning ?? 0,
                      review: today?.review ?? 0,
                    }}
                    labels={{
                      new: t('queueNew'),
                      learning: t('queueLearn'),
                      review: t('queueReview'),
                    }}
                  />
                </Surface>

                <Spacer size={theme.spacing.md} />

                <Button
                  label={due > 0 ? `${t('study')} · ${t('dueCount', { count: due })}` : t('studyAhead')}
                  onPress={() =>
                    router.push({
                      pathname: '/(app)/study/[deckId]',
                      params: { deckId: deck.id, ahead: due > 0 ? '0' : '1' },
                    })
                  }
                  disabled={cards.length === 0}
                />

                <Spacer size={theme.spacing.sm} />
              </>
            ) : null}

            <Surface style={styles.limitCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('newCardsPerDay')}
                accessibilityState={{ expanded: newCardsSettingsExpanded }}
                onPress={() => setNewCardsSettingsExpanded((expanded) => !expanded)}
                style={styles.settingHeader}
              >
                <Row justify="space-between">
                  <SectionLabel>{t('newCardsPerDay')}</SectionLabel>
                  <Icon name={newCardsSettingsExpanded ? 'chevronUp' : 'chevronDown'} size={18} color={theme.colors.textFaint} />
                </Row>
              </Pressable>
              {newCardsSettingsExpanded ? (
                <>
                  <Spacer size={theme.spacing.xs} />
                  <SegmentedControl<string>
                    options={[
                      ...NEW_CARD_LIMIT_OPTIONS.map((count) => ({
                        value: String(count),
                        label: String(count),
                      })),
                      { value: 'unlimited', label: t('unlimited') },
                    ]}
                    value={deck.newCardsPerDay === null ? 'unlimited' : String(deck.newCardsPerDay)}
                    onChange={(value) => {
                      if (!repository) return;
                      void repository
                        .setNewCardsPerDay(deck, value === 'unlimited' ? null : Number(value))
                        .then(async (updated) => {
                          setDeck(updated);
                          await load();
                          return refreshDecks();
                        });
                    }}
                  />
                  <Spacer size={theme.spacing.xs} />
                  <Label variant="caption" tone="faint">
                    {t('newCardsPerDayHint')}
                  </Label>
                </>
              ) : null}
            </Surface>

            <Spacer size={theme.spacing.sm} />

            <Surface style={styles.limitCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('maxReviewsPerDay')}
                accessibilityState={{ expanded: maxReviewsSettingsExpanded }}
                onPress={() => setMaxReviewsSettingsExpanded((expanded) => !expanded)}
                style={styles.settingHeader}
              >
                <Row justify="space-between">
                  <SectionLabel>{t('maxReviewsPerDay')}</SectionLabel>
                  <Icon name={maxReviewsSettingsExpanded ? 'chevronUp' : 'chevronDown'} size={18} color={theme.colors.textFaint} />
                </Row>
              </Pressable>
              {maxReviewsSettingsExpanded ? (
                <>
                  <Spacer size={theme.spacing.xs} />
                  <SegmentedControl<string>
                    options={[
                      ...REVIEW_LIMIT_OPTIONS.map((count) => ({
                        value: String(count),
                        label: String(count),
                      })),
                      { value: 'unlimited', label: t('unlimited') },
                    ]}
                    value={deck.maxReviewsPerDay === null ? 'unlimited' : String(deck.maxReviewsPerDay)}
                    onChange={(value) => {
                      if (!repository) return;
                      void repository
                        .setMaxReviewsPerDay(deck, value === 'unlimited' ? null : Number(value))
                        .then(async (updated) => {
                          setDeck(updated);
                          await load();
                          return refreshDecks();
                        });
                    }}
                  />
                  <Spacer size={theme.spacing.xs} />
                  <Label variant="caption" tone="faint">
                    {t('maxReviewsPerDayHint')}
                  </Label>
                </>
              ) : null}
            </Surface>

            <Spacer size={theme.spacing.sm} />

            <Surface style={styles.limitCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('scheduler')}
                accessibilityState={{ expanded: schedulerSettingsExpanded }}
                onPress={() => setSchedulerSettingsExpanded((expanded) => !expanded)}
                style={styles.settingHeader}
              >
                <Row justify="space-between">
                  <SectionLabel>{t('scheduler')}</SectionLabel>
                  <Icon name={schedulerSettingsExpanded ? 'chevronUp' : 'chevronDown'} size={18} color={theme.colors.textFaint} />
                </Row>
              </Pressable>
              {schedulerSettingsExpanded ? (
                <>
                  <Spacer size={theme.spacing.xs} />
                  <SegmentedControl<SchedulerAlgorithm>
                    options={[
                      { value: 'fsrs', label: 'FSRS' },
                      { value: 'sm2', label: 'SM-2' },
                    ]}
                    value={scheduling.algorithm}
                    onChange={(value) => {
                      if (!repository) return;
                      void repository.setScheduling(deck, { scheduler: value }).then((updated) => setDeck(updated));
                    }}
                  />
                  <Spacer size={theme.spacing.xs} />
                  <Label variant="caption" tone="faint">
                    {t('schedulerHint')}
                  </Label>
                  {scheduling.algorithm === 'fsrs' ? (
                    <>
                      <Spacer size={theme.spacing.md} />
                      <SectionLabel>{t('desiredRetention')}</SectionLabel>
                      <Spacer size={theme.spacing.xs} />
                      <SegmentedControl<string>
                        options={RETENTION_OPTIONS.map((retention) => ({
                          value: String(retention),
                          label: `${Math.round(retention * 100)}%`,
                        }))}
                        value={String(scheduling.desiredRetention)}
                        onChange={(value) => {
                          if (!repository) return;
                          void repository
                            .setScheduling(deck, { desiredRetention: Number(value) })
                            .then((updated) => setDeck(updated));
                        }}
                      />
                      <Spacer size={theme.spacing.xs} />
                      <Label variant="caption" tone="faint">
                        {t('desiredRetentionHint')}
                      </Label>
                    </>
                  ) : null}
                </>
              ) : null}
            </Surface>

            <Spacer size={theme.spacing.sm} />

            <Surface style={styles.limitCard}>
              <SectionLabel>{t('studyPresentation')}</SectionLabel>
              <Spacer size={theme.spacing.xs} />
              <ToggleRow
                label={t('reverseCards')}
                value={deck.reverseCards === true}
                onChange={(value) => {
                  if (!repository) return;
                  void repository.setStudyPresentation(deck, { reverseCards: value }).then((updated) => setDeck(updated));
                }}
              />
              <ToggleRow
                label={t('showExamples')}
                value={deck.showExamples !== false}
                onChange={(value) => {
                  if (!repository) return;
                  void repository.setStudyPresentation(deck, { showExamples: value }).then((updated) => setDeck(updated));
                }}
              />
              <ToggleRow
                label={t('showGrammarNotes')}
                value={deck.showGrammarNotes !== false}
                onChange={(value) => {
                  if (!repository) return;
                  void repository.setStudyPresentation(deck, { showGrammarNotes: value }).then((updated) => setDeck(updated));
                }}
              />
              <ToggleRow
                label={t('showRelatedWords')}
                value={deck.showRelatedWords !== false}
                onChange={(value) => {
                  if (!repository) return;
                  void repository.setStudyPresentation(deck, { showRelatedWords: value }).then((updated) => setDeck(updated));
                }}
              />
              {speechBackfillSupported() ? (
                <>
                  <ToggleRow
                    label={t('deckAudio')}
                    value={audioOn}
                    onChange={(value) => {
                      setDeckAudioEnabled(deck.id, value);
                      setAudioOn(value);
                      if (value) requestSpeechBackfill();
                    }}
                  />
                  <Label variant="caption" tone="faint">
                    {t('deckAudioHint')}
                  </Label>
                </>
              ) : null}
            </Surface>

            <Spacer size={theme.spacing.md} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('cards')}
              accessibilityState={{ expanded: cardsExpanded }}
              onPress={() => {
                setCardsExpanded((expanded) => !expanded);
              }}
              style={styles.cardsHeader}
            >
              <Row justify="space-between">
                <Row gap={theme.spacing.xs}>
                  <SectionLabel>{t('cards')}</SectionLabel>
                  <Label variant="caption" tone="faint">
                    {cards.length}
                  </Label>
                </Row>
                <Icon name={cardsExpanded ? 'chevronUp' : 'chevronDown'} size={18} color={theme.colors.textFaint} />
              </Row>
            </Pressable>
          </View>
        }
        renderItem={({ item }) => (
          editingCardId === item.id ? (
            <CardForm
              initialFront={item.front}
              initialBack={item.back}
              initialGrammarNotes={item.grammarNotes ?? []}
              initialRelatedWords={item.relatedWords ?? []}
              initialTags={item.tags ?? []}
              onCancel={() => setEditingCardId(null)}
              error={duplicateCardId === item.id ? t('duplicateCardHint') : undefined}
              onCreate={async (front, back, grammarNotes, relatedWords, tags) => {
                if (!repository) return false;
                const normalizedFront = await normalizeCardFront(front, deck.language, back);
                const duplicate = await repository.findCardByFront(deck.id, normalizedFront);
                if (duplicate && duplicate.id !== item.id) {
                  setDuplicateCardId(item.id);
                  return false;
                }
                // As in the study screen's edit: sentences written for the old
                // word or definition are wrong for the new one, so they go,
                // and the next reveal writes new ones.
                const wordingChanged = normalizedFront !== item.front || back !== item.back;
                await repository.updateCard(item, {
                  front: normalizedFront,
                  back,
                  grammarNotes,
                  relatedWords,
                  tags,
                  ...(wordingChanged ? { examples: [], exampleTranslations: [] } : {}),
                });
                setDuplicateCardId(null);
                setEditingCardId(null);
                await load();
                await refreshDecks();
                return true;
              }}
            />
          ) : (
            <CardRow
              card={item}
              onEdit={() => {
                setDuplicateCardId(null);
                setEditingCardId(item.id);
              }}
              onDelete={() =>
                confirm(t('delete'), item.front, t('delete'), async () => {
                  if (!repository) return;
                  await repository.deleteCard(item);
                  await load();
                  await refreshDecks();
                })
              }
            />
          )
        )}
        ItemSeparatorComponent={() => <Spacer size={theme.spacing.xs} />}
        ListFooterComponent={
          <View style={styles.footer}>
            <Button label={t('deleteDeck')} variant="ghostDanger" onPress={removeDeck} />
          </View>
        }
      />
    </Screen>
  );
}

function Legend({
  status,
  label,
  value,
}: {
  status: CardStatus;
  label: string;
  value: number;
}) {
  return (
    <Row gap={6}>
      <StatusDot status={status} />
      <Label variant="caption" tone="faint">
        {label} {value}
      </Label>
    </Row>
  );
}

function CardRow({ card, onEdit, onDelete }: { card: Card; onEdit: () => void; onDelete: () => void }) {
  const theme = useTheme();
  const { touch } = useLayout();
  const { t } = useI18n();
  return (
    <Surface style={styles.card}>
      <Row gap={theme.spacing.sm}>
        <StatusDot status={card.status} />
        <View style={styles.grow}>
          <Label variant="label" numberOfLines={1}>
            {card.front}
          </Label>
          <Label variant="caption" tone="muted" numberOfLines={1}>
            {card.back}
          </Label>
        </View>
        {card.leech ? <Badge tone="plain">{t('leech')}</Badge> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t('edit')} ${card.front}`}
          onPress={onEdit}
          hitSlop={6}
          style={[styles.iconButton, touch ? styles.iconButtonTouch : null, { borderRadius: theme.radius.sm }]}
        >
          <Icon name="pencil" size={16} color={theme.colors.accent} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t('delete')} ${card.front}`}
          onPress={onDelete}
          hitSlop={6}
          style={[styles.iconButton, touch ? styles.iconButtonTouch : null, { borderRadius: theme.radius.sm }]}
        >
          <Icon name="x" size={16} color={theme.colors.danger} />
        </Pressable>
      </Row>
    </Surface>
  );
}

function ToggleRow({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  const { t } = useI18n();
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value }}
      onPress={() => onChange(!value)}
      style={styles.toggleRow}
    >
      <Label variant="body" style={styles.grow}>{label}</Label>
      <View style={[styles.toggle, { backgroundColor: value ? theme.colors.fill : theme.colors.surfaceSunken }]}>
        <Label variant="caption" tone="muted" style={value ? { color: theme.colors.fillText } : undefined}>
          {value ? t('on') : t('off')}
        </Label>
      </View>
    </Pressable>
  );
}

/**
 * `Alert` is a no-op on react-native-web, so the web build uses the browser's
 * own confirm dialog rather than silently skipping the confirmation.
 */
function confirm(
  title: string,
  message: string,
  confirmLabel: string,
  onConfirm: () => void | Promise<void>,
): void {
  if (Platform.OS === 'web') {
    // eslint-disable-next-line no-alert
    if (globalThis.confirm?.(`${title}\n\n${message}`)) void onConfirm();
    return;
  }

  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: confirmLabel, style: 'destructive', onPress: () => void onConfirm() },
  ]);
}

const styles = StyleSheet.create({
  // A real target for the edit and delete marks: a 16pt icon alone is too
  // small to hit, and `hitSlop` does not show where the target is on hover.
  iconButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  iconButtonTouch: { width: 44, height: 44 },
  header: {},
  card: { paddingVertical: 12 },
  grow: { flex: 1 },
  limitCard: { gap: 4 },
  toggleRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 12 },
  toggle: { minWidth: 44, alignItems: 'center', paddingHorizontal: 8, paddingVertical: 5, borderRadius: 999 },
  settingHeader: { paddingVertical: 4 },
  cardsHeader: { paddingVertical: 8 },
  footer: { marginTop: 24 },
});
