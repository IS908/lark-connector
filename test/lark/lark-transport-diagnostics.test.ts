// Ported from codex-lark-plugin v2.22.0: scripts/lark-transport-diagnostics-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SDK_FALLBACK_POLICIES,
  formatSdkFallbackLog,
  sdkFailureDiagnostic,
  sdkFallbackPolicy,
} from '../../src/infra/lark/lark-transport-diagnostics.js';

test('lark-transport-diagnostics smoke', async () => {
const err = new Error('Internal Error') as Error & {
  code?: string;
  context?: unknown;
  cause?: unknown;
};
err.name = 'LarkChannelError';
err.code = 'unknown';
err.context = { operation: 'recall', messageId: 'om_123' };
err.cause = {
  response: {
    status: 500,
    data: { code: 99991663, msg: 'Internal Error' },
  },
  config: { headers: { Authorization: 'Bearer should-not-log' } },
};

const diagnostic = sdkFailureDiagnostic(err);
assert.match(diagnostic, /name=LarkChannelError/);
assert.match(diagnostic, /message=Internal Error/);
assert.match(diagnostic, /code=unknown/);
assert.match(diagnostic, /status=500/);
assert.match(diagnostic, /feishu_code=99991663/);
assert.match(diagnostic, /context=/);
assert.doesNotMatch(diagnostic, /should-not-log/);
assert.doesNotMatch(diagnostic, /send failed/);

assert.equal(
  formatSdkFallbackLog('recall', err),
  `[lark-transport] SDK recall failed; falling back to raw OpenAPI ${diagnostic}`,
);

assert.deepEqual(sdkFallbackPolicy('send'), {
  operation: 'send',
  behavior: 'fallback-to-raw',
  rawFallback: true,
});
assert.deepEqual(sdkFallbackPolicy('recall'), {
  operation: 'recall',
  behavior: 'fallback-to-raw',
  rawFallback: true,
});
assert.deepEqual(sdkFallbackPolicy('edit_message'), {
  operation: 'edit_message',
  behavior: 'fail-closed',
  rawFallback: false,
});
assert.deepEqual(sdkFallbackPolicy('download_resource'), {
  operation: 'download_resource',
  behavior: 'fail-closed',
  rawFallback: false,
});
assert.deepEqual(sdkFallbackPolicy('fetch_message_text'), {
  operation: 'fetch_message_text',
  behavior: 'best-effort-raw-context',
  rawFallback: true,
});

assert.ok(SDK_FALLBACK_POLICIES.length >= 8);

// Dropped: cross-check of SDK_FALLBACK_POLICIES against docs/lark-transport-fallback-policy.md —
// that document (and its doc-comment section) is not part of the ported set.
});
