import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Spinner } from '@forge/react';
import { invoke } from '@forge/bridge';
import { LedgerTable } from './shared';

// Issue panel: what agents did, asked for or were refused on this issue.
const Panel = () => {
  const [data, setData] = useState(null);
  useEffect(() => { invoke('issueActivity').then(setData).catch((e) => setData({ error: String(e.message || e) })); }, []);
  if (!data) return <Spinner />;
  if (data.error) return <Text>{data.error}</Text>;
  return <LedgerTable entries={data.entries} compact />;
};

ForgeReconciler.render(<React.StrictMode><Panel /></React.StrictMode>);
