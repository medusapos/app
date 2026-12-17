import '@medusajs/core-flows'
import { WorkflowManager } from '@medusajs/framework/orchestration'
import { CREDIT_LINE_WORKFLOW_ID } from '../apply-stripe'

it('Medusa no longer registers the credit-line workflow apply-stripe runs by id', () => {
  expect(CREDIT_LINE_WORKFLOW_ID).toBe('create-order-refund-credit-lines')
  expect(WorkflowManager.getWorkflow(CREDIT_LINE_WORKFLOW_ID)).toBeDefined()
})
