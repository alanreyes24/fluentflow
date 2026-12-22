import test from 'node:test';
import assert from 'node:assert/strict';
import { CARD_LIMITS, cardContentProblem } from '../dist/index.js';

const content = (overrides = {}) => ({ front: 'a', back: 'b', grammarNotes: [], relatedWords: [], tags: [], ...overrides });

test('content at the limits is fine, and one past them names the field', () => {
  const { grammarNotes, tags } = CARD_LIMITS;
  assert.equal(cardContentProblem(content({ grammarNotes: ['x'.repeat(grammarNotes.length)] })), null);
  assert.deepEqual(cardContentProblem(content({ grammarNotes: ['x'.repeat(grammarNotes.length + 1)] })), {
    field: 'grammarNotes', kind: 'entry', max: grammarNotes.length,
  });
  assert.deepEqual(cardContentProblem(content({ back: 'x'.repeat(CARD_LIMITS.text + 1) })), {
    field: 'back', kind: 'text', max: CARD_LIMITS.text,
  });
  assert.deepEqual(cardContentProblem(content({ tags: Array.from({ length: tags.items + 1 }, (_, i) => `t${i}`) })), {
    field: 'tags', kind: 'count', max: tags.items,
  });
});
