# Agent Ledger

Coding agents now work in Jira: they read the ticket, move it to In Progress, comment, and say when it's done. In Jira's history that looks exactly like a person did it, and "done" is only as good as the agent's word.

Agent Ledger sits between the agent and Jira. Every agent gets its own key, every call goes through the app's MCP tools and is written to a ledger (which agent, for which user, why, what changed, or why it was refused), and an agent can't move an issue to done while the evidence says otherwise.

## What it does

- **Agent keys.** A Jira admin registers an agent and gets a key once. Only its sha256 is stored. The key binds to the first Jira user who uses it, can be limited to projects and actions, and can be replaced or revoked in one click.
- **MCP tools.** Read an issue, comment, rename, change status. Each call needs the agent key and a one-line reason. Calls without a valid key, reason or issue key are refused and still recorded.
- **Ledger.** One page in Jira with every agent action, plus an "Agent activity" panel on each issue.
- **Rules.** Done needs a human, done needs evidence, issues with a protected label (`prod` by default) are off limits, renames can need a human.
- **Approvals.** Requests a rule held back wait in a queue. An approved change is applied as the approver, so Jira checks the approver's permissions and the ledger shows who let it through.
- **Acceptance check.** Before an agent may call an issue done, the app reads the evidence: ticked acceptance criteria in the description, and linked pull requests and deployments from Teamwork Graph. An open pull request, an unticked criterion or a failed latest deployment blocks done. If the graph can't be read, a human decides.
- **Ledger Reviewer.** The app's own Rovo agent. Ask it "Is PLAT-123 really done?" and it answers from the same evidence and the agent activity, and can post its review as a comment.

## Try it (judges)

1. Install the app with the install link from the Devpost page and open **Apps → Agent Ledger** in Jira.
2. **Turn on the tools.** A site admin goes to Atlassian Administration → Connected apps → Agent Ledger → Tools and enables them. Without this step agents can't see the MCP tools.
3. **Register an agent.** Agents tab → name it, optionally pick projects (for example `PLAT`) and actions → Register agent. Copy the key; it is shown once.
4. **Connect the agent.** Add the MCP server to your coding agent (Copilot, Cursor, Gemini CLI, any MCP client) and sign in with Atlassian when it asks. The Agents tab shows the exact address for your installation under "Connect an agent":

   ```json
   {
     "mcpServers": {
       "agent-ledger": {
         "command": "npx",
         "args": ["-y", "mcp-remote", "https://mcp.atlassian.com/forge/<app id from the Agents tab>"]
       }
     }
   }
   ```

5. **Tell the agent how to work.** Put something like this in the repo's agent instructions (`AGENTS.md` or similar):

   ```
   Jira work goes through Agent Ledger. Pass the key from .agent-ledger-key as agentKey on every
   Agent Ledger tool call, with a one-line reason. Start commit messages and the pull request title
   with the issue key. When the pull request is open, ask to move the issue to Done; if Agent Ledger
   refuses, report the reason and stop.
   ```

6. **Watch it.** Give the agent an issue with a few acceptance criteria (a checklist in the description) and a linked GitHub repo. When it asks for Done while the pull request is open, the request is refused and the ledger says why. Tick the criteria, merge the pull request, let the agent ask again, and approve it in the Approvals tab.

For the pull request part the site needs a source code integration such as GitHub for Atlassian, so pull requests show up on the issue.

## Design decisions

- **Agent work goes through our own MCP tools, not Jira events.** A change made by hand, with an API token or by an agent looks the same in Jira. A call through the tools is the only place where we know which agent made it.
- **A key bound to a user instead of a signature.** A language model can't compute a signature and most MCP clients don't sign requests, so it would only exist on paper. Instead the key is stored as a hash, binds to the first Jira user, is scoped to projects and actions, and is easy to replace.
- **The acceptance check is evidence, not a model.** Ticked criteria, merged pull requests and successful deployments. Nothing to talk around and nothing made up: if the agent's "done" contradicts the evidence, it is refused.
- **Rovo writes the reasoning, data stays in Atlassian.** No outside model, no egress; the app is eligible for Runs on Atlassian. The reviewer uses the site's own Rovo.
- **Approved changes run as the approver.** Jira checks the approver's permissions, and `decidedBy` is in the ledger.
- **Status words follow Jira's status categories.** "Done" and "In Progress" work on any site language and on workflows with a review step.
- **Refused attempts are recorded too.** A wrong key, a project outside the agent's scope, a rule: knowing what didn't happen is half of an audit.

## Data and permissions

The app stores, in Forge storage on the customer's site: registered agents (name, scope, key hash, bound Jira account ID, last use), ledger entries (agent, Jira account ID, issue key, reason, change, outcome, evidence summary), waiting requests and the site's rules. Scopes: read and write Jira work, read Jira users, app storage, and Teamwork Graph reads for issues, external pull requests and deployments. Nothing leaves Atlassian.

Retention: the customer is the controller of this data and picks the period under Rules (6 months, 1 year by default, 2 years or 7 years). A daily scheduled job deletes ledger entries older than that, with their issue panel copies. Admins can export the ledger as CSV under Rules to keep records longer in their own archive. A weekly scheduled job reports the stored Atlassian account IDs through the personal data reporting API, reading a small index of account IDs rather than the whole ledger, so its storage reads stay flat as the ledger grows; when Atlassian says an account is closed, its ID is replaced with `closed-account` in ledger entries, agents and waiting requests, so the record of what an agent did stays without the person.

## Development

```
npm install
npm test          # rules, evidence, agent keys, ledger paging (no site needed)
forge deploy
forge install
```
