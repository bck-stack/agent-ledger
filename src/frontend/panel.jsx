import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text, Strong, Spinner, Stack, Inline, Lozenge, SectionMessage, Button,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import { LedgerTable, AgentBadge, Person, Line, TextInput, describeChange, describeRequest, errorText, time } from './shared';

const READINESS_APPEARANCE = {
  READY: 'success',
  'NOT READY': 'removed',
  'NEEDS HUMAN': 'moved',
};

const ReadinessCard = ({ readiness }) => {
  if (!readiness) return null;
  return (
    <SectionMessage
      appearance={readiness.status === 'READY' ? 'success' : readiness.status === 'NOT READY' ? 'error' : 'information'}
      title="Done readiness"
    >
      <Stack space="space.100">
        <Inline space="space.200" alignBlock="center" shouldWrap>
          <Lozenge appearance={READINESS_APPEARANCE[readiness.status] || 'default'}>{readiness.status}</Lozenge>
          <Line><Strong>Criteria:</Strong>{` ${readiness.criteriaText}`}</Line>
          <Line><Strong>PRs:</Strong>{` ${readiness.prText}`}</Line>
          <Line><Strong>Deployment:</Strong>{` ${readiness.deployText}`}</Line>
        </Inline>
        {readiness.findings?.length > 0 && (
          <Stack space="space.025">
            {readiness.findings.map((f) => <Line key={f}>{`• ${f}`}</Line>)}
          </Stack>
        )}
      </Stack>
    </SectionMessage>
  );
};

// Issue panel: Done readiness card, out-of-ledger warnings, inline pending approvals, and agent activity log.
const Panel = () => {
  const [data, setData] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [revertingId, setRevertingId] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [denyingId, setDenyingId] = useState(null);
  const [denyNote, setDenyNote] = useState('');

  const reload = () => invoke('issueActivity').then(setData).catch((e) => setData({ error: errorText(e) }));
  useEffect(() => { reload(); }, []);

  const refresh = async () => {
    setRefreshing(true);
    try { await reload(); } finally { setRefreshing(false); }
  };

  // The issue around the panel still shows the old status or labels until Jira reloads it.
  const refreshIssue = () => view.refresh().catch(() => {});

  const decide = async (id, approve, note = '') => {
    setActionError(null);
    setBusyId(id);
    try {
      const res = await invoke('decide', { id, approve, ...(note.trim() ? { note: note.trim() } : {}) });
      if (res && res.ok === false) {
        setActionError(res.detail || 'The request could not be applied.');
      }
      if (!approve) {
        setDenyingId(null);
        setDenyNote('');
      }
      await reload();
      if (approve && res?.ok !== false) await refreshIssue();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusyId(null);
    }
  };

  const onRevert = async (entry) => {
    setActionError(null);
    setRevertingId(entry.id);
    try {
      await invoke('revertEntry', { entryId: entry.id, issueKey: entry.issueKey });
      await reload();
      await refreshIssue();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setRevertingId(null);
    }
  };

  if (!data) return <Spinner />;
  if (data.error) return <Text>{data.error}</Text>;

  const outsideEntries = (data.entries || []).filter((e) => e.outcome === 'outside' || e.tool === 'outside-ledger');
  const revertedIds = new Set((data.entries || []).filter((e) => e.revertedEntryId).map((e) => e.revertedEntryId));

  return (
    <Stack space="space.150">
      <Inline alignInline="end">
        <Button appearance="subtle" isDisabled={refreshing} onClick={refresh}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Inline>
      <ReadinessCard readiness={data.readiness} />

      {outsideEntries.length > 0 && (
        <SectionMessage appearance="warning" title="Changed directly in Jira (outside MCP)">
          <Stack space="space.050">
            <Text>{`${outsideEntries.length} change(s) to status or acceptance criteria were made directly in Jira (outside MCP) on this agent-worked issue.`}</Text>
            {outsideEntries.slice(0, 3).map((e) => (
              <Line key={e.id}>{`${time(e.at)} — ${describeChange(e.change)}`}</Line>
            ))}
          </Stack>
        </SectionMessage>
      )}

      {actionError && <SectionMessage appearance="error"><Text>{actionError}</Text></SectionMessage>}

      {data.pending?.length > 0 && (
        <SectionMessage appearance="information" title={`Pending approvals (${data.pending.length})`}>
          <Stack space="space.150">
            {data.pending.map((p) => (
              <Stack key={p.id} space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <AgentBadge agent={p.entry.agent} />
                  <Line>for</Line>
                  <Person accountId={p.entry.accountId} />
                  <Line>{time(p.createdAt)}</Line>
                </Inline>
                <Line><Strong>{describeRequest(p)}</Strong></Line>
                <Line>{`Reason: ${p.entry.reason || 'none given'}`}</Line>
                <Line>{`Rule: ${p.rule}`}</Line>
                {(data.canApprove ?? data.admin) ? (
                  denyingId === p.id ? (
                    <Stack space="space.100">
                      <TextInput
                        key={p.id}
                        placeholder="Optional note for the agent (e.g. Tests miss edge cases)"
                        onText={setDenyNote}
                      />
                      <Inline space="space.100">
                        <Button appearance="danger" isDisabled={busyId === p.id} onClick={() => decide(p.id, false, denyNote)}>Confirm deny</Button>
                        <Button appearance="subtle" isDisabled={busyId === p.id} onClick={() => { setDenyingId(null); setDenyNote(''); }}>Cancel</Button>
                      </Inline>
                    </Stack>
                  ) : (
                    <Inline space="space.100">
                      <Button appearance="primary" isDisabled={busyId === p.id} onClick={() => decide(p.id, true)}>Approve</Button>
                      <Button appearance="subtle" isDisabled={busyId === p.id} onClick={() => { setDenyingId(p.id); setDenyNote(''); }}>Deny</Button>
                    </Inline>
                  )
                ) : (
                  <Line>{data.approverRole === 'project' ? 'Waiting for a project reviewer or admin to decide.' : 'Waiting for a Jira admin to decide.'}</Line>
                )}
              </Stack>
            ))}
          </Stack>
        </SectionMessage>
      )}

      <LedgerTable
        entries={data.entries}
        compact
        admin={Boolean(data.admin)}
        canRevert={Boolean(data.canRevert ?? data.admin)}
        revertedIds={revertedIds}
        revertingId={revertingId}
        onRevert={onRevert}
      />
      {data.more && <Text>Showing the 20 newest entries; the Agent Ledger page has the full history.</Text>}
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><Panel /></React.StrictMode>);
