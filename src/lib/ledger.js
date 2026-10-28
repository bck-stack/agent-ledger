import { kvs, WhereConditions } from '@forge/kvs';
import { randomUUID } from 'node:crypto';

// Entries are stored under an inverted timestamp so a plain key scan returns the newest first.
const invertedTime = () => String(9_999_999_999_999 - Date.now()).padStart(13, '0');

export async function record(entry) {
  const id = randomUUID();
  const full = { id, at: new Date().toISOString(), ...entry };
  await kvs.set(`ledger:${invertedTime()}:${id}`, full);
  return full;
}

export async function listLedger({ limit = 50, cursor } = {}) {
  let q = kvs.query().where('key', WhereConditions.beginsWith('ledger:')).limit(limit);
  if (cursor) q = q.cursor(cursor);
  const { results, nextCursor } = await q.getMany();
  return { entries: results.map((r) => r.value), nextCursor };
}
