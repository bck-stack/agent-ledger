import { kvs } from '@forge/kvs';

// A small index of the Atlassian accounts the app stores, so the weekly personal data report reads a few keys instead
// of the whole ledger (Forge storage reads are metered per app). acct:l:<id> holds when the account last appeared in
// the ledger and expires with it; acct:a:<id> marks an account that registered an agent or is bound to one.
const CLOSED = 'closed-account';

export async function noteAccounts(ids, at, kind = 'l') {
  for (const id of new Set(ids.filter((x) => x && x !== CLOSED))) await kvs.set(`acct:${kind}:${id}`, { at });
}
