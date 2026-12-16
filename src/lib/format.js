// Pure text helpers. The page and the panel use them in the browser, so nothing here may import a Forge backend package.

const REFUSED_OUTCOMES = new Set(['rejected', 'blocked', 'denied']);

/** Fixed en-US UTC timestamp, e.g. "Oct 31, 15:49 UTC" (never depends on browser locale or timezone). */
export function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const formatted = d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  });
  return `${formatted} UTC`;
}

/**
 * Clips text at a word boundary and appends "…" when longer than `max`.
 * Never cuts mid-word unless a single token exceeds `max`.
 */
export function clipAtWord(text, max = 90) {
  const s = String(text ?? '');
  if (s.length <= max) return { preview: s, clipped: false };
  const slice = s.slice(0, max);
  const lastSpace = slice.search(/\s+\S*$/);
  const cut = lastSpace >= Math.floor(max * 0.4) ? slice.slice(0, lastSpace) : slice;
  return { preview: `${cut.replace(/[\s,.;:]+$/, '')}…`, clipped: true };
}

export function describeChange(c) {
  if (!c) return '';
  if (c.field === 'comment') return `"${c.to ?? ''}"`;
  if (c.field === 'issue') return `Created ${c.to ?? '-'}`;
  const label = c.field ? `${c.field[0].toUpperCase()}${c.field.slice(1)}` : 'Change';
  return `${label}: ${c.from ?? '-'} → ${c.to ?? '-'}`;
}

export function projectOf(issueKey) {
  if (!issueKey || typeof issueKey !== 'string') return '';
  const idx = issueKey.indexOf('-');
  return idx > 0 ? issueKey.slice(0, idx).toUpperCase() : '';
}

export function isRevertible(entry, revertedIds = new Set()) {
  if (!entry || entry.outcome !== 'done' || !entry.change) return false;
  if (entry.reverted || revertedIds.has(entry.id)) return false;
  if (!entry.issueKey) return false;
  const { field, from } = entry.change;
  if (field === 'summary' || field === 'status') return from != null && from !== '';
  if (field === 'labels') return Array.isArray(entry.change.fromLabels) || from != null;
  if (field === 'assignee') return 'fromAccountId' in entry.change || from === 'Unassigned';
  return false;
}

export function filterLedger(entries, { search = '', result = 'all', agentId = 'all', project = 'all' } = {}) {
  const q = String(search || '').trim().toLowerCase();
  return (entries || []).filter((e) => {
    if (result && result !== 'all') {
      if (result === 'refused') {
        if (!REFUSED_OUTCOMES.has(e.outcome)) return false;
      } else if (e.outcome !== result) {
        return false;
      }
    }
    if (agentId && agentId !== 'all') {
      if (agentId === '__unverified__') {
        if (e.agent) return false;
      } else if (e.agent?.id !== agentId) {
        return false;
      }
    }
    if (project && project !== 'all') {
      if (projectOf(e.issueKey) !== project) return false;
    }
    if (q) {
      const hay = [
        e.issueKey,
        e.tool,
        e.agent?.name,
        e.client,
        e.reason,
        e.detail,
        describeChange(e.change),
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** Maps a raw policy rule detail string to a short, stable rule category for KPI grouping. */
export function classifyRule(detail) {
  const s = String(detail || '').trim();
  if (!s) return null;
  if (/^The evidence does not support done/i.test(s)) return 'Done evidence failed';
  if (/^The evidence could not be read/i.test(s)) return 'Done evidence unread';
  if (/^Moving an issue to done needs a human/i.test(s)) return 'Done needs human';
  if (/^Renaming an issue needs a human/i.test(s)) return 'Rename needs human';
  if (/^Changing acceptance criteria needs a human/i.test(s)) return 'Criteria needs human';
  if (/^A plain-text rewrite would remove/i.test(s)) return 'Formatting needs human';
  if (/^Issues labelled .* are off limits/i.test(s)) return 'Protected label';
  if (/^Hourly change limit reached/i.test(s)) return 'Rate limit';
  return clipAtWord(s, 28).preview;
}

export function summarizeLedger(entries) {
  const list = entries || [];
  let changesMade = 0;
  let attemptsRefused = 0;
  let pendingCount = 0;
  let approvedDecisions = 0;
  let deniedDecisions = 0;
  const agentIds = new Set();
  const ruleCounts = new Map();

  for (const e of list) {
    if (e.outcome === 'done' && e.change) changesMade++;
    if (REFUSED_OUTCOMES.has(e.outcome)) attemptsRefused++;
    if (e.outcome === 'pending') pendingCount++;
    if (e.agent?.id) agentIds.add(e.agent.id);
    if (e.decidedBy && e.outcome === 'done') approvedDecisions++;
    if (e.decidedBy && e.outcome === 'denied') deniedDecisions++;
    // A denied request already counted when it was held, so only the hold and an outright refusal trigger a rule.
    if ((e.outcome === 'pending' || (e.outcome === 'blocked' && !e.decidedBy)) && e.detail) {
      const category = classifyRule(e.detail);
      if (category) ruleCounts.set(category, (ruleCounts.get(category) || 0) + 1);
    }
  }

  const totalDecided = approvedDecisions + deniedDecisions;
  const approvalRate = totalDecided > 0 ? `${Math.round((approvedDecisions / totalDecided) * 100)}%` : 'n/a';
  let topRule = null;
  let topRuleCount = 0;
  for (const [rule, count] of ruleCounts.entries()) {
    if (count > topRuleCount) {
      topRule = rule;
      topRuleCount = count;
    }
  }

  return {
    changesMade,
    attemptsRefused,
    pendingCount,
    activeAgents: agentIds.size,
    approvalRate,
    approvedDecisions,
    deniedDecisions,
    topRule,
    topRuleCount,
  };
}

export function readinessSummary(evidence) {
  if (!evidence) return null;
  const checklist = (evidence.criteria || []).filter((c) => c.ticked !== null);
  const criteriaDone = checklist.filter((c) => c.ticked).length;
  const criteriaTotal = checklist.length;

  const prs = evidence.pullRequests || [];
  const mergedPrs = prs.filter((p) => p.status === 'MERGED').length;
  const openPrs = prs.filter((p) => p.status === 'OPEN' || p.status === 'DRAFT').length;
  const nothing = evidence.incomplete ? 'Could not be read' : 'None linked';
  let prText = nothing;
  if (prs.some((p) => p.fromJira)) {
    prText = { MERGED: 'merged', OPEN: 'still open' }[prs[0].status] || prs[0].status.toLowerCase();
  } else if (prs.length) {
    const parts = [];
    if (mergedPrs) parts.push(`${mergedPrs} merged`);
    if (openPrs) parts.push(`${openPrs} open`);
    const other = prs.length - mergedPrs - openPrs;
    if (other > 0) parts.push(`${other} other`);
    prText = parts.join(', ');
  }

  const deps = evidence.deployments || [];
  const latestDep = deps[0] || null;
  const deployText = latestDep
    ? `${latestDep.state}${latestDep.environment ? ` (${latestDep.environment})` : ''}`
    : nothing;

  const status = evidence.verdict === 'pass'
    ? 'READY'
    : evidence.verdict === 'fail'
      ? 'NOT READY'
      : 'NEEDS HUMAN';

  return {
    status,
    verdict: evidence.verdict,
    criteriaDone,
    criteriaTotal,
    criteriaText: criteriaTotal > 0 ? `${criteriaDone}/${criteriaTotal} ticked` : 'No checklist',
    prText,
    deployText,
    findings: evidence.findings || [],
  };
}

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

const textNodes = (text) => (text ? [{ type: 'text', text }] : []);
const paragraph = (text) => ({ type: 'paragraph', content: textNodes(text) });

// The line forms textToAdf understands and adfToText writes, most specific first.
const LINE_FORMS = [
  { re: /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/, list: 'taskList' },
  { re: /^\s*[-*•]\s+(.+)$/, list: 'bulletList' },
  { re: /^\s*(\d+)[.)]\s+(.+)$/, list: 'orderedList' },
];

/** Converts plain text into Jira ADF: "# " headings, "- " and "1. " lists, "- [ ]" / "- [x]" checklists, paragraphs. */
export function textToAdf(text) {
  const content = [];
  let list = null;
  let taskId = 1;

  for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const form = LINE_FORMS.find((f) => f.re.test(line));
    if (!form) {
      list = null;
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      if (heading) content.push({ type: 'heading', attrs: { level: heading[1].length }, content: textNodes(heading[2].trim()) });
      else if (line.trim()) content.push(paragraph(line));
      continue;
    }
    const m = form.re.exec(line);
    if (list?.type !== form.list) {
      list = { type: form.list, content: [] };
      if (form.list === 'taskList') list.attrs = { localId: `tl-${taskId}` };
      if (form.list === 'orderedList') list.attrs = { order: Number(m[1]) };
      content.push(list);
    }
    list.content.push(form.list === 'taskList'
      ? { type: 'taskItem', attrs: { localId: `ti-${taskId++}`, state: m[1].toLowerCase() === 'x' ? 'DONE' : 'TODO' }, content: textNodes(m[2].trim()) }
      : { type: 'listItem', content: [paragraph(m[m.length - 1].trim())] });
  }
  if (!content.length) content.push(paragraph(''));
  return { type: 'doc', version: 1, content };
}

const BLOCK_PARENTS = new Set([
  'doc', 'taskList', 'bulletList', 'orderedList', 'decisionList', 'table', 'panel', 'blockquote', 'expand', 'nestedExpand', 'layoutSection', 'layoutColumn',
]);

/** Plain text of a Jira ADF document or string, in the form textToAdf reads back. */
export function adfToText(doc) {
  if (!doc) return '';
  if (typeof doc === 'string') return doc;
  const walk = (node) => {
    if (!node) return '';
    const children = node.content || [];
    switch (node.type) {
      case 'text': return node.text || '';
      case 'hardBreak': return '\n';
      case 'mention': case 'emoji': return node.attrs?.text || '';
      case 'inlineCard': case 'blockCard': case 'embedCard': return node.attrs?.url || '';
      case 'taskItem': return `- [${node.attrs?.state === 'DONE' ? 'x' : ' '}] ${children.map(walk).join('').trim()}`;
      case 'heading': return `${'#'.repeat(node.attrs?.level || 1)} ${children.map(walk).join('').trim()}`;
      case 'listItem': return children.map(walk).filter(Boolean).join('\n').replace(/\n/g, '\n  ');
      case 'bulletList': return children.map((c) => `- ${walk(c)}`).join('\n');
      case 'orderedList': return children.map((c, n) => `${(node.attrs?.order ?? 1) + n}. ${walk(c)}`).join('\n');
      case 'tableRow': return children.map(walk).join(' | ');
      default: return children.map(walk).filter(Boolean).join(BLOCK_PARENTS.has(node.type) ? '\n' : '');
    }
  };
  return walk(doc).trim();
}

// What textToAdf can write again. Anything else in a description is lost when an agent rewrites it as plain text.
const KEPT = new Set(['doc', 'paragraph', 'text', 'hardBreak', 'heading', 'taskList', 'taskItem', 'bulletList', 'orderedList', 'listItem', 'emoji']);
const LOST_NAMES = {
  mediaSingle: 'images or files', mediaGroup: 'images or files', mediaInline: 'images or files', table: 'tables', panel: 'panels',
  codeBlock: 'code blocks', expand: 'expand sections', nestedExpand: 'expand sections', blockquote: 'quotes', rule: 'dividers',
  mention: 'mentions', inlineCard: 'smart links', blockCard: 'smart links', embedCard: 'smart links',
};

/** Names of the things in an ADF description that rewriting it as plain text would remove; empty when nothing is lost. */
export function lostAsPlainText(doc) {
  const lost = new Set();
  const walk = (node, inList) => {
    if (!node || typeof node !== 'object') return;
    if (!KEPT.has(node.type)) { lost.add(LOST_NAMES[node.type] || 'other formatting'); return; }
    if ((node.marks || []).some((m) => m.type === 'link')) lost.add('links');
    const isList = node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList';
    if (isList && inList) lost.add('nested lists');
    (node.content || []).forEach((c) => walk(c, inList || isList));
  };
  if (typeof doc === 'object') walk(doc, false);
  return [...lost];
}

function normalizeCriteriaList(items) {
  return (items || [])
    .filter((i) => i.ticked !== null)
    .map((i) => `${i.ticked ? '1' : '0'}:${i.text.trim().toLowerCase()}`);
}

/** True when two ADF descriptions differ in their acceptance-criteria checklist items. */
export function criteriaDiffers(oldAdf, newAdf) {
  const a = normalizeCriteriaList(criteriaFromDescription(oldAdf));
  const b = normalizeCriteriaList(criteriaFromDescription(newAdf));
  if (a.length !== b.length) return true;
  return a.some((v, idx) => v !== b[idx]);
}

/** What a description rewrite does to the checklist, e.g. `removes "Add tests"; ticks "Update docs"`; '' when nothing. */
export function describeCriteriaEdit(oldAdf, newAdf) {
  const states = (adf) => new Map(criteriaFromDescription(adf).filter((c) => c.ticked !== null).map((c) => [c.text, c.ticked]));
  const [before, after] = [states(oldAdf), states(newAdf)];
  const list = (verb, texts) => (texts.length ? [`${verb} ${texts.map((t) => `"${t}"`).join(', ')}`] : []);
  return [
    ...list('removes', [...before.keys()].filter((t) => !after.has(t))),
    ...list('adds', [...after.keys()].filter((t) => !before.has(t))),
    ...list('ticks', [...after.keys()].filter((t) => after.get(t) && before.get(t) === false)),
    ...list('unticks', [...after.keys()].filter((t) => !after.get(t) && before.get(t))),
  ].join('; ');
}

// Jira's change history gives a description as wiki markup, where a checklist item is "* text", and "* -text-" once it
// is ticked. A plain bullet looks the same, so items count as criteria when they stand under an "Acceptance criteria"
// heading, or anywhere in a list that has ticked items.
const TICKED = /^\*+\s+-(.+)-$/;

function criteriaLines(wiki, anyTicked) {
  const lines = String(wiki ?? '').replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const start = lines.findIndex((l) => /acceptance criteria/i.test(l) && !/^\*\s/.test(l));
  let section = [];
  if (start >= 0) {
    const end = lines.findIndex((l, i) => i > start && /^h[1-6]\.\s/.test(l));
    section = lines.slice(start + 1, end < 0 ? undefined : end);
  } else if (anyTicked) {
    section = lines.filter((l) => /^\*+\s/.test(l));
  }
  return section.map((l) => l.replace(TICKED, '* $1').replace(/^\*+\s+/, ''));
}

/**
 * The acceptance criteria a description change removed and added, from the two values in Jira's change history, or null
 * when the criteria stayed the same. Ticking a box is not an edit: people are expected to tick criteria off.
 */
export function criteriaEdit(fromWiki, toWiki) {
  const anyTicked = [fromWiki, toWiki].some((w) => String(w ?? '').split('\n').some((l) => TICKED.test(l.trim())));
  const [before, after] = [criteriaLines(fromWiki, anyTicked), criteriaLines(toWiki, anyTicked)];
  const removed = before.filter((l) => !after.includes(l));
  const added = after.filter((l) => !before.includes(l));
  return removed.length || added.length ? { removed, added } : null;
}
