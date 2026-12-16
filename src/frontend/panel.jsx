import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text, Strong, Spinner, Stack, Inline, Lozenge, SectionMessage, Button,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { LedgerTable, AgentBadge, Person, describeChange, describeRequest, time } from './shared';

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
        <Inline space="space.200" alignBlock="center">
          <Lozenge appearance={READINESS_APPEARANCE[readiness.status] || 'default'}>{readiness.status}</Lozenge>
          <Text><Strong>Criteria:</Strong>{` ${readiness.criteriaText}`}</Text>
          <Text><Strong>PRs:</Strong>{` ${readiness.prText}`}</Text>
          <Text><Strong>Deployment:</Strong>{` ${readiness.deployText}`}</Text>
        </Inline>
        {readiness.findings?.length > 0 && (
          <Stack space="space.025">
            {readiness.findings.map((f) => <Text key={f}>{`• ${f}`}</Text>)}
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

  const reload = () => invoke('issueActivity').then(setData).catch((e) => setData({ error: String(e.message || e) }));
  useEffect(() => { reload(); }, []);

  const decide = async (id, approve) => {
    setActionError(null);
    setBusyId(id);
    try {
      const res = await invoke('decide', { id, approve });
      if (res && res.ok === false) {
        setActionError(res.detail || 'The request could not be applied.');
      }
      await reload();
    } catch (e) {
      setActionError(String(e.message || e));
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
    } catch (e) {
      setActionError(String(e.message || e));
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
      <ReadinessCard readiness={data.readiness} />

      {outsideEntries.length > 0 && (
        <SectionMessage appearance="warning" title="Changed directly in Jira (outside MCP)">
          <Stack space="space.050">
            <Text>{`${outsideEntries.length} change(s) to status or acceptance criteria were made directly in Jira (outside MCP) on this agent-worked issue.`}</Text>
            {outsideEntries.slice(0, 3).map((e) => (
              <Text key={e.id}>{`${time(e.at)} — ${describeChange(e.change)}`}</Text>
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
                  <Text><Strong>{describeRequest(p)}</Strong></Text>
                  <Text>{`(${time(p.createdAt)})`}</Text>
                </Inline>
                <Inline space="space.050">
                  <Text>For</Text>
                  <Person accountId={p.entry.accountId} />
                  <Text>{`— ${p.entry.reason || 'No reason'}`}</Text>
                </Inline>
                <Text>{`Rule: ${p.rule}`}</Text>
                {(data.canApprove ?? data.admin) ? (
                  <Inline space="space.100">
                    <Button appearance="primary" isDisabled={busyId === p.id} onClick={() => decide(p.id, true)}>Approve</Button>
                    <Button appearance="subtle" isDisabled={busyId === p.id} onClick={() => decide(p.id, false)}>Deny</Button>
                  </Inline>
                ) : (
                  <Text>Waiting for a project reviewer or Jira admin to decide.</Text>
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
