import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Spinner, Stack } from '@forge/react';
import { invoke } from '@forge/bridge';
import { LedgerTable } from './shared';

// Issue panel: what agents did, asked for or were refused on this issue.
const Panel = () => {
  const [data, setData] = useState(null);
  useEffect(() => { invoke('issueActivity').then(setData).catch((e) => setData({ error: String(e.message || e) })); }, []);
  if (!data) return <Spinner />;
  if (data.error) return <Text>{data.error}</Text>;
  return (
    <Stack space="space.100">
      <LedgerTable entries={data.entries} compact />
      {data.more && <Text>Showing the 20 newest entries; the Agent Ledger page has the full history.</Text>}
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><Panel /></React.StrictMode>);
