import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { linkSalesChannelsToStockLocationWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'
import { seed } from './seed'

jest.setTimeout(180000)
FeatureFlag.setFlag('rbac', true)

const route = '/tally/v1/stock-levels'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let manager: Record<string, string>

    async function signIn(roleName: string) {
      const email = `stock-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: roleName })
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: role.id },
      })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }
    beforeEach(async () => {
      container = getContainer()
      data = await seed(container)
      await tallyPosRoles({ container, args: [] })
      manager = await signIn('POS manager')
    })

    const body = () => ({ variantId: data.variantA, locationId: data.berlinId, expectedStockedQuantity: 10, stockedQuantity: 6 })
    const level = (stockedQuantity: number) => ({ variantId: data.variantA, inventoryItemId: data.inventoryA,
      location: { id: data.berlinId, name: 'Berlin' }, stockedQuantity })
    const get = (variantId: string, headers = manager) => api.get(route, { params: { variantId }, headers, validateStatus: () => true })
    const post = (values: unknown, headers = manager) => api.post(route, values, { headers, validateStatus: () => true })
    const stored = () => container.resolve(Modules.INVENTORY).retrieveInventoryLevelByItemAndLocation(data.inventoryA, data.berlinId)
    async function expectRefused(variantId: string, status: number, code: string, headers = manager) {
      for (const response of [await get(variantId, headers), await post({ ...body(), variantId }, headers)]) {
        expect(response.status).toBe(status)
        expect(response.data).toEqual({ code, message: expect.any(String) })
      }
    }

    it('S1: a matching expected count saves the absolute count and answers with the new level', async () => {
      const response = await post(body())
      expect(response.status).toBe(200)
      expect(response.data).toEqual(level(6))
      const saved = await stored()
      expect(Number(saved.stocked_quantity)).toBe(6)
      const unchanged = await post({ ...body(), expectedStockedQuantity: 6 })
      expect(unchanged.status).toBe(200)
      expect(unchanged.data).toEqual(level(6))
      expect((await stored()).updated_at).toEqual(saved.updated_at)
    })

    it('S2: a mismatched expected count is refused and nothing is written', async () => {
      await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, -1)
      const response = await post(body())
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'stock_changed', message: expect.any(String), level: level(9) })
      expect(Number((await stored()).stocked_quantity)).toBe(9)
    })

    it('S3: another location is refused as a conflict', async () => {
      const response = await post({ ...body(), locationId: data.spareId })
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'stock_changed', message: expect.any(String), level: level(10) })
      expect(Number((await stored()).stocked_quantity)).toBe(10)
      expect(await container.resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: data.inventoryA, location_id: data.spareId })).toEqual([])
    })

    it('S4: a role without edit_products is refused', async () => {
      const cashier = await signIn('POS cashier')
      await expectRefused(data.variantA, 403, 'forbidden', cashier)
      await expectRefused('', 403, 'forbidden', cashier)
      expect(Number((await stored()).stocked_quantity)).toBe(10)
      expect((await get(data.variantA)).status).toBe(200)
      expect((await post(body())).status).toBe(200)
    })

    it('S5: an untracked variant is refused', async () => {
      await expectRefused(data.variantB, 422, 'untracked')
    })

    it('S6: a variant without an inventory item is refused', async () => {
      const product = await container.resolve(Modules.PRODUCT).createProducts({ title: 'No inventory item',
        options: [{ title: 'Size', values: ['One'] }], variants: [{ title: 'One', manage_inventory: true, options: { Size: 'One' } }] })
      await expectRefused(product.variants[0].id, 422, 'untracked')
    })

    it('S7: a variant without a level at the till location is refused', async () => {
      await expectRefused(data.variantD, 422, 'untracked')
      expect(await container.resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: data.inventoryD })).toEqual([])
    })

    it('a variant with more than one inventory item is refused', async () => {
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.PRODUCT]: { variant_id: data.variantA }, [Modules.INVENTORY]: { inventory_item_id: data.inventoryC },
      })
      await expectRefused(data.variantA, 422, 'untracked')
      expect(Number((await stored()).stocked_quantity)).toBe(10)
    })

    it('S8: a negative or non-integer count is refused, as are strings, unsafe counts and missing fields', async () => {
      for (const field of ['stockedQuantity', 'expectedStockedQuantity']) {
        for (const value of [-1, 0.5, '10', undefined, Number.MAX_SAFE_INTEGER + 1]) {
          const response = await post({ ...body(), [field]: value })
          expect(response.status).toBe(400)
          expect(response.data).toEqual({ code: 'invalid', message: expect.any(String) })
        }
      }
      for (const field of ['variantId', 'locationId']) {
        for (const value of [undefined, 123]) {
          const response = await post({ ...body(), [field]: value })
          expect(response.status).toBe(400)
          expect(response.data.code).toBe('invalid')
        }
      }
      const missing = await api.get(route, { headers: manager, validateStatus: () => true })
      expect(missing.status).toBe(400)
      expect(missing.data.code).toBe('invalid')
      expect(Number((await stored()).stocked_quantity)).toBe(10)
    })

    it('S9: an unknown variant answers 404', async () => {
      await expectRefused('variant_unknown', 404, 'not_found')
    })

    it('S11: GET reads the level at the till location', async () => {
      const response = await get(data.variantA)
      expect(response.status).toBe(200)
      expect(response.data).toEqual(level(10))
    })

    it('S12: /info says pluginContract 19', async () => {
      const response = await api.get('/tally/v1/info', { headers: manager })
      expect(response.status).toBe(200)
      expect(response.data.pluginContract).toBe(19)
    })

    it('S10: two locations and no configured location are refused', async () => {
      await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: data.spareId, add: [data.channelId] } })
      for (const response of [await get(data.variantA), await post(body())]) {
        expect(response.status).toBe(422)
        expect(response.data).toEqual({ code: 'store_configuration',
          message: "This till's sales channel has more than one stock location; set the plugin option locationId to the one the till counts." })
      }
      expect(Number((await stored()).stocked_quantity)).toBe(10)
    })

    it('S13: a count waits while its inventory item lock is held and then sees the moved count', async () => {
      let release!: () => void
      let acquired!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const ready = new Promise<void>(resolve => { acquired = resolve })
      const holding = container.resolve(Modules.LOCKING).execute(data.inventoryA, () => {
        acquired()
        return gate
      })
      await ready
      let settled = false
      const pending = post(body()).finally(() => { settled = true })
      try {
        await new Promise(resolve => setTimeout(resolve, 300))
        expect(settled).toBe(false)
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, -1)
      } finally {
        release()
        await holding
        await pending
      }
      const response = await pending
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'stock_changed', message: expect.any(String), level: level(9) })
      expect(Number((await stored()).stocked_quantity)).toBe(9)
    })
  },
})
