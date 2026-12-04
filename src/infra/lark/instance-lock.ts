// Ported from codex-lark-plugin v2.22.0: src/instance-lock.ts
import path from 'node:path';
import { appConfig } from '../../config.js';
import {
  acquireSingleInstanceLock,
  stopSingleInstanceLock,
  type SingleInstanceLockHandle,
  type StopSingleInstanceLockResult,
} from './resource-governance.js';

const LARK_INSTANCE_LOCK_NAME = '.instance.lock';

// Sessions, inbox and logs live in the data directory, so the process lock
// covers one data directory: a second instance on the same home is refused.
export const LARK_INSTANCE_LOCK_PATH = path.join(appConfig.home, LARK_INSTANCE_LOCK_NAME);
const liveLocks = new WeakSet<SingleInstanceLockHandle>();

export function isLarkInstanceLockHeld(lock: SingleInstanceLockHandle | null, stateRoot: string): lock is SingleInstanceLockHandle {
  return !!lock && liveLocks.has(lock) && lock.path === path.join(stateRoot, LARK_INSTANCE_LOCK_NAME);
}

export async function acquireLarkInstanceLock(
  stateRoot = appConfig.home,
): Promise<SingleInstanceLockHandle> {
  const lockPath = path.join(stateRoot, LARK_INSTANCE_LOCK_NAME);
  const acquired = await acquireSingleInstanceLock(lockPath, { expectedUid: process.getuid?.() });
  const handle: SingleInstanceLockHandle = {
    path: lockPath,
    pid: process.pid,
    startedAt: acquired.startedAt,
    release: () => {
      liveLocks.delete(handle);
      acquired.release();
    },
  };
  liveLocks.add(handle);
  return handle;
}

export async function stopLarkInstances(
  stateRoot = appConfig.home,
): Promise<StopSingleInstanceLockResult[]> {
  const lockPath = path.join(stateRoot, LARK_INSTANCE_LOCK_NAME);
  return [await stopSingleInstanceLock(lockPath, { expectedUid: process.getuid?.() })];
}
