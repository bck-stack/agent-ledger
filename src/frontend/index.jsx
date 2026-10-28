import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text, Stack, Inline, Tabs, TabList, Tab, TabPanel, DynamicTable, Button, Textfield, Label, Toggle, Checkbox,
  SectionMessage, CodeBlock, Lozenge, User, Spinner,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { LedgerTable, AgentBadge, Evidence, cellsOf, headOf, time } from './shared';

// What the agent asked for, in one line, for the approval queue.
function describeRequest({ tool, args }) {
  if (tool === 'transition') return `move to "${args.to}"`;
  if (tool === 'update-summary') return `rename to "${args.summary}"`;
  if (tool === 'add-comment') return `comment: "${String(args.text || '').slice(0, 120)}"`;
  return tool;
}

const ApprovalsPanel = ({ admin, pending, reload }) => {
  const decide = async (id, approve) => {
    await invoke('decide', { id, approve });
    reload();
  };
  return (
    <DynamicTable
      emptyView="Nothing is waiting for a human."
      head={headOf(['Asked', 'For user', 'Agent', 'Issue', 'Request', 'Reason', 'Rule', 'Evidence', 'Decision'])}
      rows={pending.map((p) => ({
        key: p.id,
        cells: cellsOf([
          time(p.createdAt),
          p.entry.accountId ? <User accountId={p.entry.accountId} /> : '-',
          <AgentBadge agent={p.entry.agent} />,
          p.entry.issueKey,
          describeRequest(p),
          p.entry.reason,
          p.rule,
          p.evidence ? <Evidence evidence={p.evidence} /> : '-',
          admin ? (
            <Inline space="space.100">
              <Button appearance="primary" onClick={() => decide(p.id, true)}>Approve</Button>
              <Button appearance="subtle" onClick={() => decide(p.id, false)}>Deny</Button>
            </Inline>
          ) : 'Waiting for a Jira admin',
        ]),
      }))}
    />
  );
};

const RulesPanel = ({ admin, policy, reload }) => {
  const [draft, setDraft] = useState(policy);
  const [saved, setSaved] = useState(false);
  const save = async () => {
    await invoke('savePolicy', draft);
    setSaved(true);
    reload();
  };
  const toggle = (k) => { setSaved(false); setDraft({ ...draft, [k]: !draft[k] }); };
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Toggle id="done-evidence" isChecked={draft.doneNeedsEvidence} isDisabled={!admin} onChange={() => toggle('doneNeedsEvidence')} />
        <Label labelFor="done-evidence">Refuse done when the evidence contradicts it (unticked criteria, open pull requests, failed deployment)</Label>
      </Inline>
      <Inline space="space.100" alignBlock="center">
        <Toggle id="done-approval" isChecked={draft.doneNeedsApproval} isDisabled={!admin} onChange={() => toggle('doneNeedsApproval')} />
        <Label labelFor="done-approval">Moving an issue to done needs a human</Label>
      </Inline>
      <Inline space="space.100" alignBlock="center">
        <Toggle id="summary-approval" isChecked={draft.summaryNeedsApproval} isDisabled={!admin} onChange={() => toggle('summaryNeedsApproval')} />
        <Label labelFor="summary-approval">Renaming an issue needs a human</Label>
      </Inline>
      <Stack space="space.050">
        <Label labelFor="protected-label">Agents may not touch issues with this label (leave empty to turn off)</Label>
        <Textfield id="protected-label" value={draft.protectedLabel} isDisabled={!admin}
          onChange={(e) => { setSaved(false); setDraft({ ...draft, protectedLabel: e.target.value }); }} />
      </Stack>
      {admin ? <Button appearance="primary" onClick={save}>Save rules</Button> : <Text>Only Jira admins can change the rules.</Text>}
      {saved && <SectionMessage appearance="success"><Text>Rules saved. They apply to the next agent action.</Text></SectionMessage>}
    </Stack>
  );
};

const ACTION_LABELS = { 'get-issue': 'read issues', 'add-comment': 'comment', 'update-summary': 'rename', transition: 'change status' };

const scopeOf = (a) => [
  a.projects?.length ? `projects: ${a.projects.join(', ')}` : 'all projects',
  a.actions?.length ? `may: ${a.actions.map((x) => ACTION_LABELS[x] || x).join(', ')}` : 'all actions',
].join(' / ');

const AgentsPanel = ({ admin, agents, reload }) => {
  const [name, setName] = useState('');
  const [projects, setProjects] = useState('');
  const [actions, setActions] = useState([]);
  const [issued, setIssued] = useState(null);
  const [error, setError] = useState(null);
  const run = async (fn) => {
    setError(null);
    try { await fn(); reload(); } catch (e) { setError(String(e.message || e)); }
  };
  const register = () => run(async () => {
    setIssued(await invoke('registerAgent', { name, projects, actions }));
    setName(''); setProjects(''); setActions([]);
  });
  const rotate = (id) => run(async () => setIssued(await invoke('rotateKey', { id })));
  const revoke = (id) => run(() => invoke('revokeAgent', { id }));
  const toggleAction = (a) => setActions(actions.includes(a) ? actions.filter((x) => x !== a) : [...actions, a]);
  return (
    <Stack space="space.200">
      {admin ? (
        <Stack space="space.100">
          <Label labelFor="agent-name">New agent</Label>
          <Inline space="space.100">
            <Textfield id="agent-name" placeholder="e.g. Claude Code (backend team)" value={name} onChange={(e) => setName(e.target.value)} />
            <Textfield id="agent-projects" placeholder="Projects, e.g. KAN, OPS (empty = all)" value={projects} onChange={(e) => setProjects(e.target.value)} />
          </Inline>
          <Inline space="space.200">
            {Object.entries(ACTION_LABELS).map(([a, label]) => (
              <Checkbox key={a} label={label} isChecked={actions.includes(a)} onChange={() => toggleAction(a)} />
            ))}
          </Inline>
          <Text>Leave every action unticked to allow them all. The key is bound to the first Jira user who uses it.</Text>
          <Button appearance="primary" onClick={register} isDisabled={!name.trim()}>Register agent</Button>
        </Stack>
      ) : <Text>Only Jira admins can register or revoke agents.</Text>}
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {issued && (
        <SectionMessage appearance="warning" title={`Key for ${issued.agent.name}: copy it now, it is shown only once`}>
          <CodeBlock language="text" text={issued.key} />
          <Text>Give this key to the agent. It passes it as agentKey on every Agent Ledger tool call.</Text>
        </SectionMessage>
      )}
      <DynamicTable
        emptyView="No agents registered yet."
        head={headOf(['Agent', 'Scope', 'Bound to', 'Last used', 'Key ends with', 'Status', 'Actions'])}
        rows={agents.map((a) => ({
          key: a.id,
          cells: cellsOf([
            a.name,
            scopeOf(a),
            a.boundTo ? <User accountId={a.boundTo} /> : 'first user to use it',
            a.lastUsedAt ? `${time(a.lastUsedAt)} (${a.uses} calls)` : 'never',
            `...${a.keyHint}`,
            a.revoked ? <Lozenge appearance="removed">revoked</Lozenge> : <Lozenge appearance="success">active</Lozenge>,
            admin && !a.revoked ? (
              <Inline space="space.050">
                <Button appearance="subtle" onClick={() => rotate(a.id)}>New key</Button>
                <Button appearance="subtle" onClick={() => revoke(a.id)}>Revoke</Button>
              </Inline>
            ) : '',
          ]),
        }))}
      />
    </Stack>
  );
};

const App = () => {
  const [data, setData] = useState(null);
  const reload = () => invoke('overview').then(setData).catch((e) => setData({ error: String(e.message || e) }));
  useEffect(() => { reload(); }, []);
  if (!data) return <Spinner />;
  if (data.error) return <SectionMessage appearance="error"><Text>{data.error}</Text></SectionMessage>;
  return (
    <Stack space="space.200">
      <Text>Every change an AI agent makes through Agent Ledger: for which user, by which verified agent, why, and what changed.</Text>
      <Tabs id="agent-ledger-tabs">
        <TabList>
          <Tab>Ledger</Tab>
          <Tab>{`Approvals (${data.pending.length})`}</Tab>
          <Tab>Rules</Tab>
          <Tab>Agents</Tab>
        </TabList>
        <TabPanel><LedgerTable entries={data.entries} /></TabPanel>
        <TabPanel><ApprovalsPanel admin={data.admin} pending={data.pending} reload={reload} /></TabPanel>
        <TabPanel><RulesPanel admin={data.admin} policy={data.policy} reload={reload} /></TabPanel>
        <TabPanel><AgentsPanel admin={data.admin} agents={data.agents} reload={reload} /></TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
