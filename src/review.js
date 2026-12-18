import { record, listForIssue } from './lib/ledger.js';
import { evidenceReport } from './lib/evidence.js';
import { getIssue, addComment } from './lib/jira.js';
import { isIssueKey } from './lib/agents.js';

// Actions for the Ledger Reviewer, the app's own Rovo agent. It reads the evidence for an issue and writes a reasoned
// review. It is part of the app, so it needs no agent key; its comments are still written to the ledger under its name.
const REVIEWER = { id: 'rovo-ledger-reviewer', name: 'Ledger Reviewer (Rovo)' };
const VERDICTS = ['ready', 'not ready', 'needs a human'];

function humanDecisionLabel(outcome) {
  if (outcome === 'denied') return 'denied by a human';
  if (outcome === 'reverted') return 'reverted by a human';
  if (outcome === 'stale') return 'marked stale when a human reviewed it';
  if (outcome === 'error') return 'approved by a human, but applying the change failed';
  if (outcome === 'blocked') return 'blocked when reviewed by a human';
  return 'applied after a human approved it';
}

/** The acceptance check and the recent agent activity for one issue, for the reviewer to reason about. */
export async function reviewEvidence(payload) {
  const issueKey = String(payload?.issueKey || '').trim().toUpperCase();
  if (!isIssueKey(issueKey)) {
    throw new Error('issueKey must be a Jira issue key such as PLAT-123.');
  }
  const issue = await getIssue(issueKey);
  const evidence = await evidenceReport({ cloudId: payload?.context?.cloudId, issueId: issue.id, description: issue.description });
  console.log(`agent-ledger review ${issueKey}: cloudId in call ${Boolean(payload?.context?.cloudId)}, verdict ${evidence.verdict}, ${evidence.pullRequests.length} pull request(s)`);
  const activity = (await listForIssue(issueKey, 10)).entries.map((e) => ({
    at: e.at, agent: e.agent?.name || 'unverified', action: e.tool, outcome: e.outcome, reason: e.reason, detail: e.detail,
    ...(e.decisionNote ? { decisionNote: e.decisionNote } : {}),
    ...(e.decidedBy ? { decidedBy: humanDecisionLabel(e.outcome) } : {}),
  }));
  return JSON.stringify({ issue: { key: issue.key, summary: issue.summary, status: issue.status }, evidence, recentAgentActivity: activity });
}

/** Posts the reviewer's verdict as a comment and records it in the ledger. */
export async function postReview(payload, context) {
  const issueKey = String(payload?.issueKey || '').trim().toUpperCase();
  if (!isIssueKey(issueKey)) {
    throw new Error('issueKey must be a Jira issue key such as PLAT-123.');
  }
  const verdict = VERDICTS.includes(String(payload?.verdict).toLowerCase()) ? String(payload.verdict).toLowerCase() : 'needs a human';
  const reasoning = String(payload?.reasoning || '').slice(0, 2000);
  const text = `Agent Ledger review: ${verdict}. ${reasoning}`;
  const id = await addComment(issueKey, text);
  await record({
    tool: 'review', accountId: context?.principal?.accountId || null, agent: REVIEWER, client: 'Rovo', issueKey,
    reason: `Review of whether ${issueKey} is done`, outcome: 'done', change: { field: 'comment', to: text.slice(0, 200), commentId: id },
  });
  return `Review posted on ${issueKey} as comment ${id}.`;
}
