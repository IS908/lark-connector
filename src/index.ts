// Entry point. Wires the connector together and owns the process lifecycle; no business logic lives here.
import os from 'node:os';
import path from 'node:path';
import type { LarkChannel as SdkLarkChannel } from '@larksuite/channel';
import { chatAreas } from './app/agent-turn-runner.js';
import { createApp } from './bootstrap/app.js';
import { noticeUnexpectedEnd, type ExitNotice } from './bootstrap/exit-notice.js';
import { appConfig } from './config.js';
import { killAllAgentProcesses } from './infra/agents/process-runner.js';
import { acquireLarkInstanceLock } from './infra/lark/instance-lock.js';
import { acquireSingleInstanceLock, registerLockCleanup } from './infra/lark/resource-governance.js';
import { startSdkChannelRuntimeWithRetry } from './infra/lark/sdk-channel-runtime.js';

const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
const SHUTDOWN_WAIT_MS = 8_000;
const JOB_DELIVERY_WAIT_MS = 5_000;
const DISCONNECT_WAIT_MS = 5_000;
const say = (line: string): void => { console.error(`[lark-connector] ${line}`); };
let exitNotice: ExitNotice | null = null;

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const config = appConfig;
  const app = await createApp({ config });

  say(`data directory: ${config.home}`);
  for (const status of app.registry.statuses()) {
    say(status.available
      ? `agent ${status.id}: available${status.version ? ` (${status.version})` : ''}, tier ${status.sandbox}, ${status.sandboxEnforcement === 'os' ? 'OS sandbox' : 'write boundary is not hard'}, ${status.isolated ? 'isolated from user config' : 'inherits user config'}, ${status.readDeny === 'enforced' ? 'cannot read connector files or other chats\' files' : 'CAN read connector files and other chats\' files'}`
      : `agent ${status.id}: NOT available — ${status.reason ?? 'unknown reason'}`);
  }
  if (!app.registry.statuses().some((s) => s.available)) say('WARNING: no agent is available; every message will get an error reply');
  if (!chatAreas(config).includes(config.agentCwd)) {
    say(`WARNING: LARK_AGENT_CWD (${config.agentCwd}) contains the home or data directory, so chats' work directories are NOT kept apart from each other`);
  }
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
  // From here on the process is meant to stay until it is told to stop; an end that comes otherwise is said.
  exitNotice = noticeUnexpectedEnd(process, say);

  let sdkChannel: Pick<SdkLarkChannel, 'disconnect'> | null = null;
  let schedulerStarted = false;
  const runtime = startSdkChannelRuntimeWithRetry(app.channel, {
    onConnected: (connected) => {
      sdkChannel = connected;
      say('connected to Feishu; waiting for messages');
      // Scheduled jobs start once reports can be delivered, and only once: a reconnect does not start them again.
      if (app.jobs && !schedulerStarted) {
        schedulerStarted = true;
        void app.jobs.scheduler.start().then(() => say('scheduled jobs: scanning'), (err) => say(`scheduled jobs failed to start: ${err instanceof Error ? err.message : String(err)}`));
      }
    },
    onRetry: (_err, attempt, delayMs) => say(`connection attempt ${attempt} failed; retrying in ${Math.round(delayMs / 1000)}s`),
    onStopped: () => say('connection loop stopped'),
  });

  registerLockCleanup(homeLock, ['SIGINT', 'SIGTERM', 'SIGHUP'], async () => {
    say('shutting down');
    exitNotice?.expected();
    runtime.stop();
    // No new job runs from here on; what was waiting stays queued for the next start.
    app.jobs?.scheduler.stop();
    app.jobs?.runner.stop();
    app.memory?.service.stop();
    const stopped = app.runner.abortAll();
    if (stopped) {
      say(`stopping ${stopped} running turn(s)`);
      // Give the agent processes their grace period to end; whatever is left is killed on exit below.
      await app.runner.waitIdle(SHUTDOWN_WAIT_MS);
    }
    // A thinking bubble nobody closes goes on showing as running: the ones still open are closed, within a few seconds.
    await app.closeProgress();
    // A report that is on its way out gets a moment to arrive; one that does not make it is sent again on the next start.
    if (app.jobs) await Promise.race([app.jobs.runner.idle(), new Promise((resolve) => setTimeout(resolve, JOB_DELIVERY_WAIT_MS))]);
    try {
      // Disconnecting waits for what each chat is in the middle of; one request that gets no answer must
      // not keep the process from ending.
      const pending = sdkChannel as Pick<SdkLarkChannel, 'disconnect'> | null;
      if (pending) await Promise.race([pending.disconnect(), new Promise((resolve) => setTimeout(resolve, DISCONNECT_WAIT_MS))]);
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
  exitNotice?.expected();
  process.exit(1);
});
