export type ReaderForm = { allowed: string[]; defaultReaderId: string; lock: boolean }
export type Settings = { readerIds: string[] | null; defaultReaderId: string | null; lockToDefault: boolean }

export function savedMessage(method: 'PUT' | 'DELETE'): string {
  return method === 'DELETE' ? 'Using the plugin options' : 'Card reader settings saved'
}

export function formFromSettings(settings: Settings | null): ReaderForm {
  return {
    allowed: settings?.readerIds ?? [],
    defaultReaderId: settings?.defaultReaderId ?? '',
    lock: settings?.lockToDefault ?? false,
  }
}

export function bodyFromForm({ allowed, defaultReaderId, lock }: ReaderForm) {
  return {
    ...(allowed.length > 0 && { readerIds: allowed }),
    ...(defaultReaderId && { defaultReaderId }),
    ...(lock && defaultReaderId && { lockToDefault: true }),
  }
}

export function formProblem({ allowed, defaultReaderId, lock }: ReaderForm) {
  if (allowed.length > 50) return 'Allow at most 50 readers, or tick none to allow every reader.'
  if (defaultReaderId && allowed.length && !allowed.includes(defaultReaderId)) return 'Pick a default reader from the allowed readers.'
  if (lock && !defaultReaderId) return 'Locking needs a default reader.'
  return null
}
