import api, { getAppContext } from '@forge/api';

// The acceptance check: before an agent may call an issue done, collect the evidence and say plainly whether it holds
// up. No model is involved, so the verdict cannot be talked into anything: it is ticked criteria, merged pull
// requests and successful deployments, read from the issue and from Teamwork Graph.

/** Plain text of every list item in the description, and whether checklist items are ticked. */
export function criteriaFromDescription(adf) {
  const items = [];
  const textOf = (node) => (node.text || '') + (node.content || []).map(textOf).join('');
  const walk = (node) => {
    if (!node) return;
    if (node.type === 'taskItem') items.push({ text: textOf(node).trim(), ticked: node.attrs?.state === 'DONE' });
    else if (node.type === 'listItem') items.push({ text: textOf(node).trim(), ticked: null });
    else (node.content || []).forEach(walk);
  };
  walk(adf);
  return items.filter((i) => i.text);
}

// Rovo actions do not always pass the site in their payload; the installation always knows it.
function siteCloudId() {
  try { return getAppContext().installation?.contexts?.find((c) => c.cloudId)?.cloudId; } catch { return undefined; }
}

const LINKED = `query offera_doneEvidence($id: ID!) {
  prs: jiraWorkItemLinkedExternalPullRequests(id: $id, first: 20) {
    edges { node { __typename ... on ExternalPullRequest { title status url } } }
  }
  deployments: jiraWorkItemLinkedExternalDeployments(id: $id, first: 20) {
    edges { node { __typename ... on ExternalDeployment { displayName state lastUpdatedAt environment { displayName type } } } }
  }
}`;

/** Pull requests and deployments linked to the issue, from Teamwork Graph. Errors are reported, not thrown. */
async function linkedWork(cloudId, issueId) {
  try {
    const res = await api.asUser().requestTeamworkGraph(LINKED, { id: `ari:cloud:jira:${cloudId}:issue/${issueId}` });
    const { data, errors } = await res.json();
    const nodes = (conn) => (conn?.edges || []).map((e) => e.node).filter(Boolean);
    return {
      pullRequests: nodes(data?.prs).map((p) => ({ title: p.title, status: p.status, url: p.url })),
      deployments: nodes(data?.deployments)
        .map((d) => ({ name: d.displayName, state: d.state, environment: d.environment?.displayName, at: d.lastUpdatedAt }))
        .sort((a, b) => String(b.at).localeCompare(String(a.at))),
      graphError: errors?.length ? errors.map((e) => e.message).join('; ').slice(0, 300) : null,
    };
  } catch (e) {
    return { pullRequests: [], deployments: [], graphError: String(e.message || e).slice(0, 300) };
  }
}

/**
 * The evidence report for one issue. verdict is 'pass' (evidence present and all of it holds), 'fail' (something
 * contradicts done), 'unknown' (Teamwork Graph could not be read, so a human decides) or 'none' (nothing to check, so
 * only a human can judge). `findings` says why, one line each.
 */
export async function evidenceReport({ cloudId, issueId, description }) {
  const criteria = criteriaFromDescription(description);
  const { pullRequests, deployments, graphError } = await linkedWork(cloudId || siteCloudId(), issueId);
  if (graphError) console.warn('agent-ledger evidence: Teamwork Graph error', graphError);
  const findings = [];
  let failed = false;

  const checklist = criteria.filter((c) => c.ticked !== null);
  if (checklist.length) {
    const open = checklist.filter((c) => !c.ticked);
    if (open.length) { failed = true; findings.push(`${open.length} of ${checklist.length} acceptance criteria not ticked: ${open.map((c) => `"${c.text}"`).join(', ')}`); }
    else findings.push(`All ${checklist.length} acceptance criteria ticked`);
  }
  if (pullRequests.length) {
    const unmerged = pullRequests.filter((p) => p.status === 'OPEN' || p.status === 'DRAFT');
    const merged = pullRequests.filter((p) => p.status === 'MERGED');
    if (unmerged.length) { failed = true; findings.push(`Pull request still open: ${unmerged.map((p) => p.title).join(', ')}`); }
    if (!merged.length) { failed = true; findings.push('No linked pull request is merged'); }
    else findings.push(`${merged.length} linked pull request(s) merged`);
  }
  if (deployments.length) {
    const latest = deployments[0];
    if (latest.state !== 'SUCCESSFUL') { failed = true; findings.push(`Latest deployment "${latest.name}" is ${latest.state}`); }
    else findings.push(`Latest deployment "${latest.name}" succeeded${latest.environment ? ` (${latest.environment})` : ''}`);
  }
  if (graphError) findings.push(`Teamwork Graph could not be read: ${graphError}`);

  const hasEvidence = checklist.length || pullRequests.length || deployments.length;
  // Evidence that could not be read is not evidence that holds: a graph error leaves the verdict to a human.
  const verdict = failed ? 'fail' : graphError ? 'unknown' : hasEvidence ? 'pass' : 'none';
  if (verdict === 'none') findings.push('No checklist, pull request or deployment is linked, so there is nothing to verify');
  return { verdict, findings, criteria, pullRequests, deployments };
}
