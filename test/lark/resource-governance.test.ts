// Ported from codex-lark-plugin v2.22.0: scripts/resource-governance-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  acquireSingleInstanceLock,
  appendRotatingLine,
  BoundedCache,
  isConnectorProcessCommand,
  stopSingleInstanceLock,
  sweepInbox,
} from '../../src/infra/lark/resource-governance.js';
import { IdentitySession } from '../../src/infra/lark/identity-session.js';
import { LarkChannel } from '../../src/infra/lark/channel.js';
import { BotMessageTracker, LatestMessageTracker } from '../../src/infra/lark/message-trackers.js';
import { appConfig } from '../../src/config.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';
import { isRecordedProcessInstanceActive } from '../../src/infra/lark/process-identity.js';

test('resource-governance smoke', async () => {
/**
 * Resource-governance smoke tests.
 *
 * Covers daemon lock disambiguation, rotating logs, inbox garbage collection,
 * bounded identity sessions, and episode pruning.
 */

let passed = 0;

function tmpRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// An unavailable start-time probe is trusted only during a bounded grace period.
assert.equal(isRecordedProcessInstanceActive(true, 1, null, 29_999, 30_000), true);
assert.equal(isRecordedProcessInstanceActive(true, 1, null, 30_001, 30_000), false);
passed++;

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

async function touchAge(filePath: string, ageMs: number): Promise<void> {
  const when = new Date(Date.now() - ageMs);
  await utimes(filePath, when, when);
}

// 1. Reused PID with a different process start time is treated as stale.
{
  const dir = tmpRoot('resource-lock-reused-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');

  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 99999,
    startedAt: 3333,
    processExists: () => true,
    getProcessStartedAt: async () => 2222,
  });

  const saved = JSON.parse(readFileSync(lockPath, 'utf-8'));
  assert.equal(saved.pid, 99999);
  assert.equal(saved.startedAt, 3333);
  lock.release();
  assert.equal(existsSync(lockPath), false);
  cleanup(dir);
  passed++;
}

// 2. Live process with matching PID and start time rejects a second instance.
{
  const dir = tmpRoot('resource-lock-live-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');

  await assert.rejects(
    acquireSingleInstanceLock(lockPath, {
      pid: 99999,
      startedAt: 3333,
      processExists: () => true,
      getProcessStartedAt: async () => 1111,
    }),
    /Another instance is running/,
  );
  cleanup(dir);
  passed++;
}

// 3. Fresh unparsable locks are treated as in-flight/corrupt, not stale.
{
  const dir = tmpRoot('resource-lock-invalid-fresh-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, '', 'utf-8');

  await assert.rejects(
    acquireSingleInstanceLock(lockPath, {
      pid: 99999,
      startedAt: 3333,
      processExists: () => false,
      getProcessStartedAt: async () => null,
    }),
    /Another instance is running|Could not acquire|initializing|invalid lock/i,
  );
  assert.equal(existsSync(lockPath), true);
  cleanup(dir);
  passed++;
}

// 3a. Unknown process-start identity is bounded by lock age instead of blocking forever.
{
  const dir = tmpRoot('resource-lock-unknown-start-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  await touchAge(lockPath, 60_000);

  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 99999,
    startedAt: 3333,
    processExists: () => true,
    getProcessStartedAt: async () => null,
  });
  lock.release();
  cleanup(dir);
  passed++;
}

// 3aa. A live owner refreshes its lock so a temporary start-time probe failure cannot steal it.
{
  const dir = tmpRoot('resource-lock-heartbeat-');
  const lockPath = join(dir, 'bridge.lock');
  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 12345,
    startedAt: 1111,
    heartbeatIntervalMs: 5,
  });
  await touchAge(lockPath, 60_000);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (Date.now() - statSync(lockPath).mtimeMs < 1_000) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(Date.now() - statSync(lockPath).mtimeMs < 1_000, 'lock heartbeat did not refresh mtime');
  await assert.rejects(
    acquireSingleInstanceLock(lockPath, {
      pid: 99999,
      startedAt: 3333,
      processExists: () => true,
      getProcessStartedAt: async () => null,
    }),
    /Another instance is running/,
  );

  lock.release();
  cleanup(dir);
  passed++;
}

// 3ab. Heartbeats stop touching a lock after its recorded owner identity changes.
{
  const dir = tmpRoot('resource-lock-heartbeat-identity-');
  const lockPath = join(dir, 'bridge.lock');
  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 12345,
    startedAt: 1111,
    heartbeatIntervalMs: 5,
  });
  writeFileSync(lockPath, JSON.stringify({ pid: 54321, startedAt: 2222 }), 'utf-8');
  await touchAge(lockPath, 60_000);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(Date.now() - statSync(lockPath).mtimeMs > 50_000);
  lock.release();
  assert.equal(existsSync(lockPath), true);
  cleanup(dir);
  passed++;
}

// 3b. Unknown takeover-owner identity is likewise bounded by takeover age.
{
  const dir = tmpRoot('resource-lock-unknown-takeover-start-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  await touchAge(lockPath, 60_000);
  mkdirSync(`${lockPath}.takeover`, { recursive: true });
  writeFileSync(
    `${lockPath}.takeover/owner.json`,
    JSON.stringify({ pid: 23456, startedAt: 2222 }),
    'utf-8',
  );
  await touchAge(`${lockPath}.takeover`, 60_000);
  await touchAge(`${lockPath}.takeover/owner.json`, 60_000);

  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 99999,
    startedAt: 3333,
    processExists: () => true,
    getProcessStartedAt: async () => null,
  });
  lock.release();
  cleanup(dir);
  passed++;
}

// 4. Stale takeover markers are recoverable after a crashed takeover owner.
{
  const dir = tmpRoot('resource-lock-stale-takeover-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  mkdirSync(`${lockPath}.takeover`, { recursive: true });
  await touchAge(`${lockPath}.takeover`, 120_000);

  const lock = await acquireSingleInstanceLock(lockPath, {
    pid: 99999,
    startedAt: 3333,
    processExists: () => false,
    getProcessStartedAt: async () => null,
  });

  assert.equal(existsSync(`${lockPath}.takeover`), false);
  lock.release();
  cleanup(dir);
  passed++;
}

// 5. Concurrent stale-lock replacement is atomic: only one caller wins.
{
  for (let i = 0; i < 20; i++) {
    const dir = tmpRoot('resource-lock-race-');
    const lockPath = join(dir, 'bridge.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
    const attempts = await Promise.allSettled([
      acquireSingleInstanceLock(lockPath, {
        pid: 10001,
        startedAt: 3333,
        processExists: (pid) => pid !== 12345,
        getProcessStartedAt: async (pid) => (pid === 10001 ? 3333 : pid === 10002 ? 4444 : null),
      }),
      acquireSingleInstanceLock(lockPath, {
        pid: 10002,
        startedAt: 4444,
        processExists: (pid) => pid !== 12345,
        getProcessStartedAt: async (pid) => (pid === 10001 ? 3333 : pid === 10002 ? 4444 : null),
      }),
    ]);

    const fulfilled = attempts.filter((result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled');
    const rejected = attempts.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    assert.equal(fulfilled.length, 1, `race iteration ${i}: expected one winner`);
    assert.equal(rejected.length, 1, `race iteration ${i}: expected one loser`);
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /Another instance is running/);
    fulfilled[0].value.release();
    assert.equal(existsSync(`${lockPath}.takeover`), false);
    cleanup(dir);
  }
  passed++;
}

// 6. Concurrent stale-takeover cleanup is atomic: only one caller wins.
{
  for (let i = 0; i < 20; i++) {
    const dir = tmpRoot('resource-lock-takeover-race-');
    const lockPath = join(dir, 'bridge.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
    mkdirSync(`${lockPath}.takeover`, { recursive: true });
    writeFileSync(`${lockPath}.takeover/owner.json`, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
    await touchAge(`${lockPath}.takeover`, 120_000);

    const attempts = await Promise.allSettled([
      acquireSingleInstanceLock(lockPath, {
        pid: 10001,
        startedAt: 3333,
        processExists: (pid) => pid !== 12345,
        getProcessStartedAt: async (pid) => (pid === 10001 ? 3333 : pid === 10002 ? 4444 : null),
      }),
      acquireSingleInstanceLock(lockPath, {
        pid: 10002,
        startedAt: 4444,
        processExists: (pid) => pid !== 12345,
        getProcessStartedAt: async (pid) => (pid === 10001 ? 3333 : pid === 10002 ? 4444 : null),
      }),
    ]);

    const fulfilled = attempts.filter((result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled');
    const rejected = attempts.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    assert.equal(fulfilled.length, 1, `takeover race iteration ${i}: expected one winner`);
    assert.equal(rejected.length, 1, `takeover race iteration ${i}: expected one loser`);
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /Another instance is running/);
    fulfilled[0].value.release();
    assert.equal(existsSync(`${lockPath}.takeover`), false);
    cleanup(dir);
  }
  passed++;
}

// Dropped: cases 6a, 6b, 6c (legacy per-app lock files in the shared temp directory) — the port has no
// legacy lock to stay compatible with; test/lark/instance-lock.test.ts covers the data-directory lock.

// 6d. Shared lock takeover markers also reject symlinked directories and owners.
{
  const dir = tmpRoot('resource-lock-takeover-symlink-');
  const lockPath = join(dir, 'bridge.lock');
  const takeoverPath = `${lockPath}.takeover`;
  const targetDir = join(dir, 'takeover-target');
  mkdirSync(targetDir);
  writeFileSync(join(targetDir, 'owner.json'), JSON.stringify({ pid: process.pid }), 'utf8');
  symlinkSync(targetDir, takeoverPath);
  await assert.rejects(
    acquireSingleInstanceLock(lockPath, { expectedUid: process.getuid?.() }),
    /takeover path with unexpected type or owner/i,
  );
  rmSync(takeoverPath);
  mkdirSync(takeoverPath);
  const ownerTarget = join(dir, 'owner-target.json');
  writeFileSync(ownerTarget, JSON.stringify({ pid: process.pid }), 'utf8');
  symlinkSync(ownerTarget, join(takeoverPath, 'owner.json'));
  await assert.rejects(
    acquireSingleInstanceLock(lockPath, { expectedUid: process.getuid?.() }),
    /unsafe takeover owner path/i,
  );
  assert.equal(existsSync(lockPath), false);
  cleanup(dir);
  passed++;
}

// Dropped: case 6e (foreign-owned legacy lock file) — legacy lock compatibility is not ported.

// 6f. Lock and takeover permissions remain private even with a permissive umask.
{
  const previousUmask = process.umask(0);
  const dir = tmpRoot('resource-lock-umask-');
  try {
    const freshLockPath = join(dir, 'fresh-parent', 'bridge.lock');
    const freshLock = await acquireSingleInstanceLock(freshLockPath);
    assert.equal(statSync(join(dir, 'fresh-parent')).mode & 0o777, 0o700);
    assert.equal(statSync(freshLockPath).mode & 0o777, 0o600);
    freshLock.release();

    const staleParent = join(dir, 'stale-parent');
    mkdirSync(staleParent, { mode: 0o700 });
    const staleLockPath = join(staleParent, 'bridge.lock');
    writeFileSync(
      staleLockPath,
      JSON.stringify({ pid: 12345, startedAt: 1111 }),
      { mode: 0o600 },
    );
    let takeoverModes: { directory: number; owner: number } | null = null;
    const takeoverLock = await acquireSingleInstanceLock(staleLockPath, {
      pid: 54321,
      startedAt: 2222,
      processExists: () => {
        const takeoverPath = `${staleLockPath}.takeover`;
        if (existsSync(join(takeoverPath, 'owner.json'))) {
          takeoverModes = {
            directory: statSync(takeoverPath).mode & 0o777,
            owner: statSync(join(takeoverPath, 'owner.json')).mode & 0o777,
          };
        }
        return false;
      },
      getProcessStartedAt: async () => null,
    });
    assert.deepEqual(takeoverModes, { directory: 0o700, owner: 0o600 });
    assert.equal(statSync(staleLockPath).mode & 0o777, 0o600);
    takeoverLock.release();
  } finally {
    process.umask(previousUmask);
    cleanup(dir);
  }
  passed++;
}

// Dropped: the unnumbered "foreign-owned non-regular legacy paths" case — legacy lock compatibility is not ported.

// 7. Rotating logs keep current + configured backups and preserve new writes.
{
  const dir = tmpRoot('resource-log-');
  const logPath = join(dir, 'debug.log');
  await appendRotatingLine(logPath, 'a'.repeat(40) + '\n', { maxBytes: 60, maxFiles: 2 });
  await appendRotatingLine(logPath, 'b'.repeat(40) + '\n', { maxBytes: 60, maxFiles: 2 });
  await appendRotatingLine(logPath, 'c'.repeat(40) + '\n', { maxBytes: 60, maxFiles: 2 });

  assert.equal(readFileSync(logPath, 'utf-8'), 'c'.repeat(40) + '\n');
  assert.equal(readFileSync(`${logPath}.1`, 'utf-8'), 'b'.repeat(40) + '\n');
  assert.equal(readFileSync(`${logPath}.2`, 'utf-8'), 'a'.repeat(40) + '\n');
  cleanup(dir);
  passed++;
}

// 7a. Process matching recognizes the packaged Node entrypoint without accepting lookalikes.
{
  for (const command of [
    'node runtime/index.js',
    '/opt/homebrew/bin/node runtime/index.js',
    '"C:\\Program Files\\nodejs\\node.exe" runtime\\index.js',
  ]) {
    assert.equal(isConnectorProcessCommand(command), true, command);
  }

  for (const command of [
    'python runtime/index.js',
    'node ./runtime/index.js',
    'node other/runtime/index.js',
    'node runtime/index.js.backup',
    'node -e "runtime/index.js"',
    'node helper.js runtime/index.js',
  ]) {
    assert.equal(isConnectorProcessCommand(command), false, command);
  }
  passed++;
}

// 7b. Safe stop sends SIGTERM only to a matching live packaged process and removes its lock after exit.
{
  const dir = tmpRoot('resource-stop-live-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  let alive = true;
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

  const result = await stopSingleInstanceLock(lockPath, {
    waitMs: 10,
    sleepMs: 0,
    processExists: () => alive,
    getProcessStartedAt: async () => 1111,
    getProcessCommand: async () => 'node runtime/index.js',
    killProcess: async (pid, signal) => {
      signals.push({ pid, signal });
      alive = false;
    },
  });

  assert.equal(result.status, 'process_terminated');
  assert.deepEqual(signals, [{ pid: 12345, signal: 'SIGTERM' }]);
  assert.equal(existsSync(lockPath), false);
  cleanup(dir);
  passed++;
}

// 7c. Safe stop refuses a live unrelated process and leaves the lock intact.
{
  const dir = tmpRoot('resource-stop-unrelated-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  let killed = false;

  const result = await stopSingleInstanceLock(lockPath, {
    waitMs: 10,
    sleepMs: 0,
    processExists: () => true,
    getProcessStartedAt: async () => 1111,
    getProcessCommand: async () => '/usr/bin/python unrelated.py',
    killProcess: async () => {
      killed = true;
    },
  });

  assert.equal(result.status, 'unrelated_process');
  assert.equal(killed, false);
  assert.equal(existsSync(lockPath), true);
  cleanup(dir);
  passed++;
}

// 7d. Safe stop removes stale locks only after proving the PID is gone or reused.
{
  const goneDir = tmpRoot('resource-stop-stale-gone-');
  const goneLock = join(goneDir, 'bridge.lock');
  writeFileSync(goneLock, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  const gone = await stopSingleInstanceLock(goneLock, {
    processExists: () => false,
    getProcessStartedAt: async () => null,
    getProcessCommand: async () => null,
  });
  assert.equal(gone.status, 'stale_lock_removed');
  assert.equal(existsSync(goneLock), false);
  cleanup(goneDir);

  const reusedDir = tmpRoot('resource-stop-stale-reused-');
  const reusedLock = join(reusedDir, 'bridge.lock');
  writeFileSync(reusedLock, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');
  const reused = await stopSingleInstanceLock(reusedLock, {
    processExists: () => true,
    getProcessStartedAt: async () => 2222,
    getProcessCommand: async () => '/bin/sleep 100',
  });
  assert.equal(reused.status, 'stale_lock_removed');
  assert.equal(existsSync(reusedLock), false);
  cleanup(reusedDir);
  passed++;
}

// 7e. Safe stop keeps the lock when a matching process ignores SIGTERM.
{
  const dir = tmpRoot('resource-stop-stubborn-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: 1111 }), 'utf-8');

  const result = await stopSingleInstanceLock(lockPath, {
    waitMs: 1,
    sleepMs: 0,
    processExists: () => true,
    getProcessStartedAt: async () => 1111,
    getProcessCommand: async () => 'node --import tsx src/index.ts',
    killProcess: async () => {},
  });

  assert.equal(result.status, 'process_still_running');
  assert.equal(existsSync(lockPath), true);
  cleanup(dir);
  passed++;
}

// 7f. Safe stop refuses unparsable locks because it cannot prove ownership.
{
  const dir = tmpRoot('resource-stop-invalid-');
  const lockPath = join(dir, 'bridge.lock');
  writeFileSync(lockPath, 'not-json-not-pid', 'utf-8');

  const result = await stopSingleInstanceLock(lockPath, {
    processExists: () => false,
    getProcessStartedAt: async () => null,
    getProcessCommand: async () => null,
  });

  assert.equal(result.status, 'invalid_lock');
  assert.equal(existsSync(lockPath), true);
  cleanup(dir);
  passed++;
}

// 8. Concurrent rotating writes keep every line that fits in the retention window.
{
  const dir = tmpRoot('resource-log-concurrent-');
  const logPath = join(dir, 'audit.log');
  const lines = Array.from({ length: 80 }, (_, i) => `line-${String(i).padStart(3, '0')}`);
  await Promise.all(lines.map((line) => appendRotatingLine(logPath, `${line}\n`, { maxBytes: 80, maxFiles: 20 })));

  const retained = [logPath, ...Array.from({ length: 20 }, (_, i) => `${logPath}.${i + 1}`)]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf-8'))
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean);
  assert.deepEqual(new Set(retained), new Set(lines));
  cleanup(dir);
  passed++;
}

// 8a. Previous-month logs archive to gzip files and expired archive months are pruned.
{
  const dir = tmpRoot('resource-log-archive-');
  const logPath = join(dir, 'debug.log');
  await writeFile(logPath, 'june-active\n');
  await writeFile(`${logPath}.1`, 'june-rotated\n');
  const june = new Date(Date.UTC(2026, 5, 15, 12, 0, 0));
  await utimes(logPath, june, june);
  await utimes(`${logPath}.1`, june, june);

  const expiredArchiveDir = join(dir, 'archive', '2025-12');
  mkdirSync(expiredArchiveDir, { recursive: true });
  writeFileSync(join(expiredArchiveDir, 'debug.log.gz'), 'expired', 'utf-8');

  await appendRotatingLine(logPath, 'july-active\n', {
    maxBytes: 1024,
    maxFiles: 2,
    archiveRetentionMonths: 6,
    now: new Date(Date.UTC(2026, 6, 1, 0, 0, 0)),
  });

  assert.equal(readFileSync(logPath, 'utf-8'), 'july-active\n');
  assert.equal(gunzipSync(readFileSync(join(dir, 'archive', '2026-06', 'debug.log.gz'))).toString('utf-8'), 'june-active\n');
  assert.equal(
    gunzipSync(readFileSync(join(dir, 'archive', '2026-06', 'debug.log.1.gz'))).toString('utf-8'),
    'june-rotated\n',
  );
  assert.equal(existsSync(expiredArchiveDir), false);
  cleanup(dir);
  passed++;
}

// 9. Inbox GC removes old files first, then LRU files until under byte cap.
{
  const dir = tmpRoot('resource-inbox-');
  mkdirSync(dir, { recursive: true });
  await writeFile(join(dir, 'old.bin'), Buffer.alloc(5));
  await writeFile(join(dir, 'new-a.bin'), Buffer.alloc(9));
  await writeFile(join(dir, 'new-b.bin'), Buffer.alloc(9));
  await touchAge(join(dir, 'old.bin'), 10_000);
  await touchAge(join(dir, 'new-a.bin'), 2_000);
  await touchAge(join(dir, 'new-b.bin'), 1_000);

  const result = await sweepInbox(dir, { maxAgeMs: 5_000, maxBytes: 10 });
  assert.equal(result.removedOld, 1);
  assert.equal(result.removedForSize, 1);
  assert.deepEqual(await names(dir), ['new-b.bin']);
  cleanup(dir);
  passed++;
}

// 10. Inbox GC treats invalid byte caps as disabled rather than deleting fresh files.
{
  const dir = tmpRoot('resource-inbox-nan-');
  mkdirSync(dir, { recursive: true });
  await writeFile(join(dir, 'fresh-a.bin'), Buffer.alloc(5));
  await writeFile(join(dir, 'fresh-b.bin'), Buffer.alloc(5));

  const result = await sweepInbox(dir, { maxAgeMs: 60_000, maxBytes: Number.NaN });
  assert.equal(result.removedOld, 0);
  assert.equal(result.removedForSize, 0);
  assert.deepEqual(await names(dir), ['fresh-a.bin', 'fresh-b.bin']);
  cleanup(dir);
  passed++;
}

// 11. Inbox GC reports failed old-file deletions instead of counting them as removed.
{
  const dir = tmpRoot('resource-inbox-unlink-fail-');
  mkdirSync(dir, { recursive: true });
  const oldPath = join(dir, 'old.bin');
  await writeFile(oldPath, Buffer.alloc(5));
  await touchAge(oldPath, 10_000);
  await chmod(dir, 0o555);
  try {
    const result = await sweepInbox(dir, { maxAgeMs: 5_000, maxBytes: 10 });
    assert.equal(result.removedOld, 0);
    assert.equal(result.removedBytes, 0);
    assert.equal(result.keptBytes, 5);
    assert.equal(result.errors, 1);
    assert.equal(existsSync(oldPath), true);
  } finally {
    await chmod(dir, 0o755).catch(() => undefined);
    cleanup(dir);
  }
  passed++;
}

// 12. BotMessageTracker treats invalid/non-positive caps as disabled storage.
{
  const tracker = new BotMessageTracker(-1);
  tracker.add('om_bot');
  assert.equal(tracker.has('om_bot'), false);
  passed++;
}

// 13. IdentitySession enforces an LRU cap in addition to TTL cleanup.
{
  const s = new IdentitySession(() => null, 60_000, 2);
  s.setCaller('chat-a', undefined, 'ou_a');
  s.setCaller('chat-b', undefined, 'ou_b');
  s.setCaller('chat-c', undefined, 'ou_c');
  assert.equal(s._size(), 2);
  assert.equal(s.getCaller('chat-a'), null);
  assert.equal(s.getCaller('chat-b'), 'ou_b');
  assert.equal(s.getCaller('chat-c'), 'ou_c');
  passed++;
}

// 14. IdentitySession normalizes invalid caps instead of becoming unbounded.
{
  const s = new IdentitySession(() => null, Number.NaN, Number.NaN);
  for (let i = 0; i < 5001; i++) {
    s.setCaller(`chat-${i}`, undefined, `ou_${i}`);
  }
  assert.equal(s._size(), 5000);
  passed++;
}

// Dropped: cases 15 and 16 (episode pruning) — the memory store is not part of the ported set.

// 17. LatestMessageTracker enforces TTL and true LRU cap without losing fresh route data.
{
  const tracker = new LatestMessageTracker(50, 2);
  tracker.record('chat-a', { messageId: 'm-a', timestamp: Date.now() });
  tracker.record('chat-b', { messageId: 'm-b', timestamp: Date.now() });
  assert.equal(tracker.getLatest('chat-a')?.messageId, 'm-a');
  tracker.record('chat-c', { messageId: 'm-c', timestamp: Date.now() });
  assert.equal(tracker.getLatest('chat-a')?.messageId, 'm-a');
  assert.equal(tracker.getLatest('chat-b')?.messageId, undefined);
  assert.equal(tracker.getLatest('chat-c')?.messageId, 'm-c');
  tracker.record('chat-expire', { messageId: 'm-old', timestamp: Date.now() - 1000 });
  assert.equal(tracker.getLatest('chat-expire')?.messageId, undefined);
  passed++;
}

// 18. LatestMessageTracker treats non-positive caps as disabled storage.
{
  const tracker = new LatestMessageTracker(60_000, -1);
  tracker.record('chat-disabled', { messageId: 'm-disabled', timestamp: Date.now() });
  assert.equal(tracker.getLatest('chat-disabled')?.messageId, undefined);
  passed++;
}

// 19. Reply sending auto-fills reply_to from the latest-message tracker.
{
  const calls: any[] = [];
  const client = {
    im: {
      v1: {
        message: {
          reply: async (args: any) => {
            calls.push({ method: 'reply', args });
            return { data: { message_id: 'om_bot_reply' } };
          },
          create: async (args: any) => {
            calls.push({ method: 'create', args });
            return { data: { message_id: 'om_bot_create' } };
          },
        },
      },
    },
  };
  const tracker = new LatestMessageTracker(60_000, 2);
  tracker.record('oc_auto_reply', { messageId: 'om_user_source', timestamp: Date.now() });
  tracker.record('oc_auto_reply', { messageId: 'om_thread_source', threadId: 'omt_thread_1', timestamp: Date.now() });

  const result = await sendFeishuReply(
    { client: client as any, latestMessageTracker: tracker },
    { chat_id: 'oc_auto_reply', text: 'hello' },
  );

  assert.equal(result.sentCount, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'reply');
  assert.equal(calls[0].args.path.message_id, 'om_user_source');

  const threadResult = await sendFeishuReply(
    { client: client as any, latestMessageTracker: tracker },
    { chat_id: 'oc_auto_reply', thread_id: 'omt_thread_1', text: 'thread hello' },
  );
  assert.equal(threadResult.sentCount, 1);
  assert.equal(calls[1].method, 'reply');
  assert.equal(calls[1].args.path.message_id, 'om_thread_source');
  passed++;
}

// 20. LarkChannel falls back to group visibility once chat-type cache entries are evicted.
{
  const oldSize = appConfig.chatTypeCacheSize;
  (appConfig as any).chatTypeCacheSize = 1;
  try {
    const channel = new LarkChannel();
    (channel as any).chatTypeCache.set('oc_private', 'p2p');
    assert.equal(channel.isPrivateChat('oc_private'), true);
    (channel as any).chatTypeCache.set('oc_group', 'group');
    assert.equal(channel.isPrivateChat('oc_private'), false);
    assert.equal(channel.isPrivateChat('oc_group'), false);
  } finally {
    (appConfig as any).chatTypeCacheSize = oldSize;
  }
  passed++;
}

// 21. BoundedCache keeps most-recently-used entries.
{
  const cache = new BoundedCache<string, string>(2);
  cache.set('a', '1');
  cache.set('b', '2');
  assert.equal(cache.get('a'), '1');
  cache.set('c', '3');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), '1');
  assert.equal(cache.get('c'), '3');
  passed++;
}

// Dropped: case 22 (saveEpisode auto-prune) — the memory store is not part of the ported set.
});
