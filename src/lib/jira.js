import api, { route } from '@forge/api';

// All Jira calls run as the user the agent acts for, so Jira's own permissions still decide what is allowed.
async function jira(path, { method = 'GET', body } = {}) {
  const res = await api.asUser().requestJira(path, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg = data?.errorMessages?.join(' ') || Object.values(data?.errors || {}).join(' ') || text.slice(0, 200);
    throw Object.assign(new Error(`Jira answered ${res.status}: ${msg}`), { status: res.status });
  }
  return data;
}

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

export async function getIssue(key) {
  const d = await jira(route`/rest/api/3/issue/${key}?fields=summary,status,labels,assignee,description`);
  return {
    id: d.id, key: d.key, summary: d.fields.summary, status: d.fields.status?.name, labels: d.fields.labels || [],
    assignee: d.fields.assignee?.displayName || null, description: d.fields.description || null,
  };
}

export async function addComment(key, text) {
  const d = await jira(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: { body: adf(text) } });
  return d.id;
}

export async function setSummary(key, summary) {
  await jira(route`/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: { summary } } });
}

// Status names depend on the site's language and workflow ("Done" is "Tamam" on a Turkish site), so the usual English
// words also match Jira's language-independent status categories.
const CATEGORY = {
  'to do': 'new', todo: 'new', open: 'new', backlog: 'new',
  'in progress': 'indeterminate', doing: 'indeterminate', started: 'indeterminate',
  done: 'done', closed: 'done', complete: 'done', completed: 'done', resolved: 'done',
};

/** Finds the transition whose name or target status matches `to` (case-insensitive), or else the first transition into
 * the matching status category (Jira lists transitions in workflow order, so "In Progress" picks the first in-progress
 * status, not a later review step). Returns its id, target status name and status category key. */
export async function findTransition(key, to) {
  const { transitions } = await jira(route`/rest/api/3/issue/${key}/transitions`);
  const want = String(to).trim().toLowerCase();
  const t = transitions.find((x) => x.name.toLowerCase() === want || x.to?.name?.toLowerCase() === want)
    || transitions.find((x) => x.to?.statusCategory?.key === CATEGORY[want]);
  if (!t) throw Object.assign(new Error(`No transition to "${to}". Available: ${transitions.map((x) => x.to?.name || x.name).join(', ')}`), { status: 400 });
  return { id: t.id, toName: t.to?.name || t.name, category: t.to?.statusCategory?.key };
}

export async function applyTransition(key, transitionId) {
  await jira(route`/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: transitionId } } });
}

/** True when the current user is a Jira administrator (only they may register or revoke agents). */
/** Throws for the first key that is not a Jira project this user can see, so a typo cannot lock an agent out. */
export async function checkProjects(keys) {
  for (const key of keys) {
    try { await jira(route`/rest/api/3/project/${key}`); }
    catch (e) { if (e.status === 404) throw new Error(`No Jira project with key ${key}.`); throw e; }
  }
}

export async function isJiraAdmin() {
  const d = await jira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  return Boolean(d?.permissions?.ADMINISTER?.havePermission);
}
