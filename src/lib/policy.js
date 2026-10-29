import { kvs } from '@forge/kvs';

// The site's rules for agents. Kept deliberately small: three switches a Jira admin understands at a glance.
const DEFAULTS = {
  doneNeedsEvidence: true, // an agent cannot call an issue done while the evidence contradicts it
  doneNeedsApproval: true, // moving an issue to a done status waits for a human
  summaryNeedsApproval: false, // renaming an issue waits for a human
  protectedLabel: 'prod', // agents may not change issues with this label ('' turns it off)
  retentionMonths: 12, // ledger entries older than this are deleted every day
};

// The customer decides how long the ledger keeps entries; longer keeping belongs in their own archive (CSV export).
export const RETENTION_MONTHS = [6, 12, 24, 84];

export async function getPolicy() {
  return { ...DEFAULTS, ...((await kvs.get('policy:config')) || {}) };
}

export async function setPolicy(input) {
  const policy = {
    doneNeedsEvidence: Boolean(input.doneNeedsEvidence),
    doneNeedsApproval: Boolean(input.doneNeedsApproval),
    summaryNeedsApproval: Boolean(input.summaryNeedsApproval),
    protectedLabel: String(input.protectedLabel || '').trim().slice(0, 60),
    retentionMonths: RETENTION_MONTHS.includes(Number(input.retentionMonths)) ? Number(input.retentionMonths) : DEFAULTS.retentionMonths,
  };
  await kvs.set('policy:config', policy);
  return policy;
}

/**
 * Decides what happens to one agent action: 'allow', 'approve' (wait for a human) or 'block', with the rule behind it.
 * `issue` is the issue as it is now; `targetCategory` is the status category a transition would move it to;
 * `evidence` is the acceptance check for a move to done.
 */
export function evaluate(policy, { tool, issue, targetCategory, evidence }) {
  if (tool === 'get-issue') return { action: 'allow' };
  if (policy.protectedLabel && issue.labels.includes(policy.protectedLabel)) {
    return { action: 'block', rule: `Issues labelled "${policy.protectedLabel}" are off limits to agents` };
  }
  if (tool === 'transition' && targetCategory === 'done' && policy.doneNeedsEvidence && evidence?.verdict === 'fail') {
    return { action: 'block', rule: `The evidence does not support done: ${evidence.findings.join('; ')}` };
  }
  if (tool === 'transition' && targetCategory === 'done' && policy.doneNeedsEvidence && evidence?.verdict === 'unknown') {
    return { action: 'approve', rule: 'The evidence could not be read in full, so a human decides' };
  }
  if (tool === 'transition' && targetCategory === 'done' && policy.doneNeedsApproval) {
    return { action: 'approve', rule: 'Moving an issue to done needs a human' };
  }
  if (tool === 'update-summary' && policy.summaryNeedsApproval) {
    return { action: 'approve', rule: 'Renaming an issue needs a human' };
  }
  return { action: 'allow' };
}
