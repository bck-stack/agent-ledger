import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store } from './fakes.mjs';

const { registerAgent, agentForKey, authorize, rotateKey, revokeAgent, projectKeys } = await import('../src/lib/agents.js');

beforeEach(() => store.clear());

test('only the hash of a key is stored, never the key itself', async () => {
  const { key } = await registerAgent({ name: 'Coder', createdBy: 'admin' });
  assert.match(key, /^agl_/);
  assert.ok(![...store.entries()].some(([k, v]) => k.includes(key) || JSON.stringify(v).includes(key)));
});

test('a registered key finds its agent; anything else finds nothing', async () => {
  const { key, agent } = await registerAgent({ name: 'Coder', createdBy: 'admin' });
  assert.equal((await agentForKey(key)).id, agent.id);
  assert.equal(await agentForKey('agl_not-a-real-key'), null);
  assert.equal(await agentForKey('no prefix'), null);
  assert.equal(await agentForKey(undefined), null);
});

test('a revoked agent and a replaced key stop working', async () => {
  const a = await registerAgent({ name: 'A', createdBy: 'admin' });
  await revokeAgent(a.agent.id);
  assert.equal(await agentForKey(a.key), null);
  const b = await registerAgent({ name: 'B', createdBy: 'admin' });
  const { key: fresh } = await rotateKey(b.agent.id);
  assert.equal(await agentForKey(b.key), null);
  assert.equal((await agentForKey(fresh)).id, b.agent.id);
});

test('the key binds to the first Jira user and refuses everyone else', async () => {
  const { key } = await registerAgent({ name: 'Coder', createdBy: 'admin' });
  assert.equal((await authorize(await agentForKey(key), { accountId: 'u1', action: 'get-issue', projectKey: 'PLAT' })).ok, true);
  assert.equal((await authorize(await agentForKey(key), { accountId: 'u1', action: 'get-issue', projectKey: 'PLAT' })).ok, true);
  const other = await authorize(await agentForKey(key), { accountId: 'u2', action: 'get-issue', projectKey: 'PLAT' });
  assert.equal(other.ok, false);
  assert.match(other.reason, /bound to another/);
});

test('project and action scope are enforced', async () => {
  const { key } = await registerAgent({ name: 'Coder', createdBy: 'admin', projects: 'PLAT (Platform Development)', actions: ['get-issue'] });
  const agent = await agentForKey(key);
  assert.deepEqual(agent.projects, ['PLAT']);
  assert.equal((await authorize(agent, { accountId: 'u1', action: 'get-issue', projectKey: 'OPS' })).ok, false);
  assert.equal((await authorize(await agentForKey(key), { accountId: 'u1', action: 'transition', projectKey: 'PLAT' })).ok, false);
  assert.equal((await authorize(await agentForKey(key), { accountId: 'u1', action: 'get-issue', projectKey: 'PLAT' })).ok, true);
});

test('project keys are read from the way Jira shows projects', () => {
  assert.deepEqual(projectKeys('PLAT (Platform Development), kan, PLAT'), ['PLAT', 'KAN']);
  assert.deepEqual(projectKeys(''), []);
});

test('issue keys are recognised, anything else is not', async () => {
  const { isIssueKey } = await import('../src/lib/agents.js');
  for (const k of ['PLAT-33510', 'kan-1', 'A1_B-7']) assert.equal(isIssueKey(k), true, k);
  for (const k of ['PLAT', 'PLAT-', '-1', 'PLAT-1a', '', null, undefined]) assert.equal(isIssueKey(k), false, String(k));
});

test('the agents list shows clean project keys, also for agents saved before the cleanup', async () => {
  const { listAgents } = await import('../src/lib/agents.js');
  await (await import('./fakes.mjs')).kvs.set('agent:old', { id: 'old', name: 'Old', createdAt: '2026-10-29', projects: ['PLAT (PLATFORM DEVELOPMENT)'], keyHash: 'h' });
  const [agent] = await listAgents();
  assert.deepEqual(agent.projects, ['PLAT']);
  assert.equal(agent.keyHash, undefined);
});

test('registering an agent and binding its key add both people to the account index', async () => {
  const { agent } = await registerAgent({ name: 'Indexed agent', createdBy: 'admin-1', projects: '', actions: [] });
  await authorize(agent, { accountId: 'dev-1', action: 'get-issue', projectKey: 'PLAT' });
  assert.ok(store.has('acct:a:admin-1') && store.has('acct:a:dev-1'));
});
