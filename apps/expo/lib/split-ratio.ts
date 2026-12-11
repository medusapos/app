import type { SessionStorage } from './session';

// v2's ui-settings/initial-settings.json sets pos-products.width: 60.
export const DEFAULT_SPLIT_RATIO = 0.6;

// v2 (pos/index.mdx, "Divider"): the POS remembers the width on this device; one ratio per store.
const PREFIX = 'medusapos.split-ratio.';

const usable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** The products' share of the wide till at `baseUrl` (0..1), or `null` when none is stored or it is unusable. */
export function loadSplitRatio(storage: SessionStorage | null, baseUrl: string): number | null {
  try {
    const raw = storage?.getItem(PREFIX + baseUrl);
    if (raw == null) return null;
    const value: unknown = JSON.parse(raw);
    return usable(value) ? value : null;
  } catch { return null; }
}

/** Stores a finite share within 0..1; anything else, or a storage failure, is ignored. */
export function saveSplitRatio(storage: SessionStorage | null, baseUrl: string, ratio: number): void {
  if (!usable(ratio)) return;
  try { storage?.setItem(PREFIX + baseUrl, JSON.stringify(ratio)); } catch { /* a full or denied storage keeps the default */ }
}
