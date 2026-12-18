import { agentForKey, authorize, isIssueKey, projectKeys } from './lib/agents.js';
import { record, listForIssue } from './lib/ledger.js';
import { getPolicy, resolvePolicy, evaluate, parseLabels, checkRateLimit, recordRateLimit, READ_ONLY_TOOLS } from './lib/policy.js';
import { createRequest } from './lib/approvals.js';
import {
  getIssue, searchIssues, createIssue, addComment, setSummary, setDescription, setLabels, assignIssue,
  findTransition, applyTransition,
} from './lib/jira.js';
import { evidenceReport } from './lib/evidence.js';
import { textToAdf, adfToText, criteriaDiffers, describeCriteriaEdit, lostAsPlainText } from './lib/format.js';

// MCP tools that agents use to work in Jira. Every call, allowed or not, lands in the ledger with the Atlassian user it
// runs for (verified by Atlassian), the agent (verified by its key) and the client the agent names (its own claim).
// Before anything changes, the site's rules (and any per-agent overrides / hourly rate limits) decide: go ahead,
// wait for a human, or refuse.
const clip = (s, n = 300) => (s == null ? null : String(s).slice(0, n));

const isProjectKey = (k) => /^[A-Z][A-Z0-9_]*$/i.test(String(k || '').trim());

/**
 * Splits a top-level `ORDER BY` clause (outside quotes and parentheses, case-insensitive) from a JQL query
 * and scopes the filter part to `allowedProjects` while keeping `ORDER BY` at the end.
 * Rejects unbalanced parentheses or unclosed quotes so project scoping cannot be escaped.
 */
export function scopeJql(jql, allowedProjects = []) {
  const clean = String(jql || '').trim();
  if (!allowedProjects.length) return clean;
  const prefix = `project in (${allowedProjects.join(', ')})`;

  let quote = null;
  let depth = 0;
  let orderIdx = -1;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth < 0) throw new Error('Unbalanced parentheses in jql');
      continue;
    }
    if (depth === 0 && orderIdx < 0 && (i === 0 || /\s/.test(clean[i - 1]))) {
      const rest = clean.slice(i);
      if (/^ORDER\s+BY\b/i.test(rest)) {
        orderIdx = i;
      }
    }
  }
  if (quote !== null || depth !== 0) {
    throw new Error('Unbalanced parentheses or quotes in jql');
  }

  if (orderIdx < 0) return `${prefix} AND (${clean})`;
  const wherePart = clean.slice(0, orderIdx).trim();
  const orderPart = clean.slice(orderIdx).trim();
  return wherePart ? `${prefix} AND (${wherePart}) ${orderPart}` : `${prefix} ${orderPart}`;
}

// Each action has a `plan` step (read what it needs, no changes) and an `apply` step (the change itself). Approved
// requests run `apply` later from the approval screen, as the approving user. `ctx` carries the site's cloudId and agent.
export const ACTIONS = {
  'get-issue': {
    needsIssueKey: true,
    plan: async ({ issueKey }) => {
      const [issue, history] = await Promise.all([
        getIssue(issueKey),
        listForIssue(issueKey, 15).catch(() => ({ entries: [] })),
      ]);
      const recentDenials = (history.entries || [])
        .filter((e) => e.outcome === 'denied')
        .slice(0, 3)
        .map((e) => ({
          at: e.at,
          action: e.tool,
          ...(e.decisionNote ? { note: e.decisionNote } : {}),
          detail: e.detail,
        }));
      return { issue, recentDenials };
    },
    apply: async (_args, { issue: { description, id, assigneeAccountId, ...issue }, recentDenials }) => ({
      change: null,
      message: JSON.stringify({
        ...issue,
        description: clip(adfToText(description), 10000),
        ...(recentDenials?.length ? { recentDenials } : {}),
      }),
    }),
  },
  'search-issues': {
    needsIssueKey: false,
    plan: async ({ jql, maxResults }, ctx) => {
      const cleanJql = String(jql || '').trim();
      if (!cleanJql) throw new Error('jql is required');
      const allowedProjects = projectKeys((ctx?.agent?.projects || []).join(','));
      const scopedJql = scopeJql(cleanJql, allowedProjects);
      return { scopedJql, maxResults: Number(maxResults) || 20, allowedProjects };
    },
    apply: async (_args, { scopedJql, maxResults, allowedProjects }) => {
      const issues = await searchIssues(scopedJql, maxResults);
      const filtered = allowedProjects.length
        ? issues.filter((i) => allowedProjects.includes(String(i.key || '').split('-')[0].toUpperCase()))
        : issues;
      return { change: null, message: JSON.stringify({ count: filtered.length, issues: filtered }) };
    },
  },
  'create-issue': {
    needsIssueKey: false,
    needsProjectKey: true,
    plan: async ({ projectKey, summary, issueType, description, labels }) => {
      const cleanSummary = String(summary || '').trim().slice(0, 255);
      if (!cleanSummary) throw new Error('summary is required');
      const parsedLabels = parseLabels(labels);
      const descriptionAdf = description ? textToAdf(String(description).slice(0, 10000)) : null;
      return {
        issue: { labels: parsedLabels },
        labelsToTouch: parsedLabels,
        createSpec: {
          projectKey: String(projectKey).trim().toUpperCase(),
          summary: cleanSummary,
          issueType: String(issueType || 'Task').trim().slice(0, 60) || 'Task',
          descriptionAdf,
          labels: parsedLabels,
        },
      };
    },
    apply: async (_args, { createSpec }) => {
      const created = await createIssue(createSpec);
      return {
        issueKey: created.key,
        change: { field: 'issue', from: null, to: `${created.key}: ${clip(createSpec.summary, 180)}` },
        message: `Created ${created.key}: ${createSpec.summary}`,
      };
    },
  },
  'add-comment': {
    needsIssueKey: true,
    plan: async ({ issueKey }) => ({ issue: await getIssue(issueKey) }),
    apply: async ({ issueKey, text }) => {
      const id = await addComment(issueKey, String(text || '').slice(0, 5000));
      return { change: { field: 'comment', to: clip(text, 200), commentId: id }, message: `Comment ${id} added to ${issueKey}.` };
    },
  },
  'update-summary': {
    needsIssueKey: true,
    plan: async ({ issueKey }) => ({ issue: await getIssue(issueKey) }),
    apply: async ({ issueKey, summary }, { issue }) => {
      await setSummary(issueKey, String(summary || '').slice(0, 255));
      return { change: { field: 'summary', from: issue.summary, to: clip(summary, 255) }, message: `Summary of ${issueKey} updated.` };
    },
  },
  'update-description': {
    needsIssueKey: true,
    plan: async ({ issueKey, description }) => {
      const issue = await getIssue(issueKey);
      const nextText = String(description ?? '').slice(0, 10000);
      const nextAdf = textToAdf(nextText);
      const criteriaChanged = criteriaDiffers(issue.description, nextAdf);
      return {
        issue,
        nextAdf,
        nextText,
        criteriaChanged,
        formattingLost: lostAsPlainText(issue.description),
        effect: describeCriteriaEdit(issue.description, nextAdf),
        snapshot: { descriptionText: adfToText(issue.description) },
      };
    },
    apply: async ({ issueKey }, { issue, nextAdf, nextText, criteriaChanged }) => {
      await setDescription(issueKey, nextAdf);
      return {
        change: {
          field: 'description',
          from: clip(adfToText(issue.description), 160) || '(empty)',
          to: clip(nextText, 160) || '(empty)',
          criteriaChanged,
        },
        message: `Description of ${issueKey} updated.`,
      };
    },
  },
  'update-labels': {
    needsIssueKey: true,
    plan: async ({ issueKey, add, remove }) => {
      const issue = await getIssue(issueKey);
      const toAdd = parseLabels(add);
      const toRemove = parseLabels(remove);
      if (!toAdd.length && !toRemove.length) throw new Error('Specify at least one label to add or remove');
      const nextSet = new Set(issue.labels || []);
      toAdd.forEach((l) => nextSet.add(l));
      toRemove.forEach((l) => nextSet.delete(l));
      return {
        issue,
        nextLabels: [...nextSet],
        labelsToTouch: [...toAdd, ...toRemove],
      };
    },
    apply: async ({ issueKey }, { issue, nextLabels }) => {
      await setLabels(issueKey, nextLabels);
      return {
        change: {
          field: 'labels',
          from: (issue.labels || []).join(', ') || '(none)',
          to: nextLabels.join(', ') || '(none)',
          fromLabels: [...(issue.labels || [])],
          toLabels: [...nextLabels],
        },
        message: `Labels of ${issueKey} updated to: ${nextLabels.join(', ') || '(none)'}.`,
      };
    },
  },
  'assign-issue': {
    needsIssueKey: true,
    plan: async ({ issueKey, accountId }) => {
      const issue = await getIssue(issueKey);
      const raw = String(accountId ?? '').trim();
      const targetAccountId = !raw || raw.toLowerCase() === 'unassigned' || raw.toLowerCase() === 'none' ? null : raw;
      return { issue, targetAccountId };
    },
    // The ledger keeps account ids, never names: the page shows the person through Atlassian's own user component.
    apply: async ({ issueKey }, { issue, targetAccountId }) => {
      await assignIssue(issueKey, targetAccountId);
      return {
        change: {
          field: 'assignee',
          from: issue.assigneeAccountId || 'Unassigned',
          to: targetAccountId || 'Unassigned',
          fromAccountId: issue.assigneeAccountId || null,
          toAccountId: targetAccountId || null,
        },
        message: targetAccountId ? `${issueKey} assigned to ${targetAccountId}.` : `${issueKey} unassigned.`,
      };
    },
  },
  transition: {
    needsIssueKey: true,
    plan: async ({ issueKey, to }, ctx) => {
      const [issue, target] = await Promise.all([getIssue(issueKey), findTransition(issueKey, to)]);
      // Calling an issue done is the one claim worth checking against the evidence.
      const evidence = target.category === 'done'
        ? await evidenceReport({ cloudId: ctx?.cloudId, issueId: issue.id, description: issue.description })
        : null;
      return { issue, target, targetCategory: target.category, evidence };
    },
    apply: async ({ issueKey }, { issue, target }) => {
      await applyTransition(issueKey, target.id);
      return { change: { field: 'status', from: issue.status, to: target.toName }, message: `${issueKey} moved from ${issue.status} to ${target.toName}.` };
    },
  },
};

function tool(name) {
  const action = ACTIONS[name];
  return async (payload, context) => {
    const { agentKey, contextToken, context: siteContext, ...args } = payload || {};
    if (args.issueKey != null) args.issueKey = String(args.issueKey).trim().toUpperCase();
    if (args.projectKey != null) args.projectKey = String(args.projectKey).trim().toUpperCase();
    const agent = await agentForKey(agentKey);
    const entry = {
      tool: name,
      accountId: context?.principal?.accountId || null,
      agent: agent ? { id: agent.id, name: agent.name } : null,
      client: clip(args.client, 60),
      issueKey: action.needsIssueKey ? clip(args.issueKey, 40) : null,
      reason: clip(args.reason),
    };
    if (!agent) {
      await record({ ...entry, outcome: 'rejected', detail: agentKey ? 'Unknown or revoked agent key' : 'No agent key' });
      return 'Rejected: this agent is not registered. Ask a Jira admin to register it in Agent Ledger and pass its key as agentKey.';
    }
    if (action.needsIssueKey && !isIssueKey(entry.issueKey)) {
      await record({ ...entry, outcome: 'rejected', detail: 'No valid issue key' });
      return 'Rejected: issueKey must be a Jira issue key such as PLAT-123.';
    }
    if (action.needsProjectKey && !isProjectKey(args.projectKey)) {
      await record({ ...entry, outcome: 'rejected', detail: 'No valid project key' });
      return 'Rejected: projectKey must be a Jira project key such as PLAT.';
    }
    if (!entry.reason) {
      await record({ ...entry, outcome: 'rejected', detail: 'No reason given' });
      return 'Rejected: every change needs a short reason (the reason input).';
    }
    const projectKey = action.needsIssueKey
      ? entry.issueKey.split('-')[0].toUpperCase()
      : action.needsProjectKey
        ? args.projectKey
        : null;
    const allowed = await authorize(agent, { accountId: entry.accountId, action: name, projectKey });
    if (!allowed.ok) {
      await record({ ...entry, outcome: 'rejected', detail: allowed.reason });
      return `Rejected: ${allowed.reason}.`;
    }
    try {
      const policy = await getPolicy();
      const effectivePolicy = resolvePolicy(policy, agent.id);
      const isMutation = !READ_ONLY_TOOLS.has(name);
      if (isMutation && effectivePolicy.maxChangesPerHour > 0) {
        const rate = await checkRateLimit(agent.id, effectivePolicy.maxChangesPerHour);
        if (!rate.allowed) {
          await record({ ...entry, outcome: 'blocked', detail: rate.rule });
          return `Refused by a site rule: ${rate.rule}.`;
        }
      }
      const plan = await action.plan(args, { cloudId: siteContext?.cloudId, agent });
      const evidence = plan.evidence ? { verdict: plan.evidence.verdict, findings: plan.evidence.findings } : undefined;
      const verdict = evaluate(policy, {
        tool: name,
        issue: plan.issue,
        targetCategory: plan.targetCategory,
        evidence,
        agentId: agent.id,
        criteriaChanged: Boolean(plan.criteriaChanged),
        formattingLost: plan.formattingLost,
        labelsToTouch: plan.labelsToTouch,
      });
      if (verdict.action === 'block') {
        await record({ ...entry, outcome: 'blocked', detail: verdict.rule, evidence });
        return `Refused by a site rule: ${verdict.rule}.`;
      }
      if (verdict.action === 'approve') {
        const request = await createRequest({
          tool: name,
          args,
          entry,
          rule: verdict.rule,
          evidence,
          ...(plan.effect ? { effect: clip(plan.effect, 500) } : {}),
          ...(plan.snapshot ? { snapshot: plan.snapshot } : {}),
        });
        if (isMutation && effectivePolicy.maxChangesPerHour > 0) {
          await recordRateLimit(agent.id);
        }
        await record({ ...entry, outcome: 'pending', detail: plan.effect ? `${verdict.rule}: ${clip(plan.effect)}` : verdict.rule, requestId: request.id, evidence });
        return `Waiting for a human: ${verdict.rule}. Request ${request.id} is in the Agent Ledger approval queue; nothing has changed yet.`;
      }
      const { change, message, issueKey: createdKey } = await action.apply(args, plan);
      if (isMutation && effectivePolicy.maxChangesPerHour > 0) {
        await recordRateLimit(agent.id);
      }
      await record({ ...entry, ...(createdKey ? { issueKey: createdKey } : {}), outcome: 'done', change, evidence });
      return message;
    } catch (e) {
      console.error(`agent-ledger ${name} failed`, e?.name, e?.message);
      await record({ ...entry, outcome: 'error', detail: clip(e.message) });
      return `Failed: ${e.message}`;
    }
  };
}

export const getIssueTool = tool('get-issue');
export const searchIssuesTool = tool('search-issues');
export const createIssueTool = tool('create-issue');
export const addCommentTool = tool('add-comment');
export const updateSummaryTool = tool('update-summary');
export const updateDescriptionTool = tool('update-description');
export const updateLabelsTool = tool('update-labels');
export const assignIssueTool = tool('assign-issue');
export const transitionTool = tool('transition');
