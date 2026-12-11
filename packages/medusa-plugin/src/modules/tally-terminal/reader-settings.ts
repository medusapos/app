import type { MedusaContainer } from '@medusajs/framework/types'
import { Modules } from '@medusajs/framework/utils'
import type { TerminalOptions } from './config'

export const READER_SETTINGS_KEY = 'tally_terminal'
export type ReaderSettings = { readerIds?: string[]; defaultReaderId?: string; lockToDefault?: boolean }
type Invalid = { ok: false; problem: string }

export function parseReaderSettings(value: unknown): { ok: true; settings: ReaderSettings } | Invalid {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return { ok: false, problem: 'Reader settings must be a plain object.' }
  }
  for (const key of Object.keys(value)) {
    if (!['readerIds', 'defaultReaderId', 'lockToDefault'].includes(key)) return { ok: false, problem: `Unknown setting: ${key}` }
  }
  const { readerIds, defaultReaderId, lockToDefault } = value as Record<string, unknown>
  const settings: ReaderSettings = {}
  const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 255
  if (readerIds != null) {
    if (!Array.isArray(readerIds) || readerIds.length > 50 || !Array.from(readerIds).every(validId)) {
      return { ok: false, problem: 'readerIds must contain at most 50 non-empty strings of at most 255 characters.' }
    }
    if (!readerIds.length) return { ok: false, problem: 'readerIds is empty; leave it out to allow every reader at the location' }
    if (new Set(readerIds).size !== readerIds.length) return { ok: false, problem: 'readerIds contains a duplicate.' }
    settings.readerIds = readerIds
  }
  if (defaultReaderId != null) {
    if (!validId(defaultReaderId)) return { ok: false, problem: 'defaultReaderId must be a non-empty string of at most 255 characters.' }
    if (settings.readerIds && !settings.readerIds.includes(defaultReaderId)) return { ok: false, problem: 'defaultReaderId is not in readerIds.' }
    settings.defaultReaderId = defaultReaderId
  }
  if (lockToDefault != null && typeof lockToDefault !== 'boolean') return { ok: false, problem: 'lockToDefault must be a boolean.' }
  if (lockToDefault) {
    if (!settings.defaultReaderId) return { ok: false, problem: 'lockToDefault needs a defaultReaderId.' }
    settings.lockToDefault = true
  }
  return { ok: true, settings }
}

export async function readerSettings(container: MedusaContainer, options: TerminalOptions): Promise<
  { ok: true; source: 'store' | 'options'; settings: ReaderSettings } | Invalid
> {
  const [store] = await container.resolve(Modules.STORE).listStores({}, { select: ['id', 'metadata'], order: { created_at: 'ASC' }, take: 1 })
  const stored = store?.metadata?.[READER_SETTINGS_KEY]
  if (stored == null) {
    const { readerIds, defaultReaderId, lockToDefault } = options
    return { ok: true, source: 'options', settings: {
      ...(readerIds != null && { readerIds }), ...(defaultReaderId != null && { defaultReaderId }), ...(lockToDefault && { lockToDefault }),
    } }
  }
  const parsed = parseReaderSettings(stored)
  return parsed.ok ? { ...parsed, source: 'store' } : { ok: false, problem: `The store's tally_terminal reader settings are invalid: ${parsed.problem}` }
}

export function withReaderSettings({ providerId, locationId }: TerminalOptions, settings: ReaderSettings): TerminalOptions {
  return { providerId, locationId, ...settings }
}
