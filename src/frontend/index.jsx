import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text, Stack, Inline, Box, xcss, Heading, Link, Tabs, TabList, Tab, TabPanel, DynamicTable, Button, Label,
  Toggle, Checkbox, SectionMessage, CodeBlock, Lozenge, Spinner, Select, Strong,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  LedgerTable, AgentBadge, Evidence, Person, TextInput, cellsOf, headOf, time, describeRequest, errorText,
} from './shared';
import { filterLedger, summarizeLedger, projectOf } from '../lib/format';

const RESULT_FILTERS = [
  { label: 'All results', value: 'all' },
  { label: 'Done', value: 'done' },
  { label: 'Refused (rejected, blocked, denied)', value: 'refused' },
  { label: 'Waiting for approval', value: 'pending' },
  { label: 'Direct Jira edit (outside MCP)', value: 'outside' },
  { label: 'Reverted', value: 'reverted' },
  { label: 'Stale', value: 'stale' },
  { label: 'Failed', value: 'error' },
];

const APPROVER_ROLES = [
  { label: 'Jira admins, project admins & reviewers (transition permission)', value: 'project' },
  { label: 'Jira site admins only', value: 'admin' },
];

const POLICY_PRESETS = [
  {
    key: 'strict',
    label: 'Strict',
    values: { doneNeedsEvidence: true, doneNeedsApproval: true, summaryNeedsApproval: true, criteriaNeedsApproval: true, approverRole: 'admin', maxChangesPerHour: 20 },
  },
  {
    key: 'balanced',
    label: 'Balanced (recommended)',
    values: { doneNeedsEvidence: true, doneNeedsApproval: true, summaryNeedsApproval: false, criteriaNeedsApproval: true, approverRole: 'project', maxChangesPerHour: 0 },
  },
  {
    key: 'autonomous',
    label: 'Autonomous (evidence-gated)',
    values: { doneNeedsEvidence: true, doneNeedsApproval: false, summaryNeedsApproval: false, criteriaNeedsApproval: true, approverRole: 'project', maxChangesPerHour: 30 },
  },
];

const kpiCardStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.150',
  minWidth: '150px',
});

const rulesContainerStyle = xcss({
  maxWidth: '1080px',
});

const sectionCardStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
});

// Room between the tab bar and what the tab shows.
const panelStyle = xcss({ paddingBlockStart: 'space.200' });

const Count = ({ n, label }) => (
  <Box xcss={kpiCardStyle}>
    <Stack space="space.050">
      <Heading as="h3">{String(n)}</Heading>
      <Text>{label}</Text>
    </Stack>
  </Box>
);

const LedgerPanel = ({ admin, first, firstCursor, agents, reload }) => {
  const [search, setSearch] = useState('');
  const [resultFilter, setResultFilter] = useState(RESULT_FILTERS[0]);
  const [agentFilter, setAgentFilter] = useState({ label: 'All agents', value: 'all' });
  const [projectFilter, setProjectFilter] = useState({ label: 'All projects', value: 'all' });
  const [entries, setEntries] = useState(first);
  const [cursor, setCursor] = useState(firstCursor);
  const [loading, setLoading] = useState(false);
  const [revertingId, setRevertingId] = useState(null);
  const [revertError, setRevertError] = useState(null);

  useEffect(() => { setEntries(first); setCursor(firstCursor); }, [first, firstCursor]);

  const older = async () => {
    setLoading(true);
    const page = await invoke('ledgerPage', { cursor }).finally(() => setLoading(false));
    setEntries((e) => [...e, ...page.entries]);
    setCursor(page.nextCursor);
  };

  const onRevert = async (entry) => {
    setRevertError(null);
    setRevertingId(entry.id);
    try {
      await invoke('revertEntry', { entryId: entry.id, issueKey: entry.issueKey });
      reload();
    } catch (e) {
      setRevertError(errorText(e));
    } finally {
      setRevertingId(null);
    }
  };

  // Build dynamic Agent and Project filter options from loaded entries and registered agents.
  const agentMap = new Map();
  (agents || []).forEach((a) => agentMap.set(a.id, a.name));
  entries.forEach((e) => { if (e.agent?.id) agentMap.set(e.agent.id, e.agent.name); });
  const agentOptions = [
    { label: 'All agents', value: 'all' },
    ...[...agentMap.entries()].map(([value, label]) => ({ label, value })),
    { label: 'Unverified / Outside', value: '__unverified__' },
  ];

  const projects = [...new Set(entries.map((e) => projectOf(e.issueKey)).filter(Boolean))].sort();
  const projectOptions = [
    { label: 'All projects', value: 'all' },
    ...projects.map((p) => ({ label: p, value: p })),
  ];

  const revertedIds = new Set(entries.filter((e) => e.revertedEntryId).map((e) => e.revertedEntryId));
  const summary = summarizeLedger(entries);
  const shown = filterLedger(entries, {
    search,
    result: resultFilter.value,
    agentId: agentFilter.value,
    project: projectFilter.value,
  });

  return (
    <Stack space="space.200">
      <Inline space="space.150" shouldWrap>
        <Count n={summary.approvalRate} label="Approval rate" />
        <Count n={summary.activeAgents} label="Active agents" />
        <Count n={summary.changesMade} label="Changes made" />
        <Count n={summary.attemptsRefused} label="Attempts refused" />
        <Count n={summary.topRule ? `${summary.topRule} (${summary.topRuleCount})` : 'None'} label="Most-triggered rule" />
      </Inline>
      {cursor && <Text>{`Cards, search and filters cover the ${entries.length} newest entries.`}</Text>}

      <Inline space="space.100" alignBlock="end">
        <Stack space="space.050">
          <Label labelFor="ledger-search">Search</Label>
          <TextInput id="ledger-search" placeholder="Issue key, agent, reason, change..." onText={setSearch} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="ledger-result">Result</Label>
          <Select inputId="ledger-result" options={RESULT_FILTERS} value={resultFilter} onChange={(v) => setResultFilter(v)} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="ledger-agent">Agent</Label>
          <Select inputId="ledger-agent" options={agentOptions} value={agentFilter} onChange={(v) => setAgentFilter(v)} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="ledger-project">Project</Label>
          <Select inputId="ledger-project" options={projectOptions} value={projectFilter} onChange={(v) => setProjectFilter(v)} />
        </Stack>
      </Inline>

      {revertError && <SectionMessage appearance="error"><Text>{revertError}</Text></SectionMessage>}

      <LedgerTable
        entries={shown}
        admin={admin}
        revertedIds={revertedIds}
        revertingId={revertingId}
        onRevert={onRevert}
      />
      {cursor && <Button onClick={older} isDisabled={loading}>Show older entries</Button>}
    </Stack>
  );
};

const APPROVAL_WIDTHS = { Asked: 8, 'For user': 10, Agent: 9, Issue: 7, Request: 14, Reason: 12, Rule: 11, Evidence: 19, Decision: 10 };

const ApprovalsPanel = ({ admin, approverRole, pending, reload }) => {
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [denying, setDenying] = useState(null);
  const [denyNote, setDenyNote] = useState('');
  const decide = async (id, approve, note = '') => {
    setError(null);
    setBusyId(id);
    try {
      const res = await invoke('decide', { id, approve, ...(note.trim() ? { note: note.trim() } : {}) });
      if (res && res.ok === false) {
        setError(res.detail || 'The request could not be applied.');
      }
      if (!approve) {
        setDenying(null);
        setDenyNote('');
      }
      await reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(null);
    }
  };
  if (!pending.length && !error) {
    return <Text>Nothing is waiting for a human. When a rule holds an agent's change back, it shows up here with the evidence.</Text>;
  }
  return (
    <Stack space="space.200">
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {denying && (
        <Box xcss={sectionCardStyle}>
          <Stack space="space.100">
            <Heading as="h4">{`Deny request for ${denying.entry.issueKey || denying.args?.projectKey || 'issue'}`}</Heading>
            <Text>{`${denying.entry.agent?.name || 'Agent'} asked to ${describeRequest(denying)}.`}</Text>
            <Label labelFor="deny-note">Reason for denying (optional — saved in the ledger and shown to the agent on next read)</Label>
            <TextInput
              key={denying.id}
              id="deny-note"
              placeholder="e.g. Tests miss boundary date case"
              onText={setDenyNote}
            />
            <Inline space="space.100">
              <Button appearance="danger" isDisabled={busyId === denying.id} onClick={() => decide(denying.id, false, denyNote)}>Confirm deny</Button>
              <Button appearance="subtle" isDisabled={busyId === denying.id} onClick={() => { setDenying(null); setDenyNote(''); }}>Cancel</Button>
            </Inline>
          </Stack>
        </Box>
      )}
      <DynamicTable
        emptyView="Nothing is waiting for a human."
        head={headOf(['Asked', 'For user', 'Agent', 'Issue', 'Request', 'Reason', 'Rule', 'Evidence', 'Decision'], APPROVAL_WIDTHS)}
        rows={pending.map((p) => {
          const canDecide = p.canApprove !== undefined ? Boolean(p.canApprove) : Boolean(admin);
          return {
            key: p.id,
            cells: cellsOf([
              time(p.createdAt),
              <Person accountId={p.entry.accountId} />,
              <AgentBadge agent={p.entry.agent} />,
              p.entry.issueKey ? <Link href={`/browse/${p.entry.issueKey}`}>{p.entry.issueKey}</Link> : (p.args?.projectKey || '-'),
              describeRequest(p),
              p.entry.reason,
              p.rule,
              p.evidence ? <Evidence evidence={p.evidence} /> : '-',
              canDecide ? (
                <Inline space="space.100">
                  <Button appearance="primary" isDisabled={busyId === p.id} onClick={() => decide(p.id, true)}>Approve</Button>
                  <Button appearance="subtle" isDisabled={busyId === p.id} onClick={() => { setDenying(p); setDenyNote(''); }}>Deny</Button>
                </Inline>
              ) : (approverRole === 'admin' ? 'Waiting for a Jira admin' : 'Waiting for a project reviewer or admin'),
            ]),
          };
        })}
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
    try { setPage(await invoke('exportCsv', { cursor })); } catch (e) { setError(errorText(e)); }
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

const RulesPanel = ({ admin, policy, agents, reload }) => {
  const [draft, setDraft] = useState(policy);
  const [labelsInput, setLabelsInput] = useState((policy.protectedLabels || []).join(', '));
  const [limitInput, setLimitInput] = useState(String(policy.maxChangesPerHour || 0));
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  const [presetRound, setPresetRound] = useState(0);

  useEffect(() => {
    setDraft(policy);
    setLabelsInput((policy.protectedLabels || []).join(', '));
    setLimitInput(String(policy.maxChangesPerHour || 0));
    setPresetRound((n) => n + 1);
    setDirty(false);
  }, [policy]);

  const markDirty = () => { setDirty(true); setSaved(false); };

  const applyPreset = (preset) => {
    markDirty();
    setDraft({ ...draft, ...preset.values });
    setLimitInput(String(preset.values.maxChangesPerHour || 0));
    setPresetRound((n) => n + 1);
  };

  const currentOverride = selectedAgent?.value ? (draft.agentOverrides?.[selectedAgent.value] || {}) : {};
  const ovDoneApproval = currentOverride.doneNeedsApproval ?? draft.doneNeedsApproval;
  const ovSummaryApproval = currentOverride.summaryNeedsApproval ?? draft.summaryNeedsApproval;
  const ovCriteriaApproval = currentOverride.criteriaNeedsApproval ?? draft.criteriaNeedsApproval;
  const ovLimit = currentOverride.maxChangesPerHour != null ? String(currentOverride.maxChangesPerHour) : '';

  // Updating any per-agent override field writes directly into `draft.agentOverrides` (no extra staging step).
  const updateSelectedOverride = (patch) => {
    if (!selectedAgent?.value) return;
    const base = draft.agentOverrides?.[selectedAgent.value] || {
      doneNeedsApproval: draft.doneNeedsApproval,
      summaryNeedsApproval: draft.summaryNeedsApproval,
      criteriaNeedsApproval: draft.criteriaNeedsApproval,
    };
    const nextOv = { ...base, ...patch };
    if (nextOv.maxChangesPerHour === '') delete nextOv.maxChangesPerHour;
    markDirty();
    setDraft({
      ...draft,
      agentOverrides: { ...(draft.agentOverrides || {}), [selectedAgent.value]: nextOv },
    });
  };

  const removeOverride = (agentId) => {
    const next = { ...(draft.agentOverrides || {}) };
    delete next[agentId];
    markDirty();
    setDraft({ ...draft, agentOverrides: next });
  };

  const save = async () => {
    setError(null);
    setSaving(true);
    try {
      await invoke('savePolicy', {
        ...draft,
        protectedLabels: labelsInput,
        maxChangesPerHour: Number(limitInput) || 0,
      });
      setDirty(false);
      setSaved(true);
      await reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const toggle = (k) => { markDirty(); setDraft({ ...draft, [k]: !draft[k] }); };
  const agentOptions = (agents || []).filter((a) => !a.revoked).map((a) => ({ label: a.name, value: a.id }));
  const overrideEntries = Object.entries(draft.agentOverrides || {});

  return (
    <Box xcss={rulesContainerStyle}>
      <Stack space="space.200">
        {admin && (
          <Box xcss={sectionCardStyle}>
            <Stack space="space.100">
              <Heading as="h4">Quick Presets</Heading>
              <Inline space="space.100" shouldWrap>
                {POLICY_PRESETS.map((preset) => (
                  <Button key={preset.key} appearance="subtle" onClick={() => applyPreset(preset)}>{preset.label}</Button>
                ))}
              </Inline>
            </Stack>
          </Box>
        )}
        <Box xcss={sectionCardStyle}>
          <Stack space="space.150">
            <Heading as="h4">Done &amp; Evidence</Heading>
            <Inline space="space.100" alignBlock="center">
              <Toggle id="done-evidence" isChecked={draft.doneNeedsEvidence} isDisabled={!admin} onChange={() => toggle('doneNeedsEvidence')} />
              <Label labelFor="done-evidence">Refuse done when the evidence contradicts it (unticked criteria, open pull requests, failed deployment)</Label>
            </Inline>
            <Inline space="space.100" alignBlock="center">
              <Toggle id="done-approval" isChecked={draft.doneNeedsApproval} isDisabled={!admin} onChange={() => toggle('doneNeedsApproval')} />
              <Label labelFor="done-approval">Moving an issue to done needs a human</Label>
            </Inline>
            <Stack space="space.050">
              <Label labelFor="approver-role">Who can approve or deny waiting requests</Label>
              <Select
                inputId="approver-role"
                options={APPROVER_ROLES}
                isDisabled={!admin}
                value={APPROVER_ROLES.find((o) => o.value === (draft.approverRole || 'admin'))}
                onChange={(o) => { markDirty(); setDraft({ ...draft, approverRole: o.value }); }}
              />
            </Stack>
          </Stack>
        </Box>

        <Box xcss={sectionCardStyle}>
          <Stack space="space.150">
            <Heading as="h4">Safety &amp; Rate Limits</Heading>
            <Inline space="space.100" alignBlock="center">
              <Toggle id="summary-approval" isChecked={draft.summaryNeedsApproval} isDisabled={!admin} onChange={() => toggle('summaryNeedsApproval')} />
              <Label labelFor="summary-approval">Renaming an issue needs a human</Label>
            </Inline>
            <Inline space="space.100" alignBlock="center">
              <Toggle id="criteria-approval" isChecked={draft.criteriaNeedsApproval} isDisabled={!admin} onChange={() => toggle('criteriaNeedsApproval')} />
              <Label labelFor="criteria-approval">Changing acceptance criteria in the description needs a human</Label>
            </Inline>
            <Stack space="space.050">
              <Label labelFor="protected-labels">Protected labels (comma-separated, e.g. prod, security; leave empty to turn off)</Label>
              <TextInput
                id="protected-labels"
                initial={labelsInput}
                isDisabled={!admin}
                onText={(t) => { markDirty(); setLabelsInput(t); }}
              />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="rate-limit">Max changes per agent per hour (0 = unlimited; includes queued approval requests)</Label>
              <TextInput
                key={`rate-${presetRound}`}
                id="rate-limit"
                initial={limitInput}
                isDisabled={!admin}
                onText={(t) => { markDirty(); setLimitInput(t); }}
              />
            </Stack>
          </Stack>
        </Box>

        {agentOptions.length > 0 && (
          <Box xcss={sectionCardStyle}>
            <Stack space="space.150">
              <Heading as="h4">Per-Agent Rule Overrides</Heading>
              <Inline space="space.100" alignBlock="end">
                <Stack space="space.050">
                  <Label labelFor="override-agent">Agent</Label>
                  <Select
                    inputId="override-agent"
                    options={agentOptions}
                    value={selectedAgent}
                    isDisabled={!admin}
                    onChange={(opt) => setSelectedAgent(opt)}
                  />
                </Stack>
                {selectedAgent && (
                  <Stack space="space.050">
                    <Label labelFor="override-limit">Agent hourly limit (optional)</Label>
                    <TextInput
                      key={selectedAgent.value}
                      id="override-limit"
                      placeholder="Inherit site default"
                      initial={ovLimit}
                      isDisabled={!admin}
                      onText={(t) => {
                        const raw = t.trim();
                        updateSelectedOverride({ maxChangesPerHour: raw === '' ? '' : (Number(raw) || 0) });
                      }}
                    />
                  </Stack>
                )}
              </Inline>
              {selectedAgent && (
                <Inline space="space.200" alignBlock="center" shouldWrap>
                  <Checkbox
                    label="Done needs human"
                    isChecked={ovDoneApproval}
                    isDisabled={!admin}
                    onChange={() => updateSelectedOverride({ doneNeedsApproval: !ovDoneApproval })}
                  />
                  <Checkbox
                    label="Rename needs human"
                    isChecked={ovSummaryApproval}
                    isDisabled={!admin}
                    onChange={() => updateSelectedOverride({ summaryNeedsApproval: !ovSummaryApproval })}
                  />
                  <Checkbox
                    label="Criteria edit needs human"
                    isChecked={ovCriteriaApproval}
                    isDisabled={!admin}
                    onChange={() => updateSelectedOverride({ criteriaNeedsApproval: !ovCriteriaApproval })}
                  />
                </Inline>
              )}
              {overrideEntries.length > 0 && (
                <Stack space="space.050">
                  {overrideEntries.map(([id, ov]) => {
                    const name = (agents || []).find((a) => a.id === id)?.name || id;
                    const summary = [
                      ov.doneNeedsApproval != null ? `done=${ov.doneNeedsApproval ? 'human' : 'auto'}` : null,
                      ov.summaryNeedsApproval != null ? `rename=${ov.summaryNeedsApproval ? 'human' : 'auto'}` : null,
                      ov.criteriaNeedsApproval != null ? `criteria=${ov.criteriaNeedsApproval ? 'human' : 'auto'}` : null,
                      ov.maxChangesPerHour != null ? `limit=${ov.maxChangesPerHour}/hr` : null,
                    ].filter(Boolean).join(', ');
                    return (
                      <Inline key={id} space="space.100" alignBlock="center">
                        <Text><Strong>{name}</Strong>{`: ${summary}`}</Text>
                        {admin && <Button appearance="subtle" onClick={() => removeOverride(id)}>Reset to default</Button>}
                      </Inline>
                    );
                  })}
                </Stack>
              )}
            </Stack>
          </Box>
        )}

        <Box xcss={sectionCardStyle}>
          <Stack space="space.150">
            <Heading as="h4">Data Retention &amp; Archive</Heading>
            <Stack space="space.050">
              <Label labelFor="retention">Keep ledger entries for</Label>
              <Select
                inputId="retention"
                options={RETENTION}
                isDisabled={!admin}
                value={RETENTION.find((o) => o.value === draft.retentionMonths)}
                onChange={(o) => { markDirty(); setDraft({ ...draft, retentionMonths: o.value }); }}
              />
              <Text>Older entries are deleted every day. If you need them longer, export them first. When an Atlassian account is closed, it is removed from the ledger within a week; the record of what the agent did stays.</Text>
            </Stack>
            {admin && <ExportCsv />}
          </Stack>
        </Box>

        {dirty && admin && (
          <SectionMessage appearance="warning">
            <Text>You have unsaved rule changes. Click Save rules to apply them.</Text>
          </SectionMessage>
        )}
        {admin ? (
          <Inline alignInline="start">
            <Button appearance="primary" isDisabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save rules'}</Button>
          </Inline>
        ) : <Text>Only Jira admins can change the rules.</Text>}
        {saved && <SectionMessage appearance="success"><Text>Rules saved. They apply to the next agent action.</Text></SectionMessage>}
        {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      </Stack>
    </Box>
  );
};

const ACTION_LABELS = {
  'get-issue': 'read issues',
  'search-issues': 'search JQL',
  'create-issue': 'create issues',
  'add-comment': 'comment',
  'update-summary': 'rename',
  'update-description': 'edit description',
  'update-labels': 'edit labels',
  'assign-issue': 'assign',
  transition: 'change status',
};

const scopeOf = (a) => [
  a.projects?.length ? `projects: ${a.projects.join(', ')}` : 'all projects',
  a.actions?.length ? `may: ${a.actions.map((x) => ACTION_LABELS[x] || x).join(', ')}` : 'all actions',
].join(' / ');

// Atlassian's MCP server refuses a first request that names its method but not its protocol version, which is what
// mcp-remote sends by default, so the version goes along as a header.
const clientConfig = (mcpUrl) => JSON.stringify({
  mcpServers: {
    'agent-ledger': { command: 'npx', args: ['-y', 'mcp-remote', mcpUrl, '--header', 'MCP-Protocol-Version:2025-11-25'] },
  },
}, null, 2);

const ConnectHelp = ({ mcpUrl }) => (
  <SectionMessage appearance="information" title="Connect an agent">
    <Text>1. Register the agent below and copy its key. 2. A site admin turns on this app's tools under Atlassian Administration, Connected apps, Agent Ledger, Tools. 3. Add this MCP server to the agent's client (VS Code calls the outer key "servers") and sign in with Atlassian:</Text>
    <CodeBlock language="json" text={clientConfig(mcpUrl)} />
    <Text>4. Tell the agent to pass agentKey and a one-line reason on every Agent Ledger tool call, for example in its project instructions.</Text>
  </SectionMessage>
);

const AgentsPanel = ({ admin, agents, mcpUrl, reload }) => {
  const [name, setName] = useState('');
  const [projects, setProjects] = useState('');
  const [actions, setActions] = useState([]);
  const [issued, setIssued] = useState(null);
  const [formRound, setFormRound] = useState(0);
  const [error, setError] = useState(null);
  const activeCount = agents.filter((a) => !a.revoked).length;
  const revokedCount = agents.length - activeCount;
  const [showConnect, setShowConnect] = useState(activeCount === 0);
  const [showRevoked, setShowRevoked] = useState(false);
  const [editing, setEditing] = useState(null);
  const [editRound, setEditRound] = useState(0);
  const run = async (fn) => {
    setError(null);
    try { await fn(); reload(); } catch (e) { setError(errorText(e)); }
  };
  const register = () => run(async () => {
    setIssued(await invoke('registerAgent', { name, projects, actions }));
    setName(''); setProjects(''); setActions([]); setFormRound((n) => n + 1);
  });
  const rotate = (id) => run(async () => setIssued(await invoke('rotateKey', { id })));
  const revoke = (id) => run(async () => {
    await invoke('revokeAgent', { id });
    if (editing?.id === id) setEditing(null);
  });
  const startEdit = (a) => {
    setError(null);
    setEditing({ id: a.id, name: a.name, projects: (a.projects || []).join(', '), actions: [...(a.actions || [])] });
    setEditRound((n) => n + 1);
  };
  const toggleEditAction = (a) => setEditing((cur) => {
    if (!cur) return cur;
    const next = cur.actions.includes(a) ? cur.actions.filter((x) => x !== a) : [...cur.actions, a];
    return { ...cur, actions: next };
  });
  const saveScope = () => run(async () => {
    if (!editing) return;
    await invoke('updateAgentScope', { id: editing.id, projects: editing.projects, actions: editing.actions });
    setEditing(null);
  });
  const toggleAction = (a) => setActions(actions.includes(a) ? actions.filter((x) => x !== a) : [...actions, a]);
  const shownAgents = showRevoked ? agents : agents.filter((a) => !a.revoked);
  return (
    <Stack space="space.200">
      <Inline space="space.150" alignBlock="center" shouldWrap>
        <Button appearance="subtle" onClick={() => setShowConnect((v) => !v)}>
          {showConnect ? 'Hide MCP setup' : 'Connect an agent (MCP setup)'}
        </Button>
        {revokedCount > 0 && (
          <Inline space="space.050" alignBlock="center">
            <Toggle id="show-revoked" isChecked={showRevoked} onChange={() => setShowRevoked((v) => !v)} />
            <Label labelFor="show-revoked">{`Show revoked (${revokedCount})`}</Label>
          </Inline>
        )}
      </Inline>
      {showConnect && <ConnectHelp mcpUrl={mcpUrl} />}
      {admin ? (
        <Box xcss={sectionCardStyle}>
          <Stack space="space.100">
            <Label labelFor="agent-name">New agent</Label>
            <Inline space="space.100">
              <TextInput key={`name-${formRound}`} id="agent-name" placeholder="e.g. Coding agent (backend team)" onText={setName} />
              <TextInput key={`projects-${formRound}`} id="agent-projects" placeholder="Projects, e.g. KAN, OPS (empty = all)" onText={setProjects} />
            </Inline>
            <Inline space="space.200" shouldWrap>
              {Object.entries(ACTION_LABELS).map(([a, label]) => (
                <Checkbox key={a} label={label} isChecked={actions.includes(a)} onChange={() => toggleAction(a)} />
              ))}
            </Inline>
            <Text>Leave every action unticked to allow them all. The key is bound to the first Jira user who uses it.</Text>
            <Inline alignInline="start">
              <Button appearance="primary" onClick={register} isDisabled={!name.trim()}>Register agent</Button>
            </Inline>
          </Stack>
        </Box>
      ) : <Text>Only Jira admins can register or revoke agents.</Text>}
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {issued && (
        <SectionMessage appearance="warning" title={`Key for ${issued.agent.name}: copy it now, it is shown only once`}>
          <CodeBlock language="text" text={issued.key} />
          <Text>Give this key to the agent. It passes it as agentKey on every Agent Ledger tool call.</Text>
        </SectionMessage>
      )}
      {admin && editing && (
        <Box xcss={sectionCardStyle}>
          <Stack space="space.100">
            <Heading as="h4">{`Edit scope: ${editing.name}`}</Heading>
            <Label labelFor="edit-agent-projects">Projects (comma-separated, empty = all)</Label>
            <TextInput
              key={`edit-proj-${editRound}`}
              id="edit-agent-projects"
              placeholder="e.g. PLAT, OPS (empty = all)"
              initial={editing.projects}
              onText={(v) => setEditing((cur) => (cur ? { ...cur, projects: v } : cur))}
            />
            <Inline space="space.200" shouldWrap>
              {Object.entries(ACTION_LABELS).map(([a, label]) => (
                <Checkbox key={a} label={label} isChecked={editing.actions.includes(a)} onChange={() => toggleEditAction(a)} />
              ))}
            </Inline>
            <Text>Updating scope keeps the agent's existing key and user binding intact.</Text>
            <Inline space="space.100">
              <Button appearance="primary" onClick={saveScope}>Save scope</Button>
              <Button appearance="subtle" onClick={() => setEditing(null)}>Cancel</Button>
            </Inline>
          </Stack>
        </Box>
      )}
      <DynamicTable
        emptyView={revokedCount > 0 && !showRevoked ? 'No active agents. Toggle "Show revoked" to view revoked agents.' : 'No agents registered yet.'}
        head={headOf(['Agent', 'Scope', 'Bound to', 'Last used', 'Key ends with', 'Status', 'Actions'])}
        rows={shownAgents.map((a) => ({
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
                <Button appearance="subtle" onClick={() => startEdit(a)}>Edit scope</Button>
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
  const [reloading, setReloading] = useState(false);
  const reload = () => invoke('overview').then(setData).catch((e) => setData({ error: errorText(e) }));
  const refresh = async () => {
    setReloading(true);
    try { await reload(); } finally { setReloading(false); }
  };
  useEffect(() => { reload(); }, []);
  if (!data) return <Spinner />;
  if (data.error) return <SectionMessage appearance="error"><Text>{data.error}</Text></SectionMessage>;
  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center" space="space.200">
        <Text>What AI agents did in Jira through Agent Ledger: which verified agent, for which user, why, and what changed. Refused attempts are kept too.</Text>
        <Button appearance="subtle" isDisabled={reloading} onClick={refresh}>
          {reloading ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Inline>
      <Tabs id="agent-ledger-tabs">
        <TabList>
          <Tab>Ledger</Tab>
          <Tab>{`Approvals (${data.pending.length})`}</Tab>
          <Tab>Rules</Tab>
          <Tab>Agents</Tab>
        </TabList>
        <TabPanel><Box xcss={panelStyle}><LedgerPanel admin={data.admin} first={data.entries} firstCursor={data.nextCursor} agents={data.agents} reload={reload} /></Box></TabPanel>
        <TabPanel><Box xcss={panelStyle}><ApprovalsPanel admin={data.admin} approverRole={data.policy?.approverRole} pending={data.pending} reload={reload} /></Box></TabPanel>
        <TabPanel><Box xcss={panelStyle}><RulesPanel admin={data.admin} policy={data.policy} agents={data.agents} reload={reload} /></Box></TabPanel>
        <TabPanel><Box xcss={panelStyle}><AgentsPanel admin={data.admin} agents={data.agents} mcpUrl={data.mcpUrl} reload={reload} /></Box></TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
