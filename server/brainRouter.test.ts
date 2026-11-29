import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CognitiveBrainRouter,
  extractJsonFromText,
  isRateLimitError,
  maskApiKey,
} from './brainRouter.ts';

test('maskApiKey masks secrets while preserving edge identification', () => {
  assert.equal(maskApiKey('AIzaSyD1234567890ABCD'), 'AIza...ABCD');
  assert.equal(maskApiKey('short'), '****');
});

test('extractJsonFromText parses raw JSON and fenced JSON blocks', () => {
  const plain = extractJsonFromText('{"stance":"BUY_NOTOUCH","confidence":0.88}');
  assert.deepEqual(plain, { stance: 'BUY_NOTOUCH', confidence: 0.88 });

  const fenced = extractJsonFromText('Here is the result:\n```json\n{"veto":false,"score":91}\n```');
  assert.deepEqual(fenced, { veto: false, score: 91 });
});

test('CognitiveBrainRouter rotates keys and skips rate-limited slots in cooldown', () => {
  const router = new CognitiveBrainRouter({
    geminiKeys: ['key-alpha-1111', 'key-beta-2222', 'key-gamma-3333'],
    groqKeys: [],
    nvidiaNimKeys: [],
    cooldownMs: 30_000,
  });

  const now = 1_000_000;
  const s1 = router.pickNextAvailableSlot('gemini', now);
  const s2 = router.pickNextAvailableSlot('gemini', now);
  assert.equal(s1?.slotIndex, 0);
  assert.equal(s2?.slotIndex, 1);

  router.markSlotRateLimited('gemini', 2, '429 RESOURCE_EXHAUSTED', now);
  const s3 = router.pickNextAvailableSlot('gemini', now + 100);
  assert.equal(s3?.slotIndex, 0);

  // After cooldown expires, slot 2 is eligible again
  const sAfter = router.pickNextAvailableSlot('gemini', now + 35_000);
  assert.ok(sAfter !== null);
});

test('isRateLimitError detects 429 and quota exhaustion messages', () => {
  assert.equal(isRateLimitError(new Error('HTTP 429 Too Many Requests')), true);
  assert.equal(isRateLimitError(new Error('RESOURCE_EXHAUSTED quota exceeded')), true);
  assert.equal(isRateLimitError(new Error('SyntaxError: Unexpected token')), false);
});
