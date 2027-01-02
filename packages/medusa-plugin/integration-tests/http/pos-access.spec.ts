import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { CreateOrderDTO, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { createProductsWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles, { POS_CASHIER_POLICIES, POS_MANAGER_POLICIES } from '../../src/scripts/tally-pos-roles'
import { seed } from './seed'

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

    async function merchantRole(keys: string[]): Promise<string> {
      const rbac = container.resolve(Modules.RBAC)
      const [role] = await rbac.createRbacRoles([{ name: `Merchant ${randomUUID()}` }])
      const policies = await rbac.listRbacPolicies({ key: keys })
      expect(policies).toHaveLength(keys.length)
      await rbac.createRbacRolePolicies(policies.map(policy => ({ role_id: role.id, policy_id: policy.id })))
      return role.id
    }
    const posRole = async (name: string) => (await container.resolve(Modules.RBAC).listRbacRoles({ name }))[0].id
    /** The address as it is, with a slash at the end, and with its words in capitals; ids keep their spelling. */
    const spellings = (url: string) => [url, `${url}/`, url.replace(/(?<=^\/admin.*)\/[a-z-]+(?=\/|$)/g, word => word.toUpperCase())]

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
        '/tally/v1/refund-checks', '/tally/v1/orders/order_x/note', '/tally/v1/register-names',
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
        ['post', '/tally/v1/payment-outcomes', {}],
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

    it('the POS roles write nothing in Medusa but a customer with its addresses, and for a manager a product or a variant', () => {
      const writes = (keys: string[]) => keys.filter(key => !key.startsWith('tally_pos:') && !key.endsWith(':read'))
      const customer = ['customer:create', 'customer:update', 'customer_address:create', 'customer_address:update']
      expect(writes(POS_CASHIER_POLICIES)).toEqual(customer)
      expect(writes(POS_MANAGER_POLICIES)).toEqual([...customer, 'product:update', 'product_variant:update'])
    })

    it('a POS cashier may use /tally/v1 and read products and orders', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      const headers = await loginWithRoles([role.id])
      for (const url of [
        '/tally/v1/info', '/tally/v1/changes/tick', '/admin/products?limit=1', '/admin/product-types?limit=1',
        '/admin/users/me', '/admin/orders?limit=1',
      ]) {
        const response = await api.get(url, { headers, validateStatus: () => true })
        expect([url, response.status]).toEqual([url, 200])
      }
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
      expect(response.data.pluginContract).toBe(42)
    })

    it.each([
      ['POS manager', true, false, true, true], ['POS cashier', false, false, false, false], ['role_super_admin', true, true, true, true],
    ] as const)('%s gets editProducts: %s, editOrders: %s, editVariants: %s and editProductDetails: %s', async (roleName, editProducts, editOrders, editVariants, editProductDetails) => {
      await tallyPosRoles({ container, args: [] })
      const roleId = roleName === 'role_super_admin' ? roleName : (await container.resolve(Modules.RBAC).listRbacRoles({ name: roleName }))[0].id
      const headers = await loginWithRoles([roleId])
      const response = await api.get('/tally/v1/permissions', { headers })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ permissions: { editProducts, editOrders, editVariants, editProductDetails } })
    })

    it.each([
      { keys: ['order:read', 'order:update'], editOrders: true, editVariants: false, editProductDetails: false },
      { keys: ['order:read'], editOrders: false, editVariants: false, editProductDetails: false },
      { keys: ['order:update'], editOrders: false, editVariants: false, editProductDetails: false },
      { keys: ['product_variant:update'], editOrders: false, editVariants: true, editProductDetails: false },
      { keys: ['product_variant:read'], editOrders: false, editVariants: false, editProductDetails: false },
      { keys: ['product:update'], editOrders: false, editVariants: false, editProductDetails: true },
      { keys: ['product:read'], editOrders: false, editVariants: false, editProductDetails: false },
    ])('tally_pos:use with $keys gets editOrders: $editOrders, editVariants: $editVariants and editProductDetails: $editProductDetails', async ({ keys, editOrders, editVariants, editProductDetails }) => {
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
      expect(response.data.permissions.editProductDetails).toBe(editProductDetails)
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

    it('a signed-in POS cashier gets editOrders, editVariants and editProductDetails with RBAC off', async () => {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      const headers = await loginWithRoles([role.id])
      FeatureFlag.setFlag('rbac', false)
      try {
        const response = await api.get('/tally/v1/permissions', { headers })
        expect(response.status).toBe(200)
        expect(response.data.permissions.editOrders).toBe(true)
        expect(response.data.permissions.editVariants).toBe(true)
        expect(response.data.permissions.editProductDetails).toBe(true)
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
        ['a super admin', null, null], ["a merchant role, left to Medusa's own checks,", null, [read]],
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

    describe('writing products with a POS role', () => {
      const any = { validateStatus: () => true }
      const refusal = (required: string) => `A POS role may not do this. Required permission: ${required}`
      const importNeeds = 'product:create, product:update'
      let admin: Record<string, string>
      beforeEach(async () => {
        await tallyPosRoles({ container, args: [] })
        admin = await loginWithRoles(['role_super_admin'])
      })
      // The local file provider keeps uploaded product files in ./static.
      afterEach(() => {
        const uploads = path.join(process.cwd(), 'static')
        if (!existsSync(uploads)) return
        for (const file of readdirSync(uploads).filter(name => name.includes('pos-access-'))) rmSync(path.join(uploads, file))
      })

      async function createProduct() {
        const { data } = await api.post('/admin/products', {
          title: 'Write', handle: `write-${randomUUID()}`, status: 'published', images: [{ url: 'http://localhost/a.png' }],
          options: [{ title: 'Size', values: ['S'] }],
          variants: [{ title: 'S', options: { Size: 'S' }, manage_inventory: false, prices: [{ currency_code: 'eur', amount: 10 }] }],
        }, { headers: admin })
        return data.product
      }
      const createCategory = async (): Promise<string> =>
        (await api.post('/admin/product-categories', { name: `Write ${randomUUID()}` }, { headers: admin })).data.product_category.id
      const read = async (id: string) =>
        (await api.get(`/admin/products/${id}?fields=*categories,*images,*variants,*variants.prices,*variants.images`, { headers: admin })).data.product
      const productCount = async () => (await api.get('/admin/products?limit=1', { headers: admin })).data.count
      /** A product file that adds one product and changes the title of another. */
      const productFile = ({ id, handle, variants: [variant] }: { id: string, handle: string, variants: { id: string }[] }) => [
        'Product Id,Product Handle,Product Title,Product Status,Variant Id,Variant Title,Variant Option 1 Name,Variant Option 1 Value',
        `,new-${handle},New,published,,S,Size,S`, `${id},${handle},Imported,published,${variant.id},S,Size,S`,
      ].join('\n')
      const postFile = (content: string, headers: Record<string, string>, url = '/admin/products/import') => {
        const form = new FormData()
        form.append('file', new Blob([content], { type: 'text/csv' }), 'products.csv')
        return api.post(url, form, { headers: { ...headers, 'Content-Type': 'multipart/form-data' }, ...any })
      }
      async function uploadedFile(content: string) {
        const originalname = `pos-access-${randomUUID()}.csv`
        const file = await container.resolve(Modules.FILE).createFiles({ filename: originalname, mimeType: 'text/csv', content })
        return { file_key: file.id, originalname, extension: 'csv', size: content.length, mime_type: 'text/csv' }
      }

      // The till adds and edits customers. An export writes a file for its reader and changes no record.
      const both = ['POST /admin/customers', 'POST /admin/customers/x', 'POST /admin/customers/x/addresses',
        'POST /admin/customers/x/addresses/x', 'POST /admin/inventory-items/export', 'POST /admin/products/export']
      // The manager may edit the product's name, status and categories, and update a variant.
      const productWrites = ['POST /admin/products/x', 'POST /admin/products/x/variants/x']
      it.each([['POS cashier', both], ['POS manager', [...both, ...productWrites]]])(
        '%s who may also read everything is refused 403 on every product, price, stock, tax, customer and workflow write of the installed Medusa, except %j', async (name, exceptions) => {
          // Every read permission, so that no write is refused only for want of a read.
          const reads = await container.resolve(Modules.RBAC).listRbacPolicies({ operation: 'read' }, { take: 1000 })
          expect(reads.length).toBeGreaterThanOrEqual(50)
          const headers = await loginWithRoles([await posRole(name), await merchantRole(reads.map(({ key }) => key))])
          const step = { transaction_id: 'x', step_id: 'x' }
          const bodies: Record<string, object> = {
            '/admin/workflows-executions/x/steps/success': step, '/admin/workflows-executions/x/steps/failure': step,
            '/admin/products/imports': { file_key: 'x', originalname: 'x.csv', extension: 'csv', size: 1, mime_type: 'text/csv' },
          }
          const adminRoutes = path.join(path.dirname(require.resolve('@medusajs/medusa/package.json')), 'dist/api/admin')
          const writes = readdirSync(adminRoutes, { recursive: true, encoding: 'utf8' })
            .filter(file => /^((product|price|inventory|stock|tax|reservation|customer)[^/]*|collections|workflows-executions)\/(.*\/)?route\.js$/.test(file))
            .flatMap(file => ['POST', 'PUT', 'PATCH', 'DELETE'].filter(method => require(path.join(adminRoutes, file))[method])
              .map(method => ({ method, url: `/admin/${path.dirname(file).replace(/\[\w+\]/g, 'x')}` })))
          expect(writes.length).toBeGreaterThanOrEqual(60)
          const answers: [string, number][] = []
          for (const { method, url } of writes) {
            const { status } = await api.request({ method, url, data: bodies[url] ?? {}, headers, ...any })
            answers.push([`${method} ${url}`, status])
          }
          expect(answers.filter(([, status]) => status !== 403).map(([write]) => write).sort()).toEqual(exceptions)
        })

      it('POS cashier changes no product or image, on every spelling of the address', async () => {
        const headers = await loginWithRoles([await posRole('POS cashier')])
        const { id, images: [image], variants: [variant] } = await createProduct()
        const before = await read(id)
        const url = `/admin/products/${id}`
        const writes: [string, object, string][] = [
          [url, { title: 'Changed' }, 'product:update'],
          [url, { status: 'draft' }, 'product:update'],
          [url, { categories: [{ id: await createCategory() }] }, 'product:update'],
          [`${url}/images/${image.id}/variants/batch`, { add: [variant.id] }, 'product:update'],
          [`${url}/variants/${variant.id}/images/batch`, { add: [image.id] }, 'product:update'],
        ]
        const price = { id: variant.prices[0].id, currency_code: 'eur', amount: 1 }
        writes.push([`${url}/variants/${variant.id}`, { prices: [price] }, 'product_variant:update'])
        for (const [path, body, required] of writes) {
          for (const address of spellings(path)) {
            const { status, data } = await api.post(address, body, { headers, ...any })
            expect([address, status, data.type, data.message]).toEqual([address, 403, 'forbidden', refusal(required)])
          }
          expect(await read(id)).toEqual(before)
        }
      })

      it("a POS manager's title, status and category changes are saved", async () => {
        const { id } = await createProduct()
        const category = await createCategory()
        const headers = await loginWithRoles([await posRole('POS manager')])
        for (const body of [{ title: 'Changed' }, { status: 'draft' }, { categories: [{ id: category }] }]) {
          expect([body, (await api.post(`/admin/products/${id}`, body, { headers, ...any })).status]).toEqual([body, 200])
        }
        expect(await read(id)).toMatchObject({ title: 'Changed', status: 'draft', categories: [{ id: category }] })
      })

      it('a POS manager may change only the name, status and categories on a product', async () => {
        const headers = await loginWithRoles([await posRole('POS manager')])
        const { id, images: [image], variants: [variant] } = await createProduct()
        const before = await read(id)
        const url = `/admin/products/${id}`
        const limited = "A POS role may change only a product's title, status and categories"
        const bodies = [{ variants: [{ id: variant.id, title: 'Changed' }] }, { handle: 'changed' }, { metadata: { changed: true } },
          { description: 'Changed' }, { images: [] }, { discountable: false }, { title: 'Changed', metadata: { changed: true } }]
        const writes: [string, object, string][] = bodies.map(body => [url, body, limited])
        writes.push([`${url}/images/${image.id}/variants/batch`, { add: [variant.id] }, 'A POS role may not do this'],
          [`${url}/variants/${variant.id}/images/batch`, { add: [image.id] }, 'A POS role may not do this'])
        for (const [route, body, message] of writes) {
          for (const address of spellings(route)) {
            const { status, data } = await api.post(address, body, { headers, ...any })
            expect([address, status, data.type, data.message]).toEqual([address, 403, 'forbidden', message])
          }
          expect(await read(id)).toEqual(before)
        }
      })

      it('a POS manager with a merchant create permission may not send a product batch or an import', async () => {
        const headers = await loginWithRoles([await posRole('POS manager'), await merchantRole(['product:read', 'product:create'])])
        const product = await createProduct()
        const before = await read(product.id)
        const count = await productCount()
        const create = [{ title: 'Batch product', options: [{ title: 'Size', values: ['S'] }] }]
        const update = [{ id: product.id, title: 'Changed' }]
        const batch = '/admin/products/batch'
        for (const body of [{ create }, { update }, { delete: [product.id] }, { create, update }]) {
          for (const address of [batch, `${batch}/`]) {
            const { status, data } = await api.post(address, body, { headers, ...any })
            expect([status, data.type, data.message]).toEqual([403, 'forbidden', 'A POS role may not do this'])
          }
          expect(await read(product.id)).toEqual(before)
          expect(await productCount()).toBe(count)
        }

        const content = productFile(product)
        const file = await uploadedFile(content)
        const started = await postFile(content, admin)
        expect(started.status).toBe(202)
        for (const route of ['/admin/products/import', '/admin/products/imports']) {
          const start = route.endsWith('s') ? await api.post(route, file, { headers, ...any }) : await postFile(content, headers, route)
          const confirm = await api.post(`${route}/${started.data.transaction_id}/confirm`, {}, { headers, ...any })
          for (const { status, data } of [start, confirm]) {
            expect([status, data.type, data.message]).toEqual([403, 'forbidden', 'A POS role may not do this'])
          }
        }
        // The import still waits for its confirm, and Medusa takes the super admin's.
        expect((await api.post(`/admin/products/import/${started.data.transaction_id}/confirm`, {}, { headers: admin, ...any })).status).toBe(202)
      })

      it('a POS manager with merchant create and update permissions may update a batch and import products', async () => {
        const headers = await loginWithRoles([await posRole('POS manager'), await merchantRole(['product:read', 'product:create', 'product:update'])])
        const product = await createProduct()
        const update = [{ id: product.id, title: 'Batch update' }]
        expect((await api.post('/admin/products/batch', { update }, { headers, ...any })).status).toBe(200)
        expect((await read(product.id)).title).toBe('Batch update')
        const started = await postFile(productFile(product), headers)
        expect(started.status).toBe(202)
        expect((await api.post(`/admin/products/import/${started.data.transaction_id}/confirm`, {}, { headers, ...any })).status).toBe(202)
      })

      it.each(['POS manager with a merchant role', 'merchant role', 'super admin'])('%s can update metadata and link a variant image', async who => {
        const roles = who === 'super admin' ? ['role_super_admin'] : [await merchantRole(['product:read', 'product_variant:read', 'product:update'])]
        if (who === 'POS manager with a merchant role') roles.push(await posRole('POS manager'))
        const headers = await loginWithRoles(roles)
        const { id, images: [image], variants: [variant] } = await createProduct()
        const url = `/admin/products/${id}`
        const metadata = { changed: true }
        expect((await api.post(url, { metadata }, { headers, ...any })).status).toBe(200)
        expect((await api.post(`${url}/variants/${variant.id}/images/batch`, { add: [image.id] }, { headers, ...any })).status).toBe(200)
        expect(await read(id)).toMatchObject({ metadata, variants: [{ id: variant.id, images: [{ id: image.id }] }] })
      })

      it("a POS manager's price and barcode changes are saved", async () => {
        const { id, variants: [variant] } = await createProduct()
        const price = { id: variant.prices[0].id, currency_code: 'eur', amount: 15 }
        const response = await api.post(`/admin/products/${id}/variants/${variant.id}`, { prices: [price], barcode: '4006381333931' },
          { headers: await loginWithRoles([await posRole('POS manager')]), ...any })
        expect(response.status).toBe(200)
        expect((await read(id)).variants).toEqual([expect.objectContaining({ barcode: '4006381333931', prices: [expect.objectContaining(price)] })])
      })

      it.each([
        ['POS cashier', '/admin/products/import'], ['POS cashier', '/admin/products/imports'],
        ['POS manager', '/admin/products/import'], ['POS manager', '/admin/products/imports'],
      ])('%s starts and confirms no product file through %s', async (name, route) => {
        const headers = await loginWithRoles([await posRole(name)])
        const product = await createProduct()
        const [before, count, content] = [await read(product.id), await productCount(), productFile(product)]
        const body = await uploadedFile(content)
        const start = (login: Record<string, string>, url = route) =>
          route.endsWith('s') ? api.post(url, body, { headers: login, ...any }) : postFile(content, login, url)
        for (const address of spellings(route)) {
          const { status, data } = await start(headers, address)
          expect([address, status, data.message]).toEqual([address, 403, refusal(importNeeds)])
        }
        const started = await start(admin)
        expect([started.status, started.data.summary]).toEqual([202, { toCreate: 1, toUpdate: 1 }])
        const confirm = `${route}/${started.data.transaction_id}/confirm`
        for (const address of spellings(confirm)) {
          const { status, data } = await api.post(address, {}, { headers, ...any })
          expect([address, status, data.message]).toEqual([address, 403, refusal(importNeeds)])
        }
        expect([await read(product.id), await productCount()]).toEqual([before, count])
        // The import still waits for its confirm, and Medusa takes the super admin's.
        expect((await api.post(confirm, {}, { headers: admin, ...any })).status).toBe(202)
      })

      it.each([
        ['a super admin', null, null], ['a merchant role that grants both updates', null,
          ['product:read', 'product_variant:read', 'product:update', 'product_variant:update']],
        ['a POS cashier with a merchant role that grants the update', 'POS cashier', ['product:update']],
      ] as const)('%s passes the check on a product', async (_who, pos, keys) => {
        const roles = keys ? [await merchantRole([...keys])] : ['role_super_admin']
        if (pos) roles.push(await posRole(pos))
        const headers = await loginWithRoles(roles)
        const { id, variants: [variant] } = await createProduct()
        expect((await api.post(`/admin/products/${id}`, { title: 'Changed' }, { headers, ...any })).status).toBe(200)
        expect((await read(id)).title).toBe('Changed')
        // product:update alone leaves the cashier without the variant.
        const response = await api.post(`/admin/products/${id}/variants/${variant.id}`, { title: 'Changed' }, { headers, ...any })
        expect(response.status).toBe(pos ? 403 : 200)
      })

      it('a POS cashier with a merchant role that grants the create and the update starts and confirms a product file', async () => {
        const headers = await loginWithRoles([await posRole('POS cashier'), await merchantRole(['product:read', 'product:create', 'product:update'])])
        const started = await postFile(productFile(await createProduct()), headers)
        expect(started.status).toBe(202)
        expect((await api.post(`/admin/products/import/${started.data.transaction_id}/confirm`, {}, { headers, ...any })).status).toBe(202)
      })

      it('a POS cashier with a merchant role that only reads workflow executions runs no workflow', async () => {
        const headers = await loginWithRoles([await posRole('POS cashier'), await merchantRole(['workflow_execution:read'])])
        const step = { transaction_id: 'x', step_id: 'x' }
        for (const [action, body, operation] of [['run', {}, 'create'], ['steps/success', step, 'update'], ['steps/failure', step, 'update']] as const) {
          const { status, data } = await api.post(`/admin/workflows-executions/import-products/${action}`, body, { headers, ...any })
          expect([action, status, data.message]).toEqual([action, 403, refusal(`workflow_execution:${operation}`)])
        }
      })
    })

    describe('editing a customer with a POS role', () => {
      const any = { validateStatus: () => true }
      const names = ['POS cashier', 'POS manager']
      const rights = ['customer:update', 'customer_address:create', 'customer_address:update']
      const details = { email: 'new@example.com', first_name: 'New', last_name: 'Name', phone: '+49 30 1', company_name: 'New GmbH' }
      const address = { address_name: 'Work', is_default_shipping: true, is_default_billing: true, company: 'New GmbH', first_name: 'New',
        last_name: 'Name', address_1: 'Street 1', address_2: 'Floor 2', city: 'Berlin', country_code: 'de', province: 'BE', postal_code: '10115', phone: '+49 30 2' }
      const detailsOnly = "A POS role may change only a customer's email, first_name, last_name, phone and company_name"
      const addressOnly = "A POS role may set only an address's address_name, is_default_shipping, is_default_billing, company, first_name, "
        + 'last_name, address_1, address_2, city, country_code, province, postal_code and phone'
      const refused = 'A POS role may not do this'
      const metadata = { changed: true }
      let admin: Record<string, string>
      let id: string, url: string, home: string, group: string, otherGroup: string
      const send = (method: string, path: string, data: object | undefined, headers: Record<string, string>) =>
        api.request({ method, url: path, data, headers, ...any })
      const read = async () => (await api.get(`${url}?fields=*addresses,*groups`, { headers: admin })).data.customer
      const savedAddress = async (wanted: string) => (await read()).addresses.find((entry: { id: string }) => entry.id === wanted)
      beforeEach(async () => {
        await tallyPosRoles({ container, args: [] })
        admin = await loginWithRoles(['role_super_admin'])
        const post = async (path: string, body: object) => (await api.post(path, body, { headers: admin })).data
        id = (await post('/admin/customers', { email: 'old@example.com', first_name: 'Old', metadata: { kept: true } })).customer.id
        url = `/admin/customers/${id}`
        await post(`${url}/addresses`, { address_name: 'Home', city: 'Hamburg', country_code: 'de', is_default_shipping: true, is_default_billing: true })
        home = (await read()).addresses[0].id
        group = (await post('/admin/customer-groups', { name: 'In' })).customer_group.id
        otherGroup = (await post('/admin/customer-groups', { name: 'Out' })).customer_group.id
        await post(`${url}/customer-groups`, { add: [group] })
      })

      it.each(names)("%s saves a customer's details and addresses", async name => {
        const headers = await loginWithRoles([await posRole(name)])
        const singles = Object.entries(details).map(([key, value]) => ({ [key]: `${key === 'email' ? 'one-' : ''}${value}` }))
        for (const body of [...singles, details]) {
          expect([body, (await send('POST', url, body, headers)).status]).toEqual([body, 200])
          expect(await read()).toMatchObject(body)
        }
        expect((await send('POST', `${url}/addresses`, address, headers)).status).toBe(200)
        const added = (await read()).addresses.find((entry: { id: string }) => entry.id !== home)
        expect(added).toMatchObject(address)
        const changed = Object.fromEntries(Object.entries(address).map(([key, value]) =>
          [key, key === 'country_code' ? 'at' : typeof value === 'string' ? `${value} B` : value]))
        // The default switches are still off on the first address, because the added one took them.
        for (const [body, which] of [[{ is_default_shipping: true }, home], [{ is_default_billing: true }, home], [changed, added.id]] as const) {
          expect([body, (await send('POST', `${url}/addresses/${which}`, body, headers)).status]).toEqual([body, 200])
          expect(await savedAddress(which)).toMatchObject(body)
        }
        for (const path of spellings(url)) expect([path, (await send('POST', path, { phone: '1' }, headers)).status]).toEqual([path, 200])
        for (const path of spellings(`${url}/addresses/${home}`)) expect([path, (await send('POST', path, { city: 'Bonn' }, headers)).status]).toEqual([path, 200])
        for (const path of spellings(`${url}/addresses`)) expect([path, (await send('POST', path, { city: 'Bonn' }, headers)).status]).toEqual([path, 200])
        expect(await read()).toMatchObject({ metadata: { kept: true }, groups: [{ id: group }] })
      })

      it.each(names)('%s saves nothing when the request has another field', async name => {
        const headers = await loginWithRoles([await posRole(name)])
        const before = await read()
        const others = [{ metadata }, { additional_data: { changed: true } }]
        const ofAddress = [...others, { customer_id: id }, { city: 'Bonn', metadata }]
        for (const [path, bodies, message] of [
          [url, [...others, { nickname: 'New' }, { first_name: 'New', metadata }], detailsOnly],
          [`${url}/addresses`, ofAddress, addressOnly], [`${url}/addresses/${home}`, ofAddress, addressOnly],
        ] as const) {
          for (const body of bodies) {
            for (const spelling of spellings(path)) {
              const { status, data } = await send('POST', spelling, body, headers)
              // Medusa itself may refuse a field it doesn't know first, with 400.
              const unknown = 'nickname' in body || 'customer_id' in body
              if (unknown && status === 400) expect(data.message).toContain('Unrecognized fields')
              else expect([spelling, body, status, data.type, data.message]).toEqual([spelling, body, 403, 'forbidden', message])
            }
            expect(await read()).toEqual(before)
          }
        }
      })

      it.each(names)('%s makes no other change to a customer, on every spelling of the address', async name => {
        const headers = await loginWithRoles([await posRole(name)])
        const before = await read()
        const unknown = ['something-new', 'something-new/x/y', `addresses/${home}/something-new`].map(path => `${url}/${path}`)
          .flatMap(path => ['POST', 'PUT', 'PATCH', 'DELETE'].map(method => [method, path, {}, refused] as const))
        const writes = [
          ['PUT', url, details, refused], ['PATCH', url, details, refused], ['DELETE', `${url}/addresses`, {}, refused],
          ['PUT', `${url}/addresses/${home}`, { city: 'Bonn' }, refused], ['PATCH', `${url}/addresses/${home}`, { city: 'Bonn' }, refused], ...unknown,
        ] as const
        for (const [method, path, body, message] of [
          ['POST', `${url}/customer-groups`, { add: [otherGroup] }, refused], ['POST', `${url}/customer-groups`, { remove: [group] }, refused],
          ['DELETE', url, undefined, 'customer:delete'], ['DELETE', `${url}/addresses/${home}`, undefined, 'customer_address:delete'],
          ...writes,
        ] as const) {
          for (const spelling of spellings(path)) {
            const { status, data } = await send(method, spelling, body, headers)
            expect([method, spelling, status, data]).toEqual([method, spelling, 403, { type: 'forbidden', message: expect.stringContaining(message) }])
          }
          expect(await read()).toEqual(before)
        }
        // The owner isn't refused there: Medusa has no such address.
        for (const [method, path, body] of writes) expect([method, path, (await send(method, path, body, admin)).status]).toEqual([method, path, 404])
      })

      it.each(names)('%s changes no customer group', async name => {
        const headers = await loginWithRoles([await posRole(name)])
        const groups = '/admin/customer-groups'
        const readGroups = async () => (await api.get(`${groups}?fields=id,name,metadata,customers.id`, { headers: admin })).data
        const before = await readGroups()
        for (const [method, path, body] of [
          ['POST', `${groups}/${otherGroup}/customers`, { add: [id] }], ['POST', `${groups}/${group}/customers`, { remove: [id] }],
          ['POST', groups, { name: 'New' }], ['POST', `${groups}/${group}`, { name: 'New' }], ['DELETE', `${groups}/${group}`, undefined],
        ] as const) {
          for (const spelling of spellings(path)) {
            expect([method, spelling, (await send(method, spelling, body, headers)).status]).toEqual([method, spelling, 403])
          }
          expect(await readGroups()).toEqual(before)
        }
      })

      it.each([['a POS cashier with another role', true], ["a role of the store's own", false]])(
        '%s that grants customer:update saves metadata and changes groups', async (_who, pos) => {
          const roles = [await merchantRole(['customer:read', 'customer:update'])]
          if (pos) roles.push(await posRole('POS cashier'))
          const headers = await loginWithRoles(roles)
          expect((await send('POST', url, { metadata }, headers)).status).toBe(200)
          expect((await send('POST', `${url}/customer-groups`, { add: [otherGroup], remove: [group] }, headers)).status).toBe(200)
          expect(await read()).toMatchObject({ metadata, groups: [{ id: otherGroup }] })
          expect((await send('PUT', url, details, headers)).status).toBe(404)
        })

      it.each(['customer_address:create', 'customer_address:update', 'customer_address:delete', 'customer:delete'])(
        'a POS cashier with another role that grants only %s is unlimited there and nowhere else', async granted => {
          const headers = await loginWithRoles([await posRole('POS cashier'), await merchantRole([granted])])
          for (const [needs, method, path, body] of [
            ['customer:update', 'POST', url, { metadata }], ['customer_address:create', 'POST', `${url}/addresses`, { metadata }],
            ['customer_address:update', 'POST', `${url}/addresses/${home}`, { metadata }],
            ['customer_address:delete', 'DELETE', `${url}/addresses/${home}`, undefined], ['customer:delete', 'DELETE', url, undefined],
          ] as const) {
            expect([needs, (await send(method, path, body, headers)).status]).toEqual([needs, needs === granted ? 200 : 403])
          }
        })

      it('a POS cashier role made before these rights edits no customer until the script has run again', async () => {
        const rbac = container.resolve(Modules.RBAC)
        const role = await posRole('POS cashier')
        const policies = await rbac.listRbacPolicies({ key: rights })
        const links = await rbac.listRbacRolePolicies({ role_id: role, policy_id: policies.map(policy => policy.id) })
        await rbac.deleteRbacRolePolicies(links.map(link => link.id))
        const before = await read()
        const edits = [[url, details], [`${url}/addresses`, address], [`${url}/addresses/${home}`, address]] as const
        const headers = await loginWithRoles([role])
        for (const [index, [path, body]] of edits.entries()) {
          const { status, data } = await send('POST', path, body, headers)
          expect([path, status, data.message]).toEqual([path, 403, expect.stringContaining(rights[index])])
        }
        expect(await read()).toEqual(before)
        const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        try {
          await tallyPosRoles({ container, args: [] })
          expect(info).toHaveBeenCalledWith('tally_pos roles: "POS cashier" existing, 3 policies added')
        } finally {
          info.mockRestore()
        }
      })
    })

    describe.each(['POS cashier', 'POS manager'])('orders with the role %s alone', name => {
      const any = { validateStatus: () => true }
      const families = ['orders', 'draft-orders', 'order-changes', 'order-edits', 'returns', 'claims', 'exchanges', 'payments', 'payment-collections', 'fulfillments']
      const adminRoutes = path.join(path.dirname(require.resolve('@medusajs/medusa/package.json')), 'dist/api/admin')
      let admin: Record<string, string>
      let headers: Record<string, string>
      beforeEach(async () => {
        await tallyPosRoles({ container, args: [] })
        admin = await loginWithRoles(['role_super_admin'])
        headers = await loginWithRoles([await posRole(name)])
      })
      const createOrder = async (extra: object = {}) =>
        (await container.resolve(Modules.ORDER).createOrders({ currency_code: 'eur', email: 'web@example.com', ...extra } as CreateOrderDTO)).id

      it('reads the list and one order by id', async () => {
        const id = await createOrder()
        const answers: number[] = []
        for (const url of ['/admin/orders?limit=1', `/admin/orders/${id}`]) answers.push((await api.get(url, { headers, ...any })).status)
        expect(answers).toEqual([200, 200])
      })

      it("reads another login's till sale and an order no till made, changes neither, and refunds only as a manager", async () => {
        const { channelId, variantA } = await seed(container)
        const createdAt = '2026-01-01T08:00:00.000Z', clientLineId = randomUUID()
        const send = async (type: string, payload: object, version = 1, as = admin) => (await api.post('/tally/v1/commands', { commands: [
          { id: randomUUID(), type, version, payload, createdAt, deviceId: 'pos-access', attempt: 1 }] }, { headers: as, ...any })).data.results[0]
        const openSession = async (as: Record<string, string>) => {
          const session = { sessionId: randomUUID(), registerId: randomUUID() }
          expect((await send('register.session.open', { ...session, openedAt: createdAt, countedFloatMinor: 1000 }, 1, as)).status).toBe('applied')
          return session
        }
        const sale = await send('order.create', {
          clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true, sessionId: (await openSession(admin)).sessionId,
          lines: [{ clientLineId, variantId: variantA, quantity: 1, unitPriceMinor: 1000 }], subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000, tenderedMinor: 1000, changeMinor: 0 }],
          display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: 0, taxMinor: 160, totalMinor: 1000,
            orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] },
          taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
        }, 3)
        expect(sale.status).toBe('applied')
        const till: string = sale.serverRefs.orderId
        const ids = [till, await createOrder({ sales_channel_id: channelId, items: [{ title: 'Web', quantity: 1, unit_price: 5 }] })].sort()

        for (const url of ['/admin/orders?fields=id', `/tally/v1/orders?ids=${ids}`]) {
          const { status, data } = await api.get(url, { headers, ...any })
          expect([url, status, data.orders?.map(({ id }: { id: string }) => id).sort()]).toEqual([url, 200, ids])
        }
        const read = async (id: string, as = admin) => (await api.get(`/admin/orders/${id}`, { headers: as, ...any })).data.order
        for (const id of ids) {
          const before = await read(id)
          expect(await read(id, headers)).toEqual(before)
          for (const write of ['', '/cancel', '/complete', '/archive', '/fulfillments', '/credit-lines']) {
            expect([write, (await api.post(`/admin/orders/${id}${write}`, {}, { headers, ...any })).status]).toEqual([write, 403])
          }
          expect(await read(id)).toEqual(before)
        }

        const refund = await send('order.refund', { clientRefundId: randomUUID(), orderId: till, ...await openSession(headers),
          lines: [{ orderLineId: (await read(till)).items[0].id, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0,
          totalMinor: 1000, destination: 'original_method', reason: 'Wrong size', createdAt }, 1, headers)
        expect([refund.status, refund.error?.code]).toEqual(name === 'POS manager' ? ['applied', undefined] : ['rejected', 'forbidden'])
      })

      it("reads an order's changes, line items and shipping options only with another role that grants them", async () => {
        const id = await createOrder({ sales_channel_id: (await seed(container)).channelId, region_id: 'x',
          shipping_address: { country_code: 'de' }, items: [{ title: 'Web', quantity: 1, unit_price: 5 }] })
        const both = await loginWithRoles([await posRole(name), await merchantRole(['order_change:read', 'order_item:read', 'shipping_option:read'])])
        const merchant = await loginWithRoles([await merchantRole(['order:read'])])
        for (const [route, key] of [['changes', 'order_change:read'], ['line-items', 'order_item:read'], ['shipping-options', 'shipping_option:read']]) {
          const url = `/admin/orders/${id}/${route}`
          for (const address of [url, `${url}/`, url.replace('orders', 'Orders'), `/admin/orders/${id}/${route.toUpperCase()}`,
            url.replace('_', '%5F'), ...(route === 'shipping-options' ? [] : [`${url}?fields=id`])]) {
            const { status, data } = await api.get(address, { headers, ...any })
            expect([address, status, data.message]).toEqual([address, 403, `A POS role may not do this. Required permission: ${key}`])
            expect([address, (await api.head(address, { headers, ...any })).status]).not.toEqual([address, 200])
          }
          for (const as of [both, merchant]) expect([url, (await api.get(url, { headers: as, ...any })).status]).toEqual([url, 200])
        }
      })

      it('order:read opens the reads of orders and draft orders, and no other', async () => {
        const keys = name === 'POS manager' ? POS_MANAGER_POLICIES : POS_CASHIER_POLICIES
        const without = await loginWithRoles([await merchantRole(keys.filter(key => key !== 'order:read'))])
        // Left out: the two event streams of `workflows-executions`, whose answer never ends, and the index module, which this store runs without.
        const reads = readdirSync(adminRoutes, { recursive: true, encoding: 'utf8' })
          .filter(file => /(^|\/)route\.js$/.test(file) && !/^workflows-executions\/.*\/subscribe\//.test(file) && !file.startsWith('index/') && require(path.join(adminRoutes, file)).GET)
          .map(file => `/admin/${path.dirname(file).replace(/\[\w+\]/g, 'x')}`)
        expect(reads.length).toBeGreaterThanOrEqual(100)
        const opened: string[] = [], refused: string[] = [], silent: string[] = []
        // A read without an answer is named, instead of the whole test running out of time.
        const status = (url: string, as: Record<string, string>): Promise<number | null> =>
          api.get(url, { headers: as, ...any, timeout: 5_000 }).then((response: { status: number }) => response.status, () => null)
        for (const url of reads) {
          const [before, after] = [await status(url, without), await status(url, headers)]
          if (before === null || after === null) silent.push(url)
          if (after === 403) refused.push(url)
          if ((before === 403) !== (after === 403)) opened.push(url)
        }
        expect(silent).toEqual([])
        const guarded = ['/admin/orders/x/changes', '/admin/orders/x/line-items', '/admin/orders/x/shipping-options']
        // Spelled out, so a read a later Medusa adds below orders shows here first.
        expect(opened.sort()).toEqual(['draft-orders', 'draft-orders/x', 'orders', 'orders/x', 'orders/x/preview'].map(route => `/admin/${route}`))
        expect(refused).toEqual(expect.arrayContaining(['payments', 'payments/x', 'returns', 'returns/x', 'claims', 'claims/x',
          'exchanges', 'exchanges/x'].map(route => `/admin/${route}`).concat(guarded)))
      })

      it('is refused 403 on every order write of the installed Medusa except the export', async () => {
        const writes = families.flatMap(family => readdirSync(path.join(adminRoutes, family), { recursive: true, encoding: 'utf8' })
          .filter(file => /(^|\/)route\.js$/.test(file)).map(file => path.join(family, file)))
          .flatMap(file => ['POST', 'PUT', 'PATCH', 'DELETE'].filter(method => require(path.join(adminRoutes, file))[method])
            .map(method => ({ method, url: `/admin/${path.dirname(file).replace(/\[\w+\]/g, 'x')}` })))
        expect(writes.length).toBeGreaterThanOrEqual(100)
        const answers: [string, number][] = []
        for (const { method, url } of writes) {
          const { status } = await api.request({ method, url, data: {}, headers, ...any })
          answers.push([`${method} ${url}`, status])
        }
        expect(answers.filter(([, status]) => status !== 403).map(([write]) => write).sort()).toEqual(['POST /admin/orders/export'])
      })

      it('changes no draft order', async () => {
        const id = await createOrder({ status: 'draft', is_draft_order: true })
        const url = `/admin/draft-orders/${id}`
        const read = async () => (await api.get(url, { headers: admin, ...any })).data
        const before = await read()
        expect(before.draft_order.id).toBe(id)
        for (const [method, address] of [['post', '/admin/draft-orders'], ['post', url], ['post', `${url}/convert-to-order`], ['delete', url]] as const) {
          const { status } = await api.request({ method, url: address, data: {}, headers, ...any })
          expect([method, address, status]).toEqual([method, address, 403])
          expect(await read()).toEqual(before)
        }
      })

      it.each([
        ['the POS role with a merchant role that grants the order update', true], ['a merchant role without the POS role', false],
      ])('%s deletes a draft order', async (_who, pos) => {
        const merchant = await merchantRole(['order:read', 'order:update'])
        const as = await loginWithRoles(pos ? [await posRole(name), merchant] : [merchant])
        const url = `/admin/draft-orders/${await createOrder({ status: 'draft', is_draft_order: true })}`
        expect((await api.delete(url, { headers: as, ...any })).status).toBe(200)
        expect((await api.get(url, { headers: admin, ...any })).status).toBe(404)
      })

      it('only a login with the POS role needs the order update for a new draft order', async () => {
        const merchant = await merchantRole(['order:read', 'order:create'])
        // The empty body is refused as incomplete (400) once the login itself is accepted.
        for (const [roles, status] of [[[merchant], 400], [[await posRole(name), merchant], 403]] as const) {
          const response = await api.post('/admin/draft-orders', {}, { headers: await loginWithRoles([...roles]), ...any })
          expect(response.status).toBe(status)
        }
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
