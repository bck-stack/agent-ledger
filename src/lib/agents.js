import { kvs, WhereConditions } from '@forge/kvs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { noteAccounts } from './accounts.js';

// Each agent gets its own key, shown to the admin once. Only the key's sha256 is stored, so a leaked storage dump
// cannot be used to act as an agent. An agent proves who it is by sending its key with every tool call.
// A key that leaks anyway is contained: it is bound to the Jira user who first used it, limited to the agent's
// projects and actions, and can be replaced in one click.
const KEY_PREFIX = 'agl_';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const newKey = () => KEY_PREFIX + randomBytes(24).toString('base64url');
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

// Admins type projects the way Jira shows them, e.g. "PLAT (Platform Development)"; only the leading key counts.
export const projectKeys = (v) => [...new Set(list(v).map((s) => (/^[A-Za-z][A-Za-z0-9_]*/.exec(s)?.[0] || '').toUpperCase()).filter(Boolean))];
export const isIssueKey = (k) => /^[A-Z][A-Z0-9_]*-\d+$/i.test(String(k || ''));

export const ACTION_NAMES = [
  'get-issue',
  'search-issues',
  'create-issue',
  'add-comment',
  'update-summary',
  'update-description',
  'update-labels',
  'assign-issue',
  'transition',
];

async function issueKey(agent) {
  const key = newKey();
  const keyHash = sha256(key);
  await kvs.set(`agentkey:${keyHash}`, agent.id);
  return { key, keyHash, keyHint: key.slice(-4) };
}

/** `projects`: comma-separated project keys ('' = all). `actions`: subset of ACTION_NAMES (empty = all). */
export async function registerAgent({ name, createdBy, projects, actions }) {
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('Agent name is required.');
  const agent = {
    id: randomUUID(), name: clean, createdBy, createdAt: new Date().toISOString(), revoked: false,
    projects: projectKeys(projects),
    actions: (actions || []).filter((a) => ACTION_NAMES.includes(a)),
    boundTo: null, lastUsedAt: null, uses: 0,
  };
  const { key, keyHash, keyHint } = await issueKey(agent);
  await kvs.set(`agent:${agent.id}`, { ...agent, keyHash, keyHint });
  await noteAccounts([createdBy], agent.createdAt, 'a');
  return { agent: { ...agent, keyHint }, key };
}

/** A new key for the agent; the old one stops working at once. The user binding is cleared with it. */
export async function rotateKey(id) {
  const agent = await kvs.get(`agent:${id}`);
  if (!agent || agent.revoked) throw new Error('Unknown or revoked agent.');
  if (agent.keyHash) await kvs.delete(`agentkey:${agent.keyHash}`);
  const { key, keyHash, keyHint } = await issueKey(agent);
  const updated = { ...agent, keyHash, keyHint, boundTo: null, rotatedAt: new Date().toISOString() };
  await kvs.set(`agent:${id}`, updated);
  return { agent: updated, key };
}

export async function revokeAgent(id) {
  const agent = await kvs.get(`agent:${id}`);
  if (!agent) throw new Error('Unknown agent.');
  await kvs.set(`agent:${id}`, { ...agent, revoked: true, revokedAt: new Date().toISOString() });
}

/** Updates an active agent's project and action scope without rotating or revoking its key. */
export async function updateAgentScope(id, { projects, actions }) {
  const agent = await kvs.get(`agent:${id}`);
  if (!agent || agent.revoked) throw new Error('Unknown or revoked agent.');
  const updated = {
    ...agent,
    projects: projectKeys(Array.isArray(projects) ? projects.join(',') : projects),
    actions: (actions || []).filter((a) => ACTION_NAMES.includes(a)),
    updatedAt: new Date().toISOString(),
  };
  await kvs.set(`agent:${id}`, updated);
  const { keyHash, ...safe } = updated;
  return safe;
}

export async function listAgents() {
  const { results } = await kvs.query().where('key', WhereConditions.beginsWith('agent:')).limit(100).getMany();
  // Agents registered before project keys were cleaned up may hold "PLAT (Platform Development)"; show the key.
  return results.map(({ value: { keyHash, ...a } }) => ({ ...a, projects: projectKeys((a.projects || []).join(',')) }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Returns the registered, not revoked agent that owns this key, or null. */
export async function agentForKey(key) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null;
  const hash = sha256(key);
  const id = await kvs.get(`agentkey:${hash}`);
  if (!id) return null;
  const agent = await kvs.get(`agent:${id}`);
  // Agents registered before key rotation existed have no keyHash; their one key is still valid.
  if (!agent || agent.revoked || (agent.keyHash && agent.keyHash !== hash)) return null;
  return agent;
}

/**
 * Whether this agent may do `action` on `projectKey` for `accountId`. The first use binds the key to that Jira user;
 * from then on the key is refused for anyone else. Allowed calls update the agent's last use.
 */
export async function authorize(agent, { accountId, action, projectKey }) {
  if (agent.boundTo && agent.boundTo !== accountId) {
    return { ok: false, reason: 'This agent key is bound to another Jira user' };
  }
  const projects = projectKeys((agent.projects || []).join(','));
  if (projects.length && projectKey && !projects.includes(projectKey)) {
    return { ok: false, reason: `This agent may only work in ${projects.join(', ')}` };
  }
  if (agent.actions?.length && !agent.actions.includes(action)) {
    return { ok: false, reason: `This agent may not ${action}` };
  }
  const lastUsedAt = new Date().toISOString();
  await kvs.set(`agent:${agent.id}`, {
    ...agent, boundTo: agent.boundTo || accountId || null, lastUsedAt, uses: (agent.uses || 0) + 1,
  });
  if (!agent.boundTo && accountId) await noteAccounts([accountId], lastUsedAt, 'a');
  return { ok: true };
}
