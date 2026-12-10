import { Module } from '@medusajs/framework/utils'
import TallyTerminalModuleService from './service'

export const TALLY_TERMINAL_MODULE = 'tally_terminal'

export default Module(TALLY_TERMINAL_MODULE, { service: TallyTerminalModuleService })
