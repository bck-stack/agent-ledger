import { getPolicy, READ_ONLY_TOOLS } from './lib/policy.js';
import { purgeExpired, reportAccounts } from './lib/retention.js';
import { listForIssue, record } from './lib/ledger.js';
import { criteriaEdit } from './lib/format.js';

const REPEAT_WINDOW_MS = 120_000;
const norm = (s) => String(s ?? '').trim().toLowerCase();
const clip = (s, n = 180) => (s == null ? null : String(s).slice(0, n));
// Jira names the new value `toString`, which every object also inherits as a method: read it only when the event has it.
const toOf = (item) => (Object.hasOwn(item, 'toString') ? item.toString : undefined);
const fromValue = (item) => item.fromString ?? item.from;
const toValue = (item) => toOf(item) ?? item.to;

// One recorded line per direct edit: what changed, or null when it is none of our business.
function directEdit(item) {
  if (item?.field === 'status') {
    const [from, to] = [fromValue(item), toValue(item)];
    return norm(from) === norm(to) ? null : { field: 'status', from: clip(from), to: clip(to) };
  }
  if (item?.field === 'description') {
    const edit = criteriaEdit(fromValue(item), toValue(item));
    return edit && {
      field: 'acceptance criteria',
      from: clip(edit.removed.join('; ')) || '(none)',
      to: clip(edit.added.join('; ')) || '(removed)',
    };
  }
  return null;
}

// Jira can deliver the same event twice.
const alreadyRecorded = (entries, change, nowMs) => entries.some((e) => e.tool === 'outside-ledger'
  && nowMs - new Date(e.at).getTime() < REPEAT_WINDOW_MS
  && e.change?.field === change.field && e.change.from === change.from && e.change.to === change.to);

/**
 * Jira issue-updated product trigger (`avi:jira:updated:issue`).
 * Records a ledger entry when the status or the acceptance criteria of an issue an agent worked on change outside Agent
 * Ledger's tools. Jira marks what this app wrote itself, for agents and approvers alike, with `selfGenerated`.
 */
export async function issueUpdatedTrigger(event, { now = Date.now() } = {}) {
  if (!event || event.selfGenerated) return { recorded: 0 };
  const issueKey = event.issue?.key;
  const changes = (event.changelog?.items || []).map(directEdit).filter(Boolean);
  if (!issueKey || !changes.length) return { recorded: 0 };

  const { entries } = await listForIssue(issueKey, 50);
  // Only issues where an agent has made or tried a change, not ones it merely read.
  const hasPriorAgentWork = entries.some(
    (e) => e.agent && e.tool !== 'outside-ledger' && e.tool !== 'review' && !READ_ONLY_TOOLS.has(e.tool),
  );
  if (!hasPriorAgentWork) return { recorded: 0 };

  let recorded = 0;
  for (const change of changes) {
    if (alreadyRecorded(entries, change, now)) continue;
    await record({
      tool: 'outside-ledger',
      accountId: event.atlassianId || null,
      agent: null,
      client: null,
      issueKey,
      reason: 'Changed directly in Jira (outside MCP)',
      outcome: 'outside',
      detail: change.field === 'status'
        ? 'Status changed directly in Jira (outside MCP)'
        : 'Acceptance criteria changed directly in Jira (outside MCP)',
      change,
    });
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
