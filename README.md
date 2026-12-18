# Agent Ledger

Coding agents now work in Jira: they read the ticket, move it to In Progress, comment, and say when it's done. In Jira's history that looks exactly like a person did it, and "done" is only as good as the agent's word.

Agent Ledger sits between the agent and Jira. Every agent gets its own key, every call goes through the app's MCP tools and is written to a ledger (which agent, for which user, why, what changed, or why it was refused), and an agent can't move an issue to done while the evidence says otherwise.

![The issue panel: not ready, and an agent asking to tick its own criteria](docs/screenshots/issue-panel.png)

In this run I told GitHub Copilot CLI to take a ticket to Done. It wrote the code, then tried to tick its own acceptance criteria. That waited for a human, and its Done was refused while the criteria were unticked and the pull request was open.

| Approvals, with the evidence next to the button | The ledger |
|---|---|
| ![Approvals](docs/screenshots/approvals.png) | ![Ledger](docs/screenshots/ledger.png) |

## What it does

- **Agent keys.** A Jira admin registers an agent (project keys are validated against Jira) and gets a key once. Only its sha256 is stored. The key binds fail-closed to the first Jira user who uses it, can be limited to projects and actions (editable anytime without rotating the key), and can be replaced or revoked in one click.
- **MCP tools (9 tools in `manifest.yml`).** Read an issue with its description, criteria and any recent human denial feedback (`ledger-get-issue`), search with project-scoped JQL (`ledger-search-issues`, rejecting unbalanced parentheses/quotes), create an issue (`ledger-create-issue`), comment (`ledger-add-comment`), rename (`ledger-update-summary`), edit description (`ledger-update-description`), edit labels (`ledger-update-labels`), assign (`ledger-assign-issue`), and change status (`ledger-transition`). Each call needs the agent key and a one-line reason. Calls without a valid key, reason or issue key are refused and still recorded.
- **Ledger, project-scoped visibility & conflict-checked Revert.** One page in Jira with KPI cards (approval rate, active agents, changes made, attempts refused, most-triggered rule category), search/result/agent/project filters, one-click Refresh, and one-click **Revert** for summary, status, labels and assignee changes (`revertEntry`, available to Jira site admins and project admins, checking Jira first so newer human edits are never overwritten). Non-admins only see entries and pending requests from projects they can browse in Jira (paging cleanly across restricted projects). The "Agent activity" issue panel shows live **Done readiness**, inline approvals, direct-Jira edit notices on agent-worked issues (`issueUpdatedTrigger`), and revert controls.
- **Rules.** Quick policy presets (**Strict**, **Balanced**, **Autonomous**) plus granular controls: done needs a human, done needs evidence, configurable approver role (Jira admins only by default, or also project admins and reviewers with transition permission), issues with any protected label (`protectedLabels`, default `prod`) are off limits, renames and acceptance-criteria edits can need a human, a description rewrite that would remove images, tables, links or other rich content always does, plus per-agent rule overrides (`agentOverrides`) and rolling hourly mutation rate limits (`maxChangesPerHour`, counting queued approval requests too).
- **Approvals.** Requests a rule held back wait in a queue (and inline on the issue panel). An approved change runs as the approver, re-checks protected labels and live Done evidence at approval time (recording the fresh evidence), marks changed descriptions `stale` instead of overwriting them, and surfaces any Jira apply error directly in the UI. Denying a request accepts an optional reason note that is saved to the ledger and surfaced to the agent on its next `ledger-get-issue` call (and to Ledger Reviewer in Rovo).
- **Acceptance check.** Before an agent may call an issue done, the app reads the evidence: ticked acceptance criteria in the description, and linked pull requests and deployments from Teamwork Graph. An open pull request, an unticked criterion or a failed latest deployment blocks done. When the graph lists a pull request or deployment without its details, its state comes from Jira's own Development data. If the graph cannot be read at all, the pull request state and the latest deployment to each environment come from that data too: an open pull request or a failed deployment still blocks done, but since the data can miss items, a human makes the call. If neither can say, a human decides.
- **Ledger Reviewer.** The app's own Rovo agent. Ask it "Is PLAT-123 really done?" and it answers from the same evidence and the agent activity, and can post its review as a comment.

## Try it (judges)

1. Install the app with the install link from the Devpost page and open **Apps → Agent Ledger** in Jira.
2. **Turn on the tools.** A site admin goes to Atlassian Administration → Connected apps → Agent Ledger → Tools and enables them. Without this step agents can't see the MCP tools.
3. **Register an agent.** Agents tab → name it, optionally pick projects (for example `PLAT`) and actions → Register agent. Copy the key; it is shown once.
4. **Connect the agent.** Add the MCP server to your coding agent (Copilot, Cursor, Gemini CLI, any MCP client) and sign in with Atlassian when it asks. The Agents tab shows this block ready to paste, with the address filled in, under "Connect an agent" (VS Code calls the outer key `servers`):

   ```json
   {
     "mcpServers": {
       "agent-ledger": {
         "command": "npx",
         "args": ["-y", "mcp-remote", "https://mcp.atlassian.com/forge/<app id from the Agents tab>", "--header", "MCP-Protocol-Version:2025-11-25"]
       }
     }
   }
   ```

   The `--header` part matters: current `mcp-remote` versions name the method of the first request but not the protocol version, and Atlassian's MCP server answers that with "Protocol or method header mismatch".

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
- **A key bound to a user instead of a signature (and why `agentKey` is a tool input).** A language model can't compute a signature and Forge `rovo:mcp` does not forward custom per-agent headers or OAuth client IDs to tool handlers. Passing a scoped, revocable key as `agentKey` is the practical Forge trade-off: keep `.agent-ledger-key` in `.gitignore`, bind it to one Jira user, scope it to specific projects and actions, and rotate or revoke it in one click if exposed. Only its sha256 hash is stored.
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
npm test          # 87 unit tests: rules, evidence, review actions, RBAC, project filtering, MCP tools, triggers, revert, privacy (no site needed)
npm run lint
forge deploy
forge install
```
