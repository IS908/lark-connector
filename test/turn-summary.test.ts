import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentLabel, compactCount, compactDuration, runtimeFooter } from '../src/app/turn-summary.js';

test('the agent and its model are written the way they are typed in a switch', () => {
  assert.equal(agentLabel('b', 'model-x'), 'b:model-x');
  assert.equal(agentLabel('b', null), 'b', 'the default model has no name to show');
});

test('counts are short: plain below a thousand, then k and M with one decimal', () => {
  assert.deepEqual([0, 528, 999, 1000, 12_249, 27_800, 999_949, 999_950, 4_477_578].map(compactCount),
    ['0', '528', '999', '1.0k', '12.2k', '27.8k', '999.9k', '1.0M', '4.5M']);
});

test('durations are short: seconds, then minutes and seconds, then hours and minutes', () => {
  assert.deepEqual([400, 19_400, 59_600, 133_000, 125_000, 3_725_000].map(compactDuration), ['1s', '19s', '1m00s', '2m13s', '2m05s', '1h02m']);
});

test('the footer of an answer: how long it took, and the tokens in, cached, out and in total', () => {
  const outcome = { durationMs: 19_000, usage: { inputTokens: 27_800, cachedTokens: 12_200, outputTokens: 528 } };
  assert.equal(runtimeFooter(outcome), '⏱19s · 📊 I27.8k(C12.2k) O528 T28.3k');
  assert.equal(runtimeFooter({ ...outcome, usage: { inputTokens: 900, outputTokens: 100 } }), '⏱19s · 📊 I900 O100 T1.0k', 'nothing cached: no bracket');
  assert.equal(runtimeFooter({ ...outcome, usage: { inputTokens: 900, cachedTokens: 0, outputTokens: 100 } }), '⏱19s · 📊 I900 O100 T1.0k');
  assert.equal(runtimeFooter({ ...outcome, usage: {} }), '⏱19s', 'an agent that reports no usage');
  assert.equal(runtimeFooter({ ...outcome, usage: { outputTokens: 100 } }), '⏱19s · 📊 I? O100', 'half a report is shown as such, without a total');
});
