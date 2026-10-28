import { kvs } from '@forge/kvs';

// The site's rules for agents. Kept deliberately small: three switches a Jira admin understands at a glance.
const DEFAULTS = {
  doneNeedsApproval: true, // moving an issue to a done status waits for a human
  summaryNeedsApproval: false, // renaming an issue waits for a human
  protectedLabel: 'prod', // agents may not change issues with this label ('' turns it off)
};

export async function getPolicy() {
  return { ...DEFAULTS, ...((await kvs.get('policy:config')) || {}) };
}

export async function setPolicy(input) {
  const policy = {
    doneNeedsApproval: Boolean(input.doneNeedsApproval),
    summaryNeedsApproval: Boolean(input.summaryNeedsApproval),
    protectedLabel: String(input.protectedLabel || '').trim().slice(0, 60),
  };
  await kvs.set('policy:config', policy);
  return policy;
}

/**
 * Decides what happens to one agent action: 'allow', 'approve' (wait for a human) or 'block', with the rule behind it.
 * `issue` is the issue as it is now; `targetCategory` is the status category a transition would move it to.
 */
export function evaluate(policy, { tool, issue, targetCategory }) {
  if (tool === 'get-issue') return { action: 'allow' };
  if (policy.protectedLabel && issue.labels.includes(policy.protectedLabel)) {
    return { action: 'block', rule: `Issues labelled "${policy.protectedLabel}" are off limits to agents` };
  }
  if (tool === 'transition' && targetCategory === 'done' && policy.doneNeedsApproval) {
    return { action: 'approve', rule: 'Moving an issue to done needs a human' };
  }
  if (tool === 'update-summary' && policy.summaryNeedsApproval) {
    return { action: 'approve', rule: 'Renaming an issue needs a human' };
  }
  return { action: 'allow' };
}
