import { agentForKey } from './lib/agents';
import { record } from './lib/ledger';
import { getIssue, addComment, setSummary, transition } from './lib/jira';

// MCP tools that agents use to work in Jira. Every call, allowed or not, lands in the ledger with the Atlassian user it
// runs for (verified by Atlassian), the agent (verified by its key) and the client the agent names (its own claim).
const clip = (s, n = 300) => (s == null ? null : String(s).slice(0, n));

function tool(name, run) {
  return async (payload, context) => {
    const { agentKey, reason, client, issueKey } = payload || {};
    const agent = await agentForKey(agentKey);
    const entry = {
      tool: name,
      accountId: context?.principal?.accountId || null,
      agent: agent ? { id: agent.id, name: agent.name } : null,
      client: clip(client, 60),
      issueKey: clip(issueKey, 40),
      reason: clip(reason),
    };
    if (!agent) {
      await record({ ...entry, outcome: 'rejected', detail: agentKey ? 'Unknown or revoked agent key' : 'No agent key' });
      return 'Rejected: this agent is not registered. Ask a Jira admin to register it in Agent Ledger and pass its key as agentKey.';
    }
    if (!entry.reason) {
      await record({ ...entry, outcome: 'rejected', detail: 'No reason given' });
      return 'Rejected: every change needs a short reason (the reason input).';
    }
    try {
      const { change, message } = await run(payload);
      await record({ ...entry, outcome: 'done', change });
      return message;
    } catch (e) {
      await record({ ...entry, outcome: 'error', detail: clip(e.message) });
      return `Failed: ${e.message}`;
    }
  };
}

export const getIssueTool = tool('get-issue', async ({ issueKey }) => {
  const issue = await getIssue(issueKey);
  return { change: null, message: JSON.stringify(issue) };
});

export const addCommentTool = tool('add-comment', async ({ issueKey, text }) => {
  const id = await addComment(issueKey, String(text || '').slice(0, 5000));
  return { change: { field: 'comment', to: clip(text, 200), commentId: id }, message: `Comment ${id} added to ${issueKey}.` };
});

export const updateSummaryTool = tool('update-summary', async ({ issueKey, summary }) => {
  const before = await getIssue(issueKey);
  await setSummary(issueKey, String(summary || '').slice(0, 255));
  return { change: { field: 'summary', from: before.summary, to: clip(summary, 255) }, message: `Summary of ${issueKey} updated.` };
});

export const transitionTool = tool('transition', async ({ issueKey, to }) => {
  const before = await getIssue(issueKey);
  const now = await transition(issueKey, to);
  return { change: { field: 'status', from: before.status, to: now }, message: `${issueKey} moved from ${before.status} to ${now}.` };
});
