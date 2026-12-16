import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graph } from './fakes.mjs';

const { evidenceReport } = await import('../src/lib/evidence.js');
const { criteriaFromDescription } = await import('../src/lib/format.js');

const task = (text, done) => ({ type: 'taskItem', attrs: { state: done ? 'DONE' : 'TODO' }, content: [{ type: 'text', text }] });
const doc = (...items) => ({ type: 'doc', content: [{ type: 'taskList', content: items }] });
const prs = (...nodes) => ({ data: { prs: { edges: nodes.map((node) => ({ node })) }, deployments: { edges: [] } } });
const report = (description) => evidenceReport({ cloudId: 'c', issueId: '1', description });

test('reads ticked and unticked checklist items', () => {
  assert.deepEqual(criteriaFromDescription(doc(task('a', true), task('b', false))), [{ text: 'a', ticked: true }, { text: 'b', ticked: false }]);
});

test('plain list items are kept but are not a checklist', () => {
  const d = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note' }] }] }] }] };
  assert.deepEqual(criteriaFromDescription(d), [{ text: 'note', ticked: null }]);
});

test('an open pull request contradicts done even with every criterion ticked', async () => {
  graph.response = prs({ title: 'PR', status: 'OPEN', url: 'u' });
  const r = await report(doc(task('a', true)));
  assert.equal(r.verdict, 'fail');
  assert.match(r.findings.join(' '), /still open/);
});

test('ticked criteria and a merged pull request hold', async () => {
  graph.response = prs({ title: 'PR', status: 'MERGED', url: 'u' });
  assert.equal((await report(doc(task('a', true), task('b', true)))).verdict, 'pass');
});

test('an unticked criterion fails and is named', async () => {
  graph.response = prs({ title: 'PR', status: 'MERGED', url: 'u' });
  const r = await report(doc(task('a', true), task('tests cover the edge', false)));
  assert.equal(r.verdict, 'fail');
  assert.match(r.findings.join(' '), /tests cover the edge/);
});

test('a graph error never counts as evidence that holds', async () => {
  graph.response = { data: { prs: null }, errors: [{ message: 'User is not permitted to query this organization' }] };
  const r = await report(doc(task('a', true)));
  assert.equal(r.verdict, 'unknown');
  assert.match(r.findings.join(' '), /could not be read/);
});

test('no checklist, pull request or deployment means nothing to verify', async () => {
  graph.response = prs();
  assert.equal((await report(null)).verdict, 'none');
});

test('a failed latest deployment contradicts done', async () => {
  graph.response = { data: { prs: { edges: [] }, deployments: { edges: [{ node: { displayName: 'prod', state: 'FAILED' } }] } } };
  assert.equal((await report(doc(task('a', true)))).verdict, 'fail');
});

test('without a cloudId in the call, the graph is asked about the installation site', async () => {
  graph.response = { data: {} };
  await evidenceReport({ issueId: '42', description: null });
  assert.equal(graph.lastVariables.id, 'ari:cloud:jira:site-cloud-id:issue/42');
});

test('a linked pull request the graph returns empty is unknown, not missing and not a crash', async () => {
  // The answer Teamwork Graph gave on 16 Dec 2026 for a pull request linked a minute earlier.
  graph.response = {
    data: { prs: { edges: [null] }, deployments: { edges: [] } },
    errors: [{ message: "The field at path '/prs/edges[0]/node' was declared as a non null type", path: ['prs', 'edges', 0, 'node'], extensions: { classification: 'NullValueInNonNullableField' } }],
  };
  const r = await evidenceReport({ cloudId: 'c', issueId: '1', description: null });
  assert.equal(r.verdict, 'unknown');
  assert.deepEqual(r.findings, ['Teamwork Graph could not be read: 1 linked pull request(s) listed without details, so the state is unknown']);
});
