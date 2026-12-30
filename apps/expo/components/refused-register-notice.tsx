import { useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Notice, Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { RefusedRegisterRow } from '../lib/refused-register-updates';
import { setAside, shownRegisterRows, useSetAside, type SetAsideScope } from '../lib/register-set-aside';
import { AppText } from './app-text';

export function RefusedRegisterNotice({ rows: refused, currency, hidden, onRetry, scope }: {
  rows: RefusedRegisterRow[]; currency: string; hidden: boolean; onRetry(ids: string[]): Promise<number>;
  scope?: SetAsideScope;
}) {
  const retrying = useRef(false);
  const [failed, setFailed] = useState(false);
  const rows = shownRegisterRows(refused, useSetAside(scope));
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
  const retryAction = { label: 'Retry', testID: 'register-refused-retry', onPress: retry };
  const finalIds = rows.filter((row) => !row.requeueable).map((row) => row.commandId);
  return <><Notice tone="bad" testID="register-refused-updates" className="gap-y-1 py-1"
    title={`${rows.length} update${rows.length === 1 ? '' : 's'} refused by the store`}
    actions={ids.length ? [retryAction] : undefined}>
    <View>{rows.map(({ commandId, label }) => <AppText key={commandId} testID={`register-refused-${commandId}`}>
      {label.text}{label.amountMinor === undefined ? '' : ` · ${formatMoney({ currency, amount: label.amountMinor })}`}
    </AppText>)}</View>
    {rows.some((row) => row.refusedForTime) ? <AppText testID="register-refused-time">
      {`The store refused ${rows.length === 1 ? 'this update for its' : 'some of these updates for their'} time. Check this till's date and time.`}
    </AppText> : null}
    {failed ? <AppText>Couldn't retry. Try again.</AppText> : null}
  </Notice>
  {scope && finalIds.length > 0 ? <Button testID="register-refused-set-aside" variant="secondary" size="sm" onPress={() => setAside(scope, finalIds)}>
    <Text>Set aside on this device</Text>
  </Button> : null}</>;
}
