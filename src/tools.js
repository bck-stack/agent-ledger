import { agentForKey, authorize } from './lib/agents';
import { record } from './lib/ledger';
import { getPolicy, evaluate } from './lib/policy';
import { createRequest } from './lib/approvals';
import { getIssue, addComment, setSummary, findTransition, applyTransition } from './lib/jira';
import { evidenceReport } from './lib/evidence';

// MCP tools that agents use to work in Jira. Every call, allowed or not, lands in the ledger with the Atlassian user it
// runs for (verified by Atlassian), the agent (verified by its key) and the client the agent names (its own claim).
// Before anything changes, the site's rules decide: go ahead, wait for a human, or refuse.
const clip = (s, n = 300) => (s == null ? null : String(s).slice(0, n));

// Each action has a `plan` step (read what it needs, no changes) and an `apply` step (the change itself). Approved
// requests run `apply` later from the approval screen, as the approving user. `ctx` carries the site's cloudId.
export const ACTIONS = {
  'get-issue': {
    plan: async ({ issueKey }) => ({ issue: await getIssue(issueKey) }),
    apply: async (_args, { issue: { description, id, ...issue } }) => ({ change: null, message: JSON.stringify(issue) }),
  },
  'add-comment': {
    plan: async ({ issueKey }) => ({ issue: await getIssue(issueKey) }),
    apply: async ({ issueKey, text }) => {
      const id = await addComment(issueKey, String(text || '').slice(0, 5000));
      return { change: { field: 'comment', to: clip(text, 200), commentId: id }, message: `Comment ${id} added to ${issueKey}.` };
    },
  },
  'update-summary': {
    plan: async ({ issueKey }) => ({ issue: await getIssue(issueKey) }),
    apply: async ({ issueKey, summary }, { issue }) => {
      await setSummary(issueKey, String(summary || '').slice(0, 255));
      return { change: { field: 'summary', from: issue.summary, to: clip(summary, 255) }, message: `Summary of ${issueKey} updated.` };
    },
  },
  transition: {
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
    args.issueKey = String(args.issueKey || '').trim().toUpperCase();
    const agent = await agentForKey(agentKey);
    const entry = {
      tool: name,
      accountId: context?.principal?.accountId || null,
      agent: agent ? { id: agent.id, name: agent.name } : null,
      client: clip(args.client, 60),
      issueKey: clip(args.issueKey, 40),
      reason: clip(args.reason),
    };
    if (!agent) {
      await record({ ...entry, outcome: 'rejected', detail: agentKey ? 'Unknown or revoked agent key' : 'No agent key' });
      return 'Rejected: this agent is not registered. Ask a Jira admin to register it in Agent Ledger and pass its key as agentKey.';
    }
    if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(entry.issueKey || '')) {
      await record({ ...entry, outcome: 'rejected', detail: 'No valid issue key' });
      return 'Rejected: issueKey must be a Jira issue key such as PLAT-123.';
    }
    if (!entry.reason) {
      await record({ ...entry, outcome: 'rejected', detail: 'No reason given' });
      return 'Rejected: every change needs a short reason (the reason input).';
    }
    const allowed = await authorize(agent, { accountId: entry.accountId, action: name, projectKey: entry.issueKey.split('-')[0].toUpperCase() });
    if (!allowed.ok) {
      await record({ ...entry, outcome: 'rejected', detail: allowed.reason });
      return `Rejected: ${allowed.reason}.`;
    }
    try {
      const plan = await action.plan(args, { cloudId: siteContext?.cloudId });
      const evidence = plan.evidence ? { verdict: plan.evidence.verdict, findings: plan.evidence.findings } : undefined;
      const verdict = evaluate(await getPolicy(), { tool: name, issue: plan.issue, targetCategory: plan.targetCategory, evidence });
      if (verdict.action === 'block') {
        await record({ ...entry, outcome: 'blocked', detail: verdict.rule, evidence });
        return `Refused by a site rule: ${verdict.rule}.`;
      }
      if (verdict.action === 'approve') {
        const request = await createRequest({ tool: name, args, entry, rule: verdict.rule, evidence });
        await record({ ...entry, outcome: 'pending', detail: verdict.rule, requestId: request.id, evidence });
        return `Waiting for a human: ${verdict.rule}. Request ${request.id} is in the Agent Ledger approval queue; nothing has changed yet.`;
      }
      const { change, message } = await action.apply(args, plan);
      await record({ ...entry, outcome: 'done', change, evidence });
      return message;
    } catch (e) {
      console.error(`agent-ledger ${name} failed`, e?.name, e?.message);
      await record({ ...entry, outcome: 'error', detail: clip(e.message) });
      return `Failed: ${e.message}`;
    }
  };
}

export const getIssueTool = tool('get-issue');
export const addCommentTool = tool('add-comment');
export const updateSummaryTool = tool('update-summary');
export const transitionTool = tool('transition');
