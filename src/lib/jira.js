import api, { route } from '@forge/api';
import { textToAdf } from './format.js';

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

export async function getIssue(key) {
  const d = await jira(route`/rest/api/3/issue/${key}?fields=summary,status,labels,assignee,description`);
  return {
    id: d.id, key: d.key, summary: d.fields.summary, status: d.fields.status?.name, labels: d.fields.labels || [],
    assignee: d.fields.assignee?.displayName || null, assigneeAccountId: d.fields.assignee?.accountId || null,
    description: d.fields.description || null,
  };
}

let developmentFieldId;

/** The raw value of Jira's Development field for an issue, or null when the site has no such field or it is empty. */
async function developmentField(issueIdOrKey) {
  if (!developmentFieldId) {
    const fields = await jira(route`/rest/api/3/field`);
    // Only a found id is kept, so a call that could not list the fields does not turn the fallback off for good.
    developmentFieldId = (Array.isArray(fields) ? fields : []).find((f) => String(f.schema?.custom).endsWith(':devsummarycf'))?.id || null;
  }
  if (!developmentFieldId) return null;
  const d = await jira(route`/rest/api/3/issue/${issueIdOrKey}?fields=${developmentFieldId}`);
  return String(d?.fields?.[developmentFieldId] ?? '') || null;
}

/**
 * The state Jira's Development panel gives the pull requests linked to an issue: OPEN while any of them is open,
 * otherwise MERGED or DECLINED; null when nothing is linked or the site has no Development field. Its value is text,
 * for example "{pullrequest={dataType=pullrequest, state=MERGED, stateCount=1}, json=...}".
 */
export async function getDevelopmentState(issueIdOrKey) {
  return (await getDevelopmentSummary(issueIdOrKey))?.pullRequestState || null;
}

/**
 * What Jira's Development field says about an issue: the pull request state (as in getDevelopmentState) and the
 * latest deployment to each environment, e.g. { environment: 'staging', status: 'DEPLOYED', at }. The field is a
 * cache that can miss items (on 18 Dec 2026 it left out a merged pull request the Development panel listed), so it
 * can show a problem but cannot prove there is none. Null when the site has no such field or it is empty.
 */
export async function getDevelopmentSummary(issueIdOrKey) {
  const raw = await developmentField(issueIdOrKey);
  if (!raw) return null;
  const pullRequestState = raw.match(/pullrequest=\{[^}]*\bstate=([A-Z]+)/)?.[1] || null;
  let deployments = [];
  const at = raw.indexOf('json=');
  if (at >= 0) {
    try {
      const summary = JSON.parse(raw.slice(at + 5, raw.length - 1))?.cachedValue?.summary;
      deployments = (summary?.['deployment-environment']?.overall?.topEnvironments || [])
        .filter((e) => e?.title)
        .map((e) => ({ environment: String(e.title), status: String(e.status || 'UNKNOWN').toUpperCase(), at: e.lastUpdated || null }));
    } catch { /* the readable part above still gives the pull request state */ }
  }
  return { pullRequestState, deployments };
}

export async function searchIssues(jql, maxResults = 20) {
  const capped = Math.max(1, Math.min(Number(maxResults) || 20, 50));
  const d = await jira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${String(capped)}&fields=summary,status,labels,assignee`);
  return (d?.issues || []).map((i) => ({
    key: i.key,
    summary: i.fields?.summary || '',
    status: i.fields?.status?.name || '',
    labels: i.fields?.labels || [],
    assignee: i.fields?.assignee?.displayName || null,
  }));
}

export async function createIssue({ projectKey, summary, issueType = 'Task', descriptionAdf = null, labels = [] }) {
  const fields = {
    project: { key: projectKey },
    summary,
    issuetype: { name: issueType || 'Task' },
    ...(descriptionAdf ? { description: descriptionAdf } : {}),
    ...(labels.length ? { labels } : {}),
  };
  const d = await jira(route`/rest/api/3/issue`, { method: 'POST', body: { fields } });
  return { id: d.id, key: d.key };
}

export async function addComment(key, text) {
  const d = await jira(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: { body: textToAdf(text) } });
  return d.id;
}

export async function setSummary(key, summary) {
  await jira(route`/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: { summary } } });
}

export async function setDescription(key, descriptionAdf) {
  await jira(route`/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: { description: descriptionAdf } } });
}

export async function setLabels(key, labels) {
  await jira(route`/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: { labels } } });
}

export async function assignIssue(key, accountId) {
  await jira(route`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: { accountId: accountId || null } });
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

/** Throws for the first key that is not a Jira project this user can see, so a typo cannot lock an agent out. */
export async function checkProjects(keys) {
  for (const key of keys) {
    try { await jira(route`/rest/api/3/project/${key}`); }
    catch (e) { if (e.status === 404) throw new Error(`No Jira project with key ${key}.`); throw e; }
  }
}

/** True when the current user is a Jira administrator (only they may register or revoke agents). */
export async function isJiraAdmin() {
  const d = await jira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  return Boolean(d?.permissions?.ADMINISTER?.havePermission);
}

/**
 * Checks Jira site, project-admin and transition permissions for the current user
 * on a specific issue or project (uses existing `read:jira-work` scope).
 */
export async function getIssuePermissions({ issueKey, projectKey } = {}) {
  const perms = 'ADMINISTER,ADMINISTER_PROJECTS,TRANSITION_ISSUES';
  const path = issueKey
    ? route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${perms}`
    : projectKey
      ? route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${perms}`
      : route`/rest/api/3/mypermissions?permissions=${perms}`;
  const d = await jira(path);
  const p = d?.permissions || {};
  return {
    admin: Boolean(p.ADMINISTER?.havePermission),
    projectAdmin: Boolean(p.ADMINISTER_PROJECTS?.havePermission),
    transition: Boolean(p.TRANSITION_ISSUES?.havePermission),
  };
}

/** Returns the set of uppercase project keys visible to the current user (up to 500 projects). */
export async function listAccessibleProjects() {
  const keys = new Set();
  let startAt = 0;
  for (let page = 0; page < 5; page++) {
    const d = await jira(route`/rest/api/3/project/search?startAt=${String(startAt)}&maxResults=100`);
    const values = d?.values || [];
    for (const proj of values) {
      if (proj?.key) keys.add(String(proj.key).toUpperCase());
    }
    if (d?.isLast !== false || values.length < 100) break;
    startAt += values.length;
  }
  return keys;
}
