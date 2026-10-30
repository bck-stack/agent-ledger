import { kvs, WhereConditions } from '@forge/kvs';
import { randomUUID } from 'node:crypto';
import { noteAccounts } from './accounts.js';

// Entries are stored under an inverted timestamp so a plain key scan returns the newest first. Each entry is also
// written under its issue key, so the issue panel can list one issue's history without scanning everything.
export const invertedTime = (ms = Date.now()) => String(9_999_999_999_999 - ms).padStart(13, '0');

export async function record(entry) {
  const id = randomUUID();
  const full = { id, at: new Date().toISOString(), ...entry };
  const t = invertedTime();
  await kvs.set(`ledger:${t}:${id}`, full);
  if (full.issueKey) await kvs.set(`byissue:${full.issueKey}:${t}:${id}`, full);
  await noteAccounts([full.accountId, full.decidedBy], full.at);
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
