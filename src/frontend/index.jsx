import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text, Stack, Inline, Tabs, TabList, Tab, TabPanel, DynamicTable, Button, Textfield, Label, Toggle, Checkbox,
  SectionMessage, CodeBlock, Lozenge, Spinner, Select, Strong,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { LedgerTable, AgentBadge, Evidence, Person, cellsOf, headOf, time } from './shared';

// Atlassian's MCP endpoint for this app; agents connect here and see the Agent Ledger tools.
const MCP_URL = 'https://mcp.atlassian.com/forge/3d0430b6-4293-4d01-bacb-e7c876042bb5';

// What the agent asked for, in one line, for the approval queue.
function describeRequest({ tool, args }) {
  if (tool === 'transition') return `move to "${args.to}"`;
  if (tool === 'update-summary') return `rename to "${args.summary}"`;
  if (tool === 'add-comment') return `comment: "${String(args.text || '').slice(0, 120)}"`;
  return tool;
}

const FILTERS = [
  { label: 'All activity', value: 'all' },
  { label: 'Changes made', value: 'done' },
  { label: 'Refused (rejected, blocked, denied)', value: 'refused' },
  { label: 'Waiting for approval', value: 'pending' },
];
const REFUSED = ['rejected', 'blocked', 'denied'];

const Count = ({ n, label }) => (
  <Stack space="space.0">
    <Strong>{String(n)}</Strong>
    <Text>{label}</Text>
  </Stack>
);

const LedgerPanel = ({ first, firstCursor }) => {
  const [filter, setFilter] = useState(FILTERS[0]);
  const [entries, setEntries] = useState(first);
  const [cursor, setCursor] = useState(firstCursor);
  const [loading, setLoading] = useState(false);
  useEffect(() => { setEntries(first); setCursor(firstCursor); }, [first, firstCursor]);
  const older = async () => {
    setLoading(true);
    const page = await invoke('ledgerPage', { cursor }).finally(() => setLoading(false));
    setEntries((e) => [...e, ...page.entries]);
    setCursor(page.nextCursor);
  };
  const shown = entries.filter((e) => filter.value === 'all'
    || (filter.value === 'refused' ? REFUSED.includes(e.outcome) : e.outcome === filter.value));
  return (
    <Stack space="space.200">
      <Inline space="space.400">
        <Count n={entries.filter((e) => e.outcome === 'done' && e.change).length} label="changes made" />
        <Count n={entries.filter((e) => REFUSED.includes(e.outcome)).length} label="attempts refused" />
        <Count n={entries.filter((e) => e.outcome === 'pending').length} label="sent to a human" />
        <Count n={new Set(entries.filter((e) => e.agent).map((e) => e.agent.id)).size} label="verified agents" />
      </Inline>
      <Select inputId="ledger-filter" options={FILTERS} value={filter} onChange={(v) => setFilter(v)} />
      <LedgerTable entries={shown} />
      {cursor && <Text>{`The counts above cover the ${entries.length} newest entries.`}</Text>}
      {cursor && <Button onClick={older} isDisabled={loading}>Show older entries</Button>}
    </Stack>
  );
};

const ApprovalsPanel = ({ admin, pending, reload }) => {
  const [error, setError] = useState(null);
  const decide = async (id, approve) => {
    setError(null);
    try { await invoke('decide', { id, approve }); } catch (e) { setError(String(e.message || e)); }
    reload();
  };
  return (
    <Stack space="space.200">
    {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
    <DynamicTable
      emptyView="Nothing is waiting for a human."
      head={headOf(['Asked', 'For user', 'Agent', 'Issue', 'Request', 'Reason', 'Rule', 'Evidence', 'Decision'])}
      rows={pending.map((p) => ({
        key: p.id,
        cells: cellsOf([
          time(p.createdAt),
          <Person accountId={p.entry.accountId} />,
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
    </Stack>
  );
};

const RETENTION = [
  { label: '6 months', value: 6 },
  { label: '1 year', value: 12 },
  { label: '2 years', value: 24 },
  { label: '7 years', value: 84 },
];

// The ledger as CSV in a copyable block, 500 entries at a time, newest first.
const ExportCsv = () => {
  const [page, setPage] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const load = async (cursor) => {
    setError(null); setLoading(true);
    try { setPage(await invoke('exportCsv', { cursor })); } catch (e) { setError(String(e.message || e)); }
    setLoading(false);
  };
  return (
    <Stack space="space.100">
      <Inline space="space.100">
        <Button onClick={() => load()} isDisabled={loading}>Export ledger as CSV</Button>
        {page?.nextCursor && <Button onClick={() => load(page.nextCursor)} isDisabled={loading}>Next 500 entries</Button>}
      </Inline>
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {page && <Text>{`${page.count} entries${page.nextCursor ? '; older ones follow with Next 500 entries' : ''}. Copy them into your own archive.`}</Text>}
      {page && <CodeBlock language="text" text={page.csv} shouldWrapLongLines />}
    </Stack>
  );
};

const RulesPanel = ({ admin, policy, reload }) => {
  const [draft, setDraft] = useState(policy);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  const save = async () => {
    setError(null);
    try { await invoke('savePolicy', draft); setSaved(true); reload(); } catch (e) { setError(String(e.message || e)); }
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
      <Stack space="space.050">
        <Label labelFor="retention">Keep ledger entries for</Label>
        <Select inputId="retention" options={RETENTION} isDisabled={!admin}
          value={RETENTION.find((o) => o.value === draft.retentionMonths)}
          onChange={(o) => { setSaved(false); setDraft({ ...draft, retentionMonths: o.value }); }} />
        <Text>Older entries are deleted every day. If you need them longer, export them first. When an Atlassian account is closed, it is removed from the ledger within a week; the record of what the agent did stays.</Text>
      </Stack>
      {admin ? <Button appearance="primary" onClick={save}>Save rules</Button> : <Text>Only Jira admins can change the rules.</Text>}
      {saved && <SectionMessage appearance="success"><Text>Rules saved. They apply to the next agent action.</Text></SectionMessage>}
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {admin && <ExportCsv />}
    </Stack>
  );
};

const ACTION_LABELS = { 'get-issue': 'read issues', 'add-comment': 'comment', 'update-summary': 'rename', transition: 'change status' };

const scopeOf = (a) => [
  a.projects?.length ? `projects: ${a.projects.join(', ')}` : 'all projects',
  a.actions?.length ? `may: ${a.actions.map((x) => ACTION_LABELS[x] || x).join(', ')}` : 'all actions',
].join(' / ');

const ConnectHelp = () => (
  <SectionMessage appearance="information" title="Connect an agent">
    <Text>1. Register the agent below and copy its key. 2. A site admin turns on this app's tools under Atlassian Administration, Connected apps, Agent Ledger, Tools. 3. Add the MCP server to the agent's client and sign in with Atlassian:</Text>
    <CodeBlock language="text" text={MCP_URL} />
    <Text>4. Tell the agent to pass agentKey and a one-line reason on every Agent Ledger tool call, for example in its project instructions.</Text>
  </SectionMessage>
);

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
      <ConnectHelp />
      {admin ? (
        <Stack space="space.100">
          <Label labelFor="agent-name">New agent</Label>
          <Inline space="space.100">
            <Textfield id="agent-name" placeholder="e.g. Coding agent (backend team)" value={name} onChange={(e) => setName(e.target.value)} />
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
            a.boundTo ? <Person accountId={a.boundTo} /> : 'first user to use it',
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
      <Text>What AI agents did in Jira through Agent Ledger: which verified agent, for which user, why, and what changed. Refused attempts are kept too.</Text>
      <Tabs id="agent-ledger-tabs">
        <TabList>
          <Tab>Ledger</Tab>
          <Tab>{`Approvals (${data.pending.length})`}</Tab>
          <Tab>Rules</Tab>
          <Tab>Agents</Tab>
        </TabList>
        <TabPanel><LedgerPanel first={data.entries} firstCursor={data.nextCursor} /></TabPanel>
        <TabPanel><ApprovalsPanel admin={data.admin} pending={data.pending} reload={reload} /></TabPanel>
        <TabPanel><RulesPanel admin={data.admin} policy={data.policy} reload={reload} /></TabPanel>
        <TabPanel><AgentsPanel admin={data.admin} agents={data.agents} reload={reload} /></TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
