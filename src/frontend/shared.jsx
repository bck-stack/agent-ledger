import React from 'react';
import { Em, Text, Stack, DynamicTable, Lozenge, User } from '@forge/react';

// Pieces shared by the Agent Ledger page and the issue panel.
export const OUTCOME = { done: 'success', pending: 'inprogress', rejected: 'removed', blocked: 'removed', denied: 'removed', error: 'moved' };
export const time = (iso) => new Date(iso).toLocaleString();
export const cellsOf = (values) => values.map((content, i) => ({ key: String(i), content }));
export const headOf = (names) => ({ cells: names.map((c) => ({ key: c, content: c })) });

export function describeChange(c) {
  if (!c) return '';
  if (c.field === 'comment') return `comment: "${c.to}"`;
  return `${c.field}: ${c.from ?? '-'} -> ${c.to ?? '-'}`;
}

export const AgentBadge = ({ agent }) => (agent
  ? <Lozenge appearance="success">{agent.name}</Lozenge>
  : <Lozenge appearance="removed">unverified</Lozenge>);

const EVIDENCE = { pass: 'success', fail: 'removed', none: 'default' };

/** The acceptance check behind a move to done: verdict plus the findings that explain it. */
export const Evidence = ({ evidence }) => (evidence ? (
  <Stack space="space.050">
    <Lozenge appearance={EVIDENCE[evidence.verdict]}>{`evidence: ${evidence.verdict}`}</Lozenge>
    {evidence.findings.map((f) => <Text key={f}>{f}</Text>)}
  </Stack>
) : null);

export const Outcome = ({ entry }) => (
  <Stack space="space.050">
    <Lozenge appearance={OUTCOME[entry.outcome] || 'default'}>{entry.outcome}{entry.detail ? `: ${entry.detail}` : ''}</Lozenge>
    {entry.evidence && <Lozenge appearance={EVIDENCE[entry.evidence.verdict]}>{`evidence: ${entry.evidence.verdict}`}</Lozenge>}
  </Stack>
);

/** The ledger as a table. `compact` drops the issue column for the issue panel. */
export const LedgerTable = ({ entries, compact = false }) => (
  <DynamicTable
    emptyView="No agent activity yet."
    head={headOf(compact
      ? ['When', 'For user', 'Agent', 'Action', 'Change', 'Reason', 'Result']
      : ['When', 'For user', 'Agent', 'Client (claimed)', 'Action', 'Issue', 'Change', 'Reason', 'Result'])}
    rows={entries.map((e) => ({
      key: e.id,
      cells: cellsOf([
        time(e.at),
        e.accountId ? <User accountId={e.accountId} /> : '-',
        <AgentBadge agent={e.agent} />,
        ...(compact ? [] : [e.client ? <Em>{e.client}</Em> : '-']),
        e.decidedBy ? <>{e.tool} (decided by <User accountId={e.decidedBy} />)</> : e.tool,
        ...(compact ? [] : [e.issueKey || '-']),
        describeChange(e.change),
        e.reason || '-',
        <Outcome entry={e} />,
      ]),
    }))}
  />
);
