import { useCallback, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { ratingFromValue, type RatingName } from '@fluentflow/core';

/**
 * Keyboard rating input for the study screen.
 *
 * Cards deliberately have no pointer gesture: clicking and holding should not
 * move or rate a card. The only rating inputs are the four visible buttons and
 * the matching 1–4 keys.
 */

export interface CardGestures {
  /** Empty on purpose: no pointer gesture can advance a card. */
  handlers: Record<string, never>;
}

export interface CardGestureOptions {
  /** Called with the chosen rating. Ignored while the answer is hidden. */
  onRate: (rating: RatingName) => void;
  /** Number keys only rate once the answer is showing. */
  enabled: boolean;
  /** Suspend shortcuts while dialogs or editors are open. */
  active?: boolean;
  /** Reveal the answer; a tap or Space when the answer is hidden. */
  onReveal: () => void;
  /** Read the card aloud again; the R key, as in Anki's replay. */
  onReplay?: () => void;
}

export function useCardGestures({
  onRate,
  enabled,
  onReveal,
  onReplay,
  active = true,
}: CardGestureOptions): CardGestures {
  // The keyboard listener is created once, so the callbacks it closes over
  // have to be read through a ref or they go stale after the first card.
  const latest = useRef({ onRate, enabled, onReveal, onReplay, active });
  latest.current = { onRate, enabled, onReveal, onReplay, active };

  // The navigator keeps a study screen mounted under any screen pushed on top
  // of it (the top bar pushes Home, and Home can start another session). Its
  // listener was added first, so without this it would take R, Space and the
  // number keys from the session on screen and act on its own, older card.
  const focused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
      };
    }, []),
  );

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const target = globalThis.document;
    if (!target) return;

    const onKeyDown = (event: Event) => {
      const keyboard = event as KeyboardEvent;
      if (!focused.current || !latest.current.active || event.defaultPrevented || keyboard.repeat ||
          keyboard.isComposing || keyboard.ctrlKey || keyboard.metaKey || keyboard.altKey || keyboard.shiftKey) return;
      // Never steal a keystroke from a text field.
      if (isTextEntry(keyboard.target)) return;

      const { enabled: canRate, onRate: rate, onReveal: reveal } = latest.current;

      if (keyboard.key === ' ' || keyboard.key === 'Enter') {
        // Handle these before React Native's focused Pressable does. Otherwise
        // Space can activate a previously clicked control or wait for keyup.
        event.preventDefault();
        event.stopPropagation();
        if (!canRate) {
          reveal();
        }
        return;
      }

      if ((keyboard.key === 'r' || keyboard.key === 'R') && latest.current.onReplay) {
        event.preventDefault();
        latest.current.onReplay();
        return;
      }

      const rating = ratingFromValue(Number(keyboard.key));
      if (rating && canRate) {
        event.preventDefault();
        event.stopPropagation();
        rate(rating);
      }
    };

    target.addEventListener('keydown', onKeyDown, true);
    return () => target.removeEventListener('keydown', onKeyDown, true);
  }, []);

  return { handlers: {} };
}

function isTextEntry(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: string; isContentEditable?: boolean };
  return (
    element.isContentEditable === true ||
    element.tagName === 'INPUT' ||
    element.tagName === 'TEXTAREA' ||
    element.tagName === 'SELECT'
  );
}
