import { useEffect, useMemo, useState } from 'react';
import { PRODUCT_DETAILS_PLUGIN_CONTRACT, PRODUCT_EDIT_PLUGIN_CONTRACT, VARIANT_EDIT_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

type EditPermission = 'allowed' | 'denied' | 'unknown';
// Without editProductDetails it reads as not allowed.
type ProductPermissions = { editProducts: EditPermission; editVariants: EditPermission; editProductDetails?: EditPermission };
const UNKNOWN: ProductPermissions = { editProducts: 'unknown', editVariants: 'unknown', editProductDetails: 'unknown' };

/** One read of GET /tally/v1/permissions. A failed read leaves every permission unknown. */
export async function readProductPermissions(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<ProductPermissions> {
  if (!(pluginContract >= PRODUCT_EDIT_PLUGIN_CONTRACT)) return UNKNOWN;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const result = await Promise.race([
      fetchImpl(`${session.baseUrl}/tally/v1/permissions`, { method: 'GET', headers: authHeaders(session.token), signal: controller.signal })
        .then(async response => response.ok ? { status: response.status, body: await response.json() } : null),
      new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
    ]);
    const permission = (value: unknown): EditPermission => {
      if (value === true) return 'allowed';
      return result?.status === 200 && value === false ? 'denied' : 'unknown';
    };
    const permissions = result?.body?.permissions;
    return {
      editProducts: permission(permissions?.editProducts),
      editVariants: pluginContract >= VARIANT_EDIT_PLUGIN_CONTRACT ? permission(permissions?.editVariants) : 'unknown',
      editProductDetails: pluginContract >= PRODUCT_DETAILS_PLUGIN_CONTRACT ? permission(permissions?.editProductDetails) : 'unknown',
    };
  } catch {
    return UNKNOWN;
  } finally { clearTimeout(timer); }
}

/** Read once per store, token and plugin contract. Ignore answers from earlier sessions. */
export function useProductPermissions(session: Session | null | undefined): ProductPermissions {
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const contract = session?.capabilities?.pluginContract ?? 0;
  const request = useMemo(() => baseUrl && token ? { baseUrl, token, contract } : null, [baseUrl, token, contract]);
  const [answer, setAnswer] = useState<{ request: typeof request; value: ProductPermissions }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    void readProductPermissions(request, request.contract).then((value) => { if (active) setAnswer({ request, value }); });
    return () => { active = false; };
  }, [request]);
  const { editProducts, editVariants, editProductDetails } = answer?.request === request ? answer.value : UNKNOWN;
  return useMemo(() => ({ editProducts, editVariants, editProductDetails }), [editProducts, editVariants, editProductDetails]);
}

export async function readEditProducts(session: Pick<Session, 'baseUrl' | 'token'>, pluginContract: number,
  fetchImpl = globalThis.fetch, timeoutMs = 5000): Promise<EditPermission> {
  return (await readProductPermissions(session, pluginContract, fetchImpl, timeoutMs)).editProducts;
}
