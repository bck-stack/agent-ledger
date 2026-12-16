import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store, accounts } from './fakes.mjs';

const { record, listForIssue } = await import('../src/lib/ledger.js');
const { cutoff, prefixesAfter, purgeExpired, reportAccounts, toCsv, CLOSED } = await import('../src/lib/retention.js');
const { setPolicy } = await import('../src/lib/policy.js');

const DAY = 86_400_000;
const NOW = new Date('2027-01-15T12:00:00Z');

beforeEach(() => { store.clear(); accounts.closed = new Set(); accounts.reported = []; accounts.refuse = null; });

// Records one entry as if it were written `daysAgo` days before NOW.
async function at(t, daysAgo, entry) {
  t.mock.method(Date, 'now', () => NOW.getTime() - daysAgo * DAY);
  const full = await record(entry);
  t.mock.restoreAll();
  return full;
}

test('cutoff goes back whole calendar months', () => {
  assert.equal(cutoff(6, NOW).toISOString(), '2026-07-15T12:00:00.000Z');
  assert.equal(cutoff(84, NOW).toISOString(), '2020-01-15T12:00:00.000Z');
});

test('the prefixes match exactly the keys after the cutoff', () => {
  const t = '8199999999123';
  const after = (k) => prefixesAfter(t).some((p) => k.startsWith(p));
  for (const k of ['8199999999124', '8200000000000', '9000000000000', '8199999999200']) assert.ok(after(k), k);
  for (const k of ['8199999999123', '8199999999122', '8100000000000', '0000000000000']) assert.ok(!after(k), k);
  assert.ok(prefixesAfter('0000000000000').length <= 117);
});

test('only entries older than the period go, with their issue panel copies', async (t) => {
  await at(t, 10, { n: 'new', issueKey: 'PLAT-1' });
  await at(t, 170, { n: 'five months', issueKey: 'PLAT-1' });
  await at(t, 200, { n: 'seven months', issueKey: 'PLAT-1' });
  await at(t, 400, { n: 'no issue' });
  assert.equal(await purgeExpired(6, { now: NOW }), 2);
  const left = [...store.values()].map((e) => e.n);
  assert.deepEqual([...new Set(left)].sort(), ['five months', 'new']);
  assert.deepEqual((await listForIssue('PLAT-1')).entries.map((e) => e.n), ['new', 'five months']);
});

test('a big backlog is deleted in batches, bounded per run', async (t) => {
  for (let i = 0; i < 130; i++) await at(t, 800 + i, { n: i, issueKey: 'PLAT-2' });
  assert.equal(await purgeExpired(24, { now: NOW, max: 100 }), 100);
  assert.equal(await purgeExpired(24, { now: NOW }), 30);
  assert.equal(store.size, 0);
});

test('retention is one of the offered periods, one year when anything else is sent', async () => {
  assert.equal((await setPolicy({ retentionMonths: '84' })).retentionMonths, 84);
  assert.equal((await setPolicy({ retentionMonths: 5 })).retentionMonths, 12);
  assert.equal((await setPolicy({})).retentionMonths, 12);
});

test('every stored account is reported once with its latest time; closed ones are anonymised everywhere', async (t) => {
  const old = await at(t, 30, { accountId: 'alice', issueKey: 'PLAT-3', tool: 'transition' });
  const recent = await at(t, 2, { accountId: 'alice', decidedBy: 'bob', issueKey: 'PLAT-3' });
  store.set('agent:a1', { id: 'a1', createdBy: 'bob', boundTo: 'alice', createdAt: old.at, lastUsedAt: recent.at });
  store.set('pending:p1', { id: 'p1', createdAt: recent.at, entry: { accountId: 'alice', issueKey: 'PLAT-3' } });
  accounts.closed = new Set(['alice']);

  assert.deepEqual(await reportAccounts(), { reported: 2, closed: 1 });
  assert.deepEqual(accounts.reported.sort((a, b) => a.accountId.localeCompare(b.accountId)), [
    { accountId: 'alice', updatedAt: recent.at },
    { accountId: 'bob', updatedAt: recent.at },
  ]);
  const values = [...store.values()];
  assert.ok(!JSON.stringify(values).includes('alice'));
  assert.equal(store.get('agent:a1').boundTo, CLOSED);
  assert.equal(store.get('agent:a1').createdBy, 'bob');
  assert.equal(store.get('pending:p1').entry.accountId, CLOSED);
  assert.deepEqual((await listForIssue('PLAT-3')).entries.map((e) => [e.accountId, e.decidedBy]), [[CLOSED, 'bob'], [CLOSED, undefined]]);

  // Closed ids are not reported again.
  accounts.closed = new Set();
  assert.deepEqual(await reportAccounts(), { reported: 1, closed: 0 });
});

test('CSV quotes commas, quotes and line breaks and flattens the change', () => {
  const csv = toCsv([{
    at: '2027-01-01T00:00:00.000Z', agent: { id: 'a1', name: 'Coding agent' }, tool: 'update-summary', issueKey: 'PLAT-1',
    outcome: 'done', change: { field: 'summary', from: 'Old', to: 'New, "better"' }, reason: 'line one\nline two',
  }]).split('\n');
  assert.equal(csv[0], 'at,agent,agentId,client,accountId,action,issueKey,outcome,change,reason,detail,decidedBy,evidence,requestId');
  assert.equal(csv[1], '2027-01-01T00:00:00.000Z,Coding agent,a1,,,update-summary,PLAT-1,done,"summary: Old -> New, ""better""","line one');
  assert.equal(csv[2], 'line two",,,,');
});

test('the weekly report reads the account index, not the ledger', async (t) => {
  await at(t, 5, { accountId: 'carol', issueKey: 'PLAT-4' });
  store.set('ledger:9999999999999:stray', { accountId: 'not-indexed', at: NOW.toISOString() });
  await reportAccounts({ months: 12, now: NOW });
  assert.deepEqual(accounts.reported.map((a) => a.accountId), ['carol']);
});

test('an installation without an index builds it once from its records', async () => {
  store.set('ledger:1:x', { accountId: 'dave', at: '2027-01-10T00:00:00.000Z' });
  store.set('agent:a2', { id: 'a2', createdBy: 'erin', createdAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(await reportAccounts({ months: 12, now: NOW }), { reported: 2, closed: 0 });
  assert.ok(store.has('acct:l:dave') && store.has('acct:a:erin'));
});

test('ledger appearances older than the retention period leave the index; agent owners stay', async () => {
  store.set('acct:l:old', { at: '2025-06-01T00:00:00.000Z' });
  store.set('acct:a:owner', { at: '2025-06-01T00:00:00.000Z' });
  store.set('acct:l:recent', { at: '2027-01-01T00:00:00.000Z' });
  await reportAccounts({ months: 12, now: NOW });
  assert.deepEqual(accounts.reported.map((a) => a.accountId).sort(), ['owner', 'recent']);
  assert.ok(!store.has('acct:l:old'));
});

test('real Atlassian account ids, which contain colons, are reported whole', async (t) => {
  const user = '712020:dbecd3f2-b310-4e0d-b467-af1cf1ac7cdb', other = '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077', old = '5b10a2844c20165700ede21g';
  await at(t, 2, { accountId: user, decidedBy: other, issueKey: 'PLAT-9' });
  store.set('agent:a9', { id: 'a9', createdBy: old, createdAt: '2027-01-01T00:00:00.000Z' });
  store.set(`acct:a:${old}`, { at: '2027-01-01T00:00:00.000Z' });
  assert.deepEqual(await reportAccounts(), { reported: 3, closed: 0 });
  assert.deepEqual(accounts.reported.map((a) => a.accountId).sort(), [old, other, user].sort());
  accounts.closed = new Set([user]);
  assert.deepEqual(await reportAccounts(), { reported: 3, closed: 1 });
  assert.ok(!JSON.stringify([...store.entries()]).includes(user));
});

test('a refused report fails with the status and body Atlassian sent', async (t) => {
  await at(t, 1, { accountId: '712020:abc', issueKey: 'PLAT-9' });
  accounts.refuse = { status: 400, body: 'invalid accountId' };
  await assert.rejects(reportAccounts(), /personal data report refused: HTTP 400 .*invalid accountId/);
});

test('both people of an assignee change are reported, and a closed one is anonymised', async (t) => {
  const change = { field: 'assignee', from: 'acc-alice', to: 'acc-bob', fromAccountId: 'acc-alice', toAccountId: 'acc-bob' };
  await at(t, 3, { accountId: 'user', issueKey: 'PLAT-5', tool: 'assign-issue', outcome: 'done', change });
  await at(t, 2, {
    accountId: 'admin', decidedBy: 'admin', issueKey: 'PLAT-5', outcome: 'reverted',
    change: { field: 'assignee', from: 'acc-bob', to: 'acc-alice', fromAccountId: 'acc-bob', toAccountId: 'acc-alice' },
  });
  accounts.closed = new Set(['acc-alice']);
  assert.deepEqual(await reportAccounts({ months: 12, now: NOW }), { reported: 4, closed: 1 });
  assert.deepEqual(accounts.reported.map((a) => a.accountId).sort(), ['acc-alice', 'acc-bob', 'admin', 'user']);
  const kept = JSON.stringify([...store.entries()]);
  assert.ok(!kept.includes('acc-alice'));
  assert.ok(kept.includes('acc-bob') && kept.includes(CLOSED));
});
