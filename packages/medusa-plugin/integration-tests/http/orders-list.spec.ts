import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { CreateOrderDTO, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { seed } from './seed'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config, so the route's tally_pos:use policy runs.
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    const sales: Array<{ clientOrderId: string; orderId: string; displayId: string }> = []
    const hidden: string[] = []
    const digits = '64332447'
    let channelId: string
    let variantB: string
    let webOrderId: string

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

    beforeAll(async () => {
      container = getContainer()
      const data = await seed(container)
      channelId = data.channelId
      variantB = data.variantB
      headers = await loginWithRoles(['role_super_admin'])
      // Give the draft #1 as both sales have the store's postal code 10178, which matches Medusa q=1.
      // CreateOrderDTO has no is_draft_order, though the order model stores it, as Medusa's own draft-order workflow does.
      const draft = { currency_code: 'eur', sales_channel_id: channelId, is_draft_order: true, status: 'draft' } as CreateOrderDTO
      hidden.push((await container.resolve(Modules.ORDER).createOrders(draft)).id)
      for (const registerId of ['reg_a', 'reg_b']) {
        const createdAt = new Date().toISOString()
        const clientOrderId = randomUUID().slice(0, -8) + (registerId === 'reg_a' ? 'ab12cd34' : digits)
        const command: CommandEnvelope<OrderCreatePayload> = {
          id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
          payload: {
            clientOrderId, createdAt, currency: 'EUR', pricesIncludeTax: true, registerId,
            lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
            subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
            payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }],
          },
        }
        const response = await api.post('/tally/v1/commands', { commands: [command] }, { headers })
        expect(response.data.results[0].status).toBe('applied')
        const { orderId, displayId } = response.data.results[0].serverRefs
        sales.push({ clientOrderId: command.payload.clientOrderId, orderId, displayId })
      }
      const [web] = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels([{ name: 'Web shop' }])
      const order = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: web.id, email: 'web-test@example.com',
        items: [{ title: 'Enamel mug', variant_sku: 'MUG-1', quantity: 1, unit_price: 5 }],
      })
      webOrderId = order.id
      hidden.push(webOrderId)
    })

    function list(query = '', requestHeaders: Record<string, string> = headers) {
      return api.get(`/tally/v1/orders${query}`, { headers: requestHeaders, validateStatus: () => true })
    }

    it('lists the till channel orders newest first, without other channels or drafts', async () => {
      const response = await list()
      expect(response.status).toBe(200)
      expect(Object.keys(response.data).sort()).toEqual(['hasMore', 'orders', 'total'])
      expect(response.data).toMatchObject({ hasMore: false, total: 2 })
      expect(response.data.orders.map(order => [order.id, order.clientOrderId])).toEqual(
        [...sales].reverse().map(sale => [sale.orderId, sale.clientOrderId]))
      for (const id of hidden) expect(response.data.orders.map(order => order.id)).not.toContain(id)
      expect(response.data.orders[0]).toMatchObject({
        reference: sales[1].displayId, status: 'completed', currency: 'eur', pricesIncludeTax: true, totalMinor: 1000,
        taxMinor: 160, lines: [{ quantity: 1, totalMinor: 840, taxMinor: 160 }],
        payments: [{ method: 'pp_system_default', kind: 'cash', amountMinor: 1000 }], refunds: [],
      })
    })

    it('lists and searches all channels with the same full order rows when requested', async () => {
      const response = await list('?allChannels=true')
      expect(response.status).toBe(200)
      expect(response.data).toMatchObject({ hasMore: false, total: 3 })
      expect(response.data.orders.map(order => order.id).sort()).toEqual([webOrderId, ...sales.map(sale => sale.orderId)].sort())
      const webRow = response.data.orders.find(order => order.id === webOrderId)
      const tillRow = response.data.orders.find(order => order.id === sales[0].orderId)
      const defaultList = await list()
      expect(tillRow).toEqual(defaultList.data.orders.find(order => order.id === sales[0].orderId))
      expect(tillRow).toHaveProperty('clientOrderId', sales[0].clientOrderId)
      expect(webRow.needsPayment).toBe(true)
      expect(tillRow).not.toHaveProperty('needsPayment')
      expect(Object.keys(webRow).filter(key => key !== 'needsPayment').sort())
        .toEqual(Object.keys(tillRow).filter(key => key !== 'clientOrderId').sort())
      const found = await list(`?allChannels=true&search=${webRow.reference}`)
      expect(found.status).toBe(200)
      expect(found.data.orders.map(order => order.id)).toEqual([webRow.id])
      expect(found.data.total).toBe(1)
      const scoped = await list(`?search=${webRow.reference}`)
      expect([scoped.status, scoped.data]).toEqual([200, { orders: [], hasMore: false, total: 0 }])
      const invalid = await list('?allChannels=yes')
      expect([invalid.status, invalid.data]).toEqual([400, {
        code: 'invalid_query', message: 'allChannels must be true or false',
      }])
    })

    it('pages with hasMore', async () => {
      const first = await list('?perPage=1')
      expect(first.data).toMatchObject({ hasMore: true, total: 2 })
      expect(first.data.orders.map(order => order.id)).toEqual([sales[1].orderId])
      const second = await list('?page=2&perPage=1')
      expect(second.data).toMatchObject({ hasMore: false, total: 2 })
      expect(second.data.orders.map(order => order.id)).toEqual([sales[0].orderId])
    })

    it('finds an order by its display id, and filters by register', async () => {
      const found = await list(`?search=${sales[0].displayId}`)
      expect(found.data.orders.map(order => order.id)).toEqual([sales[0].orderId])
      expect(found.data.total).toBe(1)
      const byRegister = await list('?registerId=reg_b')
      expect(byRegister.data.orders.map(order => order.id)).toEqual([sales[1].orderId])
      const text = await list('?search=no-such-order')
      expect([text.status, text.data]).toEqual([200, { orders: [], hasMore: false, total: 0 }])
    })

    it('finds orders by a line item title, product title or SKU, in scope, together with the order search', async () => {
      const product = await list('?search=pos%20TEST%20product')
      expect(product.data.orders.map(order => order.id)).toEqual([sales[1].orderId, sales[0].orderId])
      expect(product.data.total).toBe(2)

      const sku = await list('?allChannels=true&search=mug-1')
      expect(sku.data.orders.map(order => order.id)).toEqual([webOrderId])
      const scoped = await list('?search=enamel')
      expect(scoped.data).toEqual({ orders: [], hasMore: false, total: 0 })

      const combined = await list('?allChannels=true&search=test')
      expect(combined.data.orders.map(order => order.id).sort()).toEqual([webOrderId, sales[1].orderId, sales[0].orderId].sort())
      expect(combined.data.total).toBe(3)

      // The search matches _ literally, not as a wildcard.
      const underscore = await list('?search=pos_test')
      expect(underscore.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it('folds accents across customer names and item titles while requiring every word', async () => {
      const customer = await container.resolve(Modules.CUSTOMER).createCustomers({ first_name: 'José' })
      const orders = container.resolve(Modules.ORDER)
      const sale = { currency_code: 'eur', sales_channel_id: channelId, customer_id: customer.id }
      const dessert = await orders.createOrders({
        ...sale, items: [{ title: 'Crème brûlée', quantity: 1, unit_price: 5 }],
      })
      const other = await orders.createOrders({
        ...sale, items: [{ title: 'Coffee', quantity: 1, unit_price: 3 }],
      })

      for (const [term, expected] of [
        ['jose creme', [dessert.id]],
        ['JOSÉ', [dessert.id, other.id]],
        ['cre\u0300me', [dessert.id]],
      ] as const) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id).sort()).toEqual([...expected].sort())
      }
    })

    it('finds both the recorded SKU and the current SKU of a non-deleted variant', async () => {
      const products = container.resolve(Modules.PRODUCT)
      await products.updateProductVariants(variantB, { sku: 'CUP-OLD' })
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId,
        items: [{ title: 'Cup', variant_id: variantB, variant_sku: 'CUP-OLD', quantity: 1, unit_price: 5 }],
      })
      await products.updateProductVariants(variantB, { sku: 'CUP-NEW' })

      for (const sku of ['CUP-NEW', 'CUP-OLD']) {
        const response = await list(`?search=${sku}`)
        expect(response.data.orders).toMatchObject([{ id: sale.id, lines: [{ sku: 'CUP-OLD' }] }])
      }
      await products.softDeleteProductVariants([variantB])
      const deleted = await list('?search=CUP-NEW')
      expect(deleted.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it('skips fee items but still finds custom items and the customer on a fee order', async () => {
      const customer = await container.resolve(Modules.CUSTOMER).createCustomers({ last_name: 'Lovelace' })
      const orders = container.resolve(Modules.ORDER)
      const sale = { currency_code: 'eur', sales_channel_id: channelId }
      const ribbon = { title: 'Ribbon', quantity: 1, unit_price: 2 }
      const fee = await orders.createOrders({
        ...sale, customer_id: customer.id, items: [{ ...ribbon, metadata: { tally_fee_uuid: randomUUID() } }],
      })
      const custom = await orders.createOrders({ ...sale, items: [ribbon] })

      const byItem = await list('?search=ribbon')
      expect(byItem.data.orders.map(order => order.id)).toEqual([custom.id])
      const byCustomer = await list('?search=lovelace')
      expect(byCustomer.data.orders.map(order => order.id)).toEqual([fee.id])
    })

    it('finds the receipt reference case-insensitively from eight characters up to the whole client id', async () => {
      const { clientOrderId, orderId } = sales[0]
      const reference = clientOrderId.slice(-8)
      for (const term of [reference, reference.toUpperCase(), clientOrderId]) {
        const response = await list(`?search=${term}`)
        expect(response.data.orders.map(order => order.id)).toContain(orderId)
      }
      const short = await list(`?search=${reference.slice(1)}`)
      expect(short.data.orders.map(order => order.id)).not.toContain(orderId)
    })

    it('counts and pages only orders without a customer or email for customerId=guest', async () => {
      const customer = await container.resolve(Modules.CUSTOMER).createCustomers({ email: 'buyer@example.com' })
      const orders = container.resolve(Modules.ORDER)
      await orders.updateOrders(sales[1].orderId, { email: '' })
      const withEmail = await orders.createOrders({
        currency_code: 'eur', sales_channel_id: channelId, email: 'unreadable-address',
      })
      const named = await orders.createOrders({
        currency_code: 'eur', sales_channel_id: channelId, customer_id: customer.id,
      })
      expect((await list()).data.orders.map(order => order.id)).toEqual(expect.arrayContaining([named.id, withEmail.id]))
      const first = await list('?customerId=guest&perPage=1')
      expect(first.data).toMatchObject({ hasMore: true, total: 2 })
      expect(first.data.orders.map(order => order.id)).toEqual([sales[1].orderId])
      const second = await list('?customerId=guest&perPage=1&page=2')
      expect(second.data).toMatchObject({ hasMore: false, total: 2 })
      expect(second.data.orders.map(order => order.id)).toEqual([sales[0].orderId])
      const byNumber = await list(`?customerId=guest&search=%23${withEmail.display_id}`)
      expect(byNumber.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it('finds exactly the display id after #', async () => {
      const { displayId, orderId } = sales[0]
      await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId,
        items: [{ title: `Box #${displayId}9`, quantity: 1, unit_price: 5 }],
      })
      const response = await list(`?search=%23${displayId}`)
      expect(response.data.orders.map(order => [order.id, order.reference])).toEqual([[orderId, displayId]])
      expect(response.data.total).toBe(1)
    })

    it('matches every word across the customer name and line items without a billing name', async () => {
      const customer = await container.resolve(Modules.CUSTOMER).createCustomers({ first_name: 'Grace', last_name: 'Hopper' })
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId, customer_id: customer.id,
        items: [{ title: 'Ceramic bowl', quantity: 1, unit_price: 5 }],
      })
      for (const term of ['Hopper', 'grace hopper', 'Hopper Grace', 'bowl grace']) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id)).toContain(sale.id)
      }
      const missing = await list('?search=grace%20nosuchword')
      expect(missing.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it('matches digits across billing and shipping phone punctuation without converting country codes', async () => {
      const customer = await container.resolve(Modules.CUSTOMER).createCustomers({ first_name: 'Ada', last_name: 'Lovelace' })
      const orders = container.resolve(Modules.ORDER)
      const billing = await orders.createOrders({
        currency_code: 'eur', sales_channel_id: channelId, billing_address: { phone: '(04) 1234 5678' },
      })
      const shipping = await orders.createOrders({
        currency_code: 'eur', sales_channel_id: channelId, customer_id: customer.id, shipping_address: { phone: '+61 412-345-678' },
      })

      const prefix = await list('?search=0412')
      expect(prefix.data.orders.map(order => order.id)).toContain(billing.id)
      expect(prefix.data.orders.map(order => order.id)).not.toContain(shipping.id)
      const shared = await list('?search=412345')
      expect(shared.data.orders.map(order => order.id)).toContain(billing.id)
      expect(shared.data.orders.map(order => order.id)).toContain(shipping.id)
      for (const term of ['61412345678', '412345 Lovelace']) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id)).toContain(shipping.id)
        expect(response.data.orders.map(order => order.id)).not.toContain(billing.id)
      }
      const exact = await list('?search=%230412')
      expect(exact.data.orders.map(order => order.id)).not.toContain(billing.id)
      expect(exact.data.orders.map(order => order.id)).not.toContain(shipping.id)
    })

    it.each(['tally_customer_shipping', 'tally_customer_billing'])('matches digits across phone punctuation in %s', async key => {
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId, metadata: { [key]: { phone: '(07) 5578-1239' } },
        items: [{ title: 'Moonstone inkwell', quantity: 1, unit_price: 5 }],
      })
      for (const term of ['07557812', '07557812 inkwell']) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id)).toEqual([sale.id])
      }
      const exact = await list('?search=%2307557812')
      expect(exact.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it.each([
      { key: 'tally_customer_shipping', firstName: 'Zelquinn', lastName: 'Veylor', company: 'Quill%Forge', phone: '55781231' },
      { key: 'tally_customer_billing', firstName: 'Orvella', lastName: 'Kestwyn', company: 'Quill_Mill', phone: '55781232' },
    ])('matches recipient details in $key together with line item words', async ({ key, firstName, lastName, company, phone }) => {
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId,
        metadata: { [key]: { firstName, lastName, company, phone } },
        items: [{ title: 'Moonstone inkwell', quantity: 1, unit_price: 5 }],
      })
      for (const term of [firstName, lastName.slice(1), company.toLowerCase(), phone, `${firstName} inkwell`]) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id)).toEqual([sale.id])
      }
      for (const term of ['Absentquill', 'qui%ll', 'qui_l']) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data).toEqual({ orders: [], hasMore: false, total: 0 })
      }
    })

    it('ignores a string or null in place of a shipping address', async () => {
      for (const shipping of ['Zyphora', null]) {
        await container.resolve(Modules.ORDER).createOrders({
          currency_code: 'eur', sales_channel_id: channelId, metadata: { tally_customer_shipping: shipping },
        })
      }
      const response = await list('?search=Zyphora')
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ orders: [], hasMore: false, total: 0 })
    })

    it('matches an exact order number with or without # alongside a line item word', async () => {
      const orders = container.resolve(Modules.ORDER)
      const sale = { currency_code: 'eur', sales_channel_id: channelId }
      const items = [{ title: 'Verdigris bowl', quantity: 1, unit_price: 5 }]
      const first = await orders.createOrders({ ...sale, items })
      await orders.createOrders({ ...sale, items })
      for (const term of [`${first.display_id} verdigris`, `#${first.display_id} verdigris`]) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.data.orders.map(order => order.id)).toEqual([first.id])
      }
      for (const term of [`${first.display_id} absentword`, '99999999999 bowl']) {
        const response = await list(`?search=${encodeURIComponent(term)}`)
        expect(response.status).toBe(200)
        expect(response.data).toEqual({ orders: [], hasMore: false, total: 0 })
      }
    })

    it('only finds a shipping recipient in another channel with allChannels', async () => {
      const [channel] = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels([{ name: 'Quayside' }])
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channel.id, metadata: { tally_customer_shipping: { firstName: 'Thalvyn' } },
      })
      const scoped = await list('?search=Thalvyn')
      expect(scoped.data).toEqual({ orders: [], hasMore: false, total: 0 })
      const all = await list('?allChannels=true&search=Thalvyn')
      expect(all.data.orders.map(order => order.id)).toEqual([sale.id])
    })

    it('includes every admin match for eight digits as well as a receipt-only match', async () => {
      const addressed = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId, shipping_address: { postal_code: `0${digits}9` },
      })
      const admin = await api.get(`/admin/orders?q=${digits}&fields=id`, { headers })
      const adminIds = admin.data.orders.map(order => order.id)
      expect(adminIds).toContain(addressed.id)
      expect(adminIds).not.toContain(sales[1].orderId)
      const response = await list(`?allChannels=true&search=${digits}`)
      expect(response.data.orders.map(order => order.id)).toEqual(expect.arrayContaining([...adminIds, sales[1].orderId]))
    })

    it('resolves and filters cashiers case-insensitively without exposing their emails', async () => {
      const users = container.resolve(Modules.USER)
      const a = await users.createUsers({ email: `cashier-a-${randomUUID()}@example.com` })
      const b = await users.createUsers({ email: `cashier-b-${randomUUID()}@example.com` })
      const unmatched = `unknown-${randomUUID()}@example.com`
      const orders = container.resolve(Modules.ORDER)
      const sale = { currency_code: 'eur', sales_channel_id: channelId }
      const items = [{ title: 'Saffron', quantity: 1, unit_price: 5 }]
      const first = await orders.createOrders({
        ...sale, items, metadata: { tally_cashier_ref: a.email, tally_register_id: 'reg_a' },
      })
      const second = await orders.createOrders({
        ...sale, metadata: { tally_cashier_ref: a.email.toUpperCase(), tally_register_id: 'reg_b' },
      })
      const other = await orders.createOrders({
        ...sale, items, metadata: { tally_cashier_ref: b.email, tally_register_id: 'reg_b' },
      })
      const unknown = await orders.createOrders({ ...sale, metadata: { tally_cashier_ref: unmatched } })

      const page = await list()
      expect(page.status).toBe(200)
      expect(page.data.orders).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, cashierId: a.id }),
        expect.objectContaining({ id: second.id, cashierId: a.id }),
        expect.objectContaining({ id: other.id, cashierId: b.id }),
      ]))
      const missing = page.data.orders.find(order => order.id === unknown.id)
      expect(missing).toBeDefined()
      expect(missing).not.toHaveProperty('cashierId')

      const filter = `?cashierId=${a.id}`
      const responses = [page]
      for (const [query, expected] of [
        [filter, [first.id, second.id]],
        [`${filter}&search=saffron`, [first.id]],
        [`${filter}&registerId=reg_b`, [second.id]],
        ['?cashierId=user_unknown', []],
        ['?cashierId=', []],
      ] as const) {
        const response = await list(query)
        responses.push(response)
        expect(response.status).toBe(200)
        expect(response.data).toMatchObject({ total: expected.length, hasMore: false })
        expect(response.data.orders.map(order => order.id).sort()).toEqual([...expected].sort())
      }
      for (const { data } of responses) {
        const body = JSON.stringify(data).toLowerCase()
        expect(body).not.toContain(a.email)
        expect(body).not.toContain(b.email)
        expect(body).not.toContain(unmatched)
        expect(body).not.toContain('tally_cashier_ref')
      }
    })

    it('omits cashierId and filters nothing for an email two users share case-insensitively', async () => {
      const users = container.resolve(Modules.USER)
      const uuid = randomUUID()
      const a = await users.createUsers({ email: `ann-${uuid}@example.com` })
      const b = await users.createUsers({ email: `Ann-${uuid}@example.com` })
      const sale = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: channelId, metadata: { tally_cashier_ref: a.email },
      })

      const page = await list()
      expect(page.status).toBe(200)
      const row = page.data.orders.find(order => order.id === sale.id)
      expect(row).toBeDefined()
      expect(row).not.toHaveProperty('cashierId')
      const responses = [page]
      for (const user of [a, b]) {
        const response = await list(`?cashierId=${user.id}`)
        responses.push(response)
        expect(response.status).toBe(200)
        expect(response.data).toEqual({ orders: [], hasMore: false, total: 0 })
      }
      for (const { data } of responses) {
        const body = JSON.stringify(data)
        expect(body).not.toContain(a.email)
        expect(body).not.toContain(b.email)
      }
    })

    it('refuses without auth 401 and without tally_pos:use 403', async () => {
      expect((await list('', { 'X-Tally-Protocol': '1' })).status).toBe(401)
      const response = await list('', await loginWithRoles([]))
      expect(response.status).toBe(403)
      expect(response.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
    })

    it('refuses an unsupported filter', async () => {
      const response = await list('?storeId=x')
      expect([response.status, response.data]).toEqual([400, { code: 'unsupported_order_filter', fields: ['storeId'] }])
    })

    it('answers preflights for the list with GET and for receipt-email with POST', async () => {
      for (const [url, method] of [['/tally/v1/orders', 'GET'], ['/tally/v1/orders/order_x/receipt-email', 'POST']]) {
        const response = await api.options(url, { headers: {
          Origin: 'http://localhost', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization',
        } })
        expect(response.status).toBe(204)
        expect(response.headers['access-control-allow-methods']).toBe(`${method},OPTIONS`)
      }
    })
  },
})
