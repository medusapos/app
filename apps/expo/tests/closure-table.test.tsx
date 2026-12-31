// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Badge, TableCell, TableRow, Text as TableText } from '@tallyui/components';
import { formatClosureDate } from '@tallyui/pos';
import { ClosureTable } from '../components/closure-table';
import { closureContext } from '../components/register-close';
import type { ClosureTableRow } from '../lib/reports';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('@tallyui/components', async (importOriginal) => {
  const components = await importOriginal<typeof import('@tallyui/components')>();
  return { ...components, Badge: vi.fn(components.Badge) };
});
// react-native-web reads the window size from document.documentElement.clientWidth, which jsdom leaves at 0,
// so the width is set here rather than through window.innerWidth.
const viewport = vi.hoisted(() => ({ width: 1024 }));
vi.mock('react-native', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-native')>(),
  useWindowDimensions: () => ({ width: viewport.width, height: 768, scale: 1, fontScale: 1 }),
}));

const ctx = closureContext('EUR', { name: 'Test shop' });
const time = (value: string) => formatClosureDate(value, { timezone: ctx.timezone, locale: ctx.locale }).time;
const base = { registerName: 'Register 1', cashierName: 'Ana', salesMinor: 4500 };
const rows: ClosureTableRow[] = [
  { ...base, id: 'c12', number: 12, day: '2026-11-10', openedAt: '2026-11-10T02:40:00Z', closedAt: '2026-11-10T07:43:00Z',
    expectedMinor: 4500, countedMinor: 4500, varianceMinor: 0 },
  { ...base, id: 'c11', number: 11, day: '2026-11-10', openedAt: '2026-11-10T01:00:00Z', closedAt: '2026-11-10T02:30:00Z',
    expectedMinor: 13400, countedMinor: 4400, varianceMinor: -9000 },
  { ...base, id: 'c10', number: 10, day: '2026-11-09', openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z',
    cashierName: '—', expectedMinor: null, countedMinor: null, varianceMinor: null },
];
const onOpen = vi.fn();
const mount = () => render(<ClosureTable rows={rows} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`}
  today="2026-11-10" onOpen={onOpen} openable={(id) => id !== 'c11'} />);

afterEach(() => { cleanup(); onOpen.mockReset(); viewport.width = 1024; });

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

it('gives an openable closure row press and hover feedback', () => {
  mount();
  expect(classes(screen.getByTestId('row-c12-open'))).toEqual(expect.arrayContaining(['active:bg-accent', 'web:hover:bg-accent']));
});

it.each([1024, 400])('shows Corrected only for recounted rows at width %i', (width) => {
  viewport.width = width;
  const entries = [{ ...rows[0], correctionsCount: 1 }, { ...rows[1], correctionsCount: 2 }, { ...rows[2], correctionsCount: 0 },
    { ...rows[2], id: 'legacy' }];
  render(<ClosureTable rows={entries} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  for (const id of ['c12', 'c11']) {
    const cell = screen.getByTestId(`row-${id}-detail`).closest('[role="cell"]')!;
    expect(cell.querySelector(`[data-testid="row-${id}-corrected"]`)?.textContent).toBe('Corrected');
    if (width === 400) expect(screen.getByTestId(`row-${id}-result`).nextElementSibling).toBe(screen.getByTestId(`row-${id}-corrected`));
  }
  for (const id of ['c10', 'legacy']) expect(screen.queryByTestId(`row-${id}-corrected`)).toBeNull();
});

it.each([1024, 400])('shows Unsynced only for unsynced rows, ahead of Corrected, at width %i', (width) => {
  viewport.width = width;
  const entries = [{ ...rows[0], unsynced: true }, rows[1], { ...rows[2], unsynced: true, correctionsCount: 2 }];
  render(<ClosureTable rows={entries} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  expect(screen.getByTestId('row-c12-unsynced').textContent).toBe('Unsynced');
  if (width === 400) expect(screen.getByTestId('row-c12-result').nextElementSibling).toBe(screen.getByTestId('row-c12-unsynced'));
  expect(screen.queryByTestId('row-c11-unsynced')).toBeNull();
  expect(screen.getByTestId('row-c10-unsynced').textContent).toBe('Unsynced');
  expect(screen.queryByTestId('row-c10-corrected')).toBeNull();
});

it('T1: recount presses only the separate row action', () => {
  const onRecount = vi.fn();
  render(<ClosureTable rows={rows} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10"
    onOpen={onOpen} onRecount={onRecount} recountable={(id) => id === 'c12'} />);
  const recount = screen.getByRole('button', { name: 'Recount closure #12' });
  expect(screen.getByTestId('row-c12-open').contains(recount)).toBe(false);
  fireEvent.click(recount);
  expect(onRecount).toHaveBeenCalledWith('c12');
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.queryByTestId('row-c11-recount')).toBeNull();
  expect(within(screen.getByTestId('closures-header')).getAllByRole('columnheader')).toHaveLength(7);
  expect(within(screen.getByTestId('row-c11')).getAllByRole('cell').at(-1)?.textContent).toBe('');
});

it('T2: without the action no row offers recount', () => {
  mount();
  expect(screen.queryAllByTestId(/-recount$/)).toHaveLength(0);
});

it.each([1024, 400])('wraps a long register name in the title instead of cutting it at width %i (v2 closures list)', (width) => {
  viewport.width = width;
  const long = 'Front counter by the north entrance, second till';
  render(<ClosureTable rows={[{ ...rows[0], registerName: long }]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  const title = screen.getByTestId('row-c12-title');
  expect(title.textContent).toBe(`Closure 12 · ${long}`);
  expect(getComputedStyle(title).whiteSpace).not.toBe('nowrap');
});

it('shows each closure as a two-line row with the counted total and the result at the right', () => {
  mount();
  const row = within(screen.getByTestId('row-c12'));
  expect(row.getByTestId('row-c12-title').textContent).toBe('Closure 12 · Register 1');
  expect(row.getByTestId('row-c12-detail').textContent).toBe(`${time(rows[0].openedAt)} → ${time(rows[0].closedAt)} · Ana`);
  expect(row.getByTestId('row-c12-cashier').textContent).toBe('Ana');
  expect(row.getByTestId('row-c12-expected').textContent).toBe(ctx.formatMoney('45.00'));
  expect(row.getByTestId('row-c12-counted').textContent).toBe(ctx.formatMoney('45.00'));
  expect(row.getByTestId('row-c12-variance').textContent).toBe(ctx.formatMoney('0.00'));
  expect(row.getByTestId('row-c12-result').textContent).toBe('Exact');
  expect(screen.getByTestId('row-c11-expected').textContent).toBe(ctx.formatMoney('134.00'));
  expect(screen.getByTestId('row-c11-counted').textContent).toBe(ctx.formatMoney('44.00'));
  expect(screen.getByTestId('row-c11-variance').textContent).toBe(`−${ctx.formatMoney('90.00')}`);
  expect(screen.getByTestId('row-c11-result').textContent).toBe('Short');
  expect(screen.getByTestId('row-c10-expected').textContent).toBe('—');
  expect(screen.getByTestId('row-c10-counted').textContent).toBe('—');
  expect(screen.getByTestId('row-c10-variance').textContent).toBe('—');
  expect(screen.queryByTestId('row-c10-result')).toBeNull();
  expect(screen.getByTestId('row-c10-cashier').textContent).toBe('—');
});

// The badge's tint and the class of its word, as TU's ClosureList draws them: a pale tint, never a solid variant.
const badgeLooks = () => vi.mocked(Badge).mock.calls.map(([{ className, variant, children }]) => {
  const word = children as ReactElement<{ className: string; children: string }>;
  return [word.props.children, className, variant, word.props.className.split(' ').at(-1)];
});

it('shows a positive difference and draws the result badges in pale tints', () => {
  vi.mocked(Badge).mockClear();
  render(<ClosureTable rows={[...rows, { ...rows[0], id: 'over', countedMinor: 4700, varianceMinor: 200 }]} ctx={ctx}
    testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  expect(screen.getByTestId('row-over-variance').textContent).toBe(`+${ctx.formatMoney('2.00')}`);
  expect(screen.getByTestId('row-over-result').textContent).toBe('Over');
  expect(badgeLooks()).toEqual([
    ['Exact', 'bg-muted', undefined, 'text-muted-foreground'], ['Short', 'bg-destructive/15', undefined, 'text-destructive-text'],
    ['Over', 'bg-success/15', undefined, 'text-success'],
  ]);
});

it('draws Corrected in the warning tint', () => {
  vi.mocked(Badge).mockClear();
  render(<ClosureTable rows={[{ ...rows[2], correctionsCount: 1 }]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  expect(screen.getByTestId('row-c10-corrected').textContent).toBe('Corrected');
  expect(badgeLooks()).toEqual([['Corrected', 'self-start bg-warning/15', undefined, 'text-warning-text']]);
});

it('draws Unsynced in the warning tint', () => {
  vi.mocked(Badge).mockClear();
  render(<ClosureTable rows={[{ ...rows[2], unsynced: true }]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10" />);
  expect(badgeLooks()).toEqual([['Unsynced', 'self-start bg-warning/15', undefined, 'text-warning-text']]);
});

it('shows the reconciliation column heads in order and none of the old table cells', () => {
  mount();
  const table = within(screen.getByTestId('closures'));
  expect(within(table.getByTestId('closures-header')).getAllByRole('columnheader').map((head) => head.textContent))
    .toEqual(['Closure', 'Expected', 'Counted', 'Difference', 'Result', '']);
  for (const label of ['Closed', 'Sales']) expect(table.queryByText(label)).toBeNull();
  for (const cell of ['sales', 'closed', 'number', 'register']) expect(screen.queryByTestId(`row-c12-${cell}`)).toBeNull();
});

it('draws the column header above the open-session lead when there are no closures', () => {
  const table = <ClosureTable rows={[]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10"
    todayLead={<TableRow testID="lead"><TableCell><TableText>Open</TableText></TableCell></TableRow>} />;
  render(table);
  expect(within(screen.getByTestId('closures-header')).getAllByRole('columnheader').map((head) => head.textContent))
    .toEqual(['Closure', 'Expected', 'Counted', 'Difference', 'Result']);
  expect(screen.getByTestId('closures-day-2026-11-10-label').textContent).toBe('Today');
  expect(screen.getByTestId('lead')).toBeTruthy();
  expect(screen.queryAllByTestId(/-expected$/)).toHaveLength(0);

  cleanup();
  viewport.width = 400;
  render(table);
  expect(screen.queryByTestId('closures-header')).toBeNull();
  expect(screen.getByTestId('lead')).toBeTruthy();
});

it('keeps the day group rows with their labels and totals', () => {
  mount();
  expect(screen.getByTestId('closures-day-2026-11-10-label').textContent).toBe('Today');
  expect(screen.getByTestId('closures-day-2026-11-10-total')).toBeTruthy();
  expect(screen.getByTestId('closures-day-2026-11-09-label').textContent).toBe('Yesterday');
  expect(screen.getByTestId('closures-day-2026-11-09')).toBeTruthy();
});

it('shows the full weekday and year for an older day and reserves space for the total on a phone', () => {
  viewport.width = 390;
  render(<ClosureTable rows={[rows[1]]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-12" />);
  const label = screen.getByTestId('closures-day-2026-11-10-label');
  expect(label.textContent).toContain('Tuesday');
  expect(label.textContent).toContain('2026');
  expect(classes(screen.getByTestId('closures-day-2026-11-10-total').parentElement!)).toContain('flex-none');
});

it('opens an openable row and gives a refused row no press', () => {
  mount();
  fireEvent.click(screen.getByTestId('row-c12-open'));
  expect(onOpen).toHaveBeenCalledWith('c12');
  expect(screen.queryByTestId('row-c11-open')).toBeNull();
});

it('shows the figures and badges in the title cell on a phone', () => {
  mount();
  expect(screen.getByTestId('row-c12-counted').parentElement).not.toBe(screen.getByTestId('row-c12-variance').parentElement);
  cleanup();
  viewport.width = 400;
  mount();
  expect(screen.queryByTestId('closures-header')).toBeNull();
  expect(screen.getByTestId('row-c12-expected').textContent).toBe(ctx.formatMoney('45.00'));
  expect(screen.getByTestId('row-c12-variance').textContent).toBe(ctx.formatMoney('0.00'));
  expect(screen.getByTestId('row-c12-result').textContent).toBe('Exact');
  expect(screen.getByTestId('row-c11-variance').textContent).toBe(`−${ctx.formatMoney('90.00')}`);
  expect(screen.getByTestId('row-c10-variance').textContent).toBe('—');
  expect(screen.queryByTestId('row-c10-result')).toBeNull();
  expect(screen.getByTestId('row-c11-result').textContent).toBe('Short');
  const counted = screen.getByTestId('row-c12-counted');
  expect(counted.parentElement).toBe(screen.getByTestId('row-c12-variance').parentElement);
  expect(counted.parentElement?.parentElement).toBe(screen.getByTestId('row-c12-title').closest('[role="cell"]'));
});

it('shows a short closure with its figures and one press over the whole row, without Recount, at 767 px', () => {
  viewport.width = 767;
  const onRecount = vi.fn();
  render(<ClosureTable rows={[rows[1]]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10"
    onOpen={onOpen} onRecount={onRecount} recountable={() => true} />);
  expect(screen.queryByTestId('closures-header')).toBeNull();
  const row = within(screen.getByTestId('row-c11'));
  const figures = row.getByTestId('row-c11-expected').parentElement!;
  expect(figures.textContent).toBe(`Expected ${ctx.formatMoney('134.00')} · Counted ${ctx.formatMoney('44.00')} · Difference −${ctx.formatMoney('90.00')}`);
  expect(row.getByTestId('row-c11-detail').nextElementSibling).toBe(figures);
  expect(figures.nextElementSibling?.firstElementChild).toBe(row.getByTestId('row-c11-result'));
  expect(row.getByTestId('row-c11-result').textContent).toBe('Short');
  expect(screen.queryByTestId('row-c11-recount')).toBeNull();
  const open = screen.getByTestId('row-c11-open');
  expect(open.textContent).toContain('›');
  expect(open.contains(screen.getByTestId('row-c11'))).toBe(true);
  fireEvent.click(open);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('c11');
  expect(onRecount).not.toHaveBeenCalled();
});

it.each([768, 1023])('aligns the compact column heads and cells at %i px', (width) => {
  viewport.width = width;
  render(<ClosureTable rows={[rows[1]]} ctx={ctx} testID="closures" rowTestID={(id) => `row-${id}`} today="2026-11-10"
    onOpen={onOpen} onRecount={vi.fn()} recountable={() => true} />);
  const heads = within(screen.getByTestId('closures-header')).getAllByRole('columnheader');
  const row = screen.getByTestId('row-c11');
  const cells = within(row).getAllByRole('cell');
  const widths = ['flex-1', 'w-[100px]', 'w-[100px]', 'w-[100px]', 'w-[80px]', 'w-[24px]', 'w-[88px]'];
  expect(heads).toHaveLength(widths.length);
  expect(cells).toHaveLength(widths.length);
  widths.forEach((size, index) => {
    for (const node of [heads[index], cells[index]]) expect(classes(node)).toEqual(expect.arrayContaining([size, 'px-2']));
  });
  expect(row.textContent).not.toContain('Expected');
});

it('uses the full Counted column at 1024 px', () => {
  viewport.width = 1024;
  mount();
  expect(classes(screen.getByRole('columnheader', { name: 'Counted' }))).toContain('w-32');
  expect(classes(screen.getByTestId('row-c12-counted').parentElement!)).toContain('w-32');
});
