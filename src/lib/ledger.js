import { kvs, WhereConditions } from '@forge/kvs';
import { randomUUID } from 'node:crypto';
import { accountsOf, noteAccounts } from './accounts.js';

// Entries are stored under an inverted timestamp so a plain key scan returns the newest first. Each entry is also
// written under its issue key, so the issue panel can list one issue's history without scanning everything.
export const invertedTime = (ms = Date.now()) => String(9_999_999_999_999 - ms).padStart(13, '0');

export async function record(entry) {
  const id = randomUUID();
  const full = { id, at: new Date().toISOString(), ...entry };
  const t = invertedTime();
  await kvs.set(`ledger:${t}:${id}`, full);
  if (full.issueKey) await kvs.set(`byissue:${full.issueKey}:${t}:${id}`, full);
  await noteAccounts(accountsOf(full), full.at);
  return full;
}

export async function listLedger({ limit = 50, cursor } = {}) {
  let q = kvs.query().where('key', WhereConditions.beginsWith('ledger:')).limit(limit);
  if (cursor) q = q.cursor(cursor);
  const { results, nextCursor } = await q.getMany();
  return { entries: results.map((r) => r.value), nextCursor };
}

/** The newest entries for one issue; `more` says older ones exist beyond `limit`. */
export async function listForIssue(issueKey, limit = 20) {
  const { results, nextCursor } = await kvs.query().where('key', WhereConditions.beginsWith(`byissue:${issueKey}:`)).limit(limit).getMany();
  return { entries: results.map((r) => r.value), more: Boolean(nextCursor) };
}

/** Finds a stored ledger entry by id (uses issue index when `issueKey` is supplied, else scans recent pages). */
export async function findEntry(id, issueKey = null) {
  if (!id) return null;
  const prefix = issueKey ? `byissue:${issueKey}:` : 'ledger:';
  let cursor;
  let scanned = 0;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    for (const r of page.results) {
      if (r.value?.id === id) {
        const parts = r.key.split(':');
        const t = issueKey ? parts[2] : parts[1];
        const ledgerKey = `ledger:${t}:${id}`;
        const byIssueKey = r.value.issueKey ? `byissue:${r.value.issueKey}:${t}:${id}` : null;
        return { entry: r.value, ledgerKey, byIssueKey };
      }
    }
    scanned += page.results.length;
    cursor = page.nextCursor;
  } while (cursor && scanned < 1000);
  return null;
}

/** Marks an existing ledger entry as reverted in both the main ledger and the issue index. */
export async function markEntryReverted(found, revertedByEntryId) {
  if (!found) return;
  const updated = { ...found.entry, reverted: true, revertedByEntryId };
  await kvs.set(found.ledgerKey, updated);
  if (found.byIssueKey) await kvs.set(found.byIssueKey, updated);
}
