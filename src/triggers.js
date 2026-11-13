import { getPolicy } from './lib/policy';
import { purgeExpired, reportAccounts } from './lib/retention';

// Scheduled jobs: the daily retention purge and the weekly personal data report.
export async function retentionTrigger() {
  const { retentionMonths } = await getPolicy();
  const deleted = await purgeExpired(retentionMonths);
  console.log(`agent-ledger retention: ${deleted} entries older than ${retentionMonths} months deleted`);
}

export async function privacyTrigger() {
  const { retentionMonths } = await getPolicy();
  let result;
  try {
    result = await reportAccounts({ months: retentionMonths });
  } catch (e) {
    console.error(`agent-ledger privacy: report failed: ${String(e?.message ?? e).slice(0, 400)}`);
    throw e;
  }
  const { reported, closed } = result;
  console.log(`agent-ledger privacy: ${reported} accounts reported, ${closed} closed and anonymised`);
}
