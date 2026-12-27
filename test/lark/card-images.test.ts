import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCards, localImageTargets } from '../../src/infra/lark/feishu-card.js';

const elementsOf = (cards: object[]): any[] => cards.flatMap((card: any) => card.body.elements);
const shape = (cards: object[]): string[] => elementsOf(cards).map((el) => (el.tag === 'img' ? `img:${el.img_key}` : el.tag));

const REPORT = [
  '#### Valuation',
  'Lead-in text.',
  '',
  '| Basis | PE |',
  '| --- | --- |',
  '| TTM | 7.0x |',
  '',
  '![PE curve](/work/pe.png)',
  '',
  'Closing text.',
].join('\n');

test('text, a table and a picture go out as one card, in the order they were written', () => {
  const cards = buildCards(REPORT, { footer: 'note', images: new Map([['/work/pe.png', 'img_v3_pe']]) });
  assert.equal(cards.length, 1);
  assert.deepEqual(shape(cards), ['markdown', 'table', 'img:img_v3_pe', 'markdown', 'markdown']);
  const [lead, , image, closing, footer] = elementsOf(cards);
  assert.match(lead.content, /Lead-in text\./);
  assert.deepEqual(image, { tag: 'img', img_key: 'img_v3_pe', alt: { tag: 'plain_text', content: 'PE curve' }, scale_type: 'fit_horizontal', preview: true });
  assert.equal(closing.content, 'Closing text.');
  assert.equal(footer.content, 'note');
  assert.doesNotMatch(JSON.stringify(cards), /\/work\/pe\.png/, 'the local path does not reach the chat');
});

test('without a key for it a local image is dropped from the text, as before', () => {
  const cards = buildCards(REPORT);
  assert.deepEqual(shape(cards), ['markdown', 'table', 'markdown']);
  assert.doesNotMatch(JSON.stringify(cards), /pe\.png|PE curve/);
});

test('an image that could not be sent leaves a note where it was written', () => {
  const cards = buildCards('Before\n\n![PE curve](/work/pe.png)\n\n![](/work/unnamed chart.png)\n\nAfter', { images: new Map<string, string | null>([['/work/pe.png', null]]) });
  assert.deepEqual(shape(cards), ['markdown']);
  const content: string = elementsOf(cards)[0].content;
  assert.match(content, /Before[\s\S]*_\[图片未能发送：PE curve\]_[\s\S]*After/);
  const unnamed = buildCards('![](</work/unnamed chart.png>)', { images: new Map([['/work/unnamed chart.png', null]]) });
  assert.equal(elementsOf(unnamed)[0].content, '_[图片未能发送：unnamed chart.png]_');
});

test('an image in the middle of a line cuts the line; several images keep their order', () => {
  const cards = buildCards('See ![a](a.png) and ![b](<dir with space/b.png>) here.', {
    images: new Map([['a.png', 'img_a'], ['dir with space/b.png', 'img_b']]),
  });
  assert.deepEqual(shape(cards), ['markdown', 'img:img_a', 'markdown', 'img:img_b', 'markdown']);
  assert.deepEqual(elementsOf(cards).filter((el) => el.tag === 'markdown').map((el) => el.content), ['See', 'and', 'here.']);
});

test('the same file written twice is shown twice', () => {
  const cards = buildCards('![x](a.png)\n\ntext\n\n![x](a.png)', { images: new Map([['a.png', 'img_a']]) });
  assert.deepEqual(shape(cards), ['img:img_a', 'markdown', 'img:img_a']);
});

test('what is listed as a local image: not a code block, inline code, a table cell, an image key or a URL', () => {
  const text = [
    '![one](/abs/one.png)',
    '```md',
    '![in a fence](/abs/fence.png)',
    '```',
    'Write `![inline](/abs/inline.png)` to show one. ![two](rel/two.jpg)',
    '',
    '| a | b |',
    '| --- | --- |',
    '| ![cell](/abs/cell.png) | x |',
    '',
    '![key](img_v3_already) ![web](https://example.com/x.png) ![data](data:image/png;base64,AAAA)',
    '![again](/abs/one.png) ![three](<with space/three.png>)',
  ].join('\n');
  assert.deepEqual(localImageTargets(text), ['/abs/one.png', 'rel/two.jpg', 'with space/three.png']);
  assert.deepEqual(localImageTargets('no pictures here'), []);

  // And the builder puts images exactly there: never into the fence, the inline code or the table.
  const images = new Map(['/abs/one.png', '/abs/fence.png', '/abs/inline.png', '/abs/cell.png', 'rel/two.jpg', 'with space/three.png'].map((t) => [t, `img_${t.replace(/\W/g, '')}`]));
  const built = JSON.stringify(buildCards(text, { images }));
  assert.equal(built.includes('img_absfencepng'), false);
  assert.equal(built.includes('img_absinlinepng'), false);
  assert.equal(built.includes('img_abscellpng'), false);
  assert.equal((built.match(/"img_key":"img_absonepng"/g) ?? []).length, 2);
  assert.equal(built.includes('"img_key":"img_reltwojpg"'), true);
  assert.equal(built.includes('"img_key":"img_withspacethreepng"'), true);
  assert.equal(built.includes('img_v3_already'), true, 'an image key written by hand still works as it did');
});

test('pictures count as elements when a long answer is split over cards, and none is lost', () => {
  const blocks = Array.from({ length: 60 }, (_, i) => `para ${i}\n\n![fig ${i}](f${i}.png)`).join('\n\n');
  const images = new Map(Array.from({ length: 60 }, (_, i) => [`f${i}.png`, `img_${i}`] as [string, string]));
  const cards = buildCards(blocks, { footer: 'note', images });
  assert.ok(cards.length >= 3);
  for (const card of cards as any[]) assert.ok(card.body.elements.length <= 45);
  assert.deepEqual(elementsOf(cards).filter((el) => el.tag === 'img').map((el) => el.img_key), Array.from({ length: 60 }, (_, i) => `img_${i}`));
});

test('a picture that is a list item of its own leaves no empty bullet behind', () => {
  const cards = buildCards('- first\n- ![fig](a.png)\n- last', { images: new Map([['a.png', 'img_a']]) });
  assert.deepEqual(shape(cards), ['markdown', 'img:img_a', 'markdown']);
  assert.deepEqual(elementsOf(cards).filter((el) => el.tag === 'markdown').map((el) => el.content), ['- first', '- last']);
});

test('code in a fenced block reaches the card as it was written, whatever dollar signs it holds', () => {
  const code = ["grep -E '^foo$' file.txt", 'echo $$HOME', 'sed "s/a/$&b/"', 'echo $`x'];
  const answer = `Steps:\n\n\`\`\`bash\n${code.join('\n')}\n\`\`\`\n\nThe closing remark TAIL.`;
  for (const cards of [buildCards(answer), buildCards(`## Title\n\n${answer}`)]) {
    const text = JSON.stringify(cards);
    for (const line of code) assert.ok(text.includes(JSON.stringify(line).slice(1, -1)), `missing: ${line}`);
    assert.equal(text.split('TAIL').length - 1, 1, 'nothing of the answer is repeated');
  }
});
