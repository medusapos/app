import type { ExecArgs, Logger } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { POS_ROLE_MARK, POS_ROLE_NAMES } from '../policies/tally-pos'

// App and TallyUI connector: /admin/products, /admin/product-variants, /admin/product-types, /admin/inventory-items,
// /admin/stores, /admin/sales-channels/:id with stock locations, /admin/regions,
// /admin/price-preferences, /admin/tax-regions, /admin/api-keys?type=publishable,
// /admin/users/me, /admin/customers (read, create, and edit with addresses), and /admin/orders (read).
export const POS_CASHIER_POLICIES = [
  'tally_pos:use',
  'tally_pos:pair_display',
  'product:read',
  'product_variant:read',
  'product_type:read',
  'inventory_item:read',
  'inventory_level:read',
  'stock_location:read',
  'store:read',
  'sales_channel:read',
  'region:read',
  'price_preference:read',
  'tax_region:read',
  // Medusa's field filter (MEDUSA_FF_RBAC_FILTER_FIELDS) drops these from the answers above without an error. Without
  // the tax rates the till sells at 0 % (#1951).
  'tax_rate:read',
  'price:read',
  'product_category:read',
  'product_option:read',
  'product_option_value:read',
  'product_tag:read',
  'product_collection:read',
  'customer_address:read',
  'api_key:read',
  'user:read',
  'customer:read',
  'customer:create',
  // The till's "Edit customer" form. What these open for a POS role is limited in src/api/middlewares.ts.
  'customer:update',
  'customer_address:create',
  'customer_address:update',
  'order:read',
]

// Cashier policies plus variance and device-clear approval and editing products; no role inheritance.
export const POS_MANAGER_POLICIES = [...POS_CASHIER_POLICIES, 'tally_pos:approve_variance', 'tally_pos:clear_device',
  'tally_pos:edit_products', 'product:update', 'product_variant:update',
  // The till reads /admin/price-lists before every product edit, to tell a base price from a price list's.
  'price_list:read']

export default async function tallyPosRoles({ container }: ExecArgs) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER)
  if (!container.hasRegistration(Modules.RBAC)) {
    logger.info("tally_pos roles: RBAC is off (set MEDUSA_FF_RBAC=true and add { resolve: '@medusajs/medusa/rbac' } to modules in medusa-config), nothing to do")
    return
  }
  try {
    const rbac = container.resolve(Modules.RBAC)
    const roles = await rbac.listRbacRoles({}, { order: { created_at: 'ASC' } })
    const conflicts: string[] = []
    const targets = [
      { name: POS_ROLE_NAMES.cashier, mark: POS_ROLE_MARK.cashier, description: 'Use the POS and access its catalogue and customers', keys: POS_CASHIER_POLICIES },
      { name: POS_ROLE_NAMES.manager, mark: POS_ROLE_MARK.manager, description: 'Use the POS, approve register close variances, approve clearing a device and edit products', keys: POS_MANAGER_POLICIES },
    ].map(target => {
      const { name, mark } = target
      const marked = roles.find(role => role.metadata?.[POS_ROLE_MARK.key] === mark)
      const named = roles.find(role => role.name === name)
      const other = mark === POS_ROLE_MARK.cashier ? POS_ROLE_MARK.manager : POS_ROLE_MARK.cashier
      let markConflict: string | undefined
      if (named?.metadata?.[POS_ROLE_MARK.key] === other) {
        markConflict = `tally_pos roles: ${JSON.stringify(named.name)} (${named.id}) has the POS ${mark} name and the POS ${other} mark. Nothing was changed. ` +
          `Don't move anyone to another role. If the people who have it are ${mark}s, an owner must take the mark off with POST /admin/rbac/roles/${named.id} and {"metadata":{"tally_pos_role":""}}. ` +
          `If they are ${other}s, give the role another name. The script takes no permissions away. Then run the script again.`
      } else if (marked && named && marked.id !== named.id) {
        conflicts.push(`tally_pos roles: ${JSON.stringify(marked.name)} (${marked.id}) has the ${mark} mark, but ${JSON.stringify(named.name)} (${named.id}) has the original name. Nothing was changed. ` +
          'Only one of them can be the POS role, and Medusa Admin lists the users of each. ' +
          'Choose the right one, give it to everyone who has the other one, and remove them from the other one. They must sign in again. ' +
          'Check that the other one has no users and no open invitations left, that no role is built on it, and that everyone you moved has signed in again: without the POS name and the mark, the plugin no longer limits it. Only then take the last step. ' +
          `If ${JSON.stringify(marked.name)} is the right one, give ${JSON.stringify(named.name)} another name. ` +
          `If ${JSON.stringify(named.name)} is the right one, an owner must take the mark off with POST /admin/rbac/roles/${marked.id} and {"metadata":{"tally_pos_role":""}}. Then run the script again.`)
      }
      return { ...target, existing: marked ?? named, markConflict }
    })
    const markConflicts = targets.flatMap(({ markConflict }) => markConflict ? [markConflict] : [])
    if (markConflicts.length || conflicts.length) {
      for (const conflict of markConflicts.length ? markConflicts : conflicts) logger.error(conflict)
      process.exitCode = 1
      return
    }
    for (const { name, mark, description, keys, existing } of targets) {
      const metadata = { ...existing?.metadata, [POS_ROLE_MARK.key]: mark }
      const role = existing ?? (await rbac.createRbacRoles([{ name, description, metadata }]))[0]
      if (existing && existing.metadata?.[POS_ROLE_MARK.key] !== mark) await rbac.updateRbacRoles({ id: existing.id, metadata })
      const state = existing ? 'existing' : 'created'
      const policies = await rbac.listRbacPolicies({ key: keys })
      const found = new Set(policies.map(policy => policy.key))
      const missing = keys.filter(key => !found.has(key))
      if (missing.length) {
        logger.error(`tally_pos roles: ${JSON.stringify(role.name)} ${state}, 0 policies added; missing policies: ${missing.join(', ')}`)
        process.exitCode = 1
        continue
      }
      const links = await rbac.listRbacRolePolicies({ role_id: role.id })
      const linked = new Set(links.map(link => link.policy_id))
      const additions = policies.filter(policy => !linked.has(policy.id))
      if (additions.length) {
        await rbac.createRbacRolePolicies(additions.map(policy => ({ role_id: role.id, policy_id: policy.id })))
      }
      const byMark = existing && existing.name !== name ? ` (found by its mark, ${role.id})` : ''
      logger.info(`tally_pos roles: ${JSON.stringify(role.name)} ${state}, ${additions.length} policies added${byMark}`)
    }
  } catch (error) {
    logger.error(`tally_pos roles: failed: ${error}`)
    process.exitCode = 1
  }
}
