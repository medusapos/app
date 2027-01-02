import type { ConfigModule, LoaderOptions } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MODULE_PACKAGE_NAMES, Modules } from '@medusajs/framework/utils'

export function refuseRoles(isInstalled: () => boolean): void {
  if (isInstalled()) throw new Error("This version of the Tally POS plugin doesn't support Medusa's roles yet. Use the version for Medusa 2.21, or turn roles off.")
}

/** Reads the store's final module list; Medusa skips only an entry that is `false` or has `disable`. */
function rolesConfigured(config: Pick<ConfigModule, 'modules'> | undefined): boolean {
  if (!config?.modules) throw new Error("The Tally POS plugin can't read the store's module list, so it can't tell whether roles are on.")
  const names: unknown[] = [Modules.RBAC, MODULE_PACKAGE_NAMES[Modules.RBAC]]
  return Object.entries(config.modules).some(([key, entry]) => {
    const declared = typeof entry === 'object' ? entry as { disable?: boolean; resolve?: unknown; definition?: { key?: string } } : undefined
    if (entry === false || declared?.disable) return false
    return [key, declared?.definition?.key, declared?.resolve].some(name => names.includes(name))
  })
}

/** A loader of the register module, so it runs at every server start, and its error stops the start. */
export async function refuseRolesLoader({ container }: LoaderOptions): Promise<void> {
  refuseRoles(() => rolesConfigured(container.resolve<ConfigModule | undefined>(ContainerRegistrationKeys.CONFIG_MODULE)))
}
