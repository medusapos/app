import { useRef, useState } from 'react';
import { Notice } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { RefusedRegisterRow } from '../lib/refused-register-updates';
import { AppText } from './app-text';

export function RefusedRegisterNotice({ rows, currency, hidden, onRetry }: {
  rows: RefusedRegisterRow[]; currency: string; hidden: boolean; onRetry(ids: string[]): Promise<number>;
}) {
  const retrying = useRef(false);
  const [failed, setFailed] = useState(false);
  if (hidden || !rows.length) return null;
  const ids = rows.filter((row) => row.requeueable).map((row) => row.commandId);
  const retry = async () => {
    if (retrying.current) return;
    retrying.current = true;
    setFailed(false);
    try { await onRetry(ids); }
    catch { setFailed(true); }
    finally { retrying.current = false; }
  };
  return <Notice tone="bad" testID="register-refused-updates"
    title={`${rows.length} update${rows.length === 1 ? '' : 's'} refused by the store`}
    actions={ids.length ? [{ label: 'Retry', testID: 'register-refused-retry', onPress: retry }] : undefined}>
    {rows.map(({ commandId, label }) => <AppText key={commandId} testID={`register-refused-${commandId}`}>
      {label.text}{label.amountMinor === undefined ? '' : ` · ${formatMoney({ currency, amount: label.amountMinor })}`}
    </AppText>)}
    {failed ? <AppText>Couldn't retry. Try again.</AppText> : null}
  </Notice>;
}
