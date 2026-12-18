import React, { useState } from 'react';
import { Text, Em, Stack, Inline, Box, DynamicTable, Lozenge, User, Link, Button, Textfield } from '@forge/react';
import { formatTime, clipAtWord, describeChange, isRevertible } from '../lib/format';
import { cellsOf } from './cells';

export { cellsOf, describeChange, isRevertible };

// Pieces shared by the Agent Ledger page and the issue panel.
export const OUTCOME = {
  done: ['Done', 'success'],
  pending: ['Waiting for approval', 'inprogress'],
  rejected: ['Rejected', 'removed'],
  blocked: ['Blocked by rule', 'removed'],
  denied: ['Denied', 'removed'],
  reverted: ['Reverted', 'moved'],
  stale: ['Stale (not applied)', 'moved'],
  outside: ['Direct Jira edit', 'moved'],
  error: ['Failed', 'moved'],
};

export const ACTION = {
  'get-issue': 'Read',
  'search-issues': 'Search',
  'create-issue': 'Create issue',
  'add-comment': 'Comment',
  'update-summary': 'Rename',
  'update-description': 'Edit description',
  'update-labels': 'Edit labels',
  'assign-issue': 'Assign',
  transition: 'Change status',
  review: 'Review',
  'outside-ledger': 'Outside change',
};

const EVIDENCE = {
  pass: ['Evidence holds', 'success'],
  fail: ['Evidence contradicts done', 'removed'],
  none: ['No evidence linked', 'default'],
  unknown: ['Evidence incomplete', 'moved'],
};

// The marker that replaces the id of a closed Atlassian account (CLOSED in src/lib/retention.js).
const CLOSED = 'closed-account';

/** A Jira user, or a plain note when the account was closed and its id removed. */
export const Person = ({ accountId }) => {
  if (!accountId) return <Text>-</Text>;
  return accountId === CLOSED ? <Em>Closed account</Em> : <User accountId={accountId} />;
};

/**
 * A text in a row or a tight list. Jira's page gives a paragraph that follows another one a top margin, which pushes it
 * out of line with its neighbours; a box of its own keeps it level.
 */
export const Line = ({ children }) => <Box><Text>{children}</Text></Box>;

/** What went wrong, without the wrapper Forge puts around errors a resolver throws. */
export const errorText = (e) => String(e?.message || e).replace(/^There was an error invoking the function\s*-\s*/, '');

/**
 * A text field the browser owns. UI Kit redraws a controlled field only after a round trip, so fast typing would lose
 * letters; this one only reports what was typed. Give it a new `key` to clear it.
 */
export const TextInput = ({ initial = '', onText, ...props }) => (
  <Textfield {...props} defaultValue={initial} onChange={(e) => onText(e.target.value)} />
);

export const time = formatTime;
export const headOf = (names, widths = {}) => ({ cells: names.map((c) => ({ key: c, content: c, ...(widths[c] ? { width: widths[c] } : {}) })) });
// Column widths in percent, so issue keys and short labels do not wrap.
const WIDTHS = { When: 11, Agent: 11, 'For user': 11, Action: 8, Issue: 8, Change: 20, Reason: 12, Result: 19 };

export function describeRequest({ tool, args, effect }) {
  if (tool === 'transition') return `move to "${args.to}"`;
  if (tool === 'update-summary') return `rename to "${args.summary}"`;
  if (tool === 'update-description' && effect) return `edit description: ${effect}`;
  if (tool === 'update-description') return `update description (${clipAtWord(args.description || '', 80).preview})`;
  if (tool === 'update-labels') {
    const parts = [];
    if (args.add) parts.push(`add ${args.add}`);
    if (args.remove) parts.push(`remove ${args.remove}`);
    return `labels: ${parts.join(', ') || 'update'}`;
  }
  if (tool === 'assign-issue') return `assign to ${args.accountId || 'unassigned'}`;
  if (tool === 'create-issue') return `create in ${args.projectKey}: "${clipAtWord(args.summary || '', 80).preview}"`;
  if (tool === 'add-comment') return `comment: "${clipAtWord(args.text || '', 100).preview}"`;
  return tool;
}

export const AgentBadge = ({ agent, entry }) => {
  if (agent) return <Lozenge appearance="success">{agent.name}</Lozenge>;
  if (entry?.outcome === 'outside' || entry?.tool === 'outside-ledger') {
    return <Lozenge appearance="moved">Outside Ledger</Lozenge>;
  }
  return <Lozenge appearance="removed">Unverified</Lozenge>;
};

/** The agent, with the client it says it runs in underneath (hidden when identical to the agent's own name). */
const AgentCell = ({ entry }) => {
  const showClient = Boolean(
    entry.client
    && entry.client.trim().toLowerCase() !== String(entry.agent?.name || '').trim().toLowerCase(),
  );
  return (
    <Stack space="space.050" alignInline="start">
      <AgentBadge agent={entry.agent} entry={entry} />
      {showClient && <Em>{`via ${entry.client}`}</Em>}
    </Stack>
  );
};

/** Clips long text cleanly at a word boundary with "…" and an inline toggle to view the full text. */
const ClippedText = ({ text, max = 88, empty = '-' }) => {
  const [expanded, setExpanded] = useState(false);
  const full = String(text ?? '').trim();
  if (!full) return <Text>{empty}</Text>;
  const { preview, clipped } = clipAtWord(full, max);
  if (!clipped) return <Text>{full}</Text>;
  return (
    <Stack space="space.050" alignInline="start">
      <Text>{expanded ? full : preview}</Text>
      <Button appearance="subtle-link" spacing="none" onClick={() => setExpanded((v) => !v)}>
        {expanded ? 'Show less' : 'Show full'}
      </Button>
    </Stack>
  );
};

/** The change as text, clipped with a toggle for the rest; an assignee change shows the two people. */
const ChangeCell = ({ change }) => {
  if (change?.field !== 'assignee') return <ClippedText text={describeChange(change)} max={88} />;
  const side = (id) => (id ? <Person accountId={id} /> : <Text>Unassigned</Text>);
  return (
    <Stack space="space.050">
      <Text>Assignee:</Text>
      <Inline space="space.050" alignBlock="center" shouldWrap>
        {side(change.fromAccountId)}
        <Text>→</Text>
        {side(change.toAccountId)}
      </Inline>
    </Stack>
  );
};

/** The acceptance check behind a move to done: verdict plus the findings that explain it. */
export const Evidence = ({ evidence }) => (evidence ? (
  <Stack space="space.050" alignInline="start">
    <Lozenge appearance={EVIDENCE[evidence.verdict][1]}>{EVIDENCE[evidence.verdict][0]}</Lozenge>
    {evidence.findings.map((f) => <Line key={f}>{f}</Line>)}
  </Stack>
) : null);

/** Short label first; the reason (rule, missing key, approver) underneath, so nothing is cut off. */
export const Outcome = ({ entry, canRevert = false, reverting = false, onRevert }) => {
  const [label, appearance] = OUTCOME[entry.outcome] || [entry.outcome, 'default'];
  const actorLabel = entry.outcome === 'denied'
    ? 'Denied by'
    : entry.outcome === 'reverted'
      ? 'Reverted by'
      : entry.outcome === 'stale'
        ? 'Reviewed by'
        : entry.outcome === 'blocked'
          ? 'Blocked on review by'
          : entry.outcome === 'error'
            ? 'Attempted by'
            : 'Approved by';
  return (
    <Stack space="space.050" alignInline="start">
      <Inline space="space.050" shouldWrap>
        <Lozenge appearance={appearance}>{label}</Lozenge>
        {entry.evidence && <Lozenge appearance={EVIDENCE[entry.evidence.verdict][1]}>{EVIDENCE[entry.evidence.verdict][0]}</Lozenge>}
      </Inline>
      {entry.decidedBy && <Inline space="space.050" alignBlock="center" shouldWrap><Text>{actorLabel}</Text><Person accountId={entry.decidedBy} /></Inline>}
      {entry.detail && entry.detail !== 'Approved' && <ClippedText text={entry.detail} max={100} empty="" />}
      {canRevert && onRevert && (
        <Button appearance="subtle" isDisabled={reverting} onClick={() => onRevert(entry)}>
          {reverting ? 'Reverting…' : 'Revert'}
        </Button>
      )}
    </Stack>
  );
};

/** The ledger as a table. `compact` drops the issue column for the issue panel. */
export const LedgerTable = ({ entries, compact = false, admin = false, canRevert = admin, revertedIds = new Set(), revertingId = null, onRevert }) => (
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
        <ChangeCell change={e.change} />,
        <ClippedText text={e.reason} max={80} />,
        <Outcome
          entry={e}
          canRevert={Boolean((canRevert || e.canRevert) && onRevert && isRevertible(e, revertedIds))}
          reverting={revertingId === e.id}
          onRevert={onRevert}
        />,
      ]),
    }))}
  />
);
