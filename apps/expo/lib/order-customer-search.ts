import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectorUnauthorizedError, type SyncContext, type TallyConnector } from '@tallyui/core';
import { matchesWords } from './search-words';

// A pill menu's worth of customers; the connector caps the limit at 50.
export const ORDER_CUSTOMER_SEARCH_LIMIT = 20;
export type CustomerOption = { value: string; label: string; email?: string };

export function customerPillOptions(local: CustomerOption[], query: string, found: CustomerOption[] | undefined,
  picked: CustomerOption | undefined): CustomerOption[] {
  const needle = query.trim();
  const options = needle ? [...(found ?? [])] : local;
  if (needle) {
    const listed = new Set(options.map(({ value }) => value));
    for (const option of local) {
      if (!listed.has(option.value) && matchesWords(needle, [option.label, option.email])) {
        options.push(option);
        listed.add(option.value);
      }
    }
  }
  const entries = picked && !options.some(({ value }) => value === picked.value) ? [...options, picked] : options;
  return entries.map(({ value, label }) => ({ value, label }));
}

export function useOrderCustomerSearch(connector: TallyConnector, context: SyncContext, offered: boolean, online: boolean, onUnauthorized: () => void): {
  onSearch: ((text: string) => void) | undefined; query: string; found: CustomerOption[] | undefined; labelOf: (id: string) => string | undefined;
} {
  const [query, setQuery] = useState('');
  const [answer, setAnswer] = useState<{ connector: TallyConnector; context: SyncContext; options: CustomerOption[] }>();
  const request = useRef(0);
  const labels = useRef(new Map<string, string>());
  const labelOf = useCallback((id: string) => labels.current.get(id), []);
  const onSearch = offered ? setQuery : undefined;
  const searchCustomers = offered && online ? connector.searchCustomers : undefined;
  // Like v2's customer select, keep the last matches while the next search answers.
  const found = searchCustomers && query.trim() && answer?.connector === connector && answer.context === context ? answer.options : undefined;
  if (answer && !found) setAnswer(undefined);

  useEffect(() => {
    const current = ++request.current;
    const text = query.trim();
    if (!text || !searchCustomers) return;
    const timer = setTimeout(async () => {
      try {
        const customers = connector.searchCustomersPage
          ? (await connector.searchCustomersPage(context, text, { limit: ORDER_CUSTOMER_SEARCH_LIMIT, page: 1 })).customers
          : await searchCustomers(context, text, { limit: ORDER_CUSTOMER_SEARCH_LIMIT });
        if (current !== request.current) return;
        const options = customers.map(customer => ({ value: customer.id, label: customer.name || customer.email || customer.id }));
        for (const { value, label } of options) labels.current.set(value, label);
        setAnswer({ connector, context, options });
      } catch (error) {
        if (current !== request.current) return;
        setAnswer(undefined);
        if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
      }
    }, 250);
    return () => { clearTimeout(timer); ++request.current; };
  }, [connector, context, searchCustomers, query, onUnauthorized]);

  return { onSearch, query: offered ? query : '', found, labelOf };
}
