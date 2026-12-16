// In-memory stand-ins for the Forge storage, Jira and Teamwork Graph APIs, so the rules can be tested without a site.
import { mock } from 'node:test';

export const store = new Map();

const query = () => {
  let match = () => true;
  let max = 10;
  let from = 0;
  const q = {
    // Like Forge storage, keys can only be queried by prefix.
    where: (_field, cond) => {
      if (cond.prefix === undefined) throw new Error('Provided request body is invalid');
      match = (k) => k.startsWith(cond.prefix);
      return q;
    },
    limit: (n) => { max = n; return q; },
    cursor: (c) => { from = Number(c); return q; },
    getMany: async () => {
      const keys = [...store.keys()].filter(match).sort();
      const page = keys.slice(from, from + max);
      const next = from + max < keys.length ? String(from + max) : undefined;
      return { results: page.map((key) => ({ key, value: store.get(key) })), nextCursor: next };
    },
  };
  return q;
};

export const kvs = {
  get: async (k) => store.get(k),
  set: async (k, v) => { store.set(k, structuredClone(v)); },
  delete: async (k) => { store.delete(k); },
  batchDelete: async (items) => {
    if (items.length > 25) throw new Error('batchDelete takes at most 25 keys');
    items.forEach(({ key }) => store.delete(key));
    return { successfulKeys: items, failedKeys: [] };
  },
  query,
};

export const graph = { response: { data: {} } };
// Optional custom Jira handler for integration tests: (path, opts) => { ok, status, data }
export const jiraMock = { handler: null, calls: [] };
// Account ids the fake personal data reporting API says are closed; `reported` keeps what it was sent.
// `refuse` makes it answer like Atlassian refusing a report: @forge/api rejects with the response itself, not an Error.
export const accounts = { closed: new Set(), reported: [], refuse: null };

mock.module('@forge/kvs', {
  namedExports: { kvs, WhereConditions: { beginsWith: (prefix) => ({ prefix }), between: (from, to) => ({ from, to }) } },
});
mock.module('@forge/resolver', {
  defaultExport: class FakeResolver {
    constructor() { this.defs = {}; }
    define(name, fn) { this.defs[name] = fn; }
    getDefinitions() { return this.defs; }
  },
});
mock.module('@forge/api', {
  defaultExport: {
    asUser: () => ({
      requestTeamworkGraph: async (_q, vars) => {
        graph.lastVariables = vars;
        return { json: async () => graph.response };
      },
      requestJira: async (path, opts = {}) => {
        jiraMock.calls.push({ path: String(path), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
        if (jiraMock.handler) {
          const r = await jiraMock.handler(String(path), opts);
          return {
            ok: r.ok !== false,
            status: r.status ?? (r.ok === false ? 400 : 200),
            text: async () => (r.data === undefined || r.data === null ? '' : JSON.stringify(r.data)),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    }),
  },
  namedExports: {
    getAppContext: () => ({
      appAri: { appId: 'test-app-id' },
      installation: { contexts: [{ cloudId: 'site-cloud-id' }] },
    }),
    privacy: {
      reportPersonalData: async (list) => {
        if (accounts.refuse) return Promise.reject({ status: accounts.refuse.status, text: async () => accounts.refuse.body });
        accounts.reported = list;
        return list.filter((a) => accounts.closed.has(a.accountId)).map((a) => ({ accountId: a.accountId, status: 'closed' }));
      },
    },
    route: (s, ...v) => s.reduce((a, p, i) => a + p + (i < v.length ? encodeURIComponent(v[i]) : ''), ''),
  },
});
