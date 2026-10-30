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
  const { reported, closed } = await reportAccounts({ months: retentionMonths });
  console.log(`agent-ledger privacy: ${reported} accounts reported, ${closed} closed and anonymised`);
}
