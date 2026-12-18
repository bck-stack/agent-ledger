import Resolver from '@forge/resolver';
import { getAppContext } from '@forge/api';
import { registerAgent, revokeAgent, rotateKey, updateAgentScope, listAgents, projectKeys } from './lib/agents.js';
import { listLedger, listForIssue, record, findEntry, markEntryReverted } from './lib/ledger.js';
import { getPolicy, setPolicy, resolvePolicy, parseLabels } from './lib/policy.js';
import { listPending, getRequest, takeRequest } from './lib/approvals.js';
import {
  isJiraAdmin, getIssuePermissions, listAccessibleProjects, checkProjects,
  getIssue, setSummary, setLabels, assignIssue, findTransition, applyTransition,
} from './lib/jira.js';
import { evidenceReport } from './lib/evidence.js';
import { readinessSummary, adfToText, projectOf } from './lib/format.js';
import { CLOSED, toCsv } from './lib/retention.js';
import { ACTIONS } from './tools.js';

// Backend for the Agent Ledger page and the issue panel. Non-admins only see entries and pending requests
// from projects they can browse in Jira; approving follows the site's `approverRole` rule (`project` or `admin`);
// managing agents, rules and CSV exports is for Jira site admins only.
const resolver = new Resolver();

const requireAdmin = async () => {
  if (!(await isJiraAdmin())) throw new Error('Only Jira admins can do this.');
};

// Atlassian's MCP endpoint for this app. Built from the running app's id, so a copy of the app shows its own address.
const mcpUrl = () => `https://mcp.atlassian.com/forge/${getAppContext().appAri.appId}`;

const sameLabelSet = (a = [], b = []) => {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
};

const parseRecordedLabels = (val) => {
  if (Array.isArray(val)) return parseLabels(val);
  if (!val || val === '(none)') return [];
  return parseLabels(String(val));
};

async function canDecideTarget(policy, { issueKey, projectKey }) {
  const perms = await getIssuePermissions({ issueKey, projectKey });
  if (perms.admin) return true;
  if (policy.approverRole === 'admin') return false;
  return perms.projectAdmin || perms.transition;
}

async function canRevertIssue(issueKey) {
  const perms = await getIssuePermissions({ issueKey });
  return perms.admin || perms.projectAdmin;
}

function filterEntriesForViewer(entries, accessibleProjects, accountId) {
  return (entries || []).filter((e) => {
    const proj = projectOf(e?.issueKey);
    if (proj) return accessibleProjects.has(proj);
    // Project-less entries (such as JQL searches) stay visible only to the caller who ran them.
    return Boolean(accountId && e?.accountId === accountId);
  });
}

function pendingProjectKey(req) {
  return projectOf(req?.entry?.issueKey) || String(req?.args?.projectKey || '').trim().toUpperCase();
}

const MAX_FILTERED_PAGES = 5;

/**
 * Fetches up to `target` viewer-visible ledger entries for non-admins by walking up to
 * `MAX_FILTERED_PAGES` storage pages, so restricted projects do not leave an empty first page.
 */
async function listVisibleLedger({ cursor, accountId, accessible, target = 50, firstPage = null }) {
  const entries = [];
  let nextCursor = cursor;
  let pages = 0;
  while (pages < MAX_FILTERED_PAGES) {
    const page = pages === 0 && firstPage
      ? firstPage
      : await listLedger({ limit: 50, cursor: nextCursor });
    entries.push(...filterEntriesForViewer(page.entries, accessible, accountId));
    nextCursor = page.nextCursor;
    pages += 1;
    if (!nextCursor || entries.length >= target) break;
  }
  return { entries, nextCursor };
}

/**
 * Annotates non-admin ledger entries with `canRevert` based on project-admin permissions,
 * checking Jira once per distinct project key.
 */
async function attachRevertFlags(entries, projectAdminCache = new Map()) {
  const out = [];
  for (const e of entries) {
    const proj = projectOf(e?.issueKey);
    let canRevert = false;
    if (proj) {
      if (!projectAdminCache.has(proj)) {
        const perms = await getIssuePermissions({ projectKey: proj }).catch(() => ({ admin: false, projectAdmin: false }));
        projectAdminCache.set(proj, Boolean(perms.admin || perms.projectAdmin));
      }
      canRevert = projectAdminCache.get(proj);
    }
    out.push({ ...e, canRevert });
  }
  return out;
}

/**
 * Reverts an agent-made summary, status, labels or assignee change back to its recorded `from` value
 * when the current Jira value still matches what the agent wrote (prevents overwriting newer human edits).
 * Writes a `reverted` entry to the ledger. Exported for unit testing.
 */
export async function revertLedgerEntry({ entryId, issueKey, accountId }) {
  if (issueKey) {
    if (!(await canRevertIssue(issueKey))) {
      throw new Error('Only Jira admins or project admins can revert changes.');
    }
  } else {
    await requireAdmin();
  }
  const found = await findEntry(entryId, issueKey || null);
  if (!found) throw new Error('Ledger entry not found.');
  const { entry } = found;
  if (!issueKey && entry.issueKey && !(await canRevertIssue(entry.issueKey))) {
    throw new Error('Only Jira admins or project admins can revert changes.');
  }
  if (entry.outcome !== 'done' || !entry.change) throw new Error('Only completed agent changes can be reverted.');
  if (entry.reverted) throw new Error('This change was already reverted.');
  const { field, from, to } = entry.change;
  if (!['summary', 'status', 'labels', 'assignee'].includes(field)) {
    throw new Error('Only summary, status, labels and assignee changes can be reverted.');
  }

  const current = await getIssue(entry.issueKey);
  let currentDisplay;
  let restoredDisplay;
  let extraChange = {};

  if (field === 'summary') {
    if (from == null || from === '') throw new Error('No recorded previous summary to revert to.');
    if (to != null && current.summary !== to) {
      throw new Error('Summary changed after the agent edit; refusing to overwrite newer changes.');
    }
    currentDisplay = current.summary;
    restoredDisplay = String(from).slice(0, 255);
    await setSummary(entry.issueKey, restoredDisplay);
  } else if (field === 'status') {
    if (from == null || from === '') throw new Error('No recorded previous status to revert to.');
    if (to != null && String(current.status || '').toLowerCase() !== String(to).toLowerCase()) {
      throw new Error('Status changed after the agent edit; refusing to overwrite newer changes.');
    }
    currentDisplay = current.status;
    restoredDisplay = from;
    const target = await findTransition(entry.issueKey, from);
    await applyTransition(entry.issueKey, target.id);
  } else if (field === 'labels') {
    const prevLabels = Array.isArray(entry.change.fromLabels) ? entry.change.fromLabels : parseRecordedLabels(from);
    const expectedLabels = Array.isArray(entry.change.toLabels) ? entry.change.toLabels : parseRecordedLabels(to);
    if (!sameLabelSet(current.labels || [], expectedLabels)) {
      throw new Error('Labels changed after the agent edit; refusing to overwrite newer changes.');
    }
    currentDisplay = (current.labels || []).join(', ') || '(none)';
    restoredDisplay = prevLabels.join(', ') || '(none)';
    extraChange = { fromLabels: [...(current.labels || [])], toLabels: [...prevLabels] };
    await setLabels(entry.issueKey, prevLabels);
  } else {
    if (!('fromAccountId' in entry.change) && from !== 'Unassigned') {
      throw new Error('No recorded previous assignee account ID to revert to.');
    }
    const prevAccountId = 'fromAccountId' in entry.change ? entry.change.fromAccountId : null;
    if (prevAccountId === CLOSED) throw new Error('The previous assignee\'s Atlassian account is closed.');
    const expectedAccountId = 'toAccountId' in entry.change
      ? entry.change.toAccountId
      : (to === 'Unassigned' ? null : to);
    if ((current.assigneeAccountId || null) !== (expectedAccountId || null)) {
      throw new Error('Assignee changed after the agent edit; refusing to overwrite newer changes.');
    }
    currentDisplay = current.assigneeAccountId || 'Unassigned';
    restoredDisplay = prevAccountId || 'Unassigned';
    extraChange = { fromAccountId: current.assigneeAccountId || null, toAccountId: prevAccountId || null };
    await assignIssue(entry.issueKey, prevAccountId || null);
  }

  const revertedEntry = await record({
    tool: entry.tool,
    accountId: accountId || null,
    agent: entry.agent,
    client: entry.client || null,
    issueKey: entry.issueKey,
    reason: `Reverted ${field} change`,
    outcome: 'reverted',
    decidedBy: accountId || null,
    revertedEntryId: entry.id,
    detail: field === 'assignee' ? 'Put the previous assignee back' : `Reverted ${field} back to "${restoredDisplay}"`,
    change: { field, from: currentDisplay, to: restoredDisplay, ...extraChange },
  });
  await markEntryReverted(found, revertedEntry.id);
  return { ok: true, entry: revertedEntry };
}

/**
 * Loads the issue panel payload: recent activity, Done readiness from evidence,
 * pending approvals for this issue, and viewer permissions (`admin`, `canApprove`, `canRevert`).
 * Exported for unit testing.
 */
export async function loadIssueActivity({ issueKey, cloudId }) {
  if (!issueKey) {
    return { issueKey: null, admin: false, canApprove: false, canRevert: false, entries: [], more: false, pending: [], readiness: null };
  }
  const [activity, perms, policy, allPending] = await Promise.all([
    listForIssue(issueKey),
    getIssuePermissions({ issueKey }).catch(() => ({ admin: false, projectAdmin: false, transition: false })),
    getPolicy().catch(() => ({ approverRole: 'admin' })),
    listPending().catch(() => []),
  ]);
  const admin = Boolean(perms.admin);
  const canRevert = Boolean(perms.admin || perms.projectAdmin);
  const canApprove = Boolean(
    perms.admin || (policy.approverRole !== 'admin' && (perms.projectAdmin || perms.transition)),
  );
  const pending = allPending.filter((p) => p.entry?.issueKey === issueKey);

  let readiness = null;
  try {
    const issue = await getIssue(issueKey);
    const evidence = await evidenceReport({ cloudId, issueId: issue.id, description: issue.description });
    readiness = readinessSummary(evidence);
  } catch (e) {
    readiness = {
      status: 'NEEDS HUMAN',
      verdict: 'unknown',
      criteriaDone: 0,
      criteriaTotal: 0,
      criteriaText: 'Unavailable',
      prText: 'Unavailable',
      deployText: 'Unavailable',
      findings: [`Could not load readiness evidence: ${String(e.message || e).slice(0, 200)}`],
    };
  }

  return { issueKey, admin, canApprove, canRevert, approverRole: policy.approverRole, pending, readiness, ...activity };
}

/**
 * Loads the global Agent Ledger page payload with project-scoped visibility for non-admins.
 * Exported for unit testing.
 */
export async function loadOverview({ accountId } = {}) {
  const [admin, agents, ledger, rawPending, policy] = await Promise.all([
    isJiraAdmin(), listAgents(), listLedger({ limit: 50 }), listPending(), getPolicy(),
  ]);
  if (admin) {
    const pending = rawPending.map((p) => ({ ...p, canApprove: true }));
    return { admin: true, agents, pending, policy, mcpUrl: mcpUrl(), ...ledger };
  }

  const accessible = await listAccessibleProjects();
  const visibleLedger = await listVisibleLedger({ accountId, accessible, firstPage: ledger });
  const entries = await attachRevertFlags(visibleLedger.entries);
  const visibleAgents = agents.filter((a) => !a.projects?.length || a.projects.some((pk) => accessible.has(pk)));
  const visiblePending = rawPending.filter((p) => {
    const proj = pendingProjectKey(p);
    return proj ? accessible.has(proj) : Boolean(accountId && p.entry?.accountId === accountId);
  });

  const permCache = new Map();
  const pending = [];
  for (const p of visiblePending) {
    let canApprove = false;
    if (policy.approverRole !== 'admin') {
      const targetKey = `${p.entry?.issueKey || ''}|${p.args?.projectKey || ''}`;
      if (!permCache.has(targetKey)) {
        permCache.set(
          targetKey,
          await canDecideTarget(policy, { issueKey: p.entry?.issueKey, projectKey: p.args?.projectKey }).catch(() => false),
        );
      }
      canApprove = permCache.get(targetKey);
    }
    pending.push({ ...p, canApprove });
  }

  return { admin: false, agents: visibleAgents, pending, policy, mcpUrl: mcpUrl(), entries, nextCursor: visibleLedger.nextCursor };
}

/** Loads older ledger entries, applying the same project visibility filter and project-admin revert flags for non-admins. Exported for unit testing. */
export async function loadLedgerPage({ cursor, accountId } = {}) {
  const admin = await isJiraAdmin();
  if (admin) return listLedger({ limit: 50, cursor });
  const accessible = await listAccessibleProjects();
  const visible = await listVisibleLedger({ cursor, accountId, accessible });
  const entries = await attachRevertFlags(visible.entries);
  return { entries, nextCursor: visible.nextCursor };
}

/** Registers a new agent after validating any supplied project keys against Jira. Exported for unit testing. */
export async function registerAgentAction({ name, projects, actions, createdBy }) {
  await requireAdmin();
  const keys = projectKeys(projects);
  if (keys.length) await checkProjects(keys);
  return registerAgent({ name, createdBy, projects, actions });
}

/** Updates an existing agent's project and action scope after validating any supplied project keys against Jira. Exported for unit testing. */
export async function updateAgentScopeAction({ id, projects, actions }) {
  await requireAdmin();
  const keys = projectKeys(Array.isArray(projects) ? projects.join(',') : projects);
  if (keys.length) await checkProjects(keys);
  return updateAgentScope(id, { projects, actions });
}

resolver.define('overview', async ({ context }) => loadOverview({ accountId: context?.accountId }));

resolver.define('registerAgent', async ({ payload, context }) => registerAgentAction({
  name: payload.name,
  projects: payload.projects,
  actions: payload.actions,
  createdBy: context.accountId,
}));

resolver.define('rotateKey', async ({ payload }) => {
  await requireAdmin();
  return rotateKey(payload.id);
});

resolver.define('revokeAgent', async ({ payload }) => {
  await requireAdmin();
  await revokeAgent(payload.id);
  return { ok: true };
});

resolver.define('updateAgentScope', async ({ payload }) => updateAgentScopeAction({
  id: payload.id,
  projects: payload.projects,
  actions: payload.actions,
}));

resolver.define('savePolicy', async ({ payload }) => {
  await requireAdmin();
  return setPolicy(payload);
});

/**
 * Decides a pending approval request (approve or deny). Exported for unit testing.
 * Checks approval permission before removing the request, re-validates protected labels and
 * live Done evidence at approval time, marks changed descriptions `stale`, and surfaces apply errors.
 */
export async function decideRequest({ id, approve, note, accountId, cloudId }) {
  const existing = await getRequest(id);
  if (!existing) throw new Error('This request was already decided or does not exist.');
  const policy = await getPolicy();
  const allowed = await canDecideTarget(policy, {
    issueKey: existing.entry?.issueKey,
    projectKey: existing.args?.projectKey,
  });
  if (!allowed) {
    throw new Error(
      policy.approverRole === 'admin'
        ? 'Only Jira admins can decide approval requests.'
        : 'Only Jira admins, project admins, or reviewers with transition permission can decide this request.',
    );
  }

  const request = await takeRequest(id);
  const decided = { ...request.entry, requestId: request.id, decidedBy: accountId, evidence: request.evidence };
  if (!approve) {
    const cleanNote = String(note || '').trim().slice(0, 300);
    const baseDetail = request.effect ? `${request.rule}: ${request.effect}` : request.rule;
    const detail = cleanNote ? `${cleanNote} (${baseDetail})` : baseDetail;
    await record({ ...decided, outcome: 'denied', detail, ...(cleanNote ? { decisionNote: cleanNote } : {}) });
    return { ok: true };
  }
  try {
    const action = ACTIONS[request.tool];
    const plan = await action.plan(request.args, { cloudId });
    const effective = resolvePolicy(policy, request.entry?.agent?.id);

    // Re-check protected labels on the live issue (a protected label may have been added while waiting).
    const touchedLabels = [...(plan.issue?.labels || []), ...(plan.labelsToTouch || [])];
    const hitLabel = effective.protectedLabels.find((lbl) => touchedLabels.includes(lbl));
    if (hitLabel) {
      const detail = `Blocked on approval: issue now carries protected label "${hitLabel}"`;
      await record({ ...decided, outcome: 'blocked', detail });
      return { ok: false, blocked: true, detail };
    }

    // Re-check Done evidence on approval (e.g. a new open PR or failed deployment appeared while waiting).
    const freshEvidence = plan.evidence ? { verdict: plan.evidence.verdict, findings: plan.evidence.findings } : undefined;
    if (request.tool === 'transition' && plan.targetCategory === 'done' && effective.doneNeedsEvidence && plan.evidence?.verdict === 'fail') {
      const detail = `Blocked on approval: evidence no longer supports done (${plan.evidence.findings.join('; ')})`;
      await record({ ...decided, outcome: 'blocked', detail, evidence: freshEvidence });
      return { ok: false, blocked: true, detail };
    }

    if (request.tool === 'update-description' && request.snapshot?.descriptionText !== undefined) {
      const currentText = adfToText(plan.issue?.description);
      if (currentText !== request.snapshot.descriptionText) {
        const detail = 'Description changed after this request was created; marked stale and not overwritten';
        await record({ ...decided, outcome: 'stale', detail });
        return { ok: false, stale: true, detail };
      }
    }
    const { change } = await action.apply(request.args, plan);
    await record({ ...decided, ...(freshEvidence ? { evidence: freshEvidence } : {}), outcome: 'done', detail: 'Approved', change });
    return { ok: true };
  } catch (e) {
    const detail = String(e.message || e).slice(0, 300);
    await record({ ...decided, outcome: 'error', detail });
    return { ok: false, error: true, detail };
  }
}

// A human decides a waiting request. Approved changes are made as the approver, so Jira checks the approver's
// permissions, and the ledger shows who let it through.
resolver.define('decide', async ({ payload, context }) => decideRequest({
  id: payload.id,
  approve: payload.approve,
  note: payload.note,
  accountId: context.accountId,
  cloudId: context.cloudId,
}));

resolver.define('revertEntry', async ({ payload, context }) => revertLedgerEntry({
  entryId: payload?.entryId,
  issueKey: payload?.issueKey,
  accountId: context.accountId,
}));

// Older ledger entries, 50 at a time, for the "Show older entries" button.
resolver.define('ledgerPage', async ({ payload, context }) => loadLedgerPage({
  cursor: payload?.cursor,
  accountId: context?.accountId,
}));

// The ledger as CSV, 500 entries per call, for admins who keep records longer than the retention period.
resolver.define('exportCsv', async ({ payload }) => {
  await requireAdmin();
  const entries = [];
  let cursor = payload?.cursor;
  do {
    const page = await listLedger({ limit: 100, cursor });
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor && entries.length < 500);
  return { csv: toCsv(entries), count: entries.length, nextCursor: cursor };
});

resolver.define('issueActivity', async ({ context }) => loadIssueActivity({
  issueKey: context.extension?.issue?.key,
  cloudId: context.cloudId,
}));

export const handler = resolver.getDefinitions();
