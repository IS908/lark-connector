// Entry point. Wires the connector together and owns the process lifecycle; no business logic lives here.
import os from 'node:os';
import path from 'node:path';
import type { LarkChannel as SdkLarkChannel } from '@larksuite/channel';
import { createApp } from './bootstrap/app.js';
import { appConfig } from './config.js';
import { killAllAgentProcesses } from './infra/agents/process-runner.js';
import { acquireLarkInstanceLock } from './infra/lark/instance-lock.js';
import { acquireSingleInstanceLock, registerLockCleanup } from './infra/lark/resource-governance.js';
import { startSdkChannelRuntimeWithRetry } from './infra/lark/sdk-channel-runtime.js';

const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
const SHUTDOWN_WAIT_MS = 8_000;
const say = (line: string): void => { console.error(`[lark-connector] ${line}`); };

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const config = appConfig;
  const app = await createApp({ config });

  say(`data directory: ${config.home}`);
  for (const status of app.registry.statuses()) {
    say(status.available
      ? `agent ${status.id}: available${status.version ? ` (${status.version})` : ''}, tier ${status.sandbox}, ${status.sandboxEnforcement === 'os' ? 'OS sandbox' : 'write boundary is not hard'}, ${status.isolated ? 'isolated from user config' : 'inherits user config'}`
      : `agent ${status.id}: NOT available — ${status.reason ?? 'unknown reason'}`);
  }
  if (!app.registry.statuses().some((s) => s.available)) say('WARNING: no agent is available; every message will get an error reply');
  const access = app.access.snapshot();
  if (access.allowed_user_ids.length === 0 && access.allowed_chat_ids.length === 0) {
    say('WARNING: both allow-lists are empty — anyone who can find this bot can talk to it. Use /access add user <open_id>.');
  }

  if (dryRun) {
    say('dry run: configuration and wiring are fine; not connecting to Feishu');
    return;
  }

  // One instance per data directory, and one per Feishu app: a second long connection on the same
  // app would take events away from the first.
  const homeLock = await acquireLarkInstanceLock(config.home);
  const safeAppId = config.appId.replace(/[^A-Za-z0-9_-]/g, '_');
  const appLock = await acquireSingleInstanceLock(path.join(os.tmpdir(), `lark-connector-${safeAppId}.lock`), { expectedUid: process.getuid?.() });

  await app.housekeeping();
  setInterval(() => { void app.housekeeping(); }, HOUSEKEEPING_INTERVAL_MS).unref();

  let sdkChannel: Pick<SdkLarkChannel, 'disconnect'> | null = null;
  const runtime = startSdkChannelRuntimeWithRetry(app.channel, {
    onConnected: (connected) => {
      sdkChannel = connected;
      say('connected to Feishu; waiting for messages');
    },
    onRetry: (_err, attempt, delayMs) => say(`connection attempt ${attempt} failed; retrying in ${Math.round(delayMs / 1000)}s`),
    onStopped: () => say('connection loop stopped'),
  });

  registerLockCleanup(homeLock, ['SIGINT', 'SIGTERM', 'SIGHUP'], async () => {
    say('shutting down');
    runtime.stop();
    const stopped = app.runner.abortAll();
    if (stopped) {
      say(`stopping ${stopped} running turn(s)`);
      // Give the agent processes their grace period to end; whatever is left is killed on exit below.
      await app.runner.waitIdle(SHUTDOWN_WAIT_MS);
    }
    try {
      await sdkChannel?.disconnect();
    } catch {
      // best effort
    }
    await appLock.release();
  });
  // Last line of defence: agent children run in their own process groups and would otherwise outlive us.
  process.once('exit', () => {
    killAllAgentProcesses();
    void appLock.release();
  });
}

main().catch((err) => {
  // Configuration errors name the variable, never its value.
  say(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
