import api, { getAppContext } from '@forge/api';
import { criteriaFromDescription } from './format.js';
import { getDevelopmentSummary } from './jira.js';

// The acceptance check: before an agent may call an issue done, collect the evidence and say plainly whether it holds
// up. No model is involved, so the verdict cannot be talked into anything: it is ticked criteria, merged pull
// requests and successful deployments, read from the issue and from Teamwork Graph.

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

/**
 * Adds what Jira's Development data says to `result` when Teamwork Graph gave nothing: the pull request state and the
 * latest deployment to each environment (DEPLOYED counts as SUCCESSFUL). True when it added anything.
 */
async function addJiraDevelopment(result, issueId) {
  const dev = await getDevelopmentSummary(issueId).catch((e) => { console.warn('agent-ledger evidence: Development data', String(e.message || e)); return null; });
  if (dev) addDevelopment(result, dev);
  return result.pullRequests.length > 0 || result.deployments.length > 0;
}

function addDevelopment(result, dev) {
  if (dev.pullRequestState) {
    result.pullRequests.push({ title: "seen in Jira's Development data", status: dev.pullRequestState, url: null, fromJira: true });
  }
  for (const d of dev.deployments || []) {
    result.deployments.push({ name: d.environment, state: d.status === 'DEPLOYED' ? 'SUCCESSFUL' : d.status, environment: d.environment, at: d.at, fromJira: true });
  }
  result.deployments.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** Pull requests and deployments linked to the issue, from Teamwork Graph. Errors are reported, not thrown. */
async function linkedWork(cloudId, issueId) {
  try {
    const res = await api.asUser().requestTeamworkGraph(LINKED, { id: `ari:cloud:jira:${cloudId}:issue/${issueId}` });
    const { data, errors } = await res.json();
    // The graph can list a linked item and still hand it back empty (every pull request on the demo site did on 16 Dec
    // 2026, also ones it had returned in October). That is not evidence, and it must not pass for "nothing linked".
    const empty = [];
    let gaps = false;
    const nodes = (conn, what) => {
      const all = (conn?.edges || []).map((e) => e?.node);
      const missing = all.filter((n) => !n).length;
      if (missing) empty.push(`${missing} linked ${what}(s) listed without details, so the state is unknown`);
      return all.filter(Boolean);
    };
    const result = {
      pullRequests: nodes(data?.prs, 'pull request').map((p) => ({ title: p.title, status: p.status, url: p.url })),
      deployments: nodes(data?.deployments, 'deployment')
        .map((d) => ({ name: d.displayName, state: d.state, environment: d.environment?.displayName, at: d.lastUpdatedAt }))
        .sort((a, b) => String(b.at).localeCompare(String(a.at))),
    };
    // Jira's own Development data knows whether the linked pull requests are open or merged and how the latest
    // deployment to each environment went, so ask it before giving up on the items the graph listed without details.
    const lostPr = empty.some((e) => e.includes('pull request'));
    const lostDeploy = empty.some((e) => e.includes('deployment'));
    if (lostPr || lostDeploy) {
      const dev = await getDevelopmentSummary(issueId).catch((e) => { console.warn('agent-ledger evidence: Development data', String(e.message || e)); return null; });
      const found = { pullRequests: [], deployments: [] };
      if (dev) addDevelopment(found, dev);
      if (lostPr && found.pullRequests.length) {
        result.pullRequests.push(...found.pullRequests);
        empty.splice(empty.findIndex((e) => e.includes('pull request')), 1);
        gaps = true;
      }
      if (lostDeploy && found.deployments.length) {
        result.deployments.push(...found.deployments);
        result.deployments.sort((x, y) => String(y.at).localeCompare(String(x.at)));
        empty.splice(empty.findIndex((e) => e.includes('deployment')), 1);
        gaps = true;
      }
    }
    // When the graph answers nothing at all (on the demo site on 18 Dec 2026: "Permission checks are temporarily
    // unavailable", for every issue and both app environments, while the same build read the graph on another site),
    // Jira's own Development data still says whether a pull request is open and how the latest deployments went.
    // That data can miss items, so it can show a problem but never proves there is none: the verdict stays with a human.
    const fromJira = !data?.prs && !data?.deployments && (errors || []).length > 0 && await addJiraDevelopment(result, issueId);
    // A missing item, or a whole answer missing, also comes with a GraphQL schema error of its own ("... declared as a
    // non null type ..."); the line above or the error that caused it already says it in plain words.
    const causes = (errors || []).filter((e) => e.extensions?.classification !== 'NullValueInNonNullableField');
    const said = (errors || []).filter((e) => !((empty.length || gaps || causes.length) && e.extensions?.classification === 'NullValueInNonNullableField')).map((e) => e.message);
    if (empty.length || gaps) console.warn('agent-ledger evidence: the graph returned empty items', JSON.stringify(errors || []).slice(0, 1000));
    // The pull request and deployment queries fail separately, often with the same words: say each reason once.
    return { ...result, fromJira, graphError: [...new Set([...empty, ...said])].join('; ').slice(0, 300) || null };
  } catch (e) {
    const result = { pullRequests: [], deployments: [] };
    const fromJira = await addJiraDevelopment(result, issueId);
    return { ...result, fromJira, graphError: String(e.message || e).slice(0, 300) };
  }
}

/**
 * The evidence report for one issue. verdict is 'pass' (evidence present and all of it holds), 'fail' (something
 * contradicts done), 'unknown' (Teamwork Graph could not be read, so a human decides) or 'none' (nothing to check, so
 * only a human can judge). `findings` says why, one line each.
 */
export async function evidenceReport({ cloudId, issueId, description }) {
  const criteria = criteriaFromDescription(description);
  const { pullRequests, deployments, graphError, fromJira } = await linkedWork(cloudId || siteCloudId(), issueId);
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
    // The Development data gives one state for all linked pull requests; OPEN does not say whether another one is merged.
    const unsure = unmerged.some((p) => p.fromJira);
    if (unsure) { failed = true; findings.push("A linked pull request is still open, according to Jira's Development data"); }
    else if (unmerged.length) { failed = true; findings.push(`Pull request still open: ${unmerged.map((p) => p.title).join(', ')}`); }
    if (!merged.length && !unsure) { failed = true; findings.push('No linked pull request is merged'); }
    else if (merged.some((p) => p.fromJira)) findings.push("Linked pull requests merged, according to Jira's Development data");
    else if (merged.length) findings.push(`${merged.length} linked pull request(s) merged`);
  }
  if (deployments.length) {
    const latest = deployments[0];
    if (latest.fromJira) {
      if (latest.state !== 'SUCCESSFUL') { failed = true; findings.push(`Latest deployment to ${latest.environment} is ${latest.state}, according to Jira's Development data`); }
      else findings.push(`Latest deployment to ${latest.environment} succeeded, according to Jira's Development data`);
    } else if (latest.state !== 'SUCCESSFUL') { failed = true; findings.push(`Latest deployment "${latest.name}" is ${latest.state}`); }
    else findings.push(`Latest deployment "${latest.name}" succeeded${latest.environment ? ` (${latest.environment})` : ''}`);
  }
  if (graphError) findings.push(`Teamwork Graph could not be read: ${graphError}`);
  if (fromJira) findings.push("Jira's Development data can miss linked items, so a human decides");

  const hasEvidence = checklist.length || pullRequests.length || deployments.length;
  // Evidence that could not be read is not evidence that holds: a graph error leaves the verdict to a human.
  const verdict = failed ? 'fail' : graphError ? 'unknown' : hasEvidence ? 'pass' : 'none';
  if (verdict === 'none') findings.push('No checklist, pull request or deployment is linked, so there is nothing to verify');
  return { verdict, findings, criteria, pullRequests, deployments, incomplete: Boolean(graphError) };
}
