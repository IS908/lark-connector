// The waiting for the network, run against the real reply sender and the real transport, with a stand-in
// for Feishu that does what Feishu does with a repeated id: it drops the repeat for one hour, and no longer.
// What is counted is what a person in the chat would see.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandHandler } from '../src/app/command-handler.js';
import { createInboundHandlers } from '../src/app/handle-inbound-turn.js';
import type { LarkMessage } from '../src/infra/lark/lark-message.js';
import { createOpenApiLarkTransport } from '../src/infra/lark/lark-transport.js';
import { sendFeishuReply } from '../src/infra/lark/reply-sender.js';
import { makeKit, okRun } from './helpers/runner-kit.js';

const HOUR = 3_600_000;
const T0 = 9_000_000;
type Fate = 'ok' | 'arrives-but-no-answer' | 'no-network';

function feishu(plan: (call: number, clock: number) => Fate, now: () => number) {
  const seen = new Map<string, { at: number; id: string }>();
  const delivered: string[] = [];
  let call = 0;
  const handle = async (req: { data: { uuid: string; content: string; msg_type: string } }) => {
    const fate = plan(++call, now());
    if (fate === 'no-network') throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
    const known = seen.get(req.data.uuid);
    let id: string;
    if (known && now() - known.at < HOUR) id = known.id;
    else {
      id = `om_out_${delivered.length + 1}`;
      seen.set(req.data.uuid, { at: now(), id });
      delivered.push(String(JSON.parse(req.data.content).text ?? req.data.msg_type).slice(0, 5));
    }
    if (fate === 'arrives-but-no-answer') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return { code: 0, data: { message_id: id } };
  };
  return { client: { im: { v1: { message: { reply: handle, create: handle } } } } as never, delivered };
}

async function answer(text: string, plan: (call: number, clock: number) => Fate, offlineFor: number) {
  let clock = T0;
  const kit = await makeKit({ spawn: async () => okRun('sid', text), agents: { a: {} }, env: { LARK_AGENT_RULES_FILE: '' } });
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const server = feishu(plan, () => clock);
  const transport = createOpenApiLarkTransport(server.client);
  const logs: string[] = [];
  const handlers = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: [], revokeAck: () => {}, log: (l) => logs.push(l),
    sendReply: (request) => sendFeishuReply({ client: server.client, transport }, request),
    sleep: async (ms) => { clock += ms; }, now: () => clock, online: async () => clock >= T0 + offlineFor,
  });
  const original = console.error;
  console.error = () => {};
  try {
    await handlers.message({ messageId: 'om_question', chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_user', text: 'hello', currentUserText: 'hello', messageType: 'text', rawContent: '' } as LarkMessage);
  } finally { console.error = original; }
  return { delivered: server.delivered, logs };
}

test('an answer in two parts whose first part arrived is finished hours later without the first part arriving again', async () => {
  const two = `${'alpha '.repeat(600)}\n\n${'omega '.repeat(600)}`;
  const { delivered } = await answer(two, (call, clock) => (call === 1 ? 'ok' : clock < T0 + 3 * HOUR ? 'no-network' : 'ok'), 3 * HOUR);
  assert.deepEqual(delivered, ['alpha', 'omega']);
});

test('an answer that arrived while its confirmation was lost is not sent again hours later, even when the tries right after found no network', async () => {
  const { delivered, logs } = await answer('short answer', (call, clock) => (call === 1 ? 'arrives-but-no-answer' : clock < T0 + 3 * HOUR ? 'no-network' : 'ok'), 3 * HOUR);
  assert.deepEqual(delivered, ['short']);
  assert.ok(logs.some((l) => /was not delivered: it may have arrived/.test(l)), logs.join('\n'));
});

test('the same answer with the network back after twenty minutes is confirmed by a repeat that Feishu drops', async () => {
  const { delivered, logs } = await answer('short answer', (call, clock) => (call === 1 ? 'arrives-but-no-answer' : clock < T0 + HOUR / 3 ? 'no-network' : 'ok'), HOUR / 3);
  assert.deepEqual(delivered, ['short']);
  assert.ok(logs.some((l) => /went out \d+s late/.test(l)), logs.join('\n'));
});
