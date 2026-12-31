// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Closure } from '@tallyui/pos';
import { closureContext } from '../components/register-close';
import { RegisterStrip } from '../components/register-strip';
import type { RegisterContextValue } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useLastClosureFigures } from '../lib/use-last-closure-figures';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, usePathname: () => '/reports' }));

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
beforeEach(() => {
  requests = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((resolve) => {
    requests = [...requests, { url, reply: (closure, status = closure ? 200 : 404) =>
      act(async () => { resolve(Response.json({ closure }, { status })); }) }];
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

type Props = { session?: Session; lastClosure?: Closure | null; active?: boolean; register?: object };
function Strip({ session: signedIn = session, lastClosure = own(), active = true, register }: Props) {
  const lastFigures = useLastClosureFigures(signedIn, lastClosure, active);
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
