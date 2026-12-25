import { useState } from 'react';
import { requestReleaseApproval, type Approval } from '../lib/approval';
import { RELEASE_APPROVAL_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { useStoreOffline } from './offline-mark';
import { ApprovalDialog } from './register-close';

export function useReleaseApproval() {
  const { session } = useSession();
  const online = !useStoreOffline();
  const [pending, setPending] = useState<{ resolve: (result: Approval | null) => void } | null>(null);
  const approve = session && (session.capabilities?.pluginContract ?? 0) >= RELEASE_APPROVAL_PLUGIN_CONTRACT && online && defaultStorage()
    ? () => new Promise<Approval | null>((resolve) => setPending({ resolve })) : undefined;
  const dialog = pending && session ? <ApprovalDialog baseUrl={session.baseUrl} online={online} remember={false}
    context="A manager's admin login approves the release." offlineText="Connect to approve the release."
    request={(email, password, signal) => requestReleaseApproval(session.baseUrl, session.token, { email, password }, { signal })}
    onResult={(result) => { setPending(null); pending.resolve(result); }} /> : null;
  return { approve, dialog };
}
