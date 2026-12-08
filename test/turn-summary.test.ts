import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentLabel, compactCount, compactDuration, contextLabel, runtimeFooter, usageDetail } from '../src/app/turn-summary.js';

test('the agent and its model are written the way they are typed in a switch', () => {
  assert.equal(agentLabel('b', 'model-x'), 'b:model-x');
  assert.equal(agentLabel('b', null), 'b', 'the default model has no name to show');
});

test('durations are short: seconds, then minutes and seconds, then hours and minutes', () => {
  assert.deepEqual([400, 19_400, 59_600, 133_000, 125_000, 3_725_000].map(compactDuration), ['1s', '19s', '1m00s', '2m13s', '2m05s', '1h02m']);
});

test('counts are short: plain below a thousand, then k and M with one decimal', () => {
  assert.deepEqual([0, 528, 999, 1000, 12_249, 27_800, 999_949, 999_950, 4_477_578].map(compactCount),
    ['0', '528', '999', '1.0k', '12.2k', '27.8k', '999.9k', '1.0M', '4.5M']);
});

test('what the conversation holds after a turn: its size, and the share of the model\'s window when that is known', () => {
  assert.equal(contextLabel({ contextTokens: 20_073, contextWindow: 1_000_000 }), '📊 20.1k (2%)');
  assert.equal(contextLabel({ contextTokens: 26_991, contextWindow: 475_000 }), '📊 27.0k (6%)');
  assert.equal(contextLabel({ contextTokens: 15_743 }), '📊 15.7k', 'a CLI that does not say how large the window is');
  assert.equal(contextLabel({ contextTokens: 900, contextWindow: 1_000_000 }), '📊 900 (<1%)');
  assert.equal(contextLabel({ contextTokens: 990_000, contextWindow: 1_000_000 }), '📊 990.0k (99%)');
  assert.equal(contextLabel({ contextTokens: 15_743, contextWindow: 0 }), '📊 15.7k');
  assert.equal(contextLabel({ inputTokens: 80_625, outputTokens: 80 }), null, 'the tokens a turn used are not the size of the conversation: nothing is shown');
});

test('the footer of an answer: who answered, how long it took, and what the conversation now holds', () => {
  const outcome = { agentId: 'b', model: 'model-x', durationMs: 19_000, usage: { inputTokens: 60_000, cachedTokens: 51_135, outputTokens: 277, contextTokens: 20_073, contextWindow: 1_000_000 } };
  assert.equal(runtimeFooter(outcome), 'b:model-x · ⏱19s · 📊 20.1k (2%)');
  assert.equal(runtimeFooter({ ...outcome, model: null }), 'b · ⏱19s · 📊 20.1k (2%)', 'a default model nobody named: the agent alone');
  assert.equal(runtimeFooter({ ...outcome, usage: { inputTokens: 60_000, outputTokens: 277 } }), 'b:model-x · ⏱19s', 'no size known: no number');
});

test('the full usage of a turn, for the log: every figure the agent reported', () => {
  assert.equal(usageDetail({ inputTokens: 27_800, cachedTokens: 12_200, outputTokens: 528, contextTokens: 20_073, contextWindow: 1_000_000 }), 'in=27800 cached=12200 out=528 ctx=20073 window=1000000');
  assert.equal(usageDetail({ outputTokens: 100 }), 'in=? cached=? out=100 ctx=? window=?');
});
