import { kvs, WhereConditions } from '@forge/kvs';
import { privacy } from '@forge/api';
import { CLOSED, accountsOf } from './accounts.js';
import { invertedTime } from './ledger.js';

// How long the ledger keeps what it records, and what happens when an Atlassian account is closed. The customer is
// the controller of this data and picks the period in Rules; the app deletes what is older every day. A closed
// account's id is replaced with CLOSED everywhere, so the record of what an agent did stays without the person.
export { CLOSED };

/** The moment before which entries are expired, `months` back from `now`. */
export function cutoff(months, now = new Date()) {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

// Forge storage takes at most 25 keys per batch call.
async function deleteKeys(keys) {
  for (let i = 0; i < keys.length; i += 25) await kvs.batchDelete(keys.slice(i, i + 25).map((key) => ({ key })));
}

/**
 * Key prefixes that together match every 13-digit string greater than `t`, oldest first. Forge storage only queries
 * keys by prefix, so "after the cutoff" becomes at most 117 prefixes: t's first i digits plus a larger next digit.
 */
export function prefixesAfter(t) {
  const out = [];
  for (let i = 0; i < t.length; i++) {
    for (let d = Number(t[i]) + 1; d <= 9; d++) out.push(t.slice(0, i) + d);
  }
  return out;
}

/**
 * Deletes ledger entries older than the retention period, with their issue panel copies. Keys hold an inverted
 * timestamp, so everything older than the cutoff sorts after it. `max` bounds one run; the daily trigger picks up
 * the rest the next day. Returns how many entries were deleted.
 */
export async function purgeExpired(months, { now = new Date(), max = 2000 } = {}) {
  let deleted = 0;
  for (const prefix of prefixesAfter(invertedTime(cutoff(months, now).getTime()))) {
    while (deleted < max) {
      const { results } = await kvs.query().where('key', WhereConditions.beginsWith(`ledger:${prefix}`)).limit(100).getMany();
      if (!results.length) break;
      await deleteKeys(results.flatMap(({ key, value }) => {
        const [, t, id] = key.split(':');
        return value.issueKey ? [key, `byissue:${value.issueKey}:${t}:${id}`] : [key];
      }));
      deleted += results.length;
    }
  }
  return deleted;
}

async function scan(prefix, fn) {
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    for (const r of page.results) await fn(r);
    cursor = page.nextCursor;
  } while (cursor);
}

// Where each kind of record keeps an account id, with the time it was last seen there and its index kind.
const ACCOUNTS = {
  'ledger:': (e) => accountsOf(e).map((id) => [id, e.at, 'l']),
  'agent:': (a) => [[a.createdBy, a.lastUsedAt || a.createdAt, 'a'], [a.boundTo, a.lastUsedAt || a.createdAt, 'a']],
  'pending:': (p) => [[p.entry?.accountId, p.createdAt, 'l']],
};

/** The record with every closed account id replaced, or null when it holds none. */
export function scrub(value, closed) {
  const swap = (id) => (closed.has(id) ? CLOSED : id);
  const out = { ...value };
  for (const f of ['accountId', 'decidedBy', 'createdBy', 'boundTo']) if (out[f]) out[f] = swap(out[f]);
  if (out.entry?.accountId) out.entry = { ...out.entry, accountId: swap(out.entry.accountId) };
  if (out.change) {
    const change = { ...out.change };
    for (const side of ['from', 'to']) {
      if (!closed.has(change[`${side}AccountId`])) continue;
      change[side] = CLOSED;
      change[`${side}AccountId`] = CLOSED;
    }
    out.change = change;
  }
  return JSON.stringify(out) === JSON.stringify(value) ? null : out;
}

async function readIndex() {
  const index = [];
  await scan('acct:', ({ key, value }) => {
    // Atlassian account ids contain colons (712020:dbecd3f2-…), so the id is everything after acct:<kind>:.
    const [, kind, ...rest] = key.split(':');
    index.push({ key, kind, id: rest.join(':'), at: value?.at });
  });
  return index;
}

// Installations from before the index existed: build it once from the records themselves.
async function rebuildIndex() {
  const latest = new Map();
  for (const [prefix, idsOf] of Object.entries(ACCOUNTS)) {
    await scan(prefix, ({ value }) => {
      for (const [id, at, kind] of idsOf(value)) {
        const key = `acct:${kind}:${id}`;
        if (id && id !== CLOSED && at && !(latest.get(key) >= at)) latest.set(key, at);
      }
    });
  }
  for (const [key, at] of latest) await kvs.set(key, { at });
  return readIndex();
}

/**
 * Reports the stored account ids to Atlassian's personal data reporting API (weekly, its default cycle) and
 * anonymises the accounts it says are closed. Reads the account index, not the ledger; ledger appearances older
 * than the retention period are dropped from the index, because those entries have been deleted.
 * Returns { reported, closed }.
 */
export async function reportAccounts({ months, now = new Date() } = {}) {
  let index = await readIndex();
  if (!index.length) index = await rebuildIndex();
  const cut = months ? cutoff(months, now).toISOString() : null;
  const seen = new Map();
  for (const { key, kind, id, at } of index) {
    if (kind === 'l' && cut && at < cut) { await kvs.delete(key); continue; }
    if (at && !(seen.get(id) >= at)) seen.set(id, at);
  }
  let updates;
  try {
    updates = await privacy.reportPersonalData([...seen].map(([accountId, updatedAt]) => ({ accountId, updatedAt })));
  } catch (e) {
    // @forge/api rejects with the HTTP response itself when Atlassian refuses the report; make it a readable error.
    if (e instanceof Error) throw e;
    const body = await Promise.resolve(e?.text?.()).catch(() => '');
    throw new Error(`personal data report refused: HTTP ${e?.status ?? '?'} ${String(body ?? '').slice(0, 300)}`);
  }
  const closed = new Set(updates.filter((u) => u.status === 'closed').map((u) => u.accountId));
  if (closed.size) {
    // Rare: only a closed account makes the job read the records themselves.
    for (const prefix of ['ledger:', 'byissue:', 'agent:', 'pending:']) {
      await scan(prefix, async ({ key, value }) => {
        const clean = scrub(value, closed);
        if (clean) await kvs.set(key, clean);
      });
    }
    await deleteKeys(index.filter((x) => closed.has(x.id)).map((x) => x.key));
  }
  return { reported: seen.size, closed: closed.size };
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// One flat row per entry; the change is written the way the ledger table shows it.
const describeChange = (c) => (!c ? '' : c.field === 'comment' ? c.to : `${c.field}: ${c.from ?? '-'} -> ${c.to ?? '-'}`);
const describeEntry = (e) => ({
  ...e, agent: e.agent?.name || 'unverified', agentId: e.agent?.id, action: e.tool, change: describeChange(e.change),
  evidence: e.evidence ? [e.evidence.verdict, ...e.evidence.findings].join('; ') : '',
});

export const CSV_COLUMNS = ['at', 'agent', 'agentId', 'client', 'accountId', 'action', 'issueKey', 'outcome', 'change', 'reason', 'detail', 'decidedBy', 'evidence', 'requestId'];

/** Ledger entries as CSV rows (header first), for the customer's own archive. */
export const toCsv = (entries) => [CSV_COLUMNS, ...entries.map(describeEntry).map((e) => CSV_COLUMNS.map((c) => e[c]))]
  .map((row) => row.map(csvCell).join(',')).join('\n');
