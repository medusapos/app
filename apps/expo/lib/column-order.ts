import type { SessionStorage } from './session';

// Keep known ids in stored order without repeats; insert missing columns at their default indices.
export function loadColumnOrder<Id extends string>(storage: SessionStorage | null, key: string, defaults: Id[]): Id[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
    if (!Array.isArray(value)) return defaults;
    const order = defaults.filter((id) => value.includes(id)).sort((first, second) => value.indexOf(first) - value.indexOf(second));
    defaults.forEach((id, index) => { if (!order.includes(id)) order.splice(index, 0, id); });
    return order;
  } catch { return defaults; }
}

export function moveColumn<Id extends string>(order: Id[], id: Id, to: number): Id[] {
  if (!order.includes(id)) return order;
  const next = order.filter((other) => other !== id);
  next.splice(Math.max(0, Math.min(to, order.length - 1)), 0, id);
  return next;
}

// A dragged row lands after every other row whose centre its moved centre has passed.
export function columnDropIndex(rows: { y: number; height: number }[], from: number, dy: number): number {
  const centre = rows[from].y + rows[from].height / 2 + dy;
  return rows.filter((row, index) => index !== from && row.y + row.height / 2 < centre).length;
}
