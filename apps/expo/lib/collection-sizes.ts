import { useEffect, useRef, useState } from 'react';
import { measureCollectionBytes } from '@tallyui/database';
import type { RxCollection } from 'rxdb';

const RECOMPUTE_DEBOUNCE_MS = 2000;

export function useCollectionSize<T>(collection: RxCollection<T> | null | undefined, count: number | null) {
  const [size, setSize] = useState<number | null>(null);
  const measurement = useRef<Promise<void> | null>(null);
  useEffect(() => {
    setSize(null);
    measurement.current = null;
  }, [collection]);
  useEffect(() => {
    if (!collection || count === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const measure = () => {
      measurement.current = (measurement.current ?? Promise.resolve()).then(async () => {
        if (signal.aborted) return;
        try {
          const { bytes } = await measureCollectionBytes(collection, { signal });
          if (!signal.aborted) setSize(bytes);
        } catch {
          if (!signal.aborted) setSize(null);
        }
      });
    };
    const timer = measurement.current ? setTimeout(measure, RECOMPUTE_DEBOUNCE_MS) : undefined;
    if (timer === undefined) measure();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [collection, count]);
  return collection ? size : null;
}
