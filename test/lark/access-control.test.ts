// Ported from codex-lark-plugin v2.22.0: scripts/access-control-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('access-control smoke', async () => {
process.env.LARK_APP_ID ||= 'access_control_test_app_id';
process.env.LARK_APP_SECRET ||= 'access_control_test_secret';

const { appConfig } = await import('../../src/config.js');
const { AccessControlStore, accessControlStore } = await import('../../src/infra/lark/runtime-access-control.js');
const { validateAccessControlMutation } = await import('../../src/infra/lark/access-control-validation.js');

const root = mkdtempSync(join(tmpdir(), 'access-control-'));
const configPath = join(root, 'runtime-config', 'access-control.json');
const auditPath = join(root, 'audit.log');

const originalOwner = appConfig.ownerOpenId;
const originalAuditLog = appConfig.auditLogPath;
const originalStoreSnapshot = accessControlStore.snapshot();

try {
  for (const list of ['allowed_chat_ids', 'group_no_mention_chat_ids'] as const) {
    for (const failure of ['forbidden', 'not found', 'temporary upstream failure']) {
      let calls = 0;
      const input = {
        list,
        value: 'oc_missing',
        currentChatId: 'oc_current_group',
        currentChatType: 'group',
        validateChatAccess: async () => { calls++; throw new Error(failure); },
      };
      assert.equal((await validateAccessControlMutation({ ...input, action: 'remove' })).value, 'oc_missing');
      assert.equal(calls, 0, 'removal must not query the remote API');
      await assert.rejects(validateAccessControlMutation({ ...input, action: 'add' }), { message: failure });
      assert.equal(calls, 1);
      await assert.rejects(validateAccessControlMutation({ ...input, action: 'remove', value: 'invalid' }), /oc_\.\.\. format/);
    }
  }

  const store = new AccessControlStore(configPath);

  const missing = await store.load();
  assert.equal(missing.revision, 0);
  assert.equal(store.allowsMessage('ou_any', 'oc_any'), true);

  process.env.LARK_ALLOWED_USER_IDS = 'ou_old_env';
  mkdirSync(join(root, 'runtime-config'), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      revision: 7,
      allowed_user_ids: ['ou_new_file'],
      allowed_chat_ids: [],
      group_no_mention_chat_ids: [],
    }),
  );
  await store.load();
  assert.equal(store.allowsMessage('ou_old_env', 'oc_other'), false, 'old env allowlist must be ignored');
  assert.equal(store.allowsMessage('ou_new_file', 'oc_other'), true);

  writeFileSync(configPath, JSON.stringify({ version: 99 }));
  await assert.rejects(() => store.load(), /Unsupported access-control\.json version/);
  assert.equal(store.snapshot().revision, 7, 'invalid reload must keep last known-good snapshot');

  const result = await store.mutate({
    action: 'add',
    list: 'group_no_mention_chat_ids',
    value: 'oc_trusted',
    updatedBy: 'ou_owner',
  });
  assert.equal(result.changed, true);
  assert.equal(result.snapshot.revision, 8);
  assert.equal(store.allowsNoMentionChat('oc_trusted'), true);
  assert.equal(existsSync(configPath), true);
  assert.match(readFileSync(configPath, 'utf8'), /oc_trusted/);

  // Dropped: the manage_access_control tool cases (owner-only gate, add/remove/list through the tool,
  // current-chat resolution, audit line) — tools/access-control.ts is not part of the ported set.
} finally {
  delete process.env.LARK_ALLOWED_USER_IDS;
  (appConfig as { ownerOpenId: string | null }).ownerOpenId = originalOwner;
  (appConfig as { auditLogPath: string }).auditLogPath = originalAuditLog;
  accessControlStore.replaceForTest(originalStoreSnapshot);
  rmSync(root, { recursive: true, force: true });
}
});
