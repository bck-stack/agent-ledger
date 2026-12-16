import { getPolicy, READ_ONLY_TOOLS } from './lib/policy.js';
import { purgeExpired, reportAccounts } from './lib/retention.js';
import { listForIssue, record } from './lib/ledger.js';
import { descriptionHasCriteriaChange, isCriteriaTickOnlyChange } from './lib/format.js';

const MATCH_WINDOW_MS = 120_000;
const norm = (s) => String(s ?? '').trim().toLowerCase();
const clip = (s, n = 180) => (s == null ? null : String(s).slice(0, n));
// Jira names the new value `toString`, which every object also inherits as a method: read it only when the event has it.
const toOf = (item) => (Object.hasOwn(item, 'toString') ? item.toString : undefined);
const fromValue = (item) => item.fromString ?? item.from;
const toValue = (item) => toOf(item) ?? item.to;

function isMatchedByLedger(entries, { field, from, to, actor, nowMs }) {
  return entries.some((e) => {
    if (!e || !e.change) return false;
    const age = nowMs - new Date(e.at).getTime();
    if (!Number.isFinite(age) || age < -5_000 || age > MATCH_WINDOW_MS) return false;

    // Avoid duplicate outside-ledger records for the exact same change within the window.
    if (e.outcome === 'outside' && e.tool === 'outside-ledger') {
      const sameField = (field === 'status' && e.change.field === 'status')
        || (field === 'description' && e.change.field === 'acceptance criteria');
      if (sameField && norm(e.change.from) === norm(clip(from)) && norm(e.change.to) === norm(clip(to))) {
        return true;
      }
      return false;
    }

    // Match Agent Ledger's own writes (including approved transitions and reverts).
    if (e.outcome !== 'done' && e.outcome !== 'reverted') return false;
    if (field === 'status' && e.change.field === 'status') {
      const toMatches = norm(e.change.to) === norm(to);
      const fromMatches = !from || !e.change.from || norm(e.change.from) === norm(from);
      return toMatches && fromMatches;
    }
    // Description text is recorded clipped, so match on who wrote it: someone else's edit in the same minutes is not ours.
    if (field === 'description' && e.change.field === 'description') {
      return !actor || actor === (e.decidedBy || e.accountId);
    }
    return false;
  });
}

/**
 * Jira issue-updated product trigger (`avi:jira:updated:issue`).
 * Records a ledger entry when status or acceptance criteria changed outside Agent Ledger's MCP tools.
 * Matches recent Agent Ledger entries (and `event.selfGenerated`) so Agent Ledger's own writes do not trigger false alarms.
 */
export async function issueUpdatedTrigger(event, { now = Date.now() } = {}) {
  if (!event || event.selfGenerated) return { recorded: 0 };
  const issueKey = event.issue?.key;
  const items = event.changelog?.items;
  if (!issueKey || !Array.isArray(items) || !items.length) return { recorded: 0 };

  const relevant = items.filter((item) => {
    if (item?.field === 'status') return norm(fromValue(item)) !== norm(toValue(item));
    if (item?.field === 'description') {
      const fromVal = fromValue(item);
      const toVal = toValue(item);
      if (!descriptionHasCriteriaChange(fromVal, toVal)) return false;
      // Humans are expected to tick off acceptance criteria before approving Done; do not flag pure checkbox ticks.
      if (isCriteriaTickOnlyChange(fromVal, toVal)) return false;
      return true;
    }
    return false;
  });
  if (!relevant.length) return { recorded: 0 };

  const { entries } = await listForIssue(issueKey, 50);
  // Only track direct Jira changes on issues where an agent has actually attempted or made a change (not read-only lookups).
  const hasPriorAgentWork = entries.some(
    (e) => e && e.agent && e.tool !== 'outside-ledger' && e.tool !== 'review' && !READ_ONLY_TOOLS.has(e.tool),
  );
  if (!hasPriorAgentWork) return { recorded: 0 };

  let recorded = 0;

  for (const item of relevant) {
    if (isMatchedByLedger(entries, { field: item.field, from: fromValue(item), to: toValue(item), actor: event.atlassianId, nowMs: now })) {
      continue;
    }
    const isStatus = item.field === 'status';
    const created = await record({
      tool: 'outside-ledger',
      accountId: event.atlassianId || null,
      agent: null,
      client: null,
      issueKey,
      reason: 'Changed directly in Jira (outside MCP)',
      outcome: 'outside',
      detail: isStatus
        ? 'Status changed directly in Jira (outside MCP)'
        : 'Acceptance criteria changed directly in Jira (outside MCP)',
      change: {
        field: isStatus ? 'status' : 'acceptance criteria',
        from: clip(fromValue(item)),
        to: clip(toValue(item)),
      },
    });
    entries.unshift(created);
    recorded++;
  }

  return { recorded };
}

// Scheduled jobs: the daily retention purge and the weekly personal data report.
export async function retentionTrigger() {
  const { retentionMonths } = await getPolicy();
  const deleted = await purgeExpired(retentionMonths);
  console.log(`agent-ledger retention: ${deleted} entries older than ${retentionMonths} months deleted`);
}

export async function privacyTrigger() {
  const { retentionMonths } = await getPolicy();
  let result;
  try {
    result = await reportAccounts({ months: retentionMonths });
  } catch (e) {
    console.error(`agent-ledger privacy: report failed: ${String(e?.message ?? e).slice(0, 400)}`);
    throw e;
  }
  const { reported, closed } = result;
  console.log(`agent-ledger privacy: ${reported} accounts reported, ${closed} closed and anonymised`);
}
