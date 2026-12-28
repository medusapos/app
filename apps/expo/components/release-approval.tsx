import { useState } from 'react';
import { requestReleaseApproval, type Approval } from '../lib/approval';
import { RELEASE_APPROVAL_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { ApprovalDialog } from './register-close';

const RELEASE_TEXTS = { context: "A manager's admin login approves the release.", offlineText: 'Connect to approve the release.' };

// Callers pass online because the sale screen publishes the catalogue snapshot that useStoreOffline reads.
export function useReleaseApproval(online: boolean) {
  const { session } = useSession();
  const [pending, setPending] = useState<{ resolve: (result: Approval | null) => void; texts: typeof RELEASE_TEXTS } | null>(null);
  /** The same dialog and request with the caller's own texts; the caller checks the contract and the network first. */
  const ask = (texts = RELEASE_TEXTS) => new Promise<Approval | null>((resolve) => setPending({ resolve, texts }));
  const approve = session && (session.capabilities?.pluginContract ?? 0) >= RELEASE_APPROVAL_PLUGIN_CONTRACT && online && defaultStorage()
    ? () => ask() : undefined;
  const dialog = pending && session ? <ApprovalDialog baseUrl={session.baseUrl} online={online} remember={false} {...pending.texts}
    request={(email, password, signal) => requestReleaseApproval(session.baseUrl, session.token, { email, password }, { signal })}
    onResult={(result) => { setPending(null); pending.resolve(result); }} /> : null;
  return { approve, ask, dialog };
}
