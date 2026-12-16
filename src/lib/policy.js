import { kvs } from '@forge/kvs';

// The site's rules for agents, with optional per-agent overrides and hourly rate limits.
const DEFAULTS = {
  doneNeedsEvidence: true, // an agent cannot call an issue done while the evidence contradicts it
  doneNeedsApproval: true, // moving an issue to a done status waits for a human
  summaryNeedsApproval: false, // renaming an issue waits for a human
  criteriaNeedsApproval: true, // changing acceptance criteria in the description waits for a human
  protectedLabel: 'prod', // legacy single-string field kept in sync for backward compatibility
  protectedLabels: ['prod'], // agents may not change issues with any of these labels ([] turns it off)
  maxChangesPerHour: 0, // 0 = unlimited; otherwise max mutating actions per agent in a rolling 60m window
  approverRole: 'admin', // 'admin' = Jira admins only; 'project' = also project admins and reviewers with transition permission
  agentOverrides: {}, // { [agentId]: { doneNeedsEvidence?, doneNeedsApproval?, summaryNeedsApproval?, criteriaNeedsApproval?, protectedLabels?, maxChangesPerHour? } }
  retentionMonths: 12, // ledger entries older than this are deleted every day
};

// The customer decides how long the ledger keeps entries; longer keeping belongs in their own archive (CSV export).
export const RETENTION_MONTHS = [6, 12, 24, 84];
export const READ_ONLY_TOOLS = new Set(['get-issue', 'search-issues']);

export function parseLabels(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((s) => String(s || '').trim().slice(0, 60)).filter(Boolean))];
  }
  if (typeof input === 'string') {
    return [...new Set(input.split(',').map((s) => s.trim().slice(0, 60)).filter(Boolean))];
  }
  return [];
}

function normalizeLimit(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), 10000);
}

function normalizeOverride(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const k of ['doneNeedsEvidence', 'doneNeedsApproval', 'summaryNeedsApproval', 'criteriaNeedsApproval']) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k];
  }
  if (raw.protectedLabels !== undefined) out.protectedLabels = parseLabels(raw.protectedLabels);
  else if (raw.protectedLabel !== undefined) out.protectedLabels = parseLabels(raw.protectedLabel);
  if (raw.maxChangesPerHour !== undefined && raw.maxChangesPerHour !== '' && raw.maxChangesPerHour !== null) {
    out.maxChangesPerHour = normalizeLimit(raw.maxChangesPerHour);
  }
  return Object.keys(out).length ? out : null;
}

export function normalizePolicy(raw = {}) {
  const merged = { ...DEFAULTS, ...(raw || {}) };
  let protectedLabels;
  if (raw && raw.protectedLabels !== undefined) {
    protectedLabels = parseLabels(raw.protectedLabels);
  } else if (raw && raw.protectedLabel !== undefined) {
    protectedLabels = parseLabels(raw.protectedLabel);
  } else {
    protectedLabels = [...DEFAULTS.protectedLabels];
  }

  const overrides = {};
  if (merged.agentOverrides && typeof merged.agentOverrides === 'object') {
    for (const [agentId, ov] of Object.entries(merged.agentOverrides)) {
      const cleanId = String(agentId || '').trim();
      const cleanOv = normalizeOverride(ov);
      if (cleanId && cleanOv) overrides[cleanId] = cleanOv;
    }
  }

  return {
    doneNeedsEvidence: Boolean(merged.doneNeedsEvidence),
    doneNeedsApproval: Boolean(merged.doneNeedsApproval),
    summaryNeedsApproval: Boolean(merged.summaryNeedsApproval),
    criteriaNeedsApproval: merged.criteriaNeedsApproval === undefined ? DEFAULTS.criteriaNeedsApproval : Boolean(merged.criteriaNeedsApproval),
    protectedLabels,
    protectedLabel: protectedLabels.join(', '),
    maxChangesPerHour: normalizeLimit(merged.maxChangesPerHour),
    approverRole: merged.approverRole === 'project' ? 'project' : 'admin',
    agentOverrides: overrides,
    retentionMonths: RETENTION_MONTHS.includes(Number(merged.retentionMonths)) ? Number(merged.retentionMonths) : DEFAULTS.retentionMonths,
  };
}

export async function getPolicy() {
  return normalizePolicy((await kvs.get('policy:config')) || {});
}

export async function setPolicy(input) {
  const existing = await getPolicy();
  const next = normalizePolicy({
    ...existing,
    ...input,
    // Keep boolean flags explicit if passed in input.
    ...(input && 'protectedLabels' in input ? { protectedLabels: input.protectedLabels } : {}),
    ...(input && !('protectedLabels' in input) && 'protectedLabel' in input ? { protectedLabels: parseLabels(input.protectedLabel) } : {}),
  });
  await kvs.set('policy:config', next);
  return next;
}

/** Merges any per-agent rule override on top of the site policy. */
export function resolvePolicy(policy, agentId) {
  const base = normalizePolicy(policy);
  if (!agentId || !base.agentOverrides?.[agentId]) return base;
  const ov = base.agentOverrides[agentId];
  const protectedLabels = ov.protectedLabels !== undefined ? ov.protectedLabels : base.protectedLabels;
  return {
    ...base,
    ...ov,
    protectedLabels,
    protectedLabel: protectedLabels.join(', '),
  };
}

const HOUR_MS = 3_600_000;

/**
 * Checks whether `agentId` is within its hourly mutation limit (rolling 60 minutes).
 * Returns `{ allowed: true, count, limit }` or `{ allowed: false, count, limit, rule }`.
 */
export async function checkRateLimit(agentId, limit, now = Date.now()) {
  const max = normalizeLimit(limit);
  if (!max || !agentId) return { allowed: true, count: 0, limit: 0 };
  const cutoff = now - HOUR_MS;
  const stored = (await kvs.get(`ratelimit:${agentId}`)) || [];
  const recent = Array.isArray(stored) ? stored.filter((ts) => typeof ts === 'number' && ts > cutoff) : [];
  if (recent.length >= max) {
    return {
      allowed: false,
      count: recent.length,
      limit: max,
      rule: `Hourly change limit reached (${max} changes per hour)`,
    };
  }
  return { allowed: true, count: recent.length, limit: max };
}

/** Records one mutating action for `agentId` in the rolling 60-minute rate-limit window. */
export async function recordRateLimit(agentId, now = Date.now()) {
  if (!agentId) return;
  const cutoff = now - HOUR_MS;
  const stored = (await kvs.get(`ratelimit:${agentId}`)) || [];
  const recent = Array.isArray(stored) ? stored.filter((ts) => typeof ts === 'number' && ts > cutoff) : [];
  recent.push(now);
  await kvs.set(`ratelimit:${agentId}`, recent);
}

/**
 * Decides what happens to one agent action: 'allow', 'approve' (wait for a human) or 'block', with the rule behind it.
 * `issue` is the issue as it is now; `targetCategory` is the status category a transition would move it to;
 * `evidence` is the acceptance check for a move to done; `agentId` applies per-agent rule overrides;
 * `criteriaChanged` flags acceptance-criteria edits in update-description; `formattingLost` names what a plain-text rewrite of
 * the description would remove; `labelsToTouch` flags protected labels being added/removed.
 */
export function evaluate(policy, { tool, issue, targetCategory, evidence, agentId, criteriaChanged = false, formattingLost = [], labelsToTouch = [] }) {
  if (READ_ONLY_TOOLS.has(tool)) return { action: 'allow' };
  const effective = resolvePolicy(policy, agentId);

  const issueLabels = issue?.labels || [];
  const touched = [...issueLabels, ...(labelsToTouch || [])];
  const hitLabel = effective.protectedLabels.find((lbl) => touched.includes(lbl));
  if (hitLabel) {
    return { action: 'block', rule: `Issues labelled "${hitLabel}" are off limits to agents` };
  }
  if (tool === 'transition' && targetCategory === 'done' && effective.doneNeedsEvidence && evidence?.verdict === 'fail') {
    return { action: 'block', rule: `The evidence does not support done: ${evidence.findings.join('; ')}` };
  }
  if (tool === 'transition' && targetCategory === 'done' && effective.doneNeedsEvidence && evidence?.verdict === 'unknown') {
    return { action: 'approve', rule: 'The evidence could not be read in full, so a human decides' };
  }
  if (tool === 'transition' && targetCategory === 'done' && effective.doneNeedsApproval) {
    return { action: 'approve', rule: 'Moving an issue to done needs a human' };
  }
  if (tool === 'update-summary' && effective.summaryNeedsApproval) {
    return { action: 'approve', rule: 'Renaming an issue needs a human' };
  }
  if (tool === 'update-description' && criteriaChanged && effective.criteriaNeedsApproval) {
    return { action: 'approve', rule: 'Changing acceptance criteria needs a human' };
  }
  if (tool === 'update-description' && formattingLost.length) {
    return { action: 'approve', rule: `A plain-text rewrite would remove ${formattingLost.join(', ')} from the description, so a human decides` };
  }
  return { action: 'allow' };
}
