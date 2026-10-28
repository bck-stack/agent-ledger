import Resolver from '@forge/resolver';
import { registerAgent, revokeAgent, listAgents } from './lib/agents';
import { listLedger } from './lib/ledger';
import { isJiraAdmin } from './lib/jira';

// Backend for the Agent Ledger page. Reading the ledger is open to anyone who can open the page; registering and
// revoking agents is for Jira admins only.
const resolver = new Resolver();

const requireAdmin = async () => {
  if (!(await isJiraAdmin())) throw new Error('Only Jira admins can manage agents.');
};

resolver.define('overview', async () => {
  const [admin, agents, ledger] = await Promise.all([isJiraAdmin(), listAgents(), listLedger({ limit: 50 })]);
  return { admin, agents, ...ledger };
});

resolver.define('registerAgent', async ({ payload, context }) => {
  await requireAdmin();
  return registerAgent({ name: payload.name, createdBy: context.accountId });
});

resolver.define('revokeAgent', async ({ payload }) => {
  await requireAdmin();
  await revokeAgent(payload.id);
  return { ok: true };
});

export const handler = resolver.getDefinitions();
