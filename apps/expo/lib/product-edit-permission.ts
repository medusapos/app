import { useEffect, useMemo, useState } from 'react';
import { PRODUCT_EDIT_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

type EditPermission = 'allowed' | 'denied' | 'unknown';

/** One read of GET /tally/v1/permissions. A failed read leaves the permission unknown. */
export async function readEditProducts(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<EditPermission> {
  if (!(pluginContract >= PRODUCT_EDIT_PLUGIN_CONTRACT)) return 'unknown';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const result = await Promise.race([
      fetchImpl(`${session.baseUrl}/tally/v1/permissions`, { method: 'GET', headers: authHeaders(session.token), signal: controller.signal })
        .then(async response => response.ok ? { status: response.status, body: await response.json() } : null),
      new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
    ]);
    const value = result?.body?.permissions?.editProducts;
    if (value === true) return 'allowed';
    return result?.status === 200 && value === false ? 'denied' : 'unknown';
  } catch {
    return 'unknown';
  } finally { clearTimeout(timer); }
}

/** Read once per store, token and plugin contract. Ignore answers from earlier sessions. */
export function useEditProducts(session: Session | null | undefined): EditPermission {
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const contract = session?.capabilities?.pluginContract ?? 0;
  const request = useMemo(() => baseUrl && token ? { baseUrl, token, contract } : null, [baseUrl, token, contract]);
  const [answer, setAnswer] = useState<{ request: typeof request; value: EditPermission }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    void readEditProducts(request, request.contract).then((value) => { if (active) setAnswer({ request, value }); });
    return () => { active = false; };
  }, [request]);
  return answer?.request === request ? answer.value : 'unknown';
}
