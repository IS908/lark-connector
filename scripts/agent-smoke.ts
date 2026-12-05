// Real-CLI smoke test for one adapter: a first turn, then a resumed turn that must recall a code word.
// Usage: node --import tsx scripts/agent-smoke.ts <agentId> [--record <dir>]
// Runs in a throwaway directory at the read-only tier. Exit code 1 if the resumed turn forgot the code word.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapter, AgentEvent, AgentEventParser, AgentTurnRequest } from '../src/ports/agent.js';
import { buildChildEnv, runAgentProcess } from '../src/infra/agents/process-runner.js';

const [agentId, flag, recordDir] = process.argv.slice(2);
if (!agentId) {
  console.error('usage: agent-smoke.ts <agentId> [--record <dir>]');
  process.exit(2);
}
const mod = (await import(`../src/infra/agents/${agentId}.js`)) as Record<string, AgentAdapter>;
const adapter = mod[`${agentId}Adapter`];
if (!adapter) {
  console.error(`no adapter export "${agentId}Adapter"`);
  process.exit(2);
}
const record = flag === '--record' && recordDir ? path.resolve(recordDir) : null;
if (record) fs.mkdirSync(record, { recursive: true });

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `agent-smoke-${agentId}-`));
const show = (e: AgentEvent): void => console.error(`  ${JSON.stringify(e).slice(0, 220)}`);

function recording(parser: AgentEventParser, file: string | null): AgentEventParser {
  if (!file) return parser;
  return { push: (line) => { fs.appendFileSync(file, `${line}\n`); return parser.push(line); }, finish: (exit) => parser.finish(exit) };
}

async function turn(n: number, prompt: string, resumeSessionId: string | null): Promise<{ text: string; sessionId: string | null; ok: boolean }> {
  const req: AgentTurnRequest = {
    prompt, cwd, resumeSessionId, model: null, sandbox: 'read-only', imagePaths: [], extraWritableDirs: [], extraReadableDirs: [],
    inheritUserConfig: false, scratchDir: cwd, command: null, env: buildChildEnv(process.env, {}), deniedReadPaths: [],
  };
  console.error(`turn ${n}: ${adapter.buildInvocation(req).args.filter((a) => a !== prompt).join(' ')}`);
  const result = await runAgentProcess({
    invocation: adapter.buildInvocation(req), cwd, timeoutMs: 180_000, onEvent: show,
    parser: recording(adapter.createEventParser(req), record ? path.join(record, `turn${n}.jsonl`) : null),
  });
  const session = result.events.find((e) => e.kind === 'session');
  const final = result.events.find((e) => e.kind === 'result');
  const ok = final?.kind === 'result' && final.ok;
  if (!ok) {
    console.error(`  exit=${result.exitCode} timedOut=${result.timedOut} failure=${adapter.classifyFailure({ code: result.exitCode, stderrTail: result.stderrTail, stdoutTail: result.stdoutTail })}`);
    console.error(`  stderr: ${result.stderrTail.slice(-300)}`);
  }
  return { ok, text: final?.kind === 'result' ? final.text ?? '' : '', sessionId: session?.kind === 'session' ? session.sessionId : resumeSessionId };
}

const first = await turn(1, 'Remember this code word: BLUE-42. Reply with exactly: OK', null);
if (!first.ok || !first.sessionId) {
  console.error('FAIL: first turn did not succeed or produced no session id');
  process.exit(1);
}
const second = await turn(2, 'What was the code word? Reply with only the word.', first.sessionId);
const pass = second.ok && second.text.includes('BLUE-42');
console.error(pass ? `PASS: ${agentId} resumed session ${first.sessionId}` : `FAIL: resumed turn answered ${JSON.stringify(second.text)}`);
process.exit(pass ? 0 : 1);
