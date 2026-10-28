import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Heading, Text, Em, Stack, Inline, Tabs, TabList, Tab, TabPanel, DynamicTable, Button, Textfield, Label,
  SectionMessage, CodeBlock, Lozenge, User, Spinner,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const OUTCOME = { done: 'success', rejected: 'removed', error: 'moved' };
const time = (iso) => new Date(iso).toLocaleString();

function describeChange(c) {
  if (!c) return '';
  if (c.field === 'comment') return `comment: "${c.to}"`;
  return `${c.field}: ${c.from ?? '-'} -> ${c.to ?? '-'}`;
}

const cellsOf = (values) => values.map((content, i) => ({ key: String(i), content }));

const LedgerTable = ({ entries }) => (
  <DynamicTable
    emptyView="No agent activity yet."
    head={{ cells: ['When', 'For user', 'Agent', 'Client (claimed)', 'Action', 'Issue', 'Change', 'Reason', 'Result'].map((c) => ({ key: c, content: c })) }}
    rows={entries.map((e) => ({
      key: e.id,
      cells: cellsOf([
        time(e.at),
        e.accountId ? <User accountId={e.accountId} /> : '-',
        e.agent ? <Lozenge appearance="success">{e.agent.name}</Lozenge> : <Lozenge appearance="removed">unverified</Lozenge>,
        e.client ? <Em>{e.client}</Em> : '-',
        e.tool,
        e.issueKey || '-',
        describeChange(e.change),
        e.reason || '-',
        <Lozenge appearance={OUTCOME[e.outcome] || 'default'}>{e.outcome}{e.detail ? `: ${e.detail}` : ''}</Lozenge>,
      ]),
    }))}
  />
);

const AgentsPanel = ({ admin, agents, reload }) => {
  const [name, setName] = useState('');
  const [issued, setIssued] = useState(null);
  const [error, setError] = useState(null);
  const register = async () => {
    setError(null);
    try {
      setIssued(await invoke('registerAgent', { name }));
      setName('');
      reload();
    } catch (e) {
      setError(String(e.message || e));
    }
  };
  const revoke = async (id) => {
    await invoke('revokeAgent', { id });
    reload();
  };
  return (
    <Stack space="space.200">
      {admin ? (
        <Stack space="space.100">
          <Label labelFor="agent-name">New agent</Label>
          <Inline space="space.100">
            <Textfield id="agent-name" placeholder="e.g. Claude Code (backend team)" value={name} onChange={(e) => setName(e.target.value)} />
            <Button appearance="primary" onClick={register} isDisabled={!name.trim()}>Register agent</Button>
          </Inline>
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
        head={{ cells: ['Agent', 'Key ends with', 'Registered', 'Status', 'Action'].map((c) => ({ key: c, content: c })) }}
        rows={agents.map((a) => ({
          key: a.id,
          cells: cellsOf([
            a.name,
            `...${a.keyHint}`,
            time(a.createdAt),
            a.revoked ? <Lozenge appearance="removed">revoked</Lozenge> : <Lozenge appearance="success">active</Lozenge>,
            admin && !a.revoked ? <Button appearance="subtle" onClick={() => revoke(a.id)}>Revoke</Button> : '',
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
      <Heading as="h2">Agent Ledger</Heading>
      <Text>Every change an AI agent makes through Agent Ledger: for which user, by which verified agent, why, and what changed.</Text>
      <Tabs id="agent-ledger-tabs">
        <TabList>
          <Tab>Ledger</Tab>
          <Tab>Agents</Tab>
        </TabList>
        <TabPanel><LedgerTable entries={data.entries} /></TabPanel>
        <TabPanel><AgentsPanel admin={data.admin} agents={data.agents} reload={reload} /></TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
