// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReplaySubject } from 'rxjs';
import type { Closure, RegisterCommand } from '@tallyui/pos';
import { closureContext } from '../components/register-close';
import { RegisterStrip } from '../components/register-strip';
import type { RegisterContextValue } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useLastClosureFigures } from '../lib/use-last-closure-figures';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, usePathname: () => '/reports' }));
// The order store's collections are streams here, so a test decides when the command rows arrive.
vi.mock('@tallyui/pos', async (original) => ({ ...await original<typeof import('@tallyui/pos')>(), watchFresh: (collection: unknown) => collection }));

const session: Session = { baseUrl: 'https://strip.test', email: 'ana@store.test', token: 'token', capabilities: { orderCreate: 1, pluginContract: 16 } };
const now = '2026-12-11T14:30:00Z';
const own = (overrides: Partial<Closure> = {}): Closure => ({ id: 'c7', session_id: 's', register_id: 'reg', store_key: session.baseUrl,
  business_day: '2026-12-11', number: 7, opened_at: now, closed_at: now, till_expected: { cash: 10000 }, expected: { cash: 10000 },
  counted: { cash: 9800 }, variance: { cash: -200 }, period_sales_total_minor: 0, period_refunds_total_minor: 0,
  perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
  software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0, ...overrides });
const correction = (id: number, type: string, figures: object) => ({ id, type, createdAt: `2026-12-11T15:0${id}:00Z`,
  actor: { id: 'admin', name: 'Admin' }, approver: null, reason: 'Again', figures });
const recount = (id: number, cash: number) => correction(id, 'recount', { counted: { cash } });
const answer = (overrides: object = {}, id = 'c7') => ({ closureId: id, number: 7, registerId: 'reg', sessionId: 's', openedAt: now, closedAt: now,
  unsyncedCount: 0, tillExpected: { cash: 10000 }, expected: { cash: 10000 }, counted: { cash: 9800 }, variance: { cash: -200 }, ...overrides });
const recounted = { correctionsCount: 1, corrections: [recount(1, 10100)] };

let requests: { url: string; reply: (closure: object | null, status?: number) => Promise<void> }[];
type Orders = Parameters<typeof useLastClosureFigures>[3];
let commands: ReplaySubject<Partial<RegisterCommand>[]>;
let orders: Orders;
beforeEach(() => {
  requests = [];
  commands = new ReplaySubject(1);
  orders = { database: { collections: { register_commands: commands } } } as unknown as Orders;
  vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((resolve) => {
    requests = [...requests, { url, reply: (closure, status = closure ? 200 : 404) =>
      act(async () => { resolve(Response.json({ closure }, { status })); }) }];
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

type Props = { session?: Session; lastClosure?: Closure | null; active?: boolean; register?: object; store?: Orders };
function Strip({ session: signedIn = session, lastClosure = own(), active = true, register, store = orders }: Props) {
  const lastFigures = useLastClosureFigures(signedIn, lastClosure, active, store);
  return <RegisterStrip ctx={closureContext('EUR', { name: 'Shop' })} lastFigures={lastFigures}
    register={{ session: null, expected: {}, salesCount: 0, movements: [], lastClosure, ...register } as unknown as RegisterContextValue['register']} />;
}
function mount(props: Props = {}) {
  const view = render(<Strip {...props} />);
  return (next: Props) => view.rerender(<Strip {...props} {...next} />);
}
const shown = () => [screen.getByTestId('register-strip-last-closure').textContent!.split(' · ').at(-1),
  screen.queryByTestId('register-strip-closed-figures')?.textContent ?? null];
const chips = (expected: string, counted: string, result: string) => `Expected€${expected}·Counted€${counted}=Drawer result${result}`;
const asFiled = ['€2.00 short', chips('100.00', '98.00', '€2.00 short')];
const asRecounted = ['€1.00 over', chips('100.00', '101.00', '€1.00 over')];
const card = { expected: { cash: 10000, card: 500 }, counted: { cash: 9800, card: 400 }, variance: { cash: -200, card: -100 } };
const cardUncounted = { expected: { cash: 10000, card: 500 }, counted: { cash: 9800 } };
const cashUncounted = { expected: { cash: 10000, card: 500 }, counted: { card: 500 }, variance: { card: 0 } };

it.each<[string, object | null, (string | null)[], Props?]>([
  ['2: the same figures', answer(), asFiled],
  ['3: a recount', answer(recounted), asRecounted],
  ['4: two recounts, the last one counts', answer({ correctionsCount: 2, corrections: [recount(2, 10000), recount(1, 10100)] }),
    ['Exact', chips('100.00', '100.00', 'Exact')]],
  ['5: the store expects another amount', answer({ expected: { cash: 10500 }, variance: { cash: -700 } }),
    ['€7.00 short', chips('105.00', '98.00', '€7.00 short')]],
  ['6: a late cash refund', answer({ correctionsCount: 1, corrections: [correction(1, 'late_refund', { expected_delta: { cash: -400 } })] }),
    ['€2.00 over', chips('96.00', '98.00', '€2.00 over')]],
  ['7: a card tender counted short', answer({ ...card, ...recounted }), ['Exact', asRecounted[1]], { lastClosure: own(card) }],
  ['7: a card tender never counted adds nothing, as in the row', answer({ ...cardUncounted, ...recounted }), asRecounted,
    { lastClosure: own(cardUncounted) }],
  ['8: the register is open again', answer(recounted), ['€1.00 over', null], { register: { session: { status: 'open', opened_at_gmt: now } } }],
  ['9: a blind register', answer(recounted), ['€1.00 over', null], { register: { blind: true } }],
  ['13: more corrections than the store sent', answer({ correctionsCount: 2, corrections: [recount(1, 10100)] }), asFiled],
  ['14: not in the store yet', null, asFiled],
  ['rule 7: cash was not counted', answer({ ...cashUncounted, correctionsCount: 1,
    corrections: [correction(1, 'late_refund', { expected_delta: { card: -100 } })] }), ['€1.00 over', null], { lastClosure: own(cashUncounted) }],
  ['rule 7: the store withheld its expected', answer({ expected: undefined, tillExpected: { cash: 9000 } }), asFiled],
  ['rule 6: an answer for another closure', answer(recounted, 'c6'), asFiled],
])('row %s', async (_name, closure, expected, props = {}) => {
  const lastClosure = props.lastClosure ?? own();
  const before = structuredClone(lastClosure);
  mount({ ...props, lastClosure });
  await requests[0].reply(closure);
  expect(shown()).toEqual(expected);
  expect(requests.map(({ url }) => url)).toEqual(['https://strip.test/tally/v1/closures/c7']);
  expect(lastClosure).toEqual(before);
});

it('row 1: shows the till\'s own figures without an answer, and asks nothing offline, on an old contract or without a closure', () => {
  mount();
  expect(shown()).toEqual(asFiled);
  expect(requests).toHaveLength(1);
  cleanup();
  mount({ active: false });
  expect(shown()).toEqual(asFiled);
  cleanup();
  mount({ session: { ...session, capabilities: { orderCreate: 1, pluginContract: 15 } } });
  expect(shown()).toEqual(asFiled);
  cleanup();
  mount({ lastClosure: null });
  expect(screen.queryByTestId('register-strip-last-closure')).toBeNull();
  expect(requests).toHaveLength(1);
});

it('rows 10 to 12: a recount stays offline, during a new read, after a failed one and after an older answer', async () => {
  const update = mount();
  update({ active: false });
  update({ active: true });
  await requests[1].reply(answer(recounted));
  expect(shown()).toEqual(asRecounted);
  await requests[0].reply(answer()); // the first read answers last
  expect(shown()).toEqual(asRecounted);
  for (const [closure, status] of [[null, 500], [null, 404], [answer(), 200], [answer({ correctionsCount: 1, corrections: [] }), 200]] as const) {
    update({ active: false });
    expect(shown()).toEqual(asRecounted);
    update({ active: true });
    expect(shown()).toEqual(asRecounted);
    await requests.at(-1)!.reply(closure, status);
    expect(shown()).toEqual(asRecounted);
  }
  expect(requests).toHaveLength(6);
});

it('row 12: an answer that counts fewer corrections is older, also when it lists as many', async () => {
  const update = mount();
  await requests[0].reply(answer({ correctionsCount: 2, corrections: [recount(1, 10100)] }));
  expect(shown()).toEqual(asFiled);
  update({ active: false });
  update({ active: true });
  await requests[1].reply(answer(recounted));
  expect(shown()).toEqual(asFiled);
});

it('row 15: the next closure shows its own figures at once, and a late answer for the one before changes nothing', async () => {
  const update = mount();
  await requests[0].reply(answer(recounted));
  const next = own({ id: 'c8', number: 8, counted: { cash: 10300 }, variance: { cash: 300 } });
  const figures = ['€3.00 over', chips('100.00', '103.00', '€3.00 over')];
  update({ active: false });
  update({ active: true });
  update({ lastClosure: next });
  expect(shown()).toEqual(figures);
  await requests[1].reply(answer(recounted));
  expect(shown()).toEqual(figures);
  expect(requests.map(({ url }) => url.split('/').at(-1))).toEqual(['c7', 'c7', 'c8']);
});

it.each([['cashier', { email: 'ben@store.test', token: 'other' }], ['store', { baseUrl: 'https://other.test' }]])(
  'rule 6: another %s never sees an answer read before', async (_name, change) => {
    const update = mount();
    await requests[0].reply(answer(recounted));
    update({ active: false });
    update({ active: true });
    update({ session: { ...session, ...change } });
    expect(shown()).toEqual(asFiled);
    await requests[1].reply(answer(recounted));
    expect(shown()).toEqual(asFiled);
  });

const submit = (syncStatus: RegisterCommand['syncStatus'], id = 'c7') => act(() => commands.next([
  { key: `closure.submit:${id}`, type: 'register.closure.submit', payload: { closureId: id }, syncStatus }]));
const asked = () => requests.map(({ url }) => url.split('/').at(-1));
const corrected = answer({ expected: { cash: 10500 }, variance: { cash: -700 } });
const asCorrected = ['€7.00 short', chips('105.00', '98.00', '€7.00 short')];

it('A1: asks once more when the closing command reaches the store after a "not found"', async () => {
  mount();
  submit('pending');
  await requests[0].reply(null);
  expect(asked()).toEqual(['c7']);
  submit('applied');
  expect(asked()).toEqual(['c7', 'c7']);
  expect(shown()).toEqual(asFiled);
  await requests[1].reply(corrected);
  expect(shown()).toEqual(asCorrected);
  submit('applied');
  expect(asked()).toEqual(['c7', 'c7']);
});

it.each([['A2: "not found"', null, 2], ['A3: the closure', corrected, 1]])(
  '%s, on a read that was open when the command was applied', async (_name, first, reads) => {
    mount();
    submit('applied');
    expect(requests).toHaveLength(1);
    await requests[0].reply(first);
    expect(requests).toHaveLength(reads);
    await requests.at(-1)!.reply(corrected);
    expect(shown()).toEqual(asCorrected);
    expect(requests).toHaveLength(reads);
  });

it.each([['A4: the closure', corrected, 1, asCorrected], ['A5: "not found" twice', null, 2, asFiled]])(
  '%s, with the command applied at mount', async (_name, reply, reads, figures) => {
    submit('applied');
    mount();
    expect(requests).toHaveLength(1);
    await requests[0].reply(reply);
    await requests.at(-1)!.reply(reply);
    submit('applied');
    expect(requests).toHaveLength(reads);
    expect(shown()).toEqual(figures);
  });

it('A5: a second "not found" is the last extra read, also after a return to Reports', async () => {
  submit('applied');
  const update = mount();
  await requests[0].reply(null);
  await requests[1].reply(null);
  update({ active: false });
  update({ active: true });
  await requests[2].reply(null);
  expect(requests).toHaveLength(3);
});

it.each<[string, number, RegisterCommand['syncStatus'][], string, Props?]>([
  ['A6: the command is pending, then rejected', 404, ['pending', 'rejected'], 'c7'],
  ['A7: the first read failed', 500, ['applied'], 'c7'],
  ["A9: another closure's command is applied", 404, ['applied'], 'c6'],
  ['A11: no order store', 404, ['applied'], 'c7', { store: null }],
])('%s: no second read', async (_name, status, statuses, id, props) => {
  mount(props);
  await requests[0].reply(null, status);
  statuses.forEach((syncStatus) => submit(syncStatus, id));
  expect(requests).toHaveLength(1);
  expect(shown()).toEqual(asFiled);
});

it.each([['brings the closure', corrected, 2], ['is "not found" too', null, 3]])('A8: asks nothing while Reports is away; the read on return %s', async (_name, reply, reads) => {
  const update = mount();
  await requests[0].reply(null);
  update({ active: false });
  submit('applied');
  expect(requests).toHaveLength(1);
  update({ active: true });
  await requests[1].reply(reply);
  expect(requests).toHaveLength(reads);
  await requests.at(-1)!.reply(corrected);
  expect(shown()).toEqual(asCorrected);
});

it.each([['A10', false, ['c7', 'c8', 'c8']], ['A10 after an extra read for the one before', true, ['c7', 'c7', 'c8', 'c8']]])(
  '%s: the next closure gets its own extra read', async (_name, before, ids) => {
    const update = mount();
    await requests[0].reply(null);
    if (before) {
      submit('applied');
      await requests[1].reply(null);
    }
    update({ lastClosure: own({ id: 'c8', number: 8 }) });
    await requests.at(-1)!.reply(null);
    submit('applied', 'c8');
    expect(asked()).toEqual(ids);
    await requests.at(-1)!.reply({ ...corrected, closureId: 'c8' });
    expect(shown()).toEqual(asCorrected);
    expect(asked()).toEqual(ids);
  });

it('an old contract asks nothing, so the extra read is still there once the contract is known', async () => {
  submit('applied');
  const update = mount({ session: { ...session, capabilities: { orderCreate: 1, pluginContract: 15 } } });
  expect(requests).toHaveLength(0);
  update({ session });
  await requests[0].reply(null);
  expect(requests).toHaveLength(2);
});
