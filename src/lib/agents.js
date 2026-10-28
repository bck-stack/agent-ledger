import { kvs, WhereConditions } from '@forge/kvs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

// Each agent gets its own key, shown to the admin once. Only the key's sha256 is stored, so a leaked storage dump
// cannot be used to act as an agent. An agent proves who it is by sending its key with every tool call.
const KEY_PREFIX = 'agl_';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export async function registerAgent({ name, createdBy }) {
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('Agent name is required.');
  const id = randomUUID();
  const key = KEY_PREFIX + randomBytes(24).toString('base64url');
  const agent = { id, name: clean, createdBy, createdAt: new Date().toISOString(), revoked: false, keyHint: key.slice(-4) };
  await kvs.set(`agent:${id}`, agent);
  await kvs.set(`agentkey:${sha256(key)}`, id);
  return { agent, key };
}

export async function revokeAgent(id) {
  const agent = await kvs.get(`agent:${id}`);
  if (!agent) throw new Error('Unknown agent.');
  await kvs.set(`agent:${id}`, { ...agent, revoked: true, revokedAt: new Date().toISOString() });
}

export async function listAgents() {
  const { results } = await kvs.query().where('key', WhereConditions.beginsWith('agent:')).limit(100).getMany();
  return results.map((r) => r.value).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Returns the registered, not revoked agent that owns this key, or null. */
export async function agentForKey(key) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null;
  const id = await kvs.get(`agentkey:${sha256(key)}`);
  if (!id) return null;
  const agent = await kvs.get(`agent:${id}`);
  return agent && !agent.revoked ? agent : null;
}
