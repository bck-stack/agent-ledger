import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import './fakes.mjs';

const {
  formatTime, clipAtWord, describeChange, filterLedger, summarizeLedger, readinessSummary, isRevertible,
  textToAdf, adfToText, lostAsPlainText, criteriaDiffers, criteriaEdit,
} = await import('../src/lib/format.js');

test('formatTime always formats in fixed en-US UTC', () => {
  assert.equal(formatTime('2026-10-31T15:49:00Z'), 'Oct 31, 15:49 UTC');
  assert.equal(formatTime('2026-10-31T00:05:00Z'), 'Oct 31, 00:05 UTC');
  assert.equal(formatTime('2026-10-31T18:49:00+03:00'), 'Oct 31, 15:49 UTC');
  assert.equal(formatTime(null), '-');
});

test('clipAtWord clips at word boundaries instead of mid-word', () => {
  const sample = 'Comment: The pull request has been successfully merged and verified across staging environments';
  const { preview, clipped } = clipAtWord(sample, 45);
  assert.equal(clipped, true);
  assert.ok(preview.endsWith('…'));
  assert.ok(!preview.includes('succes…'), `should not cut mid-word: ${preview}`);
  assert.equal(preview, 'Comment: The pull request has been…');

  const short = clipAtWord('Status: To Do → In Progress', 90);
  assert.equal(short.clipped, false);
  assert.equal(short.preview, 'Status: To Do → In Progress');
});

test('filterLedger supports search, result, agent and project filters together', () => {
  const entries = [
    { id: '1', tool: 'transition', outcome: 'done', issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Cursor Bot' }, reason: 'Ship login fix', change: { field: 'status', from: 'In Progress', to: 'Done' } },
    { id: '2', tool: 'add-comment', outcome: 'blocked', issueKey: 'OPS-5', agent: { id: 'a2', name: 'Triage Bot' }, reason: 'Prod note', detail: 'Issues labelled "prod" are off limits to agents' },
    { id: '3', tool: 'outside-ledger', outcome: 'outside', issueKey: 'PLAT-10', agent: null, reason: 'Changed outside Agent Ledger', detail: 'Status changed outside Agent Ledger' },
  ];

  assert.equal(filterLedger(entries, { project: 'PLAT' }).length, 2);
  assert.equal(filterLedger(entries, { agentId: 'a2' }).map((e) => e.id).join(','), '2');
  assert.equal(filterLedger(entries, { agentId: '__unverified__' }).map((e) => e.id).join(','), '3');
  assert.equal(filterLedger(entries, { result: 'refused' }).map((e) => e.id).join(','), '2');
  assert.equal(filterLedger(entries, { result: 'outside' }).map((e) => e.id).join(','), '3');
  assert.equal(filterLedger(entries, { search: 'login' }).map((e) => e.id).join(','), '1');
});

test('summarizeLedger computes approval rate, short rule-category topRule and active agents', () => {
  const entries = [
    { id: '1', outcome: 'done', decidedBy: 'admin-1', agent: { id: 'a1', name: 'A1' }, change: { field: 'status', from: 'In Progress', to: 'Done' } },
    { id: '2', outcome: 'done', decidedBy: 'admin-1', agent: { id: 'a2', name: 'A2' }, change: { field: 'summary', from: 'Old', to: 'New' } },
    { id: '3', outcome: 'denied', decidedBy: 'admin-1', agent: { id: 'a1', name: 'A1' }, detail: 'Moving an issue to done needs a human' },
    { id: '4', outcome: 'blocked', agent: { id: 'a1', name: 'A1' }, detail: 'The evidence does not support done: PR #1 is still OPEN' },
    { id: '5', outcome: 'blocked', agent: { id: 'a2', name: 'A2' }, detail: 'The evidence does not support done: 1 of 2 acceptance criteria not ticked' },
    { id: '6', outcome: 'blocked', agent: { id: 'a2', name: 'A2' }, detail: 'Issues labelled "prod" are off limits to agents' },
  ];
  const s = summarizeLedger(entries);
  assert.equal(s.approvalRate, '67%');
  assert.equal(s.activeAgents, 2);
  assert.equal(s.topRule, 'Done evidence failed');
  assert.equal(s.topRuleCount, 2);
  assert.equal(s.changesMade, 2);
  assert.equal(s.attemptsRefused, 4);
});

test('readinessSummary maps evidence into READY, NOT READY and NEEDS HUMAN cards', () => {
  const ready = readinessSummary({
    verdict: 'pass',
    criteria: [{ text: 'Tests pass', ticked: true }, { text: 'Docs updated', ticked: true }],
    pullRequests: [{ title: 'PR 1', status: 'MERGED' }],
    deployments: [{ name: 'deploy-1', state: 'SUCCESSFUL', environment: 'prod' }],
    findings: ['All 2 acceptance criteria ticked'],
  });
  assert.equal(ready.status, 'READY');
  assert.equal(ready.criteriaText, '2/2 ticked');
  assert.equal(ready.prText, '1 merged');
  assert.equal(ready.deployText, 'SUCCESSFUL (prod)');

  const notReady = readinessSummary({
    verdict: 'fail',
    criteria: [{ text: 'Tests pass', ticked: true }, { text: 'Audit', ticked: false }],
    pullRequests: [{ title: 'PR 2', status: 'OPEN' }],
    deployments: [],
    findings: ['1 of 2 acceptance criteria not ticked'],
  });
  assert.equal(notReady.status, 'NOT READY');
  assert.equal(notReady.criteriaText, '1/2 ticked');
  assert.equal(notReady.prText, '1 open');

  const needsHuman = readinessSummary({ verdict: 'unknown', criteria: [], pullRequests: [], deployments: [], findings: [] });
  assert.equal(needsHuman.status, 'NEEDS HUMAN');
});

test('isRevertible permits only non-reverted done summary/status changes', () => {
  const okStatus = { id: '1', outcome: 'done', issueKey: 'PLAT-1', change: { field: 'status', from: 'To Do', to: 'In Progress' } };
  const okSummary = { id: '2', outcome: 'done', issueKey: 'PLAT-1', change: { field: 'summary', from: 'Old', to: 'New' } };
  const comment = { id: '3', outcome: 'done', issueKey: 'PLAT-1', change: { field: 'comment', to: 'hi' } };
  assert.equal(isRevertible(okStatus), true);
  assert.equal(isRevertible(okSummary), true);
  assert.equal(isRevertible(okStatus, new Set(['1'])), false);
  assert.equal(isRevertible(comment), false);
});

test('criteriaDiffers compares checklists, criteriaEdit reads them from Jira change history', () => {
  const a = textToAdf('Overview\n- [ ] Add tests\n- [x] Update docs');
  const b = textToAdf('Updated overview prose\n- [ ] Add tests\n- [x] Update docs');
  const c = textToAdf('Overview\n- [x] Add tests\n- [x] Update docs');
  assert.equal(criteriaDiffers(a, b), false);
  assert.equal(criteriaDiffers(a, c), true);

  assert.equal(criteriaEdit('Just prose', 'More prose'), null);
  const history = (why, ...items) => `h2. Why\n\n${why}\n\nh2. Acceptance criteria\n\n${items.join('\n')}\n\nh2. Notes\n\n* a bullet`;
  assert.equal(criteriaEdit(history('Old', '* Step 1'), history('New', '* -Step 1-')), null, 'prose edits and ticks are not criteria edits');
  assert.deepEqual(criteriaEdit(history('x', '* Step 1', '* Step 2'), history('x', '* Step 1', '* Step two')), { removed: ['Step 2'], added: ['Step two'] });
  assert.deepEqual(criteriaEdit('Acceptance criteria: \nmust pass', 'Acceptance criteria: \nmust pass + audit'), { removed: ['must pass'], added: ['must pass + audit'] });
  // Without a heading, a ticked item shows that the list is a checklist.
  assert.deepEqual(criteriaEdit('* -Step 1-\n* Step 2', '* -Step 1-'), { removed: ['Step 2'], added: [] });
  assert.equal(criteriaEdit('* one bullet', '* another bullet'), null);
  assert.equal(describeChange({ field: 'issue', to: 'PLAT-99: New task' }), 'Created PLAT-99: New task');
});

test('a description written as text reads back as the same text', () => {
  const text = '# Export\nUsers need a CSV.\n## Steps\n1. Query\n2. Stream\n- small files\n- big files\n## Acceptance criteria\n- [ ] Streams 1M rows\n- [x] Has a header';
  const doc = textToAdf(text);
  assert.deepEqual(doc.content.map((n) => n.type), ['heading', 'paragraph', 'heading', 'orderedList', 'bulletList', 'heading', 'taskList']);
  assert.equal(adfToText(doc), text);
  assert.deepEqual(lostAsPlainText(doc), []);
  // Jira refuses empty text nodes.
  assert.deepEqual(textToAdf('').content, [{ type: 'paragraph', content: [] }]);
});

test('lostAsPlainText names what plain text cannot carry', () => {
  const doc = (...content) => ({ type: 'doc', version: 1, content });
  const item = (...content) => ({ type: 'listItem', content });
  const p = { type: 'paragraph', content: [{ type: 'text', text: 'x' }] };
  assert.deepEqual(lostAsPlainText(doc({ type: 'table', content: [] }, { type: 'codeBlock', content: [] })), ['tables', 'code blocks']);
  assert.deepEqual(lostAsPlainText(doc({ type: 'bulletList', content: [item(p, { type: 'bulletList', content: [item(p)] })] })), ['nested lists']);
  assert.deepEqual(lostAsPlainText(doc({ type: 'somethingNew' })), ['other formatting']);
  assert.deepEqual(lostAsPlainText(null), []);
});

test('what the browser bundles import never reaches a backend package', () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/from '([^']+)'/g)) {
      assert.ok(!/^(node:|@forge\/(api|kvs|resolver))/.test(spec), `${file} imports ${spec}`);
      if (!spec.startsWith('.')) continue;
      const path = fileURLToPath(new URL(spec, pathToFileURL(file)));
      visit(existsSync(path) ? path : ['.js', '.jsx'].map((x) => path + x).find(existsSync));
    }
  };
  ['index.jsx', 'panel.jsx'].forEach((f) => visit(fileURLToPath(new URL(`../src/frontend/${f}`, import.meta.url))));
  assert.ok([...seen].some((f) => f.endsWith('format.js')));
});

test('a request that was held and then denied triggers its rule once', () => {
  const rule = 'Changing acceptance criteria needs a human';
  const s = summarizeLedger([
    { outcome: 'denied', decidedBy: 'u1', detail: rule },
    { outcome: 'pending', detail: `${rule}: ticks "Add tests"` },
    { outcome: 'blocked', detail: 'The evidence does not support done: No linked pull request is merged' },
    { outcome: 'blocked', detail: 'The evidence does not support done: No linked pull request is merged' },
  ]);
  assert.equal(s.topRule, 'Done evidence failed');
  assert.equal(s.topRuleCount, 2);
});
