// Ported from codex-lark-plugin v2.22.0: scripts/sdk-channel-scaffold-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('sdk-channel-scaffold smoke', async () => {
function runOptions(extraEnv: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'lark-sdk-scaffold-home-'));
  try {
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          const { buildSdkChannelOptions } = await import('./src/infra/lark/sdk-channel-scaffold.js');
          const options = buildSdkChannelOptions();
          console.log(JSON.stringify({
            transport: options.transport,
            requireMention: options.policy?.requireMention,
            maxBatchMessages: options.safety?.batch?.text?.maxMessages,
            chatQueue: options.safety?.chatQueue,
            includeRawEvent: options.includeRawEvent,
            source: options.source
          }));
        `,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          LARK_APP_ID: 'cli_test_app_id',
          LARK_APP_SECRET: 'test_app_secret',
          ...extraEnv,
        },
        timeout: 10_000,
      },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const sdkOptions = runOptions({});
assert.equal(sdkOptions.status, 0, sdkOptions.stderr + sdkOptions.stdout);
const parsedOptions = JSON.parse(sdkOptions.stdout);
assert.equal(parsedOptions.transport, 'websocket');
assert.equal(parsedOptions.requireMention, false);
assert.equal(parsedOptions.includeRawEvent, true);
assert.equal(parsedOptions.source, 'lark-connector');
assert.equal(parsedOptions.maxBatchMessages, 1);
assert.deepEqual(parsedOptions.chatQueue, { enabled: true, mergeWhileBusy: false });

// Dropped: `src/index.ts --dry-run` startup case — the entry point is not part of the ported set
// and the assertions were on the reference's own startup log lines.
});
