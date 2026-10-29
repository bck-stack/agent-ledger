// In-memory stand-ins for the Forge storage and Teamwork Graph APIs, so the rules can be tested without a site.
import { mock } from 'node:test';

export const store = new Map();

const query = () => {
  let prefix = '';
  let max = 10;
  let from = 0;
  const q = {
    where: (_field, cond) => { prefix = cond.prefix; return q; },
    limit: (n) => { max = n; return q; },
    cursor: (c) => { from = Number(c); return q; },
    getMany: async () => {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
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
  query,
};

export const graph = { response: { data: {} } };

mock.module('@forge/kvs', {
  namedExports: { kvs, WhereConditions: { beginsWith: (prefix) => ({ prefix }) } },
});
mock.module('@forge/api', {
  defaultExport: { asUser: () => ({ requestTeamworkGraph: async () => ({ json: async () => graph.response }), requestJira: async () => ({ ok: true, text: async () => '{}' }) }) },
  namedExports: { route: (s, ...v) => s.reduce((a, p, i) => a + p + (i < v.length ? encodeURIComponent(v[i]) : ''), '') },
});
