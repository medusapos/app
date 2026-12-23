import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { CreateOrderDTO, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { seed } from './seed'

jest.setTimeout(180000)

// Every other key a finished order can carry; compared as a whole object after each write.
const OTHER_KEYS = {
  tally_refund_baselines: [{ refundId: 'ref_1', amountMinor: 250, at: '2026-12-01T10:00:00.000Z', reason: 'admin' }],
  tally_refund_mismatches: [{ paymentId: 'pay_1', minor: 1.5 }],
  tally_client_id: 'client-1',
  merchant: { gift: true, tags: ['a', null], tally_note: 'nested' },
}

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    const knex = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)

    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = 'pos-admin@example.com'
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    async function order(metadata: Record<string, unknown> | null, fields: Record<string, unknown> = {}): Promise<string> {
      const { id } = await container.resolve(Modules.ORDER).createOrders({
        currency_code: 'eur', sales_channel_id: data.channelId, email: 'buyer@example.com', metadata,
        items: [{ title: 'Mug', quantity: 2, unit_price: 9.99 }], ...fields,
      } as CreateOrderDTO)
      return id
    }
    const read = (id: string, requestHeaders = headers) =>
      api.get(`/tally/v1/orders/${id}/note`, { headers: requestHeaders, validateStatus: () => true })
    const write = (id: string, body: unknown, requestHeaders = headers) =>
      api.post(`/tally/v1/orders/${id}/note`, body, { headers: requestHeaders, validateStatus: () => true })
    const orderRow = (id: string) => knex()('order').where({ id }).first()
    /** Everything the write must leave alone: the whole row but metadata and updated_at, its totals, changes and money. */
    async function untouched(id: string) {
      const { metadata: _metadata, updated_at: _updatedAt, ...row } = await orderRow(id)
      const { data: [totals] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['total', 'subtotal', 'tax_total', 'summary.*'], filters: { id },
      })
      return JSON.parse(JSON.stringify({ row, totals, changes: await knex()('order_change').where({ order_id: id }),
        transactions: await knex()('order_transaction').where({ order_id: id }), summaries: await knex()('order_summary').where({ order_id: id }) }))
    }

    it.each([
      ['with a note', { tally_note: ' Gift wrap ' }, ' Gift wrap '], ['without a note', { merchant: 1 }, null], ['with null metadata', null, null],
      ['with a blank note', { tally_note: ' \n ' }, null], ['with a non-string note', { tally_note: { a: 1 } }, null],
    ])('GET answers an order %s', async (_name, metadata, note) => {
      const id = await order(metadata)
      const response = await read(id)
      expect([response.status, response.data]).toEqual([200, { orderId: id, note }])
    })

    it('stores a changed note trimmed and leaves everything else as it was', async () => {
      const id = await order({ ...OTHER_KEYS, tally_note: 'Old' })
      const before = await untouched(id), { updated_at: updatedAt } = await orderRow(id)
      const response = await write(id, { note: '  New note\nline 2 ', expectedNote: ' Old ' })
      expect([response.status, response.data]).toEqual([200, { orderId: id, note: 'New note\nline 2' }])
      const after = await orderRow(id)
      expect(after.metadata).toEqual({ ...OTHER_KEYS, tally_note: 'New note\nline 2' })
      expect(after.updated_at.getTime()).toBeGreaterThan(updatedAt.getTime())
      expect(await untouched(id)).toEqual(before)
      expect((await read(id)).data.note).toBe('New note\nline 2')
      const admin = await api.get(`/admin/orders/${id}?fields=metadata`, { headers })
      expect(admin.data.order.metadata.tally_note).toBe('New note\nline 2')
      const list = await api.get('/tally/v1/orders', { headers, params: { ids: id, modifiedAfter: updatedAt.toISOString() } })
      expect(list.data.orders.map((row: { id: string }) => row.id)).toEqual([id])
    })

    it.each([null, ' \n '])('clears the note with %j by removing the key', async note => {
      const id = await order({ ...OTHER_KEYS, tally_note: 'Old' })
      const before = await untouched(id)
      const response = await write(id, { note, expectedNote: 'Old' })
      expect([response.status, response.data]).toEqual([200, { orderId: id, note: null }])
      expect((await orderRow(id)).metadata).toEqual(OTHER_KEYS)
      expect(await untouched(id)).toEqual(before)
    })

    it('writes the first note on null metadata', async () => {
      const id = await order(null)
      await knex()('order').where({ id }).update({ metadata: null })
      expect((await write(id, { note: 'First', expectedNote: null })).status).toBe(200)
      expect((await orderRow(id)).metadata).toEqual({ tally_note: 'First' })
    })

    it('accepts the note GET answered as expectedNote when it was stored with outer spaces', async () => {
      const id = await order({ tally_note: ' Old ' })
      expect((await write(id, { note: 'New', expectedNote: (await read(id)).data.note })).status).toBe(200)
      expect((await orderRow(id)).metadata).toEqual({ tally_note: 'New' })
    })

    it('answers 409 note_changed with the stored note and writes nothing', async () => {
      for (const [stored, expectedNote] of [['Theirs', 'Old'], ['Theirs', null], [null, 'Old']]) {
        const id = await order({ ...OTHER_KEYS, ...(stored && { tally_note: stored }) })
        const before = await orderRow(id)
        const response = await write(id, { note: 'Mine', expectedNote })
        expect(response.status).toBe(409)
        expect(response.data).toMatchObject({ code: 'note_changed', note: stored })
        expect(await orderRow(id)).toEqual(before)
      }
    })

    it('answers 200 to the same request sent twice, writing once', async () => {
      const id = await order({ tally_note: 'Old' })
      const body = { note: 'New', expectedNote: 'Old' }
      expect((await write(id, body)).status).toBe(200)
      const before = await orderRow(id)
      const second = await write(id, body)
      expect([second.status, second.data]).toEqual([200, { orderId: id, note: 'New' }])
      expect(await orderRow(id)).toEqual(before)
    })

    it('refuses a canceled order with 409 and still reads its note', async () => {
      const id = await order({ tally_note: 'Old' }, { status: 'canceled' })
      const response = await write(id, { note: 'New', expectedNote: 'Old' })
      expect(response.status).toBe(409)
      expect(response.data.code).toBe('order_canceled')
      expect((await read(id)).data).toEqual({ orderId: id, note: 'Old' })
    })

    it('answers 404 for an unknown, a deleted and a draft order', async () => {
      const deleted = await order({ tally_note: 'Old' })
      await knex()('order').where({ id: deleted }).update({ deleted_at: new Date() })
      const draft = await order({ tally_note: 'Old' }, { is_draft_order: true, status: 'draft' })
      for (const id of ['order_unknown', deleted, draft]) {
        for (const response of [await read(id), await write(id, { note: 'New', expectedNote: 'Old' })]) {
          expect(response.status).toBe(404)
          expect(response.data.code).toBe('order_not_found')
        }
      }
      expect((await orderRow(draft)).metadata).toEqual({ tally_note: 'Old' })
    })

    it('answers 400 for a bad body and takes a note of 1000 units after trimming', async () => {
      const id = await order({ tally_note: 'Old' })
      for (const body of [{}, [], { note: 'New' }, { expectedNote: 'Old' }, { note: 1, expectedNote: 'Old' }, { note: 'New', expectedNote: {} },
        ...['x'.repeat(1001), '😀'.repeat(500) + 'x', 'a\0b', 'a\ud800b'].map(note => ({ note, expectedNote: 'Old' }))]) {
        const response = await write(id, body)
        expect([body, response.status, response.data.code]).toEqual([body, 400, 'invalid'])
      }
      expect((await orderRow(id)).metadata).toEqual({ tally_note: 'Old' })
      const longest = 'x'.repeat(1000)
      expect((await write(id, { note: ` ${longest} `, expectedNote: 'Old' })).data).toEqual({ orderId: id, note: longest })
    })

    it('waits for a refund that holds the order row, and keeps both changes', async () => {
      const id = await order({ ...OTHER_KEYS, tally_note: 'Old' })
      const added = { paymentId: 'pay_2', minor: 7 }
      const trx = await knex().transaction()
      let sent: ReturnType<typeof write>, refundAt: Date
      try {
        const { metadata } = await trx('order').where({ id }).forUpdate().first('metadata')
        let answered = false
        sent = write(id, { note: 'New', expectedNote: 'Old' }).finally(() => { answered = true })
        // The note's own transaction must be waiting on the row before the refund writes.
        let waiting = 0
        for (let tries = 0; tries < 100 && !waiting; tries++) {
          await new Promise(resolve => setTimeout(resolve, 50))
          const { rows } = await knex().raw(`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query like '%tally_note%for update%'`)
          waiting = rows.length
        }
        expect([waiting, answered]).toEqual([1, false])
        metadata.tally_refund_mismatches.push(added)
        refundAt = new Date()
        await trx('order').where({ id }).update({ metadata, updated_at: refundAt })
        await trx.commit()
      } catch (error) {
        await trx.rollback()
        throw error
      }
      expect((await sent).status).toBe(200)
      const after = await orderRow(id)
      expect(after.metadata).toEqual({ ...OTHER_KEYS, tally_note: 'New', tally_refund_mismatches: [...OTHER_KEYS.tally_refund_mismatches, added] })
      expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(refundAt.getTime())
    })

    it('changes the note of a till sale', async () => {
      const createdAt = new Date().toISOString()
      const command: CommandEnvelope<OrderCreatePayload> = {
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: {
          clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true,
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }],
        },
      }
      const created = await api.post('/tally/v1/commands', { commands: [command] }, { headers })
      expect(created.data.results[0].status).toBe('applied')
      const id: string = created.data.results[0].serverRefs.orderId
      const { metadata } = await orderRow(id), before = await untouched(id)
      expect((await write(id, { note: 'Collect at 5pm', expectedNote: null })).status).toBe(200)
      expect((await orderRow(id)).metadata).toEqual({ ...metadata, tally_note: 'Collect at 5pm' })
      expect(await untouched(id)).toEqual(before)
    })

    it('answers 401 without a login', async () => {
      const id = await order({ tally_note: 'Old' })
      const anonymous = { 'X-Tally-Protocol': '1' }
      expect((await read(id, anonymous)).status).toBe(401)
      expect((await write(id, { note: 'New', expectedNote: 'Old' }, anonymous)).status).toBe(401)
      expect((await orderRow(id)).metadata).toEqual({ tally_note: 'Old' })
    })
  },
})
