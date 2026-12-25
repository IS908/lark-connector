// How the progress of a long turn is shown when nothing, or only the older switch, is configured.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

const mode = (env: Record<string, string>): string => loadConfig({ LARK_APP_ID: 'x', LARK_APP_SECRET: 's', ...env }, ['a']).progressMode;

test('with nothing configured progress is the thinking bubble', () => {
  assert.equal(mode({}), 'cot');
});

test('LARK_PROGRESS_CARD=false, from before there were modes, still means a text message', () => {
  assert.equal(mode({ LARK_PROGRESS_CARD: 'false' }), 'text');
  assert.equal(mode({ LARK_PROGRESS_CARD: 'true' }), 'cot');
});

test('a mode that is chosen wins over the older switch', () => {
  assert.equal(mode({ LARK_PROGRESS_CARD: 'false', LARK_PROGRESS_MODE: 'card' }), 'card');
  assert.equal(mode({ LARK_PROGRESS_CARD: 'false', LARK_PROGRESS_MODE: 'cot' }), 'cot');
  assert.equal(mode({ LARK_PROGRESS_MODE: 'text' }), 'text');
  assert.equal(mode({ LARK_PROGRESS_MODE: 'off' }), 'off');
});

test('a mode that does not exist is refused by name', () => {
  assert.throws(() => mode({ LARK_PROGRESS_MODE: 'bubble' }), /LARK_PROGRESS_MODE/);
});
