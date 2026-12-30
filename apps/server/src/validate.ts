/**
 * Request-body validation. It lives in core because the app checks a backup
 * file against the same rules, so a restored record is one the server accepts.
 */
export {
  MAX_SEED_BATCH,
  ValidationError,
  parseCards,
  parseDecks,
  parseReviewEvents,
  parseSettings,
  type InvalidRecord,
} from '@fluentflow/core';
