import { kvs, WhereConditions } from '@forge/kvs';
import { randomUUID } from 'node:crypto';

// Agent actions that a rule sent to a human. The request keeps what the agent asked for (never its key), so the
// approver can apply it later.
export async function createRequest(request) {
  const id = randomUUID();
  const full = { id, createdAt: new Date().toISOString(), ...request };
  await kvs.set(`pending:${id}`, full);
  return full;
}

export async function listPending() {
  const requests = [];
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith('pending:')).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    requests.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor);
  return requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getRequest(id) {
  if (!id) return null;
  return (await kvs.get(`pending:${id}`)) || null;
}

/** Removes the request and returns it, so the same request cannot be decided twice. */
export async function takeRequest(id) {
  const request = await kvs.get(`pending:${id}`);
  if (!request) throw new Error('This request was already decided or does not exist.');
  await kvs.delete(`pending:${id}`);
  return request;
}
