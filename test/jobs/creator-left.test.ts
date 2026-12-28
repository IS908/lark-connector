// A job runs as the machine's user on the word of whoever created it. Where the chat is on the allow list,
// leaving the chat is how a person stops being allowed to use the bot there: their job must stop with them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMembership } from '../../src/app/job-membership.js';
import { readJob } from '../../src/infra/jobs/job-store.js';
import { okRun } from '../helpers/runner-kit.js';
import { jobKit, seedJob } from './kit.js';

test('a job whose creator has left the chat it reports to is paused instead of run, and says why', async () => {
  const { kit, jobRunner, delivered } = await jobKit(async () => okRun('s', 'x'), { creatorLeft: async (job) => job.meta.created_by === 'ou_left' });
  const job = await seedJob({ meta: { created_by: 'ou_left', target_chat_id: 'oc_team' } });
  const fine = await seedJob({ meta: { created_by: 'ou_here', target_chat_id: 'oc_team' } });
  assert.equal((await jobRunner.run(job.meta.id, 'schedule')).status, 'skipped');
  assert.equal((await jobRunner.run(job.meta.id, 'manual')).status, 'skipped', 'not by hand either');
  assert.equal((await jobRunner.run(fine.meta.id, 'schedule')).status, 'success');
  assert.deepEqual([kit.calls.length, delivered.map((d) => d.jobId)], [1, [fine.meta.id]]);
  const after = await readJob(job.meta.id);
  assert.equal(after?.meta.status, 'paused');
  assert.match(after?.runtime.last_error ?? '', /不在/);
});

test('who is in a chat is asked of Feishu at most once in a while, and anything short of a clear answer counts as still there', async () => {
  let now = 1_000_000;
  const asked: string[] = [];
  const rosters: Record<string, () => Array<{ id: string }>> = {
    oc_team: () => [{ id: 'ou_alice' }, { id: 'ou_bob' }],
    oc_empty: () => [],
    oc_broken: () => { throw new Error('missing chat member permission'); },
  };
  const logs: string[] = [];
  const membership = createChatMembership({
    members: async (chatId) => { asked.push(chatId); return rosters[chatId]!(); }, now: () => now, log: (l) => logs.push(l),
  });
  assert.equal(await membership.left('oc_team', 'ou_alice'), false);
  assert.equal(await membership.left('oc_team', 'ou_carol'), true);
  assert.equal(await membership.left('oc_team', 'ou_bob'), false);
  assert.deepEqual(asked, ['oc_team'], 'one question for three jobs of the same chat');

  // No answer, or an empty one, is no evidence that somebody left.
  assert.equal(await membership.left('oc_empty', 'ou_alice'), false);
  assert.equal(await membership.left('oc_broken', 'ou_alice'), false);
  assert.equal(await membership.left('oc_broken', 'ou_alice'), false);
  assert.equal(asked.filter((id) => id === 'oc_broken').length, 1, 'a chat that cannot be read is not asked about again at once');
  assert.equal(logs.filter((l) => /oc_broken/.test(l)).length, 1);

  // Later the answer is fetched anew: someone who left since is found out, someone who came back is let through.
  rosters.oc_team = () => [{ id: 'ou_carol' }];
  now += 7 * 3_600_000;
  assert.deepEqual([await membership.left('oc_team', 'ou_alice'), await membership.left('oc_team', 'ou_carol')], [true, false]);
});

test('someone who joined the chat after its members were last read is not taken to have left: a miss is checked against a fresh answer', async () => {
  let now = 5_000_000;
  let reads = 0;
  let roster = [{ id: 'ou_alice' }];
  const membership = createChatMembership({ members: async () => { reads++; return roster; }, now: () => now });
  assert.equal(await membership.left('oc_team', 'ou_alice'), false);
  roster = [{ id: 'ou_alice' }, { id: 'ou_bob' }];
  now += 10 * 60_000;
  assert.equal(await membership.left('oc_team', 'ou_bob'), false, 'Bob joined ten minutes after the first read');
  assert.equal(reads, 2);
  assert.equal(await membership.left('oc_team', 'ou_alice'), false);
  assert.equal(reads, 2, 'a hit needs no new read');
  // Someone who is not in a fresh answer has left.
  now += 10 * 60_000;
  assert.equal(await membership.left('oc_team', 'ou_carol'), true);
  assert.equal(reads, 3);
});

test('a chat that could not be read is asked about again after a few minutes, not after hours', async () => {
  let now = 5_000_000;
  let reads = 0;
  let fail = true;
  const membership = createChatMembership({ members: async () => { reads++; if (fail) throw new Error('offline'); return [{ id: 'ou_alice' }]; }, now: () => now, log: () => {} });
  assert.equal(await membership.left('oc_team', 'ou_gone'), false);
  fail = false;
  now += 60_000;
  assert.equal(await membership.left('oc_team', 'ou_gone'), false, 'not asked again within a minute');
  assert.equal(reads, 1);
  now += 6 * 60_000;
  assert.equal(await membership.left('oc_team', 'ou_gone'), true);
  assert.equal(reads, 2);
});
