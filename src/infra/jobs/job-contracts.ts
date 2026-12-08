// Ported from codex-lark-plugin v2.22.0: src/job-contracts.ts
import type { CronJobDiagnosticSnapshot } from './cronjob-diagnostic-contracts.js';

export interface JobMeta {
  id: string;
  /** Monotonic semantic-definition revision. Runtime projection never changes it. */
  revision: number;
  name: string;
  type: 'prompt' | 'message';
  schedule: string;
  schedule_human: string;
  /** IANA timezone used to evaluate this job's cron expression. */
  timezone?: string;
  prompt?: string;
  content?: string;
  msg_type?: string;
  /** Chat that receives the job output. Used by scheduler delivery + list_jobs visibility filter. */
  target_chat_id: string;
  /** Where the job was created (debug/audit). For legacy jobs, backfilled from target_chat_id. */
  origin_chat_id: string;
  /** Id of the agent that runs this job. Files written before this field existed are read with the default agent. */
  agent: string;
  /** Optional model override for prompt-type jobs, free text as the user gave it. Empty means the agent's default model. */
  model?: string;
  status: 'active' | 'paused';
  created_by: string;
  created_at: string;
}

export interface JobRuntime {
  last_run_at: string | null;
  next_run_at: string;
  run_count: number;
  last_error: string | null;
  /** Latest scheduler run id, derived from the scheduler fire timestamp. */
  run_id?: string | null;
  /** Latest run lifecycle status. */
  /** 'queued': claimed, waiting for its turn, nothing has run yet. 'started': the run began; its outcome is unknown until it is replaced. */
  run_status?: 'queued' | 'started' | 'success' | 'failed' | null;
  /** Whether the latest run produced user-visible output/report text. */
  output_status?: 'empty' | 'generated' | null;
  /** Latest Feishu delivery status for the generated output/report. */
  delivery_status?: 'pending' | 'sending' | 'sent' | 'failed' | null;
  /** Latest report or error-report payload for operator debugging. */
  report?: string | null;
  /** Latest report category, e.g. job_result or error_report. */
  report_type?: string | null;
  /** Who ran the latest report, as `agent:model` with the model the agent itself named. */
  report_ran_by?: string | null;
  /** What the conversation of the run behind the latest report holds, as shown in the report's footer. */
  report_context?: string | null;
  /** Latest delivery error, kept separate from execution last_error. */
  delivery_error?: string | null;
  /** Latest structured cronjob execution diagnostics. */
  diagnostics?: CronJobDiagnosticSnapshot | null;
}

/** One job as stored on disk: `<jobsDir>/<id>.json`. */
export interface Job {
  meta: JobMeta;
  runtime: JobRuntime;
}

/** The reference's name for {@link Job}. */
export type JobFile = Job;
