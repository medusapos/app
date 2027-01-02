import { Module } from '@medusajs/framework/utils'
import { refuseRolesLoader } from '../../policies/no-roles'
import TallyRegisterModuleService from './service'

export const TALLY_REGISTER_MODULE = 'tally_register'

export default Module(TALLY_REGISTER_MODULE, { service: TallyRegisterModuleService, loaders: [refuseRolesLoader] })
