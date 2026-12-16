import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store, graph, jiraMock } from './fakes.mjs';

const { record, listForIssue } = await import('../src/lib/ledger.js');
const { reviewEvidence, postReview } = await import('../src/review.js');

beforeEach(() => {
  store.clear();
  graph.response = { data: {} };
  jiraMock.calls = [];
  jiraMock.handler = null;
});

test('reviewEvidence validates issueKey and reports accurate human decision labels for every outcome', async () => {
  await assert.rejects(() => reviewEvidence({ issueKey: 'not-a-key' }), /Jira issue key/);

  jiraMock.handler = (path) => {
    if (path.includes('/rest/api/3/issue/PLAT-42')) {
      return {
        data: {
          id: '42001',
          key: 'PLAT-42',
          fields: {
            summary: 'Fix auth redirect',
            status: { name: 'In Review' },
            labels: [],
            description: {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'taskList',
                  content: [
                    { type: 'taskItem', attrs: { state: 'DONE' }, content: [{ type: 'text', text: 'Unit tests pass' }] },
                  ],
                },
              ],
            },
          },
        },
      };
    }
    return { data: {} };
  };
  graph.response = {
    data: {
      prs: { edges: [{ node: { title: 'PR #42', status: 'MERGED', url: 'https://example.com/pr/42' } }] },
      deployments: { edges: [] },
    },
  };

  await record({ tool: 'transition', issueKey: 'PLAT-42', outcome: 'done', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Move done' });
  await record({ tool: 'transition', issueKey: 'PLAT-42', outcome: 'denied', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Denied move' });
  await record({ tool: 'update-summary', issueKey: 'PLAT-42', outcome: 'reverted', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Reverted title' });
  await record({ tool: 'update-description', issueKey: 'PLAT-42', outcome: 'stale', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Stale edit' });
  await record({ tool: 'transition', issueKey: 'PLAT-42', outcome: 'blocked', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Blocked on review' });
  await record({ tool: 'transition', issueKey: 'PLAT-42', outcome: 'error', decidedBy: 'u1', agent: { id: 'a1', name: 'Bot' }, reason: 'Apply failed' });

  const out = JSON.parse(await reviewEvidence({ issueKey: 'plat-42', context: { cloudId: 'site-cloud-id' } }));
  assert.equal(out.issue.key, 'PLAT-42');
  assert.equal(out.evidence.verdict, 'pass');

  const byOutcome = new Map(out.recentAgentActivity.map((a) => [a.outcome, a.decidedBy]));
  assert.equal(byOutcome.get('done'), 'applied after a human approved it');
  assert.equal(byOutcome.get('denied'), 'denied by a human');
  assert.equal(byOutcome.get('reverted'), 'reverted by a human');
  assert.equal(byOutcome.get('stale'), 'marked stale when a human reviewed it');
  assert.equal(byOutcome.get('blocked'), 'blocked when reviewed by a human');
  assert.equal(byOutcome.get('error'), 'approved by a human, but applying the change failed');
});

test('postReview validates issueKey, posts comment and records review in ledger', async () => {
  await assert.rejects(() => postReview({ issueKey: '123', verdict: 'ready', reasoning: 'ok' }), /Jira issue key/);

  jiraMock.handler = (path, opts) => {
    if (path.includes('/comment') && opts.method === 'POST') return { data: { id: 'c-900' } };
    return { data: {} };
  };

  const msg = await postReview(
    { issueKey: 'plat-42', verdict: 'ready', reasoning: 'All criteria ticked and PR #42 merged.' },
    { principal: { accountId: 'user-reviewer' } },
  );
  assert.equal(msg, 'Review posted on PLAT-42 as comment c-900.');
  const { entries } = await listForIssue('PLAT-42');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tool, 'review');
  assert.equal(entries[0].agent.name, 'Ledger Reviewer (Rovo)');
  assert.match(entries[0].change.to, /^Agent Ledger review: ready\./);
});
