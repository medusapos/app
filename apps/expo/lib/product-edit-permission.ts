import { useEffect, useState } from 'react';
import { PRODUCT_EDIT_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

/** One read of GET /tally/v1/permissions: whether the signed-in user may edit product prices. Never throws; false on any failure. */
export async function readEditProducts(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<boolean> {
  if (!(pluginContract >= PRODUCT_EDIT_PLUGIN_CONTRACT)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const body = await Promise.race([
      fetchImpl(`${session.baseUrl}/tally/v1/permissions`, { method: 'GET', headers: authHeaders(session.token), signal: controller.signal })
        .then(response => response.ok ? response.json() : null),
      new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
    ]);
    return body?.permissions?.editProducts === true;
  } catch {
    return false;
  } finally { clearTimeout(timer); }
}

/** The read for this session's store, token and plugin contract, once each; false until it answers, and an earlier session's answer is ignored. */
export function useEditProducts(session: Session | null | undefined): boolean {
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const contract = session?.capabilities?.pluginContract ?? 0;
  const key = baseUrl && token ? JSON.stringify([baseUrl, token, contract]) : null;
  const [answer, setAnswer] = useState<{ key: string; value: boolean } | null>(null);
  useEffect(() => {
    if (!baseUrl || !token) return;
    let active = true;
    const read = JSON.stringify([baseUrl, token, contract]);
    void readEditProducts({ baseUrl, token }, contract).then((value) => { if (active) setAnswer({ key: read, value }); });
    return () => { active = false; };
  }, [baseUrl, token, contract]);
  return answer !== null && answer.key === key && answer.value;
}
