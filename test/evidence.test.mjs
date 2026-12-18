import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graph, jiraMock } from './fakes.mjs';

const { evidenceReport } = await import('../src/lib/evidence.js');
const { criteriaFromDescription, readinessSummary } = await import('../src/lib/format.js');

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

// The answer Teamwork Graph gave on 16 Dec 2026 for issues with a linked pull request, and the Development field then.
const EMPTY_PR = {
  data: { prs: { edges: [null] }, deployments: { edges: [] } },
  errors: [{ message: "The field at path '/prs/edges[0]/node' was declared as a non null type", path: ['prs', 'edges', 0, 'node'], extensions: { classification: 'NullValueInNonNullableField' } }],
};
const development = (value) => (path) => (path.endsWith('/rest/api/3/field')
  ? { data: [{ id: 'summary', schema: {} }, { id: 'customfield_10000', schema: { custom: 'com.atlassian.jira.plugins.jira-development-integration-plugin:devsummarycf' } }] }
  : { data: { fields: { customfield_10000: value } } });

test('a pull request the graph returns empty is judged by the state in the Development data', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = EMPTY_PR;
  jiraMock.handler = development('{pullrequest={dataType=pullrequest, state=MERGED, stateCount=1}, json={"cachedValue":{}}}');
  const merged = await report(doc(task('a', true)));
  assert.equal(merged.verdict, 'pass');
  assert.deepEqual(merged.findings, ['All 1 acceptance criteria ticked', "Linked pull requests merged, according to Jira's Development data"]);
  assert.equal(readinessSummary(merged).prText, 'merged');

  jiraMock.handler = development('{pullrequest={dataType=pullrequest, state=OPEN, stateCount=1}, json={"cachedValue":{}}}');
  const open = await report(doc(task('a', true)));
  assert.equal(open.verdict, 'fail');
  assert.deepEqual(open.findings.slice(1), ["A linked pull request is still open, according to Jira's Development data"]);
  assert.equal(readinessSummary(open).prText, 'still open');
});

test('a pull request neither source can describe is unknown, not missing and not a crash', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = EMPTY_PR;
  jiraMock.handler = development('{}');
  const r = await report(null);
  assert.equal(r.verdict, 'unknown');
  assert.deepEqual(r.findings, ['Teamwork Graph could not be read: 1 linked pull request(s) listed without details, so the state is unknown']);
  assert.equal(readinessSummary(r).prText, 'Could not be read');
});

// What Teamwork Graph answered on the demo site on 18 Dec 2026 for every issue, and the Development field of PLAT-33519.
const GRAPH_DOWN = {
  data: null,
  errors: [
    { message: 'Permission checks are temporarily unavailable. Please retry after a short delay.' },
    { message: 'Permission checks are temporarily unavailable. Please retry after a short delay.' },
    { message: "The field at path '/graphStore/cypherQueryV2' was declared as a non null type", extensions: { classification: 'NullValueInNonNullableField' } },
  ],
};
const deployed = (status, pr = '') => `{${pr}repository={count=3, dataType=repository}, deployment-environment={dataType=deployment-environment, successfulCount=1, topEnvironments=[{lastUpdated=2026-12-18T06:20:48.000+0000, id=0, position=0, title=staging, projectId=0, status=${status}}]}, json={"cachedValue":{"errors":[],"summary":{"deployment-environment":{"overall":{"count":1,"topEnvironments":[{"lastUpdated":"2026-12-18T06:20:48.000+0000","id":0,"position":0,"title":"staging","projectId":0,"status":"${status}"}],"dataType":"deployment-environment"}}}},"isStale":true}}`;

test('when the graph answers nothing, Jira\'s Development data shows the deployment but a human still decides', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = GRAPH_DOWN;
  jiraMock.handler = development(deployed('DEPLOYED', 'pullrequest={dataType=pullrequest, state=MERGED, stateCount=1}, '));
  const r = await report(doc(task('a', true)));
  assert.equal(r.verdict, 'unknown');
  assert.deepEqual(r.findings, [
    'All 1 acceptance criteria ticked',
    "Linked pull requests merged, according to Jira's Development data",
    "Latest deployment to staging succeeded, according to Jira's Development data",
    'Teamwork Graph could not be read: Permission checks are temporarily unavailable. Please retry after a short delay.',
    "Jira's Development data can miss linked items, so a human decides",
  ]);
  const card = readinessSummary(r);
  assert.equal(card.prText, 'merged');
  assert.equal(card.deployText, 'SUCCESSFUL (staging)');
});

test('when the graph answers nothing, a failed deployment or an open pull request in Jira\'s data still blocks done', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = GRAPH_DOWN;
  jiraMock.handler = development(deployed('FAILED'));
  const failedDeploy = await report(doc(task('a', true)));
  assert.equal(failedDeploy.verdict, 'fail');
  assert.ok(failedDeploy.findings.includes("Latest deployment to staging is FAILED, according to Jira's Development data"));

  jiraMock.handler = development(deployed('DEPLOYED', 'pullrequest={dataType=pullrequest, state=OPEN, stateCount=1}, '));
  const openPr = await report(doc(task('a', true)));
  assert.equal(openPr.verdict, 'fail');
  assert.ok(openPr.findings.includes("A linked pull request is still open, according to Jira's Development data"));
});

test('a graph answer without errors is not replaced by Jira\'s Development data', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = { data: {} };
  jiraMock.handler = development(deployed('DEPLOYED'));
  const r = await report(doc(task('a', true)));
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.deployments, []);
});

// What Teamwork Graph answered on the demo site later on 18 Dec 2026 for PLAT-33519: one pull request and two deployments,
// all listed without details.
const EMPTY_ALL = {
  data: { prs: { edges: [null] }, deployments: { edges: [null, null] } },
  errors: [
    { message: "The field at path '/prs/edges[0]/node' was declared as a non null type", extensions: { classification: 'NullValueInNonNullableField' } },
    { message: "The field at path '/deployments/edges[0]/node' was declared as a non null type", extensions: { classification: 'NullValueInNonNullableField' } },
  ],
};

test('deployments the graph returns empty are judged by the latest deployment in the Development data', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = EMPTY_ALL;
  jiraMock.handler = development(deployed('DEPLOYED', 'pullrequest={dataType=pullrequest, state=MERGED, stateCount=1}, '));
  const r = await report(doc(task('a', true)));
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.findings, [
    'All 1 acceptance criteria ticked',
    "Linked pull requests merged, according to Jira's Development data",
    "Latest deployment to staging succeeded, according to Jira's Development data",
  ]);
  assert.equal(readinessSummary(r).deployText, 'SUCCESSFUL (staging)');
});

test('what the Development data leaves out stays unknown, and what it says is still shown', async (t) => {
  t.after(() => { jiraMock.handler = null; });
  graph.response = EMPTY_ALL;
  // As on PLAT-33519: the field had the deployment but not the merged pull request the Development panel listed.
  jiraMock.handler = development(deployed('DEPLOYED'));
  const r = await report(null);
  assert.equal(r.verdict, 'unknown');
  assert.deepEqual(r.findings, [
    "Latest deployment to staging succeeded, according to Jira's Development data",
    'Teamwork Graph could not be read: 1 linked pull request(s) listed without details, so the state is unknown',
  ]);
  const card = readinessSummary(r);
  assert.equal(card.prText, 'Could not be read');
  assert.equal(card.deployText, 'SUCCESSFUL (staging)');
});
