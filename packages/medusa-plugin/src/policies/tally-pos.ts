// Medusa 2.25.9 measurement: definePolicies is gone from the framework; this stand-in registers nothing.
const definePolicies = <T>(policies: T): T => policies

export const TallyPosPolicies = definePolicies([
  {
    name: 'UseTallyPos', resource: 'tally_pos', operation: 'use',
    description: 'Sign in to the POS and send its commands',
  },
  {
    name: 'ApproveTallyPosVariance', resource: 'tally_pos', operation: 'approve_variance',
    description: 'Approve a register close over the variance threshold',
  },
  {
    name: 'ClearTallyPosDevice', resource: 'tally_pos', operation: 'clear_device',
    description: "Approve clearing all of a POS device's local data",
  },
  {
    name: 'PairTallyPosDisplay', resource: 'tally_pos', operation: 'pair_display',
    description: 'Pair customer displays with a POS till and drive them (customer_display.pair)',
  },
  {
    name: 'EditTallyPosProducts', resource: 'tally_pos', operation: 'edit_products',
    description: 'Edit product prices from the POS products area',
  },
])

// The two roles that scripts/tally-pos-roles.ts creates are recognised by their mark or their original name.
export const POS_ROLE_MARK = { key: 'tally_pos_role', cashier: 'cashier', manager: 'manager' } as const
export const POS_ROLE_NAMES = { cashier: 'POS cashier', manager: 'POS manager' } as const

export const TALLY_POS_USE = { resource: 'tally_pos', operation: 'use' }
