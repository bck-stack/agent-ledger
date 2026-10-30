import Resolver from '@forge/resolver';
import { getAppContext } from '@forge/api';
import { registerAgent, revokeAgent, rotateKey, listAgents, projectKeys } from './lib/agents';
import { listLedger, listForIssue, record } from './lib/ledger';
import { getPolicy, setPolicy } from './lib/policy';
import { listPending, takeRequest } from './lib/approvals';
import { isJiraAdmin, checkProjects } from './lib/jira';
import { toCsv } from './lib/retention';
import { ACTIONS } from './tools';

// Backend for the Agent Ledger page and the issue panel. Reading is open to anyone who can open them; managing agents,
// rules and approvals is for Jira admins only.
const resolver = new Resolver();

const requireAdmin = async () => {
  if (!(await isJiraAdmin())) throw new Error('Only Jira admins can do this.');
};

// Atlassian's MCP endpoint for this app. Built from the running app's id, so a copy of the app shows its own address.
const mcpUrl = () => `https://mcp.atlassian.com/forge/${getAppContext().appAri.appId}`;

resolver.define('overview', async () => {
  const [admin, agents, ledger, pending, policy] = await Promise.all([isJiraAdmin(), listAgents(), listLedger({ limit: 50 }), listPending(), getPolicy()]);
  return { admin, agents, pending, policy, mcpUrl: mcpUrl(), ...ledger };
});

resolver.define('registerAgent', async ({ payload, context }) => {
  await requireAdmin();
  return registerAgent({ name: payload.name, createdBy: context.accountId, projects: payload.projects, actions: payload.actions });
});

resolver.define('rotateKey', async ({ payload }) => {
  await requireAdmin();
  return rotateKey(payload.id);
});

resolver.define('revokeAgent', async ({ payload }) => {
  await requireAdmin();
  await revokeAgent(payload.id);
  return { ok: true };
});

resolver.define('savePolicy', async ({ payload }) => {
  await requireAdmin();
  return setPolicy(payload);
});

// A human decides a waiting request. Approved changes are made as the approver, so Jira checks the approver's
// permissions, and the ledger shows who let it through.
resolver.define('decide', async ({ payload, context }) => {
  await requireAdmin();
  const request = await takeRequest(payload.id);
  const decided = { ...request.entry, requestId: request.id, decidedBy: context.accountId, evidence: request.evidence };
  if (!payload.approve) {
    await record({ ...decided, outcome: 'denied', detail: request.rule });
    return { ok: true };
  }
  try {
    const action = ACTIONS[request.tool];
    const { change } = await action.apply(request.args, await action.plan(request.args, { cloudId: context.cloudId }));
    await record({ ...decided, outcome: 'done', detail: 'Approved', change });
  } catch (e) {
    await record({ ...decided, outcome: 'error', detail: String(e.message).slice(0, 300) });
  }
  return { ok: true };
});

// Older ledger entries, 50 at a time, for the "Show older entries" button.
resolver.define('ledgerPage', async ({ payload }) => listLedger({ limit: 50, cursor: payload?.cursor }));

// The ledger as CSV, 500 entries per call, for admins who keep records longer than the retention period.
resolver.define('exportCsv', async ({ payload }) => {
  await requireAdmin();
  const entries = [];
  let cursor = payload?.cursor;
  do {
    const page = await listLedger({ limit: 100, cursor });
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor && entries.length < 500);
  return { csv: toCsv(entries), count: entries.length, nextCursor: cursor };
});

resolver.define('issueActivity', async ({ context }) => {
  const key = context.extension?.issue?.key;
  return { issueKey: key, ...(key ? await listForIssue(key) : { entries: [], more: false }) };
});

export const handler = resolver.getDefinitions();
