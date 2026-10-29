import { test } from 'node:test';
import assert from 'node:assert/strict';
import './fakes.mjs';

const { evaluate } = await import('../src/lib/policy.js');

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
