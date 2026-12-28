import fs from 'node:fs';
import { appConfig } from '../../src/config.js';
import { registerJobFollowUp } from '../../src/app/job-follow-up.js';
import { JobRunner, type JobDelivery, type JobReport } from '../../src/app/job-runner.js';
import type { Job } from '../../src/infra/jobs/job-contracts.js';
import { createInitialJobRuntime, writeJob } from '../../src/infra/jobs/job-store.js';
import type { FakeAdapterOptions } from '../helpers/fake-adapter.js';
import { makeKit, type SpawnFn } from '../helpers/runner-kit.js';

let seq = 0;
/** Writes a job file directly, so tests control `next_run_at` and the runtime fields. */
export async function seedJob(over: { meta?: Partial<Job['meta']>; runtime?: Partial<Job['runtime']> } = {}): Promise<Job> {
  const id = over.meta?.id ?? `job-${process.pid}-${++seq}`;
  const job: Job = {
    meta: {
      id, revision: 1, name: `Report ${id}`, type: 'prompt', schedule: '*/5 * * * *', schedule_human: 'every 5m', timezone: 'UTC',
      prompt: 'Summarise open issues.', target_chat_id: 'oc_target_chat', origin_chat_id: 'oc_target_chat', agent: 'a', status: 'active',
      created_by: 'ou_creator', created_at: new Date('2026-01-01T00:00:00Z').toISOString(), ...over.meta,
    },
    runtime: { ...createInitialJobRuntime(new Date('2026-01-01T00:05:00Z').toISOString()), ...over.runtime },
  };
  await writeJob(job);
  return job;
}

/** Waits for a condition instead of a fixed delay, so a loaded machine does not fail the test. */
export async function until(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`not reached in time: ${what}`);
}

export interface Delivered { jobId: string; report: JobReport }

export async function jobKit(spawn: SpawnFn, opts: {
  agents?: Record<string, FakeAdapterOptions>; env?: Record<string, string>;
  deliver?: (job: Job, report: JobReport) => Promise<{ status: 'sent' | 'failed' | 'target-gone'; error?: string; messageIds?: string[] }>;
  /** Keep the job files of the previous kit: a second runner over the same files stands for a restarted process. */
  keepJobs?: boolean; loadRules?: () => Promise<string | null>; mayRun?: (job: Job) => boolean; creatorLeft?: (job: Job) => Promise<boolean>; now?: () => number;
  /** The delivery shows the images a report names in place. */
  inlineImages?: boolean;
} = {}) {
  // Job files live in one directory per test process; every kit starts from an empty one.
  if (!opts.keepJobs) fs.rmSync(appConfig.jobsDir, { recursive: true, force: true });
  const kit = await makeKit({ spawn, agents: opts.agents ?? { a: {}, b: {} }, env: opts.env });
  const delivered: Delivered[] = [];
  const delivery: JobDelivery = {
    deliver: async (job, report) => { delivered.push({ jobId: job.meta.id, report }); return opts.deliver ? opts.deliver(job, report) : { status: 'sent' }; },
  };
  const sleeps: number[] = [];
  const logs: string[] = [];
  const jobRunner = new JobRunner({
    config: kit.config, runner: kit.runner, registry: kit.registry, delivery, log: (l) => logs.push(l),
    followUp: (input) => registerJobFollowUp(kit.sessions, input),
    sleep: async (ms) => { sleeps.push(ms); },
    ...(opts.loadRules ? { loadRules: opts.loadRules } : {}), ...(opts.mayRun ? { mayRun: opts.mayRun } : {}), ...(opts.creatorLeft ? { creatorLeft: opts.creatorLeft } : {}), ...(opts.now ? { now: opts.now } : {}),
    ...(opts.inlineImages ? { inlineImages: true } : {}),
  });
  return { kit, jobRunner, delivered, sleeps, logs, jobsDir: appConfig.jobsDir };
}
