// Full stack without a network or a real agent: real adapter → real process runner → a fake CLI
// executable that replays a recorded event stream, driven through the turn runner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentTurnRunner } from '../src/app/agent-turn-runner.js';
import { loadConfig } from '../src/config.js';
import { AgentRegistry } from '../src/infra/agents/registry.js';
import { ChatDefaultsStore } from '../src/infra/store/chat-defaults.js';
import { FileSessionStore } from '../src/infra/store/session-store.js';
import { turn } from './helpers/runner-kit.js';

/** An executable that prints a version for --version, otherwise records argv/stdin/env and replays a fixture. */
function fakeCli(dir: string, name: string, fixture: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('${name} 9.9.9'); process.exit(0); }
let stdin = '';
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(path.join(dir, `${name}.call.json`))}, JSON.stringify({ argv: process.argv.slice(2), stdin, hasSecret: 'LARK_APP_SECRET' in process.env, cwd: process.cwd() }));
  process.stdout.write(fs.readFileSync(${JSON.stringify(path.resolve('test/fixtures', fixture))}));
});
`, { mode: 0o755 });
  return file;
}

test('a chat turn through the real codex adapter and a real child process', async () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'e2e-cli-'));
  const cli = fakeCli(home, 'fake-codex', 'codex/turn2-resume-tool.jsonl');
  const config = loadConfig({ LARK_APP_ID: 'x', LARK_APP_SECRET: 'never-reaches-the-child', LARK_CONNECTOR_HOME: home, LARK_AGENT_CODEX_COMMAND: cli, LARK_AGENT_CODEX_MODEL: 'some-model' }, ['codex', 'claude', 'agy']);
  const registry = new AgentRegistry(AgentRegistry.builtin(), { ...config, agents: { ...config.agents, claude: { ...config.agents.claude, enabled: false }, agy: { ...config.agents.agy, enabled: false } } });
  await registry.init();
  assert.deepEqual([registry.status('codex')?.available, registry.status('codex')?.version], [true, 'fake-codex 9.9.9']);

  const chatDefaults = new ChatDefaultsStore(config.chatDefaultsPath);
  await chatDefaults.load();
  const sessions = new FileSessionStore(config.sessionsDir);
  const runner = new AgentTurnRunner({ registry, sessions, chatDefaults, config, env: { PATH: process.env.PATH, LARK_APP_SECRET: 'never-reaches-the-child' } });
  const tools: string[] = [];
  const out = await runner.runChatTurn(turn('oc_e2e', { buildPrompt: () => 'the prompt text', onEvent: (e) => { if (e.kind === 'tool') tools.push(`${e.phase}:${e.name}`); } }));

  assert.deepEqual([out.ok, out.text, out.agentId, out.model], [true, 'BLUE-42\n2', 'codex', 'some-model']);
  assert.deepEqual(tools, ['start:command_execution', 'end:command_execution']);
  const call = JSON.parse(fs.readFileSync(path.join(home, 'fake-codex.call.json'), 'utf8'));
  assert.equal(call.stdin, 'the prompt text');
  assert.equal(call.hasSecret, false);
  assert.equal(call.cwd, path.join(config.agentCwd, 'oc_e2e'));
  assert.deepEqual(call.argv.slice(0, 2), ['exec', '--json']);
  assert.ok(call.argv.includes('some-model'));
  assert.equal((await sessions.get('chat:oc_e2e'))?.sessionId, '01a24043-c827-7bc0-a517-8ac63b03883d');

  await runner.runChatTurn(turn('oc_e2e'));
  const second = JSON.parse(fs.readFileSync(path.join(home, 'fake-codex.call.json'), 'utf8'));
  assert.deepEqual(second.argv.slice(-3), ['resume', '01a24043-c827-7bc0-a517-8ac63b03883d', '-']);
});
