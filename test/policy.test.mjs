import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store } from './fakes.mjs';

const { evaluate, getPolicy, setPolicy, checkRateLimit, recordRateLimit } = await import('../src/lib/policy.js');

beforeEach(() => store.clear());

const policy = { doneNeedsEvidence: true, doneNeedsApproval: true, summaryNeedsApproval: false, protectedLabel: 'prod' };
const issue = { labels: [] };
const done = (verdict, p = policy) => evaluate(p, { tool: 'transition', issue, targetCategory: 'done', evidence: { verdict, findings: ['x'] } });

test('reading is always allowed, even on protected issues', () => {
  assert.equal(evaluate(policy, { tool: 'get-issue', issue: { labels: ['prod'] } }).action, 'allow');
});

test('protected label blocks every change', () => {
  assert.equal(evaluate(policy, { tool: 'add-comment', issue: { labels: ['prod'] } }).action, 'block');
});

test('done is blocked when the evidence contradicts it, even if approval is off', () => {
  assert.equal(done('fail').action, 'block');
  assert.equal(done('fail', { ...policy, doneNeedsApproval: false }).action, 'block');
});

test('unreadable evidence goes to a human, even if approval is off', () => {
  assert.equal(done('unknown', { ...policy, doneNeedsApproval: false }).action, 'approve');
});

test('evidence that holds still waits for a human when the rule says so', () => {
  assert.equal(done('pass').action, 'approve');
  assert.equal(done('pass', { ...policy, doneNeedsApproval: false }).action, 'allow');
});

test('moving to a non-done status is allowed', () => {
  assert.equal(evaluate(policy, { tool: 'transition', issue, targetCategory: 'indeterminate' }).action, 'allow');
});

test('rename waits for a human only when that rule is on', () => {
  assert.equal(evaluate(policy, { tool: 'update-summary', issue }).action, 'allow');
  assert.equal(evaluate({ ...policy, summaryNeedsApproval: true }, { tool: 'update-summary', issue }).action, 'approve');
});

test('multiple protected labels block matching issues and remain backward compatible with legacy protectedLabel', async () => {
  store.set('policy:config', { doneNeedsEvidence: true, doneNeedsApproval: true, summaryNeedsApproval: false, protectedLabel: 'prod', retentionMonths: 12 });
  const legacy = await getPolicy();
  assert.deepEqual(legacy.protectedLabels, ['prod']);
  assert.equal(evaluate(legacy, { tool: 'add-comment', issue: { labels: ['prod'] } }).action, 'block');

  const multi = await setPolicy({ protectedLabels: 'prod, security, pii' });
  assert.deepEqual(multi.protectedLabels, ['prod', 'security', 'pii']);
  assert.equal(evaluate(multi, { tool: 'add-comment', issue: { labels: ['security'] } }).action, 'block');
  assert.equal(evaluate(multi, { tool: 'add-comment', issue: { labels: ['backend'] } }).action, 'allow');
});

test('per-agent overrides customize approval rules and rate limits without changing other agents', () => {
  const withOverride = {
    ...policy,
    doneNeedsApproval: true,
    summaryNeedsApproval: false,
    criteriaNeedsApproval: true,
    agentOverrides: {
      'agent-fast': { doneNeedsApproval: false, summaryNeedsApproval: true, criteriaNeedsApproval: false },
    },
  };
  // Default agent still needs human approval for done.
  assert.equal(evaluate(withOverride, { tool: 'transition', issue, targetCategory: 'done', evidence: { verdict: 'pass', findings: [] }, agentId: 'agent-default' }).action, 'approve');
  // Overridden agent can move to done automatically when evidence passes, but needs approval to rename.
  assert.equal(evaluate(withOverride, { tool: 'transition', issue, targetCategory: 'done', evidence: { verdict: 'pass', findings: [] }, agentId: 'agent-fast' }).action, 'allow');
  assert.equal(evaluate(withOverride, { tool: 'update-summary', issue, agentId: 'agent-fast' }).action, 'approve');
  assert.equal(evaluate(withOverride, { tool: 'update-description', issue, criteriaChanged: true, agentId: 'agent-default' }).action, 'approve');
  assert.equal(evaluate(withOverride, { tool: 'update-description', issue, criteriaChanged: true, agentId: 'agent-fast' }).action, 'allow');
});

test('per-agent hourly rate limit blocks once reached and expires after 60 minutes', async () => {
  const t0 = 1_800_000_000_000;
  assert.equal((await checkRateLimit('a1', 2, t0)).allowed, true);
  await recordRateLimit('a1', t0);
  await recordRateLimit('a1', t0 + 1000);
  const blocked = await checkRateLimit('a1', 2, t0 + 2000);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.rule, /Hourly change limit reached \(2 changes per hour\)/);
  // After 60 minutes + 1s, old entries expire.
  assert.equal((await checkRateLimit('a1', 2, t0 + 3_602_000)).allowed, true);
});

test('only Jira admins approve until an admin opens it to project reviewers', async () => {
  assert.equal((await getPolicy()).approverRole, 'admin');
  store.set('policy:config', { doneNeedsApproval: true }); // rules saved before the setting existed
  assert.equal((await getPolicy()).approverRole, 'admin');
  assert.equal((await setPolicy({ approverRole: 'project' })).approverRole, 'project');
});
