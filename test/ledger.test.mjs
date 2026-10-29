import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store } from './fakes.mjs';

const { record, listLedger, listForIssue } = await import('../src/lib/ledger.js');

beforeEach(() => store.clear());

test('pages through more than 50 entries newest first, without gaps or repeats', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now++);
  for (let i = 0; i < 120; i++) await record({ n: i, issueKey: i % 2 ? 'PLAT-1' : 'PLAT-2' });
  const seen = [];
  let cursor;
  do {
    const page = await listLedger({ limit: 50, cursor });
    seen.push(...page.entries.map((e) => e.n));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.length, 120);
  assert.deepEqual(seen, [...Array(120).keys()].reverse());
});

test('the issue panel only sees its own issue', async () => {
  await record({ n: 1, issueKey: 'PLAT-1' });
  await record({ n: 2, issueKey: 'PLAT-2' });
  const { entries } = await listForIssue('PLAT-1');
  assert.deepEqual(entries.map((e) => e.n), [1]);
});
