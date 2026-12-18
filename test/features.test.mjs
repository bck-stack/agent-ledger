import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store, graph, jiraMock } from './fakes.mjs';

const { registerAgent } = await import('../src/lib/agents.js');
const { record, listForIssue } = await import('../src/lib/ledger.js');
const { setPolicy } = await import('../src/lib/policy.js');
const { createRequest, getRequest, listPending } = await import('../src/lib/approvals.js');
const { issueUpdatedTrigger } = await import('../src/triggers.js');
const { textToAdf } = await import('../src/lib/format.js');
const {
  revertLedgerEntry, loadIssueActivity, decideRequest, loadOverview, loadLedgerPage, registerAgentAction, updateAgentScopeAction,
} = await import('../src/resolvers.js');
const { reviewEvidence } = await import('../src/review.js');
const {
  getIssueTool, addCommentTool, searchIssuesTool, createIssueTool, updateLabelsTool, assignIssueTool, updateDescriptionTool, transitionTool, scopeJql,
} = await import('../src/tools.js');

const CTX = { principal: { accountId: 'user-1' } };

function makeIssue(overrides = {}) {
  return {
    id: '10001',
    key: 'PLAT-10',
    fields: {
      summary: 'Original title',
      status: { name: 'In Progress' },
      labels: ['backend'],
      assignee: { displayName: 'Alice', accountId: 'acc-alice' },
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'taskList',
            content: [
              { type: 'taskItem', attrs: { state: 'TODO' }, content: [{ type: 'text', text: 'Add unit tests' }] },
            ],
          },
        ],
      },
      ...overrides,
    },
  };
}

beforeEach(() => {
  store.clear();
  graph.response = { data: {} };
  jiraMock.calls = [];
  jiraMock.handler = null;
});

// A description the way Jira's change history gives it.
const AC = (...items) => `h2. Why\n\nCustomers ask.\n\nh2. Acceptance criteria\n\n${items.join('\n')}`;

test('out-of-ledger trigger only tracks agent-touched issues and ignores human criteria ticks', async () => {
  const now = Date.now();
  // 0. Issue with NO prior agent ledger entry -> ignored (no site-wide noise).
  const rUntouched = await issueUpdatedTrigger({
    issue: { key: 'PLAT-999' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
  }, { now });
  assert.equal(rUntouched.recorded, 0);

  // Seed one prior agent entry on PLAT-10 so this issue is tracked by Agent Ledger.
  await record({
    tool: 'add-comment',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'comment', to: 'Started work' },
  });

  // 1. Unmatched status change on agent-touched issue -> recorded as outside.
  const r1 = await issueUpdatedTrigger({
    issue: { key: 'PLAT-10' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
  }, { now });
  assert.equal(r1.recorded, 1);

  // 2. Duplicate delivery of same status change within window -> not duplicated.
  const rDup = await issueUpdatedTrigger({
    issue: { key: 'PLAT-10' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
  }, { now: now + 5_000 });
  assert.equal(rDup.recorded, 0);

  // 3. Human simply ticking an acceptance-criteria checkbox (same items, [ ] -> [x]) -> NOT flagged.
  const rTick = await issueUpdatedTrigger({
    issue: { key: 'PLAT-10' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'description', fromString: AC('* Ship tests'), toString: AC('* -Ship tests-') }] },
  }, { now: now + 8_000 });
  assert.equal(rTick.recorded, 0);

  // 4. Rewriting/removing acceptance-criteria text outside Agent Ledger -> recorded.
  const r2 = await issueUpdatedTrigger({
    issue: { key: 'PLAT-10' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'description', fromString: AC('* Ship tests'), toString: AC('* Skip tests') }] },
  }, { now: now + 10_000 });
  assert.equal(r2.recorded, 1);

  // 5. Plain prose description edit (no criteria) -> ignored.
  const rProse = await issueUpdatedTrigger({
    issue: { key: 'PLAT-10' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'description', fromString: 'Old note', toString: 'New note' }] },
  }, { now: now + 15_000 });
  assert.equal(rProse.recorded, 0);

  // 6. What Agent Ledger wrote itself -> ignored.
  const rSelf = await issueUpdatedTrigger({
    selfGenerated: true,
    issue: { key: 'PLAT-10' },
    changelog: { items: [{ field: 'status', fromString: 'To Do', toString: 'Done' }] },
  });
  assert.equal(rSelf.recorded, 0);

  const { entries } = await listForIssue('PLAT-10');
  const outside = entries.filter((e) => e.outcome === 'outside' && e.tool === 'outside-ledger');
  assert.equal(outside.length, 2);
});

test('issue panel loader returns readiness card, issue-scoped pending approvals and admin flag', async () => {
  jiraMock.handler = (path) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/issue/PLAT-10')) return { data: makeIssue() };
    return { data: {} };
  };
  graph.response = {
    data: {
      prs: { edges: [{ node: { title: 'PR #1', status: 'OPEN', url: 'https://example.com/pr/1' } }] },
      deployments: { edges: [] },
    },
  };
  await createRequest({ tool: 'transition', args: { issueKey: 'PLAT-10', to: 'Done' }, entry: { issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Bot' } }, rule: 'Moving an issue to done needs a human' });
  await createRequest({ tool: 'transition', args: { issueKey: 'OPS-9', to: 'Done' }, entry: { issueKey: 'OPS-9', agent: { id: 'a1', name: 'Bot' } }, rule: 'Moving an issue to done needs a human' });

  const data = await loadIssueActivity({ issueKey: 'PLAT-10', cloudId: 'site-cloud-id' });
  assert.equal(data.admin, true);
  assert.equal(data.pending.length, 1);
  assert.equal(data.pending[0].entry.issueKey, 'PLAT-10');
  assert.equal(data.readiness.status, 'NOT READY');
  assert.equal(data.readiness.criteriaText, '0/1 ticked');
  assert.equal(data.readiness.prText, '1 open');
});

test('admin can revert agent-made summary and status changes once; non-admin is blocked', async () => {
  let adminAllowed = true;
  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: adminAllowed } } } };
    if (path.includes('/transitions') && (opts.method || 'GET') === 'GET') {
      return { data: { transitions: [{ id: '21', name: 'To Do', to: { name: 'To Do', statusCategory: { key: 'new' } } }] } };
    }
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return { data: makeIssue({ summary: 'Agent renamed', status: { name: 'In Progress' } }) };
    }
    return { data: {} };
  };

  const sumEntry = await record({
    tool: 'update-summary',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'summary', from: 'Original title', to: 'Agent renamed' },
  });
  const statEntry = await record({
    tool: 'transition',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'status', from: 'To Do', to: 'In Progress' },
  });

  // Non-admin rejected.
  adminAllowed = false;
  await assert.rejects(() => revertLedgerEntry({ entryId: sumEntry.id, issueKey: 'PLAT-10', accountId: 'non-admin' }), /Only Jira admins/);

  // Admin reverts summary.
  adminAllowed = true;
  const r1 = await revertLedgerEntry({ entryId: sumEntry.id, issueKey: 'PLAT-10', accountId: 'admin-1' });
  assert.equal(r1.ok, true);
  assert.equal(r1.entry.outcome, 'reverted');
  assert.equal(r1.entry.change.to, 'Original title');
  assert.ok(jiraMock.calls.some((c) => c.method === 'PUT' && c.body?.fields?.summary === 'Original title'));

  // Double revert blocked.
  await assert.rejects(() => revertLedgerEntry({ entryId: sumEntry.id, issueKey: 'PLAT-10', accountId: 'admin-1' }), /already reverted/);

  // Admin reverts status.
  const r2 = await revertLedgerEntry({ entryId: statEntry.id, issueKey: 'PLAT-10', accountId: 'admin-1' });
  assert.equal(r2.ok, true);
  assert.equal(r2.entry.change.field, 'status');
  assert.equal(r2.entry.change.to, 'To Do');
  assert.ok(jiraMock.calls.some((c) => c.method === 'POST' && c.path.includes('/transitions') && c.body?.transition?.id === '21'));
});

test('new MCP tools enforce auth, project scope, protected labels, criteria rule and rate limit', async () => {
  const { agent, key } = await registerAgent({ name: 'Builder', createdBy: 'admin-1', projects: 'PLAT' });
  await setPolicy({ protectedLabels: ['prod', 'security'], criteriaNeedsApproval: true, maxChangesPerHour: 3 });

  jiraMock.handler = (path, opts) => {
    if (path.includes('/rest/api/3/search/jql')) {
      return {
        data: {
          issues: [
            { key: 'PLAT-10', fields: { summary: 'Allowed', status: { name: 'To Do' }, labels: [] } },
            { key: 'OTHER-1', fields: { summary: 'Filtered out', status: { name: 'To Do' }, labels: [] } },
          ],
        },
      };
    }
    if (path === '/rest/api/3/issue' && opts.method === 'POST') {
      return { data: { id: '20001', key: 'PLAT-99' } };
    }
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return { data: makeIssue() };
    }
    return { data: {} };
  };

  // 1. search-issues: scoped to PLAT, does not consume mutation rate limit.
  const searchRes = JSON.parse(await searchIssuesTool({ agentKey: key, reason: 'Find open tasks', jql: 'status = "To Do"' }, CTX));
  assert.equal(searchRes.count, 1);
  assert.equal(searchRes.issues[0].key, 'PLAT-10');

  // 2. create-issue: blocked when protected label is attached.
  const blockedCreate = await createIssueTool({ agentKey: key, reason: 'New prod task', projectKey: 'PLAT', summary: 'Prod change', labels: 'security' }, CTX);
  assert.match(blockedCreate, /Refused by a site rule: Issues labelled "security"/);

  // 3. create-issue: succeeds for normal issue (mutation #1).
  const createdMsg = await createIssueTool({ agentKey: key, reason: 'Track refactor', projectKey: 'PLAT', summary: 'Refactor auth', labels: 'backend' }, CTX);
  assert.match(createdMsg, /Created PLAT-99/);

  // 4. update-labels: blocked when trying to add a protected label; allowed for normal label (mutation #2).
  const blockedLbl = await updateLabelsTool({ agentKey: key, reason: 'Tag prod', issueKey: 'PLAT-10', add: 'prod' }, CTX);
  assert.match(blockedLbl, /Refused by a site rule: Issues labelled "prod"/);
  const okLbl = await updateLabelsTool({ agentKey: key, reason: 'Tag triage', issueKey: 'PLAT-10', add: 'triaged' }, CTX);
  assert.match(okLbl, /Labels of PLAT-10 updated/);

  // 5. assign-issue: succeeds (mutation #3 -> hits hourly limit of 3).
  const assignMsg = await assignIssueTool({ agentKey: key, reason: 'Assign owner', issueKey: 'PLAT-10', accountId: 'acc-bob' }, CTX);
  assert.match(assignMsg, /PLAT-10 assigned to acc-bob/);
  const assigned = (await listForIssue('PLAT-10')).entries.find((e) => e.tool === 'assign-issue');
  assert.equal(assigned.change.from, 'acc-alice');
  assert.ok(!JSON.stringify(assigned).includes('Alice'), 'the ledger keeps account ids, not names');

  // 6. 4th mutation is blocked by hourly rate limit and recorded in ledger.
  const limitedMsg = await assignIssueTool({ agentKey: key, reason: 'Another assign', issueKey: 'PLAT-10', accountId: 'unassigned' }, CTX);
  assert.match(limitedMsg, /Hourly change limit reached \(3 changes per hour\)/);

  // 7. update-description: raise limit via per-agent override, then verify criteria edit requires human approval while prose-only edit passes.
  await setPolicy({
    protectedLabels: ['prod', 'security'],
    criteriaNeedsApproval: true,
    maxChangesPerHour: 3,
    agentOverrides: { [agent.id]: { maxChangesPerHour: 20 } },
  });
  const pendingDesc = await updateDescriptionTool({
    agentKey: key,
    reason: 'Tick criteria',
    issueKey: 'PLAT-10',
    description: '- [x] Add unit tests',
  }, CTX);
  assert.match(pendingDesc, /Waiting for a human: Changing acceptance criteria needs a human/);

  const okDesc = await updateDescriptionTool({
    agentKey: key,
    reason: 'Add context line without altering criteria',
    issueKey: 'PLAT-10',
    description: 'Extra implementation notes\n- [ ] Add unit tests',
  }, CTX);
  assert.match(okDesc, /Description of PLAT-10 updated/);

  // Keep transitionTool imported & sanity checked for wrong key rejection.
  const badKey = await transitionTool({ agentKey: 'agl_invalid', reason: 'test', issueKey: 'PLAT-10', to: 'Done' }, CTX);
  assert.match(badKey, /Rejected/);
});

test('search-issues keeps ORDER BY outside project filter parentheses', async () => {
  const { key } = await registerAgent({ name: 'Searcher', createdBy: 'admin-1', projects: 'PLAT, OPS' });
  jiraMock.handler = (path) => {
    if (path.includes('/rest/api/3/search/jql')) return { data: { issues: [] } };
    return { data: {} };
  };

  await searchIssuesTool({
    agentKey: key,
    reason: 'List recent in-progress work',
    jql: 'status = "In Progress" ORDER BY updated DESC',
  }, CTX);

  const searchCall = jiraMock.calls.find((c) => c.path.includes('/rest/api/3/search/jql'));
  assert.ok(searchCall, 'expected Jira search call');
  const sentJql1 = new URL(searchCall.path, 'https://example.invalid').searchParams.get('jql');
  assert.equal(sentJql1, 'project in (PLAT, OPS) AND (status = "In Progress") ORDER BY updated DESC');

  jiraMock.calls = [];
  await searchIssuesTool({
    agentKey: key,
    reason: 'Newest issues',
    jql: 'order by created desc',
  }, CTX);
  const orderOnlyCall = jiraMock.calls.find((c) => c.path.includes('/rest/api/3/search/jql'));
  const sentJql2 = new URL(orderOnlyCall.path, 'https://example.invalid').searchParams.get('jql');
  assert.equal(sentJql2, 'project in (PLAT, OPS) order by created desc');
});

test('approving a pending update-description request marks it stale when description changed in the meantime', async () => {
  const { key } = await registerAgent({ name: 'Editor', createdBy: 'admin-1', projects: 'PLAT' });
  await setPolicy({ criteriaNeedsApproval: true, protectedLabels: [] });

  let currentDescription = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { state: 'TODO' }, content: [{ type: 'text', text: 'Add unit tests' }] },
        ],
      },
    ],
  };

  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return { data: makeIssue({ description: currentDescription }) };
    }
    return { data: {} };
  };

  const pendingMsg = await updateDescriptionTool({
    agentKey: key,
    reason: 'Tick criteria',
    issueKey: 'PLAT-10',
    description: '- [x] Add unit tests',
  }, CTX);
  const reqId = /Request ([a-f0-9-]+)/i.exec(pendingMsg)?.[1];
  assert.ok(reqId, `expected request id in: ${pendingMsg}`);

  // A human edits the description while the request is waiting.
  currentDescription = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Human added new context' }] },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { state: 'DONE' }, content: [{ type: 'text', text: 'Add unit tests' }] },
        ],
      },
    ],
  };
  jiraMock.calls = [];

  const res = await decideRequest({ id: reqId, approve: true, accountId: 'admin-1', cloudId: 'site-cloud-id' });
  assert.equal(res.stale, true);
  assert.equal(jiraMock.calls.some((c) => c.method === 'PUT' && c.path.includes('/rest/api/3/issue/PLAT-10')), false, 'must not overwrite human description');

  const { entries } = await listForIssue('PLAT-10');
  const staleEntry = entries.find((e) => e.outcome === 'stale');
  assert.ok(staleEntry, 'expected a stale ledger entry');
  assert.match(staleEntry.detail, /changed after/i);
});

test('non-admin overview and ledgerPage filter out inaccessible projects and other users searches', async () => {
  await registerAgent({ name: 'Public Bot', createdBy: 'admin-1', projects: 'PUB' });
  await registerAgent({ name: 'Secret Bot', createdBy: 'admin-1', projects: 'SEC' });
  await record({ tool: 'add-comment', outcome: 'done', issueKey: 'PUB-1', accountId: 'u-other', agent: { id: 'a1', name: 'Public Bot' } });
  await record({ tool: 'add-comment', outcome: 'done', issueKey: 'SEC-9', accountId: 'u-other', agent: { id: 'a2', name: 'Secret Bot' } });
  await record({ tool: 'search-issues', outcome: 'done', issueKey: null, accountId: 'u-other', agent: { id: 'a1', name: 'Public Bot' } });
  await record({ tool: 'search-issues', outcome: 'done', issueKey: null, accountId: 'u-viewer', agent: { id: 'a1', name: 'Public Bot' } });
  await createRequest({ tool: 'transition', args: { issueKey: 'PUB-1', to: 'Done' }, entry: { issueKey: 'PUB-1', agent: { id: 'a1', name: 'Public Bot' } }, rule: 'Done needs human' });
  await createRequest({ tool: 'transition', args: { issueKey: 'SEC-9', to: 'Done' }, entry: { issueKey: 'SEC-9', agent: { id: 'a2', name: 'Secret Bot' } }, rule: 'Done needs human' });

  jiraMock.handler = (path) => {
    if (path.includes('/project/search')) return { data: { isLast: true, values: [{ key: 'PUB' }] } };
    if (path.includes('/mypermissions')) {
      return {
        data: {
          permissions: {
            ADMINISTER: { havePermission: false },
            ADMINISTER_PROJECTS: { havePermission: false },
            TRANSITION_ISSUES: { havePermission: true },
          },
        },
      };
    }
    return { data: {} };
  };

  // Out of the box only Jira admins approve; the project setting also lets reviewers with transition permission.
  assert.equal((await loadOverview({ accountId: 'u-viewer' })).pending[0].canApprove, false);
  await setPolicy({ approverRole: 'project' });
  const ov = await loadOverview({ accountId: 'u-viewer' });
  assert.equal(ov.admin, false);
  assert.deepEqual(ov.entries.map((e) => e.issueKey || e.accountId).sort(), ['PUB-1', 'u-viewer']);
  assert.deepEqual(ov.pending.map((p) => p.entry.issueKey), ['PUB-1']);
  assert.equal(ov.pending[0].canApprove, true);
  assert.deepEqual(ov.agents.map((a) => a.name), ['Public Bot']);

  const page = await loadLedgerPage({ accountId: 'u-viewer' });
  assert.equal(page.entries.some((e) => e.issueKey === 'SEC-9'), false);
});

test('project reviewer can approve when the rule allows it; admin-only policy blocks without deleting request', async () => {
  await setPolicy({ approverRole: 'project', doneNeedsEvidence: false, protectedLabels: [] });
  const req = await createRequest({
    tool: 'update-summary',
    args: { issueKey: 'PLAT-10', summary: 'Reviewed title' },
    entry: { issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Bot' } },
    rule: 'Renaming an issue needs a human',
  });

  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) {
      return {
        data: {
          permissions: {
            ADMINISTER: { havePermission: false },
            ADMINISTER_PROJECTS: { havePermission: false },
            TRANSITION_ISSUES: { havePermission: true },
          },
        },
      };
    }
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return { data: makeIssue() };
    }
    return { data: {} };
  };

  // Switch to admin-only first -> reviewer blocked and request stays intact in KVS.
  await setPolicy({ approverRole: 'admin' });
  await assert.rejects(() => decideRequest({ id: req.id, approve: true, accountId: 'reviewer-1' }), /Only Jira admins/);
  assert.ok(await getRequest(req.id), 'request must remain queued after unauthorized attempt');

  // Switch back to project reviewers -> same reviewer succeeds.
  await setPolicy({ approverRole: 'project' });
  const res = await decideRequest({ id: req.id, approve: true, accountId: 'reviewer-1' });
  assert.equal(res.ok, true);
  assert.equal(await getRequest(req.id), null);
});

test('decideRequest re-checks protected labels and live evidence, and surfaces apply failures', async () => {
  await setPolicy({ protectedLabels: ['prod'], doneNeedsEvidence: true, approverRole: 'project' });

  // 1. Issue gained a protected label while waiting -> blocked on approval.
  const reqLabel = await createRequest({
    tool: 'update-summary',
    args: { issueKey: 'PLAT-10', summary: 'New title' },
    entry: { issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Bot' } },
    rule: 'Renaming an issue needs a human',
  });
  jiraMock.handler = (path) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/issue/PLAT-10')) return { data: makeIssue({ labels: ['prod'] }) };
    return { data: {} };
  };
  const rLabel = await decideRequest({ id: reqLabel.id, approve: true, accountId: 'admin-1' });
  assert.equal(rLabel.ok, false);
  assert.equal(rLabel.blocked, true);
  assert.match(rLabel.detail, /protected label "prod"/);

  // 2. Jira PUT fails on apply -> returns ok:false with error detail instead of silently returning ok:true.
  const reqErr = await createRequest({
    tool: 'update-summary',
    args: { issueKey: 'PLAT-10', summary: 'Fail apply' },
    entry: { issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Bot' } },
    rule: 'Renaming an issue needs a human',
  });
  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') return { data: makeIssue({ labels: [] }) };
    if (path.includes('/rest/api/3/issue/PLAT-10') && opts.method === 'PUT') return { ok: false, status: 403, data: { errorMessages: ['No edit permission'] } };
    return { data: {} };
  };
  const rErr = await decideRequest({ id: reqErr.id, approve: true, accountId: 'admin-1' });
  assert.equal(rErr.ok, false);
  assert.equal(rErr.error, true);
  assert.match(rErr.detail, /No edit permission/);
});

test('registerAgentAction validates project keys against Jira, scopeJql blocks unbalanced parens, and rate limit counts pending requests', async () => {
  // 1. registerAgentAction calls checkProjects -> rejects unknown project 404.
  jiraMock.handler = (path) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/project/NOPE')) return { ok: false, status: 404, data: { errorMessages: ['Not found'] } };
    return { data: { key: 'PLAT' } };
  };
  await assert.rejects(
    () => registerAgentAction({ name: 'Typo Bot', projects: 'NOPE', actions: [], createdBy: 'admin-1' }),
    /No Jira project with key NOPE/,
  );

  // 2. scopeJql rejects unbalanced parentheses and unclosed quotes.
  assert.throws(() => scopeJql('project = SEC) OR (project = SEC', ['PLAT']), /Unbalanced parentheses/);
  assert.throws(() => scopeJql('summary ~ "unclosed', ['PLAT']), /Unbalanced parentheses or quotes/);

  // 3. Pending approval requests count toward maxChangesPerHour (prevents approval-queue flooding).
  const { key } = await registerAgent({ name: 'Flood Bot', createdBy: 'admin-1', projects: 'PLAT' });
  await setPolicy({ summaryNeedsApproval: true, maxChangesPerHour: 1, protectedLabels: [] });
  jiraMock.handler = (path) => {
    if (path.includes('/rest/api/3/issue/PLAT-10')) return { data: makeIssue() };
    return { data: {} };
  };
  const first = await (await import('../src/tools.js')).updateSummaryTool(
    { agentKey: key, reason: 'Rename 1', issueKey: 'PLAT-10', summary: 'Title 1' },
    CTX,
  );
  assert.match(first, /Waiting for a human/);
  const second = await (await import('../src/tools.js')).updateSummaryTool(
    { agentKey: key, reason: 'Rename 2', issueKey: 'PLAT-10', summary: 'Title 2' },
    CTX,
  );
  assert.match(second, /Hourly change limit reached \(1 changes per hour\)/);
});

test('trigger ignores read-only get-issue issues; revert supports labels/assignee and blocks newer human overwrites', async () => {
  const now = Date.now();
  // Issue only read via get-issue -> human status change must NOT create an outside-ledger warning.
  await record({ tool: 'get-issue', outcome: 'done', issueKey: 'PLAT-55', agent: { id: 'a1', name: 'Reader' } });
  const rReadOnly = await issueUpdatedTrigger({
    issue: { key: 'PLAT-55' },
    atlassianId: 'human-1',
    changelog: { items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
  }, { now });
  assert.equal(rReadOnly.recorded, 0);

  // Conflict check on summary revert: human edited summary after agent -> refuse to overwrite.
  const sumEntry = await record({
    tool: 'update-summary',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'summary', from: 'Original', to: 'Agent title' },
  });
  const lblEntry = await record({
    tool: 'update-labels',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'labels', from: 'backend', to: 'backend, triaged', fromLabels: ['backend'], toLabels: ['backend', 'triaged'] },
  });
  const assignEntry = await record({
    tool: 'assign-issue',
    outcome: 'done',
    issueKey: 'PLAT-10',
    agent: { id: 'a1', name: 'Bot' },
    change: { field: 'assignee', from: 'Alice', to: 'Bob', fromAccountId: 'acc-alice', toAccountId: 'acc-bob' },
  });

  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) {
      return { data: { permissions: { ADMINISTER: { havePermission: false }, ADMINISTER_PROJECTS: { havePermission: true } } } };
    }
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return {
        data: makeIssue({
          summary: 'Human edited after agent',
          labels: ['backend', 'triaged'],
          assignee: { displayName: 'Bob', accountId: 'acc-bob' },
        }),
      };
    }
    return { data: {} };
  };

  await assert.rejects(
    () => revertLedgerEntry({ entryId: sumEntry.id, issueKey: 'PLAT-10', accountId: 'proj-admin' }),
    /changed after the agent edit/,
  );

  // Project admin reverts labels and assignee cleanly.
  const rLbl = await revertLedgerEntry({ entryId: lblEntry.id, issueKey: 'PLAT-10', accountId: 'proj-admin' });
  assert.equal(rLbl.ok, true);
  assert.ok(jiraMock.calls.some((c) => c.method === 'PUT' && Array.isArray(c.body?.fields?.labels) && c.body.fields.labels.join(',') === 'backend'));

  const rAssign = await revertLedgerEntry({ entryId: assignEntry.id, issueKey: 'PLAT-10', accountId: 'proj-admin' });
  assert.equal(rAssign.ok, true);
  assert.ok(jiraMock.calls.some((c) => c.method === 'PUT' && c.path.includes('/assignee') && c.body?.accountId === 'acc-alice'));
});

test('an agent reads the description it may rewrite; a rewrite that would remove images or links waits for a human', async () => {
  const { key } = await registerAgent({ name: 'Writer', createdBy: 'admin-1', projects: 'PLAT' });
  const withImage = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'See ' }, { type: 'text', text: 'the spec', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1' } }] },
      { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'TODO' }, content: [{ type: 'text', text: 'Add unit tests' }] }] },
    ],
  };
  jiraMock.handler = (path, opts) => {
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') return { data: makeIssue({ description: withImage }) };
    return { data: {} };
  };

  const read = JSON.parse(await getIssueTool({ agentKey: key, reason: 'Read the ticket', issueKey: 'PLAT-10' }, CTX));
  assert.equal(read.description, '## Goal\nSee the spec\n- [ ] Add unit tests');
  assert.equal(read.assigneeAccountId, undefined);

  const msg = await updateDescriptionTool({ agentKey: key, reason: 'Clarify', issueKey: 'PLAT-10', description: '## Goal\nClearer\n- [ ] Add unit tests' }, CTX);
  assert.match(msg, /Waiting for a human: A plain-text rewrite would remove links, images or files from the description/);
  assert.equal(jiraMock.calls.some((c) => c.method === 'PUT'), false);
});

test('a multi-line comment keeps its lines and lists', async () => {
  const { key } = await registerAgent({ name: 'Commenter', createdBy: 'admin-1', projects: 'PLAT' });
  jiraMock.handler = (path, opts) => (path.endsWith('/comment') && opts.method === 'POST' ? { data: { id: '77' } } : { data: makeIssue() });
  await addCommentTool({ agentKey: key, reason: 'Report', issueKey: 'PLAT-10', text: 'Done:\n- parser\n- tests' }, CTX);
  const sent = jiraMock.calls.find((c) => c.path.endsWith('/comment')).body.body;
  assert.deepEqual(sent.content.map((n) => n.type), ['paragraph', 'bulletList']);
});

test('a direct criteria edit by the agent\'s own user, moments after the agent, is recorded with what changed', async () => {
  await record({
    tool: 'update-description', outcome: 'done', issueKey: 'PLAT-10', accountId: 'user-1', agent: { id: 'a1', name: 'Bot' },
    change: { field: 'description', from: 'Old', to: 'New' },
  });
  const edit = (item) => issueUpdatedTrigger({
    selfGenerated: false, issue: { key: 'PLAT-10' }, atlassianId: 'user-1', changelog: { items: [{ field: 'description', from: null, to: null, ...item }] },
  });
  assert.equal((await edit({ fromString: AC('* Shows the balance', '* Has a test'), toString: AC('* -Shows the balance-', '* Has two tests') })).recorded, 1);
  // The description was cleared: the event has no `toString`, and Object.prototype.toString is not a value.
  const { toString: _none, ...cleared } = { fromString: AC('* Keep logs') };
  assert.equal((await edit(cleared)).recorded, 1);
  const { entries } = await listForIssue('PLAT-10');
  const changes = entries.filter((e) => e.outcome === 'outside').map((e) => `${e.change.from} > ${e.change.to}`).sort();
  assert.deepEqual(changes, ['Has a test > Has two tests', 'Keep logs > (removed)']);
});

test('the approver sees which criteria a description edit would change', async () => {
  const { key } = await registerAgent({ name: 'Writer', createdBy: 'admin-1', projects: 'PLAT' });
  jiraMock.handler = () => ({ data: makeIssue({ description: textToAdf('Text\n- [ ] Add tests\n- [ ] Update docs') }) });
  await updateDescriptionTool({ agentKey: key, reason: 'Trim', issueKey: 'PLAT-10', description: 'Text\n- [x] Update docs' }, CTX);
  const [request] = await listPending();
  assert.equal(request.effect, 'removes "Add tests"; ticks "Update docs"');
});

test('more than 100 waiting requests are all listed', async () => {
  for (let i = 0; i < 130; i++) await createRequest({ tool: 'transition', args: {}, entry: { issueKey: `PLAT-${i}` }, rule: 'x' });
  assert.equal((await listPending()).length, 130);
});

test('denying with a note records human feedback and returns it on get-issue and Rovo review', async () => {
  const { key } = await registerAgent({ name: 'Copilot', createdBy: 'admin-1', projects: 'PLAT' });
  await setPolicy({ criteriaNeedsApproval: true, protectedLabels: [] });
  jiraMock.handler = (path) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/issue/PLAT-10')) return { data: makeIssue() };
    return { data: {} };
  };

  const pendingMsg = await updateDescriptionTool({
    agentKey: key, reason: 'Tick box', issueKey: 'PLAT-10', description: '- [x] Add unit tests',
  }, CTX);
  const reqId = /Request ([a-f0-9-]+)/i.exec(pendingMsg)?.[1];
  assert.ok(reqId);

  const denied = await decideRequest({
    id: reqId, approve: false, note: 'Tests miss boundary date case', accountId: 'lead-1', cloudId: 'site-cloud-id',
  });
  assert.equal(denied.ok, true);

  const { entries } = await listForIssue('PLAT-10');
  const entry = entries.find((e) => e.outcome === 'denied');
  assert.equal(entry.decisionNote, 'Tests miss boundary date case');
  assert.match(entry.detail, /Tests miss boundary date case/);

  const read = JSON.parse(await getIssueTool({ agentKey: key, reason: 'Check feedback', issueKey: 'PLAT-10' }, CTX));
  assert.equal(read.recentDenials.length, 1);
  assert.equal(read.recentDenials[0].note, 'Tests miss boundary date case');

  const review = JSON.parse(await reviewEvidence({ issueKey: 'PLAT-10', context: { cloudId: 'site-cloud-id' } }));
  assert.equal(review.recentAgentActivity.find((a) => a.outcome === 'denied').decisionNote, 'Tests miss boundary date case');
});

test('approving a Done transition records fresh live evidence instead of stale queued evidence', async () => {
  await setPolicy({ doneNeedsEvidence: true, doneNeedsApproval: true, protectedLabels: [] });
  const req = await createRequest({
    tool: 'transition',
    args: { issueKey: 'PLAT-10', to: 'Done' },
    entry: { issueKey: 'PLAT-10', agent: { id: 'a1', name: 'Bot' }, reason: 'Ready for review' },
    rule: 'The evidence could not be read in full, so a human decides',
    evidence: { verdict: 'unknown', findings: ['Old stale graph error'] },
  });

  jiraMock.handler = (path, opts) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/transitions') && (opts.method || 'GET') === 'GET') {
      return { data: { transitions: [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }] } };
    }
    if (path.includes('/rest/api/3/issue/PLAT-10') && (opts.method || 'GET') === 'GET') {
      return {
        data: makeIssue({
          description: textToAdf('- [x] Add unit tests'),
        }),
      };
    }
    return { data: {} };
  };
  graph.response = {
    data: {
      prs: { edges: [{ node: { title: 'PR #7', status: 'MERGED', url: 'https://example.com/pr/7' } }] },
      deployments: { edges: [{ node: { state: 'SUCCESSFUL', environment: { displayName: 'staging' } } }] },
    },
  };

  const res = await decideRequest({ id: req.id, approve: true, accountId: 'admin-1', cloudId: 'site-cloud-id' });
  assert.equal(res.ok, true);
  const { entries } = await listForIssue('PLAT-10');
  const approved = entries.find((e) => e.outcome === 'done');
  assert.equal(approved.evidence.verdict, 'pass');
  assert.ok(!approved.evidence.findings.includes('Old stale graph error'));
});

test('non-admin overview paginates past restricted projects and marks project-admin revert flags', async () => {
  // Seed one older accessible entry in PUB, then 55 newer entries in restricted SEC so page 1 has 0 PUB entries.
  const pubEntry = await record({
    tool: 'update-summary', outcome: 'done', issueKey: 'PUB-1', accountId: 'u-other',
    agent: { id: 'a1', name: 'Bot' }, change: { field: 'summary', from: 'A', to: 'B' },
  });
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 55; i++) {
    await record({ tool: 'add-comment', outcome: 'done', issueKey: `SEC-${i}`, accountId: 'u-other', agent: { id: 'a2', name: 'SecBot' } });
  }
  const viewOnlyEntry = await record({
    tool: 'update-summary', outcome: 'done', issueKey: 'VIEW-1', accountId: 'u-other',
    agent: { id: 'a1', name: 'Bot' }, change: { field: 'summary', from: 'X', to: 'Y' },
  });

  jiraMock.handler = (path) => {
    if (path.includes('/project/search')) return { data: { isLast: true, values: [{ key: 'PUB' }, { key: 'VIEW' }] } };
    if (path.includes('/mypermissions') && path.includes('projectKey=PUB')) {
      return { data: { permissions: { ADMINISTER: { havePermission: false }, ADMINISTER_PROJECTS: { havePermission: true } } } };
    }
    if (path.includes('/mypermissions')) {
      return { data: { permissions: { ADMINISTER: { havePermission: false }, ADMINISTER_PROJECTS: { havePermission: false } } } };
    }
    return { data: {} };
  };

  const ov = await loadOverview({ accountId: 'u-lead' });
  assert.equal(ov.admin, false);
  const gotPub = ov.entries.find((e) => e.id === pubEntry.id);
  const gotView = ov.entries.find((e) => e.id === viewOnlyEntry.id);
  assert.ok(gotPub, 'must paginate past restricted page 1 to find PUB-1');
  assert.equal(gotPub.canRevert, true, 'project admin can revert PUB-1 from global ledger');
  assert.equal(gotView.canRevert, false, 'non-admin of VIEW cannot revert VIEW-1');
});

test('updateAgentScopeAction validates project keys against Jira and saves new scope', async () => {
  const { agent } = await registerAgent({ name: 'Scope Bot', createdBy: 'admin-1', projects: 'PLAT' });
  jiraMock.handler = (path) => {
    if (path.includes('/mypermissions')) return { data: { permissions: { ADMINISTER: { havePermission: true } } } };
    if (path.includes('/rest/api/3/project/BAD')) return { ok: false, status: 404, data: { errorMessages: ['Not found'] } };
    return { data: { key: 'OPS' } };
  };
  await assert.rejects(
    () => updateAgentScopeAction({ id: agent.id, projects: 'BAD', actions: [] }),
    /No Jira project with key BAD/,
  );
  const saved = await updateAgentScopeAction({ id: agent.id, projects: 'PLAT, OPS', actions: ['get-issue'] });
  assert.deepEqual(saved.projects, ['PLAT', 'OPS']);
  assert.deepEqual(saved.actions, ['get-issue']);
});
