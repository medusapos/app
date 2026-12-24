import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { CreateOrderDTO, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { createProductsWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles, { POS_CASHIER_POLICIES, POS_MANAGER_POLICIES } from '../../src/scripts/tally-pos-roles'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config.
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    beforeAll(() => { container = getContainer() })

    async function loginWithRoles(roleIds: string[]) {
      const email = `pos-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      for (const roleId of roleIds) {
        await container.resolve(ContainerRegistrationKeys.LINK).create({
          [Modules.USER]: { user_id: user.id },
          [Modules.RBAC]: { rbac_role_id: roleId },
        })
      }
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }

    it('no token: /tally/v1/info is 401, not 403', async () => {
      const response = await api.get('/tally/v1/info', {
        headers: { 'X-Tally-Protocol': '1' }, validateStatus: () => true,
      })
      expect(response.status).toBe(401)
    })

    it('a user with no roles is refused 403 on every /tally/v1 route', async () => {
      const headers = await loginWithRoles([])
      for (const url of [
        '/tally/v1/info', '/tally/v1/registers/reg_x', '/tally/v1/changes', '/tally/v1/changes/tick',
        '/tally/v1/registers/reg_x/closures', '/tally/v1/payment-providers', '/tally/v1/display-pairings', '/tally/v1/displays',
        '/tally/v1/promotions', '/tally/v1/permissions', '/tally/v1/stock-levels?variantId=x',
        '/tally/v1/terminal/readers', '/tally/v1/terminal/status?clientPaymentId=x&paymentIntentId=y',
        '/tally/v1/terminal/find?clientPaymentId=x',
        '/tally/v1/refund-checks', '/tally/v1/orders/order_x/note',
      ]) {
        const response = await api.get(url, { headers, validateStatus: () => true })
        expect(response.status).toBe(403)
        expect(response.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      }
      const response = await api.post('/tally/v1/commands', { commands: [] }, { headers, validateStatus: () => true })
      expect(response.status).toBe(403)
      expect(response.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      const receipt = await api.post('/tally/v1/orders/order_x/receipt-email', { email: 'buyer@example.com' }, { headers, validateStatus: () => true })
      expect(receipt.status).toBe(403)
      expect(receipt.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      const preview = await api.post('/tally/v1/promotions/preview', {}, { headers, validateStatus: () => true })
      expect(preview.status).toBe(403)
      expect(preview.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      for (const [method, url, body] of [
        ['post', '/tally/v1/display-devices', { deviceId: 'till-x' }], ['post', '/tally/v1/display-codes', {}],
        ['post', '/tally/v1/display-pairings/c1/confirm', {}], ['post', '/tally/v1/display-pairings/c1/decline', {}],
        ['delete', '/tally/v1/displays/d1', undefined], ['post', '/tally/v1/displays/d1/signals', { type: 'offer', payload: 'o' }],
        ['put', '/tally/v1/displays/d1/snapshot', { snapshot: null }], ['post', '/tally/v1/display-signals/drain', {}],
        ['post', '/tally/v1/terminal/collect', {}], ['post', '/tally/v1/terminal/cancel', {}],
      ] as const) {
        const display = await api.request({ method, url, data: body, headers, validateStatus: () => true })
        expect([url, display.status]).toEqual([url, 403])
        expect(display.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      }
    })

    it('role_super_admin may use the POS', async () => {
      const headers = await loginWithRoles(['role_super_admin'])
      const response = await api.get('/tally/v1/info', { headers })
      expect(response.status).toBe(200)
      expect(response.data.contracts).toEqual(expect.any(Object))
    })

    it("GET /tally/v1/info carries pluginVersion from the built plugin's package.json", async () => {
      const headers = await loginWithRoles(['role_super_admin'])
      const response = await api.get('/tally/v1/info', { headers })
      expect(response.status).toBe(200)
      expect(response.data.pluginVersion).toBe(require('../../package.json').version)
    })

    it("GET /tally/v1/info carries medusaVersion from the store's @medusajs/medusa", async () => {
      const headers = await loginWithRoles(['role_super_admin'])
      const response = await api.get('/tally/v1/info', { headers })
      expect(response.status).toBe(200)
      expect(response.data.medusaVersion).toBe(require('@medusajs/medusa/package.json').version)
    })

    it('tally-pos-roles creates POS cashier and POS manager once, with their policies', async () => {
      const exitCode = process.exitCode
      try {
        await tallyPosRoles({ container, args: [] })
        await tallyPosRoles({ container, args: [] })
        const rbac = container.resolve(Modules.RBAC)
        for (const { name, keys, clearsDevice, editsProducts } of [
          { name: 'POS cashier', keys: POS_CASHIER_POLICIES, clearsDevice: false, editsProducts: false },
          { name: 'POS manager', keys: POS_MANAGER_POLICIES, clearsDevice: true, editsProducts: true },
        ]) {
          const roles = await rbac.listRbacRoles({ name })
          expect(roles).toHaveLength(1)
          const links = await rbac.listRbacRolePolicies({ role_id: roles[0].id })
          const policies = await rbac.listRbacPolicies({ id: links.map(link => link.policy_id) })
          expect(new Set(policies.map(policy => policy.key))).toEqual(new Set(keys))
          expect(links).toHaveLength(keys.length)
          expect(policies.map(policy => policy.key).includes('tally_pos:clear_device')).toBe(clearsDevice)
          expect(policies.map(policy => policy.key).includes('tally_pos:edit_products')).toBe(editsProducts)
          expect(keys).toContain('tally_pos:pair_display')
        }
        expect(process.exitCode).not.toBe(1)
      } finally {
        process.exitCode = exitCode
      }
    })

    it('the POS roles write nothing in Medusa but a customer, and for a manager a variant', () => {
      const writes = (keys: string[]) => keys.filter(key => !key.startsWith('tally_pos:') && !key.endsWith(':read'))
      expect(writes(POS_CASHIER_POLICIES)).toEqual(['customer:create'])
      expect(writes(POS_MANAGER_POLICIES)).toEqual(['customer:create', 'product_variant:update'])
    })

    it('a POS cashier may use /tally/v1 and read products, and is refused /admin/orders', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      const headers = await loginWithRoles([role.id])
      for (const url of [
        '/tally/v1/info', '/tally/v1/changes/tick', '/admin/products?limit=1', '/admin/product-types?limit=1',
        '/admin/users/me',
      ]) {
        const response = await api.get(url, { headers })
        expect(response.status).toBe(200)
      }
      const response = await api.get('/admin/orders?limit=1', { headers, validateStatus: () => true })
      expect(response.status).toBe(403)
      // tally_pos:pair_display is customer_display.pair: the cashier registers a till device for a customer display.
      const device = await api.post('/tally/v1/display-devices', { deviceId: `till-${randomUUID()}` }, { headers })
      expect(device.status).toBe(201)
    })

    it('a POS manager may use /tally/v1', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS manager' })
      const headers = await loginWithRoles([role.id])
      const response = await api.get('/tally/v1/info', { headers })
      expect(response.status).toBe(200)
      expect(response.data.pluginContract).toBe(35)
    })

    it.each([
      ['POS manager', true, false, true], ['POS cashier', false, false, false], ['role_super_admin', true, true, true],
    ] as const)('%s gets editProducts: %s, editOrders: %s and editVariants: %s', async (roleName, editProducts, editOrders, editVariants) => {
      await tallyPosRoles({ container, args: [] })
      const roleId = roleName === 'role_super_admin' ? roleName : (await container.resolve(Modules.RBAC).listRbacRoles({ name: roleName }))[0].id
      const headers = await loginWithRoles([roleId])
      const response = await api.get('/tally/v1/permissions', { headers })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ permissions: { editProducts, editOrders, editVariants } })
    })

    it.each([
      { keys: ['order:read', 'order:update'], editOrders: true, editVariants: false },
      { keys: ['order:read'], editOrders: false, editVariants: false },
      { keys: ['order:update'], editOrders: false, editVariants: false },
      { keys: ['product_variant:update'], editOrders: false, editVariants: true },
      { keys: ['product_variant:read'], editOrders: false, editVariants: false },
      { keys: ['product:update'], editOrders: false, editVariants: false },
    ])('tally_pos:use with $keys gets editOrders: $editOrders and editVariants: $editVariants', async ({ keys, editOrders, editVariants }) => {
      const rbac = container.resolve(Modules.RBAC)
      const [role] = await rbac.createRbacRoles([{ name: 'POS ' + keys.join(' ') }])
      const policies = await rbac.listRbacPolicies({ key: ['tally_pos:use', ...keys] })
      expect(policies).toHaveLength(keys.length + 1)
      await rbac.createRbacRolePolicies(policies.map(policy => ({ role_id: role.id, policy_id: policy.id })))
      const headers = await loginWithRoles([role.id])
      const response = await api.get('/tally/v1/permissions', { headers })
      expect(response.status).toBe(200)
      expect(response.data.permissions.editOrders).toBe(editOrders)
      expect(response.data.permissions.editVariants).toBe(editVariants)
    })

    it.each([
      [['order:read'], 403], [['order:update'], 403], [['order:read', 'order:update'], 200],
    ] as const)('the order note route answers tally_pos:use with %j: %i', async (keys, status) => {
      const { id } = await container.resolve(Modules.ORDER).createOrders({ currency_code: 'eur', metadata: { tally_note: 'Old' } } as CreateOrderDTO)
      const rbac = container.resolve(Modules.RBAC)
      const [role] = await rbac.createRbacRoles([{ name: 'POS note ' + keys.join(' ') }])
      const policies = await rbac.listRbacPolicies({ key: ['tally_pos:use', ...keys] })
      await rbac.createRbacRolePolicies(policies.map(policy => ({ role_id: role.id, policy_id: policy.id })))
      const options = { headers: await loginWithRoles([role.id]), validateStatus: () => true }
      const url = `/tally/v1/orders/${id}/note`
      const answers = [await api.get(url, options), await api.post(url, { note: 'New', expectedNote: 'Old' }, options)]
      if (status === 403) answers.push(await api.get('/tally/v1/orders/order_unknown/note', options))
      for (const answer of answers) {
        expect(answer.status).toBe(status)
        if (status === 403) expect(answer.data.code).toBe('forbidden')
      }
      const { metadata } = await container.resolve(Modules.ORDER).retrieveOrder(id)
      expect(metadata).toEqual({ tally_note: status === 200 ? 'New' : 'Old' })
    })

    it('a signed-in POS cashier gets editOrders and editVariants with RBAC off', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      const headers = await loginWithRoles([role.id])
      FeatureFlag.setFlag('rbac', false)
      try {
        const response = await api.get('/tally/v1/permissions', { headers })
        expect(response.status).toBe(200)
        expect(response.data.permissions.editOrders).toBe(true)
        expect(response.data.permissions.editVariants).toBe(true)
      } finally {
        FeatureFlag.setFlag('rbac', true)
      }
    })

    it('a POS manager may update a variant price through the admin API', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS manager' })
      const headers = await loginWithRoles([role.id])
      const { result: [product] } = await createProductsWorkflow(container).run({ input: { products: [{
        title: 'Price edit test', options: [{ title: 'Size', values: ['Small'] }],
        variants: [{ title: 'Small', options: { Size: 'Small' }, manage_inventory: false, prices: [{ currency_code: 'eur', amount: 10 }] }],
      }] } })
      const url = `/admin/products/${product.id}/variants/${product.variants[0].id}`
      // The till's own reads before a price, barcode or stock edit: a 403 on any of them fails the edit.
      for (const read of [`/admin/products/${product.id}`, '/admin/price-lists?fields=id,prices.id&limit=100&offset=0',
        '/admin/price-preferences?limit=1000']) {
        expect([read, (await api.get(read, { headers })).status]).toEqual([read, 200])
      }
      // The price ids are what tell a base price from a price list's, so the read has to carry them.
      const { data: { price_list } } = await api.post('/admin/price-lists', { title: 'Sale', description: 'Sale', status: 'active', type: 'sale',
        prices: [{ variant_id: product.variants[0].id, currency_code: 'eur', amount: 8 }] }, { headers: await loginWithRoles(['role_super_admin']) })
      const lists = await api.get('/admin/price-lists?fields=id,prices.id&limit=100&offset=0', { headers })
      expect(lists.data.price_lists.find((list: { id: string }) => list.id === price_list.id).prices).toEqual([expect.objectContaining({ id: expect.any(String) })])
      const before = await api.get(url, { headers })
      const [{ id, currency_code }] = before.data.variant.prices
      const response = await api.post(url, { prices: [{ id, currency_code, amount: 15 }] }, { headers })
      expect(response.status).toBe(200)
      const after = await api.get(url, { headers })
      expect(after.data.variant.prices).toEqual([expect.objectContaining({ id, currency_code, amount: 15 })])
    })

    describe.each([
      ['inventory_item', '/admin/inventory-items', '/admin/Inventory-Items'], ['price_list', '/admin/price-lists', '/admin/Price-Lists'],
      ['tax_rate', '/admin/tax-rates', '/admin/Tax-Rates'],
    ] as const)('DELETE of a %s', (resource, url, otherCase) => {
      const read = `${resource}:read`
      const remove = `${resource}:delete`
      const any = { validateStatus: () => true }
      let admin: Record<string, string>
      beforeEach(async () => {
        await tallyPosRoles({ container, args: [] })
        admin = await loginWithRoles(['role_super_admin'])
      })

      async function createRecord(): Promise<string> {
        const post = async (path: string, body: object) => (await api.post(path, body, { headers: admin })).data
        if (resource === 'inventory_item') return (await post(url, { sku: `delete-${randomUUID()}` })).inventory_item.id
        if (resource === 'price_list') return (await post(url, { title: 'Delete', description: 'Delete', status: 'active', type: 'sale' })).price_list.id
        const { tax_region } = await post('/admin/tax-regions', { country_code: 'de', provider_id: 'tp_system' })
        return (await post(url, { name: 'Delete', code: 'delete', rate: 19, tax_region_id: tax_region.id })).tax_rate.id
      }
      const exists = async (id: string) => {
        const { status, data } = await api.get(`${url}?limit=100`, { headers: admin })
        expect(status).toBe(200)
        return data[`${resource}s`].some((record: { id: string }) => record.id === id)
      }
      async function merchantRole(keys: string[]): Promise<string> {
        const rbac = container.resolve(Modules.RBAC)
        const [role] = await rbac.createRbacRoles([{ name: `Merchant ${randomUUID()}` }])
        const policies = await rbac.listRbacPolicies({ key: keys })
        expect(policies).toHaveLength(keys.length)
        await rbac.createRbacRolePolicies(policies.map(policy => ({ role_id: role.id, policy_id: policy.id })))
        return role.id
      }
      const posRole = async (name: string) => (await container.resolve(Modules.RBAC).listRbacRoles({ name }))[0].id

      it.each(['POS cashier', 'POS manager'])('%s is refused 403, on every spelling of the address', async name => {
        const headers = await loginWithRoles([await posRole(name)])
        const id = await createRecord()
        const response = await api.delete(`${url}/${id}`, { headers, ...any })
        expect(response.status).toBe(403)
        expect(response.data.type).toBe('forbidden')
        // Medusa itself refuses the cashier, who may not read price lists.
        if (resource !== 'price_list' || name === 'POS manager') expect(response.data.message).toContain(remove)
        for (const address of [`${url}/${id}/`, `${otherCase}/${id}`]) {
          await api.delete(address, { headers, ...any })
          expect([address, await exists(id)]).toEqual([address, true])
        }
      })

      it.each([
        ['a super admin', null, null], ['a merchant role with only the read', null, [read]],
        ['a merchant role with the read and the delete', null, [read, remove]],
        ['a POS cashier with a merchant role that grants the delete', 'POS cashier', [read, remove]],
      ] as const)('%s gets 200 and the record is gone', async (_who, pos, keys) => {
        const roles = keys ? [await merchantRole([...keys])] : ['role_super_admin']
        if (pos) roles.push(await posRole(pos))
        const id = await createRecord()
        expect(await exists(id)).toBe(true)
        const response = await api.delete(`${url}/${id}`, { headers: await loginWithRoles(roles), ...any })
        expect(response.status).toBe(200)
        expect(await exists(id)).toBe(false)
      })
    })

    it('a role without tally_pos:use is refused 403 with the policy named', async () => {
      const rbac = container.resolve(Modules.RBAC)
      const [role] = await rbac.createRbacRoles([{ name: 'Product reader' }])
      const [policy] = await rbac.listRbacPolicies({ key: ['product:read'] })
      await rbac.createRbacRolePolicies([{ role_id: role.id, policy_id: policy.id }])
      const headers = await loginWithRoles([role.id])
      const response = await api.get('/tally/v1/info', { headers, validateStatus: () => true })
      expect(response.status).toBe(403)
      expect(response.data.type).toBe('forbidden')
      expect(response.data.message).toContain('tally_pos:use')
    })

    it.each([
      ['POS manager', 200], ['POS cashier', 403], ['no roles', 403], ['role_super_admin', 200],
    ])('a POS cashier requests approval from %s: %i', async (roleName, status) => {
      await tallyPosRoles({ container, args: [] })
      const rbac = container.resolve(Modules.RBAC)
      const [cashierRole] = await rbac.listRbacRoles({ name: 'POS cashier' })
      const headers = await loginWithRoles([cashierRole.id])
      const email = `approver-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      if (roleName !== 'no roles') {
        const roleId = roleName === 'role_super_admin' ? roleName : (await rbac.listRbacRoles({ name: roleName }))[0].id
        await container.resolve(ContainerRegistrationKeys.LINK).create({
          [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId },
        })
      }
      const sessionId = randomUUID()
      const openedAt = '2026-01-01T08:00:00.000Z'
      const opening = await api.post('/tally/v1/commands', { commands: [{
        id: randomUUID(), type: 'register.session.open', version: 1, createdAt: openedAt, deviceId: randomUUID(), attempt: 1,
        payload: { sessionId, registerId: randomUUID(), openedAt, countedFloatMinor: 100 },
      }] }, { headers })
      expect(opening.data.results[0].status).toBe('applied')
      const response = await api.post('/tally/v1/register-approvals', {
        sessionId, variance: { cash: -20 }, email, password,
      }, { headers, validateStatus: () => true })
      expect(response.status).toBe(status)
      if (status === 200) expect(response.data).toMatchObject({
        approval: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), approvedBy: user.id, approvedByName: email,
      })
      else expect(response.data).toEqual({ code: 'approval_forbidden', message: "This user can't approve register variances." })
    })
  },
})
