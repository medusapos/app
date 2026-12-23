import { useState } from 'react';
import { CAMERA_HEIGHT_RANGE } from './scanner-settings';
import type { SessionStorage } from './session';

const isHeight = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
  && value >= CAMERA_HEIGHT_RANGE[0] && value <= CAMERA_HEIGHT_RANGE[1];

export function useCameraHeight(storage: SessionStorage | null, baseUrl: string, email: string, fallback: number) {
  const key = `medusapos.camera-height.${baseUrl}.${email.trim().toLowerCase()}`;
  function read() {
    let value: unknown;
    try { value = JSON.parse(storage?.getItem(key) ?? 'null'); } catch { /* use the till height */ }
    return { key, storage, height: isHeight(value) ? value : null };
  }
  const [saved, setSaved] = useState(read);
  let current = saved;
  if (saved.key !== key || saved.storage !== storage) {
    current = read();
    setSaved(current);
  }
  const height = current.height ?? fallback;
  function save(value: number) {
    const next = Math.round(value);
    if (!isHeight(next) || next === height) return;
    try { storage?.setItem(key, JSON.stringify(next)); } catch { /* keep the dragged height for this session */ }
    setSaved({ key, storage, height: next });
  }
  return { height, save };
}
