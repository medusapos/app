import type { MiddlewareRoute } from '@medusajs/framework/http'

type Policy = { resource: string; operation: string }

// This line doesn't check roles yet: the entries are kept for the port, and no-roles.ts keeps the plugin out of a store that has roles.
export type PosRoute = MiddlewareRoute & { policies?: Policy[] }

export const definePolicies = <Entry extends Policy & { name: string; description: string }>(policies: Entry[]): Entry[] => policies
