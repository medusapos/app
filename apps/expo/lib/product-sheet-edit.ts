import { useEffect, useMemo } from 'react';
import type { ProductEditField, ProductEditSnapshot, ProductEditTarget } from '@tallyui/core';
import type { ProductEditCell, ProductEditController, ProductEditNotice } from '@tallyui/pos';

/** One controller's share of the product sheet: the target it reads and the fields it shows and saves there. */
export interface ProductSheetPart {
  /** Null while the user may not edit these fields or the store is out of reach. The part is then absent and never read. */
  controller: ProductEditController | null;
  target: ProductEditTarget | null;
  fields: readonly ProductEditField[];
}

const BLANK: ProductEditCell = { phase: 'idle', snapshot: null, notice: null };

/** Only the fields each part owns. TallyUI shows every other field as text. */
function joinSnapshots(shares: readonly { snapshot: ProductEditSnapshot | null; fields: readonly ProductEditField[] }[]): ProductEditSnapshot | null {
  const read = shares.filter(({ snapshot }) => snapshot);
  if (!read.length) return null;
  const own = (from: object | null | undefined, fields: readonly ProductEditField[]) =>
    Object.entries(from ?? {}).filter(([field]) => (fields as readonly string[]).includes(field));
  const readOnly = read.flatMap(({ snapshot, fields }) => own(snapshot?.readOnly, fields));
  return Object.fromEntries([...read.flatMap(({ snapshot, fields }) => own(snapshot, fields)),
    ...(readOnly.length ? [['readOnly', Object.fromEntries(readOnly)]] : [])]);
}

/**
 * Joins the edit controllers behind the product sheet into the one it takes. Each keeps its own permission, target,
 * reads and saves. `sheetTarget` is the target the sheet sees; without a present part the sheet is read-only.
 * Pass the same number of parts on every render.
 */
export function useProductSheetEdit(parts: readonly ProductSheetPart[], sheetTarget: ProductEditTarget | null): ProductEditController {
  const shares = parts.map(({ controller, target, fields }) => {
    const cell = controller && target ? controller.stateOf(target) : null;
    return { controller, target, fields, cell, snapshot: cell?.snapshot ?? null };
  });
  // The same object while the parts' snapshots are the same: a new one would clear what is being typed.
  const snapshot = useMemo(() => joinSnapshots(shares),
    [...shares.map((share) => share.snapshot), shares.map(({ fields }) => fields.join()).join('|')]);
  const present = shares.flatMap(({ controller, target, fields, cell }) => controller && target && cell ? [{ controller, target, fields, cell }] : []);
  const owner = (field: ProductEditField) => present.find(({ fields }) => fields.includes(field));

  const inPhase = (phase: ProductEditCell['phase']) => present.some(({ cell }) => cell.phase === phase);
  const phase = (['reading', 'saving', 'open'] as const).find(inPhase) ?? 'idle';
  // With nothing left to edit, the failed reads are one message, on the field the sheet shows with 'Read again'.
  const failed: ProductEditNotice[] = phase === 'idle' ? present.flatMap(({ cell }) =>
    cell.notice?.kind === 'read_failed' || cell.notice?.kind === 'refused' ? [cell.notice] : []) : [];
  const failure: ProductEditNotice | null = failed.length ? { ...failed[0], field: 'name' } : null;
  const notices = present.flatMap(({ cell }) => [...(cell.earlierNotices ?? []), ...(cell.notice ? [cell.notice] : [])])
    .filter((notice) => !failed.includes(notice));
  if (failure) notices.push(failure);
  const earlierNotices = notices.slice(0, -1);
  // The sheet opens a wholly blank session. Reopen individual blank parts here to preserve the other drafts.
  const unread = present.filter(({ cell }) => cell.phase === 'idle' && !cell.notice);
  const blank = unread.length === present.length;
  useEffect(() => {
    if (!sheetTarget || blank) return;
    for (const { controller, target, fields } of unread) controller.open(target, fields[0]);
  });
  const cell: ProductEditCell = blank ? BLANK
    : { phase, snapshot, notice: notices.at(-1) ?? null, ...(earlierNotices.length ? { earlierNotices } : {}) };

  return {
    targetOf: () => present.length ? sheetTarget : null,
    stateOf: () => cell,
    open(_, field) {
      // The sheet opens its target by the field 'name', whichever fields it can edit.
      const opened = field === 'name' ? present : present.filter(({ fields }) => fields.includes(field));
      for (const { controller, target, fields } of opened) controller.open(target, field === 'name' ? fields[0] : field);
    },
    commit(_, field, to) {
      const part = owner(field);
      part?.controller.commit(part.target, field, to);
    },
    dismiss(_, notice) {
      for (const { controller, target, cell } of present) {
        if (!notice) controller.dismiss(target);
        else if (notice === failure) {
          if (cell.notice && failed.includes(cell.notice)) controller.dismiss(target, cell.notice);
        } else if (cell.notice === notice || cell.earlierNotices?.includes(notice)) controller.dismiss(target, notice);
      }
    },
  };
}
