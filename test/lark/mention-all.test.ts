// What an agent writes is sent as it is, and Feishu reads `<at user_id="all">` in it as a mention of
// everyone in the chat. An agent that was talked into it, or that quotes a web page, must not be able
// to notify a whole group.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenApiLarkTransport } from '../../src/infra/lark/lark-transport.js';
import { withoutMentionAll } from '../../src/infra/lark/outbound-mentions.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

function setup() {
  const sent: string[] = [];
  const take = async (req: { data: { content: string } }) => { sent.push(req.data.content); return { code: 0, data: { message_id: `om_${sent.length}` } }; };
  const client = { im: { v1: { message: { reply: take, create: take, update: take, patch: take }, chatMembers: { get: async () => ({ data: { items: [] } }) } } } } as never;
  return { client, transport: createOpenApiLarkTransport(client), sent };
}
const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
};

test('a mention of everyone is turned into plain words, in every way it can be written', () => {
  for (const tag of [
    '<at user_id="all">所有人</at>', "<at user_id='all'>everyone</at>", '<at id=all></at>', '<at id="all"></at>', '<AT USER_ID="ALL">x</AT>',
    '<at  user_id = "all" >所有人</at>', '<at open_id="all"></at>', '<at id=all/>',
  ]) {
    const out = withoutMentionAll(`before ${tag} after`) as string;
    assert.doesNotMatch(out, /<at/i, tag);
    assert.match(out, /^before @\S+ after$/, `${tag} -> ${out}`);
  }
  // The same inside the text of a card, where the quotes are escaped.
  assert.doesNotMatch(JSON.stringify(withoutMentionAll({ elements: [{ tag: 'markdown', content: 'x <at id=all></at> <at user_id="all">a</at>' }] })), /<at/);
  assert.doesNotMatch(withoutMentionAll('{"text":"<at user_id=\\"all\\">所有人</at> hi"}') as string, /<at/);
});

test('a mention of one person is left alone', () => {
  const one = 'hello <at user_id="ou_alice">Alice</at> and <at id=ou_bob></at>, also call me at 5, allow all';
  assert.equal(withoutMentionAll(one), one);
});

test('an answer that names everyone reaches the chat without notifying everyone, as text and as a card', async () => {
  const { client, transport, sent } = setup();
  await quietly(() => sendFeishuReply({ client, transport }, { chat_id: 'oc_group', text: 'done <at user_id="all">所有人</at>', format: 'text' }));
  await quietly(() => sendFeishuReply({ client, transport }, { chat_id: 'oc_group', text: '# Report\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<at id=all></at> please read', format: 'card' }));
  assert.equal(sent.length, 2);
  for (const content of sent) assert.doesNotMatch(content, /<at[^>]*all/i, content.slice(0, 300));
  assert.match(sent[0], /@所有人/);
});

test('a message that is rewritten later is checked the same way', async () => {
  const { transport, sent } = setup();
  await quietly(() => transport.editMessage({ messageId: 'om_1', text: 'progress <at user_id="all">所有人</at>' }));
  await quietly(() => transport.updateCard({ messageId: 'om_1', card: { elements: [{ tag: 'markdown', content: '<at id=all></at>' }] } }));
  assert.equal(sent.length, 2);
  for (const content of sent) assert.doesNotMatch(content, /<at[^>]*all/i, content);
});
