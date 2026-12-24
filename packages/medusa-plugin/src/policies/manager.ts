import { hasPermission, type PermissionAction } from '@medusajs/framework'
import type { IFlagRouter } from '@medusajs/framework/feature-flags'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'

export async function hasTallyPosPermission(container: MedusaContainer, userId: unknown, operation: string): Promise<boolean> {
  if (typeof userId !== 'string' || userId.length === 0) return false
  if (!container.resolve<IFlagRouter>(ContainerRegistrationKeys.FEATURE_FLAG_ROUTER).isFeatureEnabled('rbac')) return true
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'user', fields: ['rbac_roles.id'], filters: { id: userId },
  })
  const roles = data[0]?.rbac_roles?.map(role => role.id) ?? []
  return roles.length > 0 && await hasPermission({ roles,
    actions: { resource: 'tally_pos', operation }, container })
}

/**
 * The closure-approval manager check (ADR 0023), shared by register approvals and refunds (ADR 0026 decision 7):
 * with RBAC on, the user's roles must grant tally_pos:approve_variance, read live; with RBAC off, any user counts.
 */
export async function mayApproveVariance(container: MedusaContainer, userId: unknown): Promise<boolean> {
  return hasTallyPosPermission(container, userId, 'approve_variance')
}

export async function mayEditProducts(container: MedusaContainer, userId: unknown): Promise<boolean> {
  return hasTallyPosPermission(container, userId, 'edit_products')
}

export async function mayEditOrders(container: MedusaContainer, userId: unknown): Promise<boolean> {
  return mayMedusa(container, userId, [
    { resource: 'order', operation: 'read' },
    { resource: 'order', operation: 'update' },
  ])
}

export async function mayEditVariants(container: MedusaContainer, userId: unknown): Promise<boolean> {
  return mayMedusa(container, userId, [{ resource: 'product_variant', operation: 'update' }])
}

export async function mayEditProductDetails(container: MedusaContainer, userId: unknown): Promise<boolean> {
  return mayMedusa(container, userId, [{ resource: 'product', operation: 'update' }])
}

async function mayMedusa(container: MedusaContainer, userId: unknown, actions: PermissionAction[]): Promise<boolean> {
  try {
    if (typeof userId !== 'string' || userId.length === 0) return false
    if (!container.resolve<IFlagRouter>(ContainerRegistrationKeys.FEATURE_FLAG_ROUTER).isFeatureEnabled('rbac')) return true
    // Read the user's live roles because the JWT can contain stale roles.
    const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
      entity: 'user', fields: ['rbac_roles.id'], filters: { id: userId },
    })
    const roles = data[0]?.rbac_roles?.map(role => role.id) ?? []
    return roles.length > 0 && await hasPermission({ roles, container, actions })
  } catch {
    return false
  }
}
