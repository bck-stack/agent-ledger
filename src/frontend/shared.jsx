import React from 'react';
import { Text, Em, Stack, Inline, DynamicTable, Lozenge, User, Link } from '@forge/react';

// Pieces shared by the Agent Ledger page and the issue panel.
export const OUTCOME = {
  done: ['Done', 'success'],
  pending: ['Waiting for approval', 'inprogress'],
  rejected: ['Rejected', 'removed'],
  blocked: ['Blocked by rule', 'removed'],
  denied: ['Denied', 'removed'],
  error: ['Failed', 'moved'],
};
const ACTION = { 'get-issue': 'Read', 'add-comment': 'Comment', 'update-summary': 'Rename', transition: 'Change status', review: 'Review' };
const EVIDENCE = { pass: ['Evidence holds', 'success'], fail: ['Evidence contradicts done', 'removed'], none: ['No evidence linked', 'default'], unknown: ['Evidence incomplete', 'moved'] };

// The marker that replaces the id of a closed Atlassian account (CLOSED in src/lib/retention.js).
const CLOSED = 'closed-account';

/** A Jira user, or a plain note when the account was closed and its id removed. */
export const Person = ({ accountId }) => {
  if (!accountId) return <Text>-</Text>;
  return accountId === CLOSED ? <Em>Closed account</Em> : <User accountId={accountId} />;
};

export const time = (iso) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const cellsOf = (values) => values.map((content, i) => ({ key: String(i), content }));
export const headOf = (names, widths = {}) => ({ cells: names.map((c) => ({ key: c, content: c, ...(widths[c] ? { width: widths[c] } : {}) })) });
// Column widths in percent, so issue keys and short labels do not wrap.
const WIDTHS = { When: 7, Agent: 14, 'For user': 11, Action: 8, Issue: 7, Change: 20, Reason: 13, Result: 20 };

export function describeChange(c) {
  if (!c) return '';
  if (c.field === 'comment') return `"${c.to}"`;
  return `${c.field[0].toUpperCase()}${c.field.slice(1)}: ${c.from ?? '-'} → ${c.to ?? '-'}`;
}

export const AgentBadge = ({ agent }) => (agent
  ? <Lozenge appearance="success">{agent.name}</Lozenge>
  : <Lozenge appearance="removed">Unverified</Lozenge>);

/** The agent, with the client it says it runs in underneath (a claim, so in italics). */
const AgentCell = ({ entry }) => (
  <Stack space="space.050">
    <AgentBadge agent={entry.agent} />
    {entry.client && <Em>{`via ${entry.client}`}</Em>}
  </Stack>
);

/** The acceptance check behind a move to done: verdict plus the findings that explain it. */
export const Evidence = ({ evidence }) => (evidence ? (
  <Stack space="space.050">
    <Lozenge appearance={EVIDENCE[evidence.verdict][1]}>{EVIDENCE[evidence.verdict][0]}</Lozenge>
    {evidence.findings.map((f) => <Text key={f}>{f}</Text>)}
  </Stack>
) : null);

/** Short label first; the reason (rule, missing key, approver) underneath, so nothing is cut off. */
export const Outcome = ({ entry }) => {
  const [label, appearance] = OUTCOME[entry.outcome] || [entry.outcome, 'default'];
  return (
    <Stack space="space.050">
      <Inline space="space.050">
        <Lozenge appearance={appearance}>{label}</Lozenge>
        {entry.evidence && <Lozenge appearance={EVIDENCE[entry.evidence.verdict][1]}>{EVIDENCE[entry.evidence.verdict][0]}</Lozenge>}
      </Inline>
      {entry.decidedBy && <Inline space="space.050"><Text>{entry.outcome === 'denied' ? 'Denied by' : 'Approved by'}</Text><Person accountId={entry.decidedBy} /></Inline>}
      {entry.detail && entry.detail !== 'Approved' && <Text>{entry.detail}</Text>}
    </Stack>
  );
};

/** The ledger as a table. `compact` drops the issue column for the issue panel. */
export const LedgerTable = ({ entries, compact = false }) => (
  <DynamicTable
    emptyView="No agent activity yet."
    head={headOf(compact
      ? ['When', 'Agent', 'For user', 'Action', 'Change', 'Reason', 'Result']
      : ['When', 'Agent', 'For user', 'Action', 'Issue', 'Change', 'Reason', 'Result'], WIDTHS)}
    rows={entries.map((e) => ({
      key: e.id,
      cells: cellsOf([
        time(e.at),
        <AgentCell entry={e} />,
        <Person accountId={e.accountId} />,
        ACTION[e.tool] || e.tool,
        ...(compact ? [] : [e.issueKey ? <Link href={`/browse/${e.issueKey}`}>{e.issueKey}</Link> : '-']),
        describeChange(e.change),
        e.reason || '-',
        <Outcome entry={e} />,
      ]),
    }))}
  />
);
