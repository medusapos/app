import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectorUnauthorizedError, type CustomerPage, type SyncContext, type TallyConnector } from '@tallyui/core';
import { GUEST_CUSTOMER } from './order-filters';
import { matchesWords } from './search-words';

// A pill menu's worth of customers; the connector caps the limit at 50.
export const ORDER_CUSTOMER_SEARCH_LIMIT = 20;
export type CustomerOption = { value: string; label: string; email?: string };
type Answer = { connector: TallyConnector; context: SyncContext; options: CustomerOption[] };

// `more` holds the pages read by scrolling; they come last, so no row already on screen moves.
// `guest`: the store can filter guests, so Guest comes first as in v2.
export function customerPillOptions(local: CustomerOption[], query: string, found: CustomerOption[] | undefined,
  picked: CustomerOption | undefined, more: CustomerOption[] = [], guest = false): { value: string; label: string; secondaryLabel?: string }[] {
  const needle = query.trim();
  const options = new Map<string, CustomerOption>();
  const matches = local.filter(({ label, email }) => !needle || matchesWords(needle, [label, email]));
  const guests = guest && matchesWords(needle, [GUEST_CUSTOMER.label]) ? [GUEST_CUSTOMER] : [];
  for (const option of [...guests, ...(needle && found ? found : []), ...matches, ...more, ...(picked ? [picked] : [])]) {
    if (!options.has(option.value)) options.set(option.value, option);
  }
  const emails = new Map(local.map(({ value, email }) => [value, email]));
  return Array.from(options.values(), ({ value, label, email }) => {
    const secondaryLabel = email || emails.get(value);
    return { value, label, ...(secondaryLabel && secondaryLabel !== label && { secondaryLabel }) };
  });
}

// `noCustomers`: the store's orders are read and name no customer, so an empty field lists nobody (at most Guest, when `guest`).
export function useOrderCustomerSearch(connector: TallyConnector, context: SyncContext, offered: boolean, online: boolean, onUnauthorized: () => void,
  noCustomers = false, guest = false): {
  onSearch: ((text: string) => void) | undefined; onEndReached: (() => void) | undefined; query: string;
  found: CustomerOption[] | undefined; more: CustomerOption[] | undefined; optionOf: (id: string) => CustomerOption | undefined;
} {
  const [query, setQuery] = useState('');
  const [answer, setAnswer] = useState<Answer>();
  const [pages, setPages] = useState<Answer & { query: string }>();
  const request = useRef(0);
  // The page the end of the list asks for: 0 while an answer is on its way and after the last page.
  const nextPage = useRef(0);
  // The read below that doesn't wait for the end of the list: asked since the text, connection or sign-in last changed,
  // whether anything was typed, and the sign-in whose store answered that it has no customers.
  const asked = useRef(false);
  const typed = useRef(false);
  const noneFor = useRef<SyncContext>(undefined);
  const seen = useRef(new Map<string, CustomerOption>());
  const optionOf = useCallback((id: string) => seen.current.get(id), []);
  const onSearch = offered ? setQuery : undefined;
  const searchCustomers = offered && online ? connector.searchCustomers : undefined;
  const searchPage = offered && online ? connector.searchCustomersPage : undefined;
  // Like v2's customer select, keep the last matches while the next search answers.
  const found = searchCustomers && query.trim() && answer?.connector === connector && answer.context === context ? answer.options : undefined;
  if (answer && !found) setAnswer(undefined);
  const more = searchPage && pages?.query === query && pages.connector === connector && pages.context === context ? pages.options : undefined;
  if (pages && !more) setPages(undefined);

  const read = ({ customers, total }: CustomerPage, page: number) => {
    nextPage.current = customers.length < ORDER_CUSTOMER_SEARCH_LIMIT
      || (total !== undefined && page * ORDER_CUSTOMER_SEARCH_LIMIT >= total) ? 0 : page + 1;
    const options = customers.map(({ id, name, email }) => ({ value: id, label: name || email || id, email }));
    for (const option of options) seen.current.set(option.value, option);
    return options;
  };

  useEffect(() => {
    const current = ++request.current;
    const text = query.trim();
    // An empty field has no first answer to wait for: its first page is the list's end.
    nextPage.current = text ? 0 : 1;
    asked.current = false;
    if (text) typed.current = true;
    if (!text || !searchCustomers) return () => { ++request.current; };
    const timer = setTimeout(async () => {
      try {
        const result = connector.searchCustomersPage
          ? await connector.searchCustomersPage(context, text, { limit: ORDER_CUSTOMER_SEARCH_LIMIT, page: 1 })
          : { customers: await searchCustomers(context, text, { limit: ORDER_CUSTOMER_SEARCH_LIMIT }) };
        if (current !== request.current) return;
        setAnswer({ connector, context, options: read(result, 1) });
      } catch (error) {
        if (current !== request.current) return;
        setAnswer(undefined);
        if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
      }
    }, 250);
    return () => { clearTimeout(timer); ++request.current; };
  }, [connector, context, searchCustomers, query, onUnauthorized]);

  const onEndReached = searchPage && (async () => {
    const current = request.current;
    const page = nextPage.current;
    if (!page) return;
    nextPage.current = 0;
    try {
      const result = await searchPage(context, query.trim(), { limit: ORDER_CUSTOMER_SEARCH_LIMIT, page });
      if (current !== request.current) return;
      const options = read(result, page);
      if (page === 1 && !options.length) noneFor.current = context;
      setPages(held => ({ connector, context, query, options: [...(held?.options ?? []), ...options] }));
    } catch (error) {
      if (current !== request.current) return;
      nextPage.current = page;
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
    }
  });
  // TallyUI's list reports its end only when it has a row, so the first page of an empty list is asked for here. Guest is a
  // row, but a list back to Guest alone after a search can be as tall as the search's answer, and then reports nothing.
  useEffect(() => {
    if (!onEndReached || !noCustomers || query.trim() || nextPage.current !== 1 || (guest && !typed.current)
      || asked.current || noneFor.current === context) return;
    asked.current = true;
    void onEndReached();
  }, [connector, context, searchPage, query, onUnauthorized, noCustomers, guest]);
  return { onSearch, onEndReached, query: offered ? query : '', found, more, optionOf };
}
