type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);
const OWNERS = ['items', 'shipping_methods'] as const;

// The connector's own grouping of tax lines; it refuses an order with any other kind of rate.
const groupOf = ({ code, rate }: Row) => (typeof rate === 'number' && Number.isFinite(rate) ? JSON.stringify([text(code), rate]) : undefined);

/** The raw Medusa order without the tax names that differ inside one code and rate; the order itself when none do. */
export function withoutClashingTaxNames(order: unknown): unknown {
  if (!isRow(order)) return order;
  const names = new Map<string, string | null>();
  const clashing = new Set<string>();
  for (const line of OWNERS.flatMap((key) => rows(order[key])).flatMap((owner) => rows(owner.tax_lines))) {
    const group = groupOf(line);
    if (group === undefined) continue;
    const name = text(line.description);
    if (!names.has(group)) names.set(group, name);
    else if (names.get(group) !== name) clashing.add(group);
  }
  if (clashing.size === 0) return order;
  const unnamed = (line: unknown) => (isRow(line) && clashing.has(groupOf(line) ?? '') ? { ...line, description: null } : line);
  const cleaned = (owner: unknown) => (isRow(owner) && Array.isArray(owner.tax_lines) ? { ...owner, tax_lines: owner.tax_lines.map(unnamed) } : owner);
  const result = { ...order };
  for (const key of OWNERS) {
    const owners = order[key];
    if (Array.isArray(owners)) result[key] = owners.map(cleaned);
  }
  return result;
}

function cleanBody(body: unknown): unknown {
  if (!isRow(body)) return body;
  return {
    ...body,
    ...(Array.isArray(body.orders) ? { orders: body.orders.map(withoutClashingTaxNames) } : {}),
    ...(isRow(body.order) ? { order: withoutClashingTaxNames(body.order) } : {}),
  };
}

// A store's address may have a path of its own before /admin.
const ORDERS_PATH = /\/admin\/orders(\/[^/]+)?$/;

/** A fetch whose admin order answers come without clashing tax names. Without `request`, each call uses the global fetch of that moment. */
export function orderTaxNamesFetch(request?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await (request ?? globalThis.fetch)(input, init);
    const { url, method } = typeof input === 'object' && 'url' in input ? input : { url: String(input), method: init?.method ?? 'GET' };
    // The base is only for an address without a host, which URL refuses alone.
    if (!response.ok || method.toUpperCase() !== 'GET' || !ORDERS_PATH.test(new URL(url, 'http://localhost').pathname)) return response;
    const { json } = response;
    response.json = async () => cleanBody(await json.call(response));
    return response;
  };
}
