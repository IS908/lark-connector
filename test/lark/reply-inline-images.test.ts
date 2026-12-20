import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-inline-images-'));
const image = (name: string): string => { const p = path.join(dir, name); fs.writeFileSync(p, `bytes of ${name}`); return p; };

function mockClient(opts: { failCards?: boolean; failUploadOf?: string } = {}) {
  const calls: Array<{ method: string; data: any }> = [];
  const uploads: string[] = [];
  const client = {
    im: {
      v1: {
        message: {
          create: async (args: any) => {
            if (opts.failCards && args.data.msg_type === 'interactive') throw new Error('card refused');
            calls.push({ method: 'create', data: args.data });
            return { data: { message_id: `om_created_${calls.length}` } };
          },
          reply: async (args: any) => {
            if (opts.failCards && args.data.msg_type === 'interactive') throw new Error('card refused');
            calls.push({ method: 'reply', data: args.data });
            return { data: { message_id: `om_replied_${calls.length}` } };
          },
        },
        messageReaction: { create: async () => {}, delete: async () => {} },
        image: {
          create: async (args: any) => {
            const content = String(args.data.image);
            if (opts.failUploadOf && content.includes(opts.failUploadOf)) throw new Error('upload refused');
            uploads.push(content);
            return { data: { image_key: `img_v3_${uploads.length}` } };
          },
        },
      },
    },
  };
  return { client: client as any, calls, uploads };
}

const elementsOf = (call: { data: any }): any[] => JSON.parse(call.data.content).body.elements;

test('an answer with a table and a picture is one card: the picture is uploaded and sits where it was written', async () => {
  const { client, calls, uploads } = mockClient();
  const chart = image('chart.png');
  const text = `Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![PE curve](${chart})\n\nOutro`;
  const result = await sendFeishuReply({ client }, { chat_id: 'oc_1', text, reply_to: 'om_in', runtimeFooter: 'a · 3s', inlineImages: [{ target: chart, path: chart }] });
  assert.equal(result.isError, undefined);
  assert.equal(result.sentCount, 1);
  assert.deepEqual(uploads, ['bytes of chart.png']);
  assert.deepEqual(calls.map((c) => c.data.msg_type), ['interactive']);
  const elements = elementsOf(calls[0]);
  assert.deepEqual(elements.map((el) => el.tag), ['markdown', 'table', 'img', 'markdown', 'markdown']);
  assert.equal(elements[2].img_key, 'img_v3_1');
  assert.equal(elements[2].alt.content, 'PE curve');
  assert.doesNotMatch(calls[0].data.content, new RegExp(path.basename(dir)), 'the local path stays on the machine');
});

test('a short answer that would be plain text becomes a card when it shows a picture', async () => {
  const { client, calls } = mockClient();
  const chart = image('short.png');
  await sendFeishuReply({ client }, { chat_id: 'oc_1', text: `Here it is:\n![chart](${chart})`, inlineImages: [{ target: chart, path: chart }] });
  assert.deepEqual(calls.map((c) => c.data.msg_type), ['interactive']);
  assert.deepEqual(elementsOf(calls[0]).map((el) => el.tag), ['markdown', 'img']);

  // Without the images nothing changes: the same words stay a plain text message.
  const plain = mockClient();
  await sendFeishuReply({ client: plain.client }, { chat_id: 'oc_1', text: 'Here it is.' });
  assert.deepEqual(plain.calls.map((c) => c.data.msg_type), ['text']);
});

test('an image that was refused or fails to upload leaves a note; the rest of the answer goes out with the other pictures', async () => {
  const { client, calls, uploads } = mockClient({ failUploadOf: 'broken.png' });
  const good = image('good.png');
  const broken = image('broken.png');
  const text = `# Report\n\n![ok](${good})\n\n![broken one](${broken})\n\n![refused one](/elsewhere/secret.png)\n\nEnd`;
  const result = await sendFeishuReply({ client }, {
    chat_id: 'oc_1', text,
    inlineImages: [{ target: good, path: good }, { target: broken, path: broken }, { target: '/elsewhere/secret.png' }],
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(uploads, ['bytes of good.png']);
  const elements = elementsOf(calls[0]);
  assert.deepEqual(elements.map((el) => el.tag), ['markdown', 'img', 'markdown']);
  assert.match(elements[2].content, /_\[图片未能发送：broken one\]_[\s\S]*_\[图片未能发送：refused one\]_[\s\S]*End/);
});

test('when the card cannot be sent the text goes out plain and the pictures follow as image messages', async () => {
  const { client, calls } = mockClient({ failCards: true });
  const chart = image('fallback.png');
  const result = await sendFeishuReply({ client }, {
    chat_id: 'oc_1', text: `# Report\n\n![chart](${chart})\n\nEnd`, reply_to: 'om_in', inlineImages: [{ target: chart, path: chart }],
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls.map((c) => c.data.msg_type), ['text', 'image']);
  assert.deepEqual(JSON.parse(calls[1].data.content), { image_key: 'img_v3_1' });
  assert.equal(result.sentCount, 2);
});

test('the plain text that stands in for a card names its pictures by their caption, never by where the file lies', async () => {
  const { client, calls } = mockClient({ failCards: true, failUploadOf: 'broken.png' });
  const chart = image('trend.png');
  const broken = image('broken.png');
  const code = '```\n![kept](' + chart + ')\n```';
  await sendFeishuReply({ client }, {
    chat_id: 'oc_1', reply_to: 'om_in',
    text: `# Report\n\n![weekly trend](${chart})\n\nand ![](${broken}) here\n\n${code}\n\nEnd`,
    inlineImages: [{ target: chart, path: chart }, { target: broken, path: broken }],
  });
  const text = JSON.parse(calls[0].data.content).text as string;
  assert.equal(calls[0].data.msg_type, 'text');
  assert.match(text, /\[图片：weekly trend\]/);
  assert.match(text, /图片未能发送：broken\.png/);
  assert.match(text, /End/);
  // What the answer shows as code is the answer's own text and stays as written.
  assert.equal(text.split(dir).length - 1, 1, `only the code block still names the directory: ${text.replaceAll(dir, '<dir>')}`);
});

test('a message that must be plain text never uploads anything', async () => {
  const { client, calls, uploads } = mockClient();
  const chart = image('fixed.png');
  await sendFeishuReply({ client }, { chat_id: 'oc_1', text: `Fixed text ![chart](${chart})`, format: 'text', inlineImages: [{ target: chart, path: chart }] });
  assert.deepEqual(uploads, []);
  assert.deepEqual(calls.map((c) => c.data.msg_type), ['text']);
});
